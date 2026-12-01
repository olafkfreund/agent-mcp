// The MCP surface over the run manager. stdout carries protocol traffic only.
import { readFileSync } from "node:fs";
import { McpServer, ResourceNotFoundError, ResourceTemplate, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { agyAdapter } from "./backends/agy.ts";
import { claudeAdapter } from "./backends/claude.ts";
import { codexAdapter } from "./backends/codex.ts";
import type { Adapter } from "./backends/types.ts";
import { loadConfig, stateDir, type Config } from "./config.ts";
import { PolicyError } from "./policy.ts";
import { gateState, readProbes, type BackendProbe } from "./probes.ts";
import { RunManager, runRequestSchema } from "./runs.ts";

const EVENTS_PER_PAGE = 100;
// A3 allows 50 s from receipt. The callback starts after the SDK has queued and validated the
// request, so 5 s are held back for that and for the reply.
const TOOL_BUDGET_MS = 45_000;
// SDK clients kill the server about 4 s after closing stdin; children must be dead before then.
const SHUTDOWN_BUDGET_MS = 1_500;
const safeName = /^[\w.:@\/-]+$/;

const state = z.enum(["queued", "running", "cancelling", "succeeded", "failed", "cancelled", "timed_out"]);
const text = z.string();
const maybe = text.optional();
const count = z.number().optional();
const verdict = z.strictObject({ status: state, reason: maybe, workspace_unverified: z.boolean() });
const runResult = {
  final_text: maybe,
  structured_output: z.unknown().optional(),
  verdict: verdict.optional(),
  error: maybe,
  usage: z.strictObject({ input_tokens: count, output_tokens: count, total_tokens: count }).optional(),
  session_id: maybe,
  tier: maybe,
  escalated_from: maybe,
  changed_files: z.array(z.strictObject({ status: text, path: text, from: maybe })).optional(),
  log: maybe,
};
const names = z.array(text);
const capability = z.boolean();

export const outputSchemas = {
  agents_list: z.strictObject({
    backends: z.array(z.strictObject({
      id: text, available: z.boolean(), version: maybe, problems: names,
      models: names, efforts: names, modes: names, agents: names,
      delegation_allowed: z.boolean(), mcp_allowlist: z.enum(["enforced", "unenforced"]),
      doctor: z.enum(["verified", "unverified", "failed"]),
      capabilities: z.strictObject({
        steer: capability, follow_up: capability, resume: capability, native_review: capability,
        output_schema: capability, interrupt: capability, mcp_allowlist: z.enum(["enforced", "unenforced"]),
      }),
    })),
    depth: z.number(),
    max_depth: z.number(),
    reason: maybe,
  }),
  run_start: z.strictObject({ run_id: maybe, state, reason: maybe, result: z.strictObject(runResult).optional() }),
  run_status: z.strictObject({
    run_id: text, state, reason: maybe, after_event: count,
    events: z.array(z.strictObject({ t: z.number(), type: text })).optional(), elapsed_s: count,
  }),
  run_result: z.strictObject({ run_id: text, state, reason: maybe, ...runResult }),
  run_send: z.strictObject({ run_id: text, state, reason: maybe, error: maybe }),
  run_cancel: z.strictObject({ run_id: text, state, reason: maybe }),
  runs_list: z.strictObject({
    runs: z.array(z.strictObject({
      run_id: text, state, reason: maybe, model: text, effort: maybe,
      tier: maybe, escalated_from: maybe,
      request: z.strictObject({ backend: text, kind: text, cwd: text, role: maybe, timeout_s: z.number() }),
      created_at: z.number(), started_at: count, finished_at: count, retried: z.boolean().optional(),
    })),
  }),
};

const runId = z.string().min(1).max(128);
const waitSeconds = z.number().min(0).max(50);
// Input objects are not strict: unknown keys are dropped, so their names are never echoed back.
const startInput = z.object({
  ...runRequestSchema.shape,
  // A refine, not a regex: agy compiles a published pattern as Go RE2, which rejects \0 (#10).
  review_target: z.string().refine((v) => /^(uncommitted|(base|commit):[^\s\0]+)$/.test(v))
    .describe("uncommitted | base:<ref> | commit:<sha>").optional(),
  cwd: z.string().min(1).describe("Absolute path. implement needs a linked git worktree"),
  // Gemini (agy) rejects an object with no properties and then hides the whole tool.
  // Extra keys are kept, but not published: agy rejects `additionalProperties: {}` (#12).
  output_schema: z.looseObject({ type: z.string().optional() }).meta({ additionalProperties: undefined })
    .describe("JSON Schema for the final answer").optional(),
  wait_s: waitSeconds.default(20).describe("Seconds to wait for the result"),
});

const local = (readOnly: boolean) => ({
  readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false,
});
const annotations = {
  // Asks the vendors' CLIs for their catalogues.
  agents_list: { ...local(true), openWorldHint: true },
  run_start: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run_status: local(true),
  run_result: local(true),
  run_send: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run_cancel: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  runs_list: local(true),
};

const log = (error: unknown) => {
  process.stderr.write(`agent-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
};

export interface ServeOptions {
  /** Replaces the real backends; only code that imports `serve` can set it. */
  adapters?: Map<string, Adapter>;
  /** Time each tool call may take (A3). */
  deadlineMs?: number;
  progressMs?: number;
  /** Time runs get to stop gracefully when the client goes away. */
  shutdownMs?: number;
}

type Context = {
  config: Config;
  adapters: Map<string, Adapter>;
  manager: RunManager;
  version: string;
  deadlineMs: number;
  progressMs: number;
};

function within<T>(task: Promise<T>, at: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([task, new Promise<T>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, at - Date.now()), fallback).unref();
  })]).finally(() => clearTimeout(timer));
}

async function describeBackend(id: string, adapter: Adapter, enabled: boolean, at: number) {
  const none = { models: [] as string[], efforts: [] as string[], modes: [] as string[], agents: [] as string[] };
  const base = { id, capabilities: adapter.capabilities() };
  if (!enabled) return { ...base, available: false, version: undefined, problems: ["disabled in config"], ...none };
  // Fixed problem text: a rejection can carry the child's stderr.
  const late = { available: false, version: undefined, problems: ["version check failed or timed out"] };
  const [probe, info] = await Promise.all([
    within(Promise.resolve().then(() => adapter.probe()).catch(() => late), at, late),
    within(Promise.resolve().then(() => adapter.describe()).catch(() => undefined), at, undefined),
  ]);
  const { models, efforts, modes, agents } = info ?? none;
  // Listings come from CLI output, so anything that is not shaped like a name is dropped.
  const safe = (list: string[]) => list.filter((item) => safeName.test(item));
  return {
    ...base, available: probe.available, version: probe.version,
    problems: [...probe.problems, ...(info ? [] : ["model and agent discovery failed or timed out"])],
    models: safe(models), efforts: safe(efforts), modes: safe(modes), agents: safe(agents),
  };
}

function createServer({ config, adapters, manager, version, deadlineMs, progressMs }: Context): McpServer {
  const server = new McpServer({ name: "agent-mcp", version });

  /** Registers a tool whose every answer, failures included, matches its output schema. */
  function tool<Name extends keyof typeof outputSchemas, Input extends z.ZodObject>(
    name: Name,
    description: string,
    inputSchema: Input,
    handle: (input: z.output<Input>, at: number) => Promise<z.input<(typeof outputSchemas)[Name]>>,
    failure: (input: z.output<Input>, reason: string) => z.input<(typeof outputSchemas)[Name]>,
  ) {
    const outputSchema: z.ZodObject = outputSchemas[name];
    const config = { description, inputSchema: inputSchema as z.ZodObject, outputSchema, annotations: annotations[name] };
    server.registerTool(name, config, async (input, ctx: ServerContext) => {
      const at = Date.now() + deadlineMs;
      const done = progress(ctx, name);
      let output: z.input<(typeof outputSchemas)[Name]>;
      try {
        output = await handle(input as z.output<Input>, at);
      } catch (error) {
        const reason = error instanceof PolicyError ? error.reason : "internal_error";
        if (reason === "internal_error") log(error);
        output = failure(input as z.output<Input>, reason);
      } finally {
        done();
      }
      // Drops undefined fields, so the wire form is what the schema describes.
      const structuredContent = JSON.parse(JSON.stringify(output)) as Record<string, unknown>;
      return { content: [{ type: "text", text: fallbackText(name, structuredContent) }], structuredContent };
    });
  }

  function progress(ctx: ServerContext, name: string): () => void {
    const progressToken = ctx.mcpReq._meta?.progressToken;
    if (progressToken === undefined) return () => {};
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
      void ctx.mcpReq.notify({
        method: "notifications/progress", params: { progressToken, progress: ticks, message: `${name}: waiting` },
      }).catch(log);
    }, progressMs).unref();
    return () => clearInterval(timer);
  }

  const unknown = (run_id: string) => ({ run_id, state: "failed" as const, reason: "not_found" });
  const failedRun = ({ run_id }: { run_id: string }, reason: string) => ({ run_id, state: "failed" as const, reason });

  tool("agents_list", "List backends, their models, modes and capabilities.",
    z.object({ backend: z.string().min(1).optional() }),
    async ({ backend }, at) => {
      const raw = process.env.AGENT_MCP_DEPTH ?? "0";
      const depth = /^\d+$/.test(raw) ? Number(raw) : config.policy.max_depth;
      const chosen = [...adapters].filter(([id]) => !backend || id === backend);
      const backends = await Promise.all(chosen.map(async ([id, adapter]) => {
        const enabled = config.backends[id]?.enabled !== false;
        const described = await describeBackend(id, adapter, enabled, at);
        // An unreadable probes file verifies nothing.
        let record: BackendProbe | undefined;
        try {
          record = readProbes(stateDir())[id] as BackendProbe | undefined;
        } catch (error) {
          log(error);
        }
        return {
          ...described,
          doctor: gateState(described.version, adapter.testedVersion, record),
          delegation_allowed: described.available && enabled && depth < config.policy.max_depth,
          mcp_allowlist: described.capabilities.mcp_allowlist,
        };
      }));
      return {
        backends, depth, max_depth: config.policy.max_depth,
        reason: chosen.length ? undefined : "backend_unavailable",
      };
    },
    (_input, reason) => ({ backends: [], depth: 0, max_depth: config.policy.max_depth, reason }));

  tool("run_start", "Start a subagent run. Returns the result if it finishes within wait_s.", startInput,
    (input, at) => manager.start(input, { deadlineAt: at }),
    (_input, reason) => ({ state: "failed" as const, reason }));

  tool("run_status", "Poll a run. Waits up to wait_s for new events or a state change.",
    z.object({
      run_id: runId, after_event: z.int().nonnegative().optional(), wait_s: waitSeconds.default(20),
    }),
    async ({ run_id, after_event, wait_s }, at) => {
      const run = await manager.get(run_id, { deadlineAt: at });
      if (!run) return unknown(run_id);
      return await manager.status(run_id, { after_event, wait_s, deadlineAt: at })
        ?? { run_id, state: run.state, reason: "deadline_exceeded" };
    },
    failedRun);

  tool("run_result", "Fetch a finished run's answer, verdict and changed files.",
    z.object({ run_id: runId }),
    async ({ run_id }, at) => {
      const run = await manager.get(run_id, { deadlineAt: at });
      if (!run) return unknown(run_id);
      const result = await manager.result(run_id, { deadlineAt: at });
      if (!result) {
        const unfinished = ["queued", "running", "cancelling"].includes(run.state);
        return { run_id, state: run.state, reason: unfinished ? "not_finished" : "deadline_exceeded" };
      }
      const { verdict } = result;
      return {
        run_id, state: verdict?.status ?? run.state,
        reason: verdict && "reason" in verdict ? verdict.reason : undefined, ...result,
      };
    },
    failedRun);

  tool("run_send", "Send a message to a running run: steer the turn (Codex only) or queue a follow_up.",
    z.object({ run_id: runId, message: z.string().min(1), how: z.enum(["steer", "follow_up"]) }),
    async ({ run_id, message, how }, at) =>
      await manager.send(run_id, message, how, { deadlineAt: at }) ?? unknown(run_id),
    failedRun);

  tool("run_cancel", "Cancel a run. May answer cancelling; poll run_status for the end state.",
    z.object({ run_id: runId }),
    async ({ run_id }, at) => await manager.cancel(run_id, { deadlineAt: at }) ?? unknown(run_id),
    failedRun);

  tool("runs_list", "List recent runs, newest first.",
    z.object({ state: state.optional(), limit: z.int().positive().max(200).optional() }),
    async ({ state, limit }, at) => ({ runs: await manager.list({ state, limit, deadlineAt: at }) }),
    () => ({ runs: [] }));

  const json = (uri: URL, value: unknown) =>
    ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value) }] });
  server.registerResource("run", new ResourceTemplate("agent-mcp://runs/{id}", { list: undefined }),
    { description: "A run's metadata and verdict", mimeType: "application/json" },
    async (uri, { id }) => {
      const run = await manager.get(String(id));
      if (!run) throw new ResourceNotFoundError(uri.href);
      return json(uri, run);
    });
  // Two templates: the SDK matches a query variable only when it is present.
  for (const [name, template] of [
    ["run-events", "agent-mcp://runs/{id}/events"], ["run-events-page", "agent-mcp://runs/{id}/events{?after}"],
  ]) {
    server.registerResource(name, new ResourceTemplate(template, { list: undefined }),
      { description: "A run's event log, paged; pass `next` back as ?after=", mimeType: "application/json" },
      async (uri, { id, after }) => {
        const from = Number(after ?? 0);
        const page = Number.isSafeInteger(from) && from >= 0
          ? await manager.events(String(id), from, EVENTS_PER_PAGE) : undefined;
        if (!page) throw new ResourceNotFoundError(uri.href);
        return json(uri, page);
      });
  }

  const prompt = (content: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: content } }] });
  server.registerPrompt("handoff", {
    description: "Hand a task to another agent",
    argsSchema: z.object({ task: z.string().describe("What the other agent should do") }),
  }, ({ task }) => prompt([
    "Hand the task below to a subagent with agent-mcp.",
    "1. Call agents_list and pick a backend.",
    "2. Call run_start with kind `implement` (in a linked git worktree) or `ask`, and a self-contained prompt.",
    "3. Poll run_status until the state is final, then call run_result.",
    "4. Check the verdict and the changed files yourself before using the result. Committing stays with you.",
    "",
    `Task: ${task}`,
  ].join("\n")));
  server.registerPrompt("second-opinion", {
    description: "Get a read-only review from another agent",
    argsSchema: z.object({ target: z.string().describe("What to review: uncommitted, base:<ref>, commit:<sha> or a question") }),
  }, ({ target }) => prompt([
    "Get a second opinion through agent-mcp from a different agent than the one that did the work.",
    "1. Call run_start with kind `review` for a diff, or `ask` for a plan or a question. Set review_target only for a"
      + " plain native review. If the reviewer must follow your own instructions, leave it out and name the target in"
      + " the prompt: with review_target, Codex ignores the prompt.",
    "2. Poll run_status until the state is final, then call run_result.",
    "3. Verify each finding yourself. The review is advice only and never an approval.",
    "",
    `Review target: ${target}`,
  ].join("\n")));

  return server;
}

/** What a text-only client reads. A finished run's answer is part of it; progress and other output are not. */
function fallbackText(name: keyof typeof outputSchemas, output: Record<string, any>): string {
  if (name === "runs_list") return [`${output.runs.length} runs`, output.reason].filter(Boolean).join(", ");
  if (name === "agents_list") {
    return [
      `depth ${output.depth} of ${output.max_depth}`, output.reason,
      ...output.backends.map((backend: Record<string, unknown>) =>
        `${backend.id} available=${backend.available} delegation_allowed=${backend.delegation_allowed}`),
    ].filter(Boolean).join("; ");
  }
  const { state, reason, error, run_id } = output;
  const answer = name === "run_result" ? output.final_text : name === "run_start" ? output.result?.final_text : undefined;
  const head = [state, reason && `reason: ${reason}`, error && `error: ${error}`, run_id && `run_id: ${run_id}`]
    .filter(Boolean).join(", ");
  const hint = reason === "backend_unverified" ? "\nhint: run `agent-mcp doctor` for this backend" : "";
  return `${answer ? `${head}\n${answer}` : head}${hint}`;
}

export const backendAdapters = (config: Config) => new Map<string, Adapter>([
  ["codex", codexAdapter(config)], ["agy", agyAdapter(config)], ["claude", claudeAdapter(config)],
]);

export async function serve(options: ServeOptions = {}): Promise<void> {
  const config = loadConfig();
  const adapters = options.adapters ?? backendAdapters(config);
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const manager = new RunManager({ config, adapters, stateDir: stateDir() });
  void manager.reconcile().catch(log);
  const context: Context = {
    config, adapters, manager, version,
    deadlineMs: options.deadlineMs ?? TOOL_BUDGET_MS, progressMs: options.progressMs ?? 8_000,
  };
  serveStdio(() => createServer(context), { onerror: log });

  let stopping = false;
  // Child agents would otherwise outlive the client, unsupervised.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const deadlineAt = Date.now() + (options.shutdownMs ?? SHUTDOWN_BUDGET_MS);
    void manager.shutdown({ deadlineAt }).catch(log).finally(() => process.exit(0));
  };
  process.stdin.once("end", stop).once("close", stop);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
}
