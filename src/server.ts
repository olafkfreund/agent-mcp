// The MCP surface over the run manager. stdout carries protocol traffic only.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  acceptedContent, CLIENT_CAPABILITIES_META_KEY, inputRequired, isInputRequiredResult,
  McpServer, ResourceNotFoundError, ResourceTemplate, type ClientCapabilities, type InputRequiredResult, type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { agyAdapter } from "./backends/agy.ts";
import { claudeAdapter } from "./backends/claude.ts";
import { codexAdapter } from "./backends/codex.ts";
import type { Adapter } from "./backends/types.ts";
import { configDir, configSchema, expandHome, loadConfig, loadRawBase, stateDir, type Config } from "./config.ts";
import { isManaged, loadPreview, loosening, mergePatch, redact, savePreview, sha256 } from "./configure.ts";
import { apply, unifiedDiff, writable } from "./install.ts";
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
  config_preview: z.strictObject({
    preview_id: maybe, target: maybe, managed: z.boolean().optional(), config: z.json().optional(),
    diff: maybe, loosening: names.optional(), next: maybe, questions: names.optional(),
    overlay_overrides: names.optional(), reason: maybe,
  }),
  config_apply: z.strictObject({ reason: maybe, command: maybe, config: maybe, backup: maybe }),
};

const runId = z.string().min(1).max(128);
const waitSeconds = z.number().min(0).max(50);
// Input objects are not strict: unknown keys are dropped, so their names are never echoed back.
// No property descriptions (docs/tools.md has them): agy 1.5.20 drops a tool whose declaration
// (description + input schema) passes its size budget (#17).
const startInput = z.object({
  ...runRequestSchema.shape,
  // A refine, not a regex: agy compiles a published pattern as Go RE2, which rejects \0 (#10).
  review_target: z.string().refine((v) => /^(uncommitted|(base|commit):[^\s\0]+)$/.test(v)).optional(),
  cwd: z.string().min(1),
  // Gemini (agy) rejects an object with no properties and then hides the whole tool.
  // Extra keys are kept, but not published: agy rejects `additionalProperties: {}` (#12).
  output_schema: z.looseObject({ type: z.string().optional() }).meta({ additionalProperties: undefined }).optional(),
  wait_s: waitSeconds.default(20),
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
  config_preview: local(true),
  config_apply: { ...local(false), destructiveHint: true },
};

const configForm = z.object({
  claude_enabled: z.boolean().optional(),
  codex_enabled: z.boolean().optional(),
  agy_enabled: z.boolean().optional(),
  claude_worker_permission: z.enum(["acceptEdits", "bypassPermissions"]).optional(),
  codex_worker_sandbox: z.enum(["workspace-write", "danger-full-access"]).optional(),
  extra_protected_paths: text.optional(),
  extra_protected_branches: text.optional(),
  max_depth: z.int().nonnegative().optional(),
});
const configQuestions = [
  "Which backends should be enabled? (claude_enabled, codex_enabled, agy_enabled)",
  "Claude worker permission? (claude_worker_permission: acceptEdits or bypassPermissions)",
  "Codex worker sandbox? (codex_worker_sandbox: workspace-write or danger-full-access)",
  "Extra protected paths and branches, comma-separated? (extra_protected_paths, extra_protected_branches)",
  "Maximum delegation depth? (max_depth, a nonnegative integer)",
];
const confirmation = z.object({ confirm: z.boolean() });
const settingsJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function formPatch(answers: z.output<typeof configForm>, config: Config): unknown {
  const backends = Object.fromEntries((["claude", "codex", "agy"] as const).flatMap((backend) => {
    const enabled = answers[`${backend}_enabled`];
    return enabled === undefined ? [] : [[backend, { enabled }]];
  }));
  const worker = {
    ...answers.claude_worker_permission && { claude: { permission_mode: answers.claude_worker_permission } },
    ...answers.codex_worker_sandbox && { codex: { sandbox: answers.codex_worker_sandbox } },
  };
  const add = (existing: string[], extra: string) =>
    [...new Set([...existing, ...extra.split(",").map((item) => item.trim()).filter(Boolean)])];
  const policy = {
    ...answers.extra_protected_paths?.trim() && {
      protected_paths: add(config.policy.protected_paths, answers.extra_protected_paths),
    },
    ...answers.extra_protected_branches?.trim() && {
      protected_branches: add(config.policy.protected_branches, answers.extra_protected_branches),
    },
    ...answers.max_depth !== undefined && { max_depth: answers.max_depth },
  };
  return {
    ...Object.keys(backends).length && { backends },
    ...Object.keys(worker).length && { roles: { worker } },
    ...Object.keys(policy).length && { policy },
  };
}

// Like loadConfig, overlay objects merge and arrays and scalars replace.
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
function mergeOverlay(base: unknown, overlay: unknown, overrides?: string[], path = ""): unknown {
  if (!object(overlay) || (Object.keys(overlay).length === 0 && !object(base))) {
    if (!isDeepStrictEqual(base, overlay)) overrides?.push(path);
    return overlay;
  }
  const previous = object(base) ? base : {};
  return {
    ...previous,
    ...Object.fromEntries(Object.entries(overlay).map(([key, value]) => [
      key, mergeOverlay(Object.hasOwn(previous, key) ? previous[key] : undefined, value, overrides, path ? `${path}.${key}` : key),
    ])),
  };
}

function readOverlay(): Record<string, unknown> {
  const path = process.env.AGENT_MCP_CONFIG;
  if (!path) return {};
  const overlay: unknown = JSON.parse(readFileSync(expandHome(path), "utf8"));
  if (!object(overlay)) throw new Error("invalid overlay");
  return overlay;
}

function configChange(base: ReturnType<typeof loadRawBase>, patch: unknown, overlay: Record<string, unknown>, target: string) {
  const raw = mergePatch(base.raw, patch);
  const before = configSchema.safeParse(mergeOverlay(base.raw, overlay));
  const overlay_overrides: string[] = [];
  const after = configSchema.safeParse(mergeOverlay(raw, overlay, overlay_overrides));
  // loadConfig validates the base on its own before loading an overlay.
  if (!configSchema.safeParse(raw).success || !before.success || !after.success) return undefined;
  return {
    raw, before: before.data, after: after.data, overlay_overrides,
    diff: unifiedDiff(target, settingsJson(redact(base.raw)), settingsJson(redact(raw))),
    loosening: [...new Set([...loosening(base.raw, raw), ...loosening(before.data, after.data)])],
  };
}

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
  type PendingConfirmation = { previewId: string; digest: string; at: number };
  const confirmations = new Map<string, PendingConfirmation>();
  const server = new McpServer({ name: "agent-mcp", version }, {
    inputRequired: { roundTimeoutMs: Math.max(1, deadlineMs) },
    requestState: { verify: (token) => {
      // A one-use nonce maps to the exact preview and overlay shown to the owner.
      const pending = confirmations.get(token);
      confirmations.delete(token);
      return pending ?? null;
    } },
  });
  // Let the legacy shim re-enter the tool when the elicitation request fails or times out.
  server.server.request = new Proxy(server.server.request, {
    apply: async (request, receiver, args) => {
      if (args[0]?.method !== "elicitation/create" || args[0].params?.mode !== "form") {
        return Reflect.apply(request, receiver, args);
      }
      try {
        return await Reflect.apply(request, receiver, args);
      } catch {
        return { action: "cancel" };
      }
    },
  });
  const supportsForm = (ctx: ServerContext) => {
    const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
    return (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities())?.elicitation?.form;
  };
  let configWrite = Promise.resolve();

  /** Registers a tool whose every answer, failures included, matches its output schema. */
  function tool<Name extends keyof typeof outputSchemas, Input extends z.ZodObject>(
    name: Name,
    description: string,
    inputSchema: Input,
    handle: (input: z.output<Input>, at: number, ctx: ServerContext) =>
      Promise<z.input<(typeof outputSchemas)[Name]> | InputRequiredResult>,
    failure: (input: z.output<Input>, reason: string) => z.input<(typeof outputSchemas)[Name]>,
  ) {
    const outputSchema: z.ZodObject = outputSchemas[name];
    const config = { description, inputSchema: inputSchema as z.ZodObject, outputSchema, annotations: annotations[name] };
    server.registerTool(name, config, async (input, ctx: ServerContext) => {
      const at = Date.now() + deadlineMs;
      const done = progress(ctx, name);
      let output: z.input<(typeof outputSchemas)[Name]> | InputRequiredResult;
      try {
        output = await handle(input as z.output<Input>, at, ctx);
      } catch (error) {
        const reason = error instanceof PolicyError ? error.reason : "internal_error";
        if (reason === "internal_error") {
          log(name === "config_preview" || name === "config_apply" ? `${name} failed` : error);
        }
        output = failure(input as z.output<Input>, reason);
      } finally {
        done();
      }
      if (isInputRequiredResult(output)) return output;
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

  tool("run_send", "Steer a Codex turn or queue a follow-up on a running agent.",
    z.object({ run_id: runId, message: z.string().min(1), how: z.enum(["steer", "follow_up"]) }),
    async ({ run_id, message, how }, at) =>
      await manager.send(run_id, message, how, { deadlineAt: at }) ?? unknown(run_id),
    failedRun);

  tool("run_cancel", "Cancel a run. May answer cancelling; poll run_status for the end state.",
    z.object({ run_id: runId }),
    async ({ run_id }, at) => await manager.cancel(run_id, { deadlineAt: at }) ?? unknown(run_id),
    failedRun);

  tool("runs_list", "List recent runs, newest first.",
    z.object({ state: state.optional(), limit: z.int().min(1).max(200).optional() }),
    async ({ state, limit }, at) => ({ runs: await manager.list({ state, limit, deadlineAt: at }) }),
    () => ({ runs: [] }));

  tool("config_preview", "Preview a JSON merge patch or ask for guided configuration.",
    z.object({ patch: text.optional() }),
    async ({ patch }, _at, ctx) => {
      const target = join(configDir(), "config.json");
      let value: unknown;
      if (patch !== undefined) {
        try {
          value = JSON.parse(patch);
        } catch {
          return { reason: "invalid_patch" };
        }
      } else if (!supportsForm(ctx)) {
        return { target, questions: configQuestions, next: "Ask these questions in chat, then preview a JSON merge patch." };
      } else if (!ctx.mcpReq.inputResponses && !ctx.mcpReq.droppedInputResponseKeys?.length) {
        return inputRequired({ inputRequests: { settings: inputRequired.elicit({
          message: "Choose agent-mcp settings. Leave fields blank to keep the current settings. "
            + "Set worker permissions or sandbox only for a worker with that backend configured.",
          requestedSchema: configForm,
        }) } });
      } else {
        const answers = acceptedContent(ctx.mcpReq.inputResponses, "settings", configForm);
        if (!answers) return { reason: "declined" };
        value = formPatch(answers, configSchema.parse(loadRawBase().raw));
      }
      const base = loadRawBase();
      const change = configChange(base, value, readOverlay(), target);
      if (!change) return { reason: "invalid_patch" };
      const { before, after, diff, loosening, overlay_overrides } = change;
      const managed = await isManaged(target, before);
      const preview_id = await savePreview({ patch: value, sha256_of_base_bytes: sha256(base.bytes), loosening });
      return {
        preview_id, target, managed, config: redact(after) as z.infer<ReturnType<typeof z.json>>, diff, loosening,
        next: managed ? "Call config_apply to get settings for the configuration manager."
          : "Call config_apply with this preview_id to continue.",
        overlay_overrides: overlay_overrides.length ? overlay_overrides : undefined,
      };
    },
    (_input, reason) => ({ reason }));

  tool("config_apply", "Apply a saved configuration preview with owner confirmation.",
    z.object({ preview_id: text }),
    async ({ preview_id }, at, ctx) => {
      if (Number(process.env.AGENT_MCP_DEPTH ?? "0") > 0) return { reason: "delegated" };
      const preview = await loadPreview(preview_id);
      if (!preview) return { reason: "preview_expired" };
      const target = join(configDir(), "config.json");
      const base = loadRawBase();
      if (sha256(base.bytes) !== preview.sha256_of_base_bytes) return { reason: "target_changed" };
      const overlay = readOverlay();
      const change = configChange(base, preview.patch, overlay, target);
      if (!change) return { reason: "invalid_patch" };
      const managed = { reason: "managed", config: settingsJson(redact(change.raw)) };
      if (await isManaged(target, change.before)) return managed;

      const command = `agent-mcp config apply ${preview_id}`;
      const owner = { reason: "owner_action", command };
      const loosening = [...new Set([...preview.loosening, ...change.loosening])];
      const digest = sha256(Buffer.from(JSON.stringify([preview, overlay])));
      const expected = ctx.mcpReq.requestState<PendingConfirmation | null>();
      if (expected !== undefined || ctx.mcpReq.inputResponses || ctx.mcpReq.droppedInputResponseKeys?.length) {
        if (!expected || expected.previewId !== preview_id || expected.digest !== digest || Date.now() >= expected.at
          || acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmation)?.confirm !== true) return owner;
        at = expected.at;
      } else if (supportsForm(ctx)) {
        const requestState = randomUUID();
        confirmations.set(requestState, { previewId: preview_id, digest, at });
        setTimeout(() => confirmations.delete(requestState), Math.max(0, at - Date.now())).unref();
        return inputRequired({ requestState, inputRequests: { confirm: inputRequired.elicit({
          message: [
            ...loosening.map((key) => `Loosening: ${key}`),
            change.diff || "No visible changes in the redacted diff.",
            `Apply preview ${preview_id}?`,
            `To confirm in your terminal, run ${command}`,
          ].join("\n"),
          requestedSchema: confirmation,
        }) } });
      } else if (loosening.length) {
        return owner;
      }

      const write = configWrite.then(async () => {
        if (await isManaged(target, change.before)) return managed;
        const policy = {
          ...change.before.policy, protected_paths: change.before.policy.protected_paths.map((path) => expandHome(path)),
        };
        const destination = await writable(target, { ...change.before, policy }, process.env).catch(() => undefined);
        if (!destination) return managed;
        if (ctx.mcpReq.signal.aborted || Date.now() >= at) return owner;
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        if (ctx.mcpReq.signal.aborted || Date.now() >= at) return owner;
        if (!isDeepStrictEqual(readOverlay(), overlay) || sha256(loadRawBase().bytes) !== preview.sha256_of_base_bytes) {
          return { reason: "target_changed" };
        }
        const backup = await apply({
          path: target, before: base.bytes.toString("utf8"), after: settingsJson(change.raw), snippet: "",
        }, destination, new Date());
        return { backup };
      });
      configWrite = write.then(() => {}, () => {});
      return write;
    },
    (_input, reason) => ({ reason }));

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
  server.registerPrompt("configure", { description: "Guide the owner through agent-mcp configuration" }, () => prompt([
    "Call config_preview without a patch to start guided setup.",
    "If it returns questions, ask them in chat one topic at a time, then call config_preview with a JSON merge patch string.",
    "Show the diff and any loosening changes to the owner before calling config_apply with the preview_id.",
    "If it returns owner_action, relay the command for the owner to run in their terminal.",
    "If it returns managed, give the settings JSON to the owner for their configuration manager.",
  ].join("\n")));

  return server;
}

/** What a text-only client reads. A finished run's answer is part of it; progress and other output are not. */
function fallbackText(name: keyof typeof outputSchemas, output: Record<string, any>): string {
  if (name === "config_preview") {
    return [
      output.reason, output.target && `Target: ${output.target}`, output.managed && "Managed configuration",
      output.preview_id && `Preview: ${output.preview_id}`, ...(output.questions ?? []),
      ...((output.loosening ?? []) as string[]).map((key) => `Loosening: ${key}`), output.diff,
      output.overlay_overrides?.length && `Overlay overrides: ${output.overlay_overrides.join(", ")}`, output.next,
    ].filter(Boolean).join("\n");
  }
  if (name === "config_apply") {
    return [output.reason ?? "Configuration written", output.command, output.config,
      output.backup && `Backup: ${output.backup}`].filter(Boolean).join("\n");
  }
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
