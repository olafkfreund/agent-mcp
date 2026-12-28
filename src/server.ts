// The MCP surface over the run manager. stdout carries protocol traffic only.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  acceptedContent, type CallToolResult, CLIENT_CAPABILITIES_META_KEY, inputRequired, isInputRequiredResult,
  McpServer, ResourceNotFoundError, ResourceTemplate, type ClientCapabilities, type InputRequiredResult, type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { backendAdapters } from "./backends/all.ts";
import type { Adapter } from "./backends/types.ts";
import { configDir, configFiles, loadConfig, stateDir, type Config } from "./config.ts";
import { baseConfig, isManaged, looseningLines, prepareConfigApply, previewConfig, printable, writeConfigPreview } from "./configure.ts";
import { PolicyError, WORKSPACE_COMMANDS_HINT } from "./policy.ts";
import { ACP_PROBE_KEY, gateState, guardFor, probeFor, readProbes, type BackendProbe, type Probes } from "./probes.ts";
import type { Fields } from "./notify.ts";
import { dropUnknownKeys } from "./reply-fit.ts";
import { RunManager, batchRequestSchema, newTail, resultWire as wire, runRequestSchema } from "./runs.ts";
import { within } from "./deadline.ts";
import { KINDS, MAX_DENIALS, REASONS, WHERES } from "./denials.ts";
import { progressFiles, serviceTier, validReviewTarget, validSessionId, waitSeconds } from "./run-schemas.ts";
import { staleness } from "./staleness.ts";
import { FINAL_STATES, RUN_STATES, UNFINISHED } from "./states.ts";

const EVENTS_PER_PAGE = 100;
// A3 allows 50 s from receipt. The callback starts after the SDK has queued and validated the
// request, so 5 s are held back for that and for the reply.
const TOOL_BUDGET_MS = 45_000;
// SDK clients kill the server about 4 s after closing stdin; children must be dead before then.
const SHUTDOWN_BUDGET_MS = 1_500;
const safeName = /^[\w.:@/-]+$/;

const state = z.enum(RUN_STATES);
const text = z.string();
const maybe = text.optional();
const count = z.number().optional();
// Route memory labels (#118).
const routeFloor = z.strictObject({ rung: text, reasons: z.array(text) }).optional();
const routeLabels = {
  floor: routeFloor,
  work_class: maybe, domain: maybe, root: maybe, rung: maybe, picked: maybe,
  label: z.strictObject({ outcome: z.enum(["pass", "model-fail", "brief-fail", "env-fail"]), cause: maybe, at: z.number() }).optional(),
};
const verdict = z.strictObject({ status: state, reason: maybe, workspace_unverified: z.boolean() });
const refused = z.literal(true).optional();
/** A repository's .agent-mcp.json was found (#38). */
const projectPolicy = z.enum(["applied", "invalid"]).optional();
const PROJECT_HINT = "\nhint: project policy invalid: run `agent-mcp project check` in this repository";
/** The hints that depend on the reason alone. */
const reasonHint = (reason: unknown): string => reason === "project_policy_invalid" ? PROJECT_HINT
  : reason === "workspace_commands" ? `\nhint: ${WORKSPACE_COMMANDS_HINT}` : "";
const gate = z.strictObject({ installed_version: maybe, tested_version: maybe, state: z.enum(["unverified", "failed"]) }).optional();
/** The review chained to an implement run (#35). */
const review = z.strictObject({
  run_id: maybe, backend: maybe, state: z.union([state, z.literal("skipped")]), reason: maybe,
  final_text: maybe, truncated: z.literal(true).optional(), final: maybe, error: maybe, hint: maybe,
}).optional();
const runResult = {
  final_text: maybe,
  structured_output: z.unknown().optional(),
  verdict: verdict.optional(),
  error: maybe,
  hint: maybe,
  usage: z.strictObject({ input_tokens: count, output_tokens: count, total_tokens: count, cached_input_tokens: count })
    .optional(),
  session_id: maybe,
  model_used: maybe,
  tier: maybe,
  escalated_from: maybe,
  ...routeLabels,
  prompt_ignored: z.literal(true).optional(),
  truncated: z.literal(true).optional(),
  final: maybe,
  diff: maybe,
  diff_size: z.strictObject({
    added: z.int().nonnegative(), deleted: z.int().nonnegative(), bytes: z.int().nonnegative(), cut: z.literal(true).optional(),
  }).optional(),
  worktree: z.strictObject({ path: text, branch: text }).optional(),
  review,
  changed_files: z.array(z.strictObject({ status: text, path: text, from: maybe })).optional(),
  tool_calls: z.int().nonnegative().optional(),
  // Fixed values and checked tokens only, never input text (#123).
  denials: z.array(z.strictObject({
    name: text, kind: z.enum(KINDS), where: z.enum(WHERES).optional(), program: maybe, path: maybe,
    reason: z.enum(REASONS).optional(),
  })).max(MAX_DENIALS).optional(),
  log: maybe,
  project_policy: projectPolicy,
  skills: z.array(z.strictObject({ name: text, path: text, bytes: z.int().nonnegative(), sha256: text })).optional(),
};
const names = z.array(text);
const configError = z.literal("invalid_config").optional();
const capability = z.boolean();

/**
 * On every tool's reply: `ignored_input` when a call carried input keys the tool does not declare, never their
 * names (#32); `finished`, the runs this server finished since its last reply, fixed fields only (#40).
 */
const ignoredInput = {
  ignored_input: z.literal(true).optional(),
  finished: z.array(z.strictObject({ run_id: text, backend: text, kind: text, state: text })).optional(),
};

const fullResult = { run_id: text, state, reason: maybe, refused, gate, ...runResult };
const batchOutput = z.strictObject({
  ...ignoredInput, batch_id: maybe, state: z.enum(["running", "done", "failed"]), reason: maybe, config_error: configError,
  members: z.array(z.strictObject({
    backend: text, run_id: maybe, state: z.union([state, z.literal("pending")]), reason: maybe,
    project_policy: projectPolicy, workspace_file: maybe, result: z.strictObject(fullResult).optional(),
  })).optional(),
}).meta({ oneOf: [
  { properties: { state: { enum: ["running", "done"] } }, required: ["batch_id", "members"] },
  { properties: { state: { const: "failed" } }, required: ["reason"] },
] });

/**
 * run_start's three reply shapes (#65), each with the keys it may carry: a real start or ordinary failure, and a dry
 * run admitted or refused. A field added to run_start's output must be placed in a list here.
 */
const SHARED_KEYS = ["stale_server", "ignored_input", "finished", "config_error"];
const ORDINARY_KEYS = [...SHARED_KEYS, "run_id", "state", "reason", "result", "refused", "gate", "worktree", "review", "project_policy",
  "waiting_on", "floor", "field", "workspace_file"];
/** Why a queued run waits (#66). */
const waitingOn = z.enum(["global", "backend", "role", "project"]).optional();
const ADMITTED_KEYS = [...SHARED_KEYS, "dry_run", "admitted", "backend", "kind", "role", "model", "effort", "service_tier", "timeout_s", "caps",
  "would_queue", "project_policy", "worktree", "review_by", "child_mcp", "child_mcp_tools", "rung", "floor", "reasons"];
const REFUSED_KEYS = [...SHARED_KEYS, "dry_run", "admitted", "reason", "gate", "project_policy", "floor", "reasons", "workspace_file"];

const probeStatus = z.enum(["ok", "failed", "missing", "not_needed"]);
const recordedStatus = (passed: boolean | undefined): "ok" | "failed" | "missing" =>
  passed === true ? "ok" : passed === false ? "failed" : "missing";

export const outputSchemas = {
  agents_list: z.strictObject({ ...ignoredInput,
    backends: z.array(z.strictObject({
      id: text, available: z.boolean(), version: maybe, problems: names,
      models: names, efforts: names, modes: names, agents: names,
      model_tiers: z.record(z.string(), names),
      model_efforts: z.record(z.string(), z.strictObject({ supported: names, default: z.string().optional() })),
      quota: z.array(z.strictObject({
        name: text, used_percent: z.number(), resets_at: z.number().optional(), models: names.optional(),
      })).optional(),
      delegation_allowed: z.boolean(), mcp_allowlist: z.enum(["enforced", "unenforced"]),
      doctor: z.enum(["verified", "unverified", "failed"]),
      probes: z.strictObject({ model: probeStatus, guard: probeStatus, acp: probeStatus.optional() }),
      capabilities: z.strictObject({
        steer: capability, follow_up: capability, resume: capability, fork: capability, images: capability, compact: capability, native_review: capability,
        output_schema: capability, interrupt: capability, mcp_allowlist: z.enum(["enforced", "unenforced"]),
        credential_paths: z.enum(["enforced", "partial", "unenforced"]),
      }),
    })),
    depth: z.number(),
    max_depth: z.number(),
    reason: maybe,
    server: z.strictObject({
      version: text, stale: z.boolean(), config_error: configError, notice: maybe,
      waiting_on: z.strictObject({
        calls: z.int().nonnegative(), held: z.int().nonnegative(), runs: z.int().nonnegative(), preparing: z.int().nonnegative(),
      }),
    }),
  }),
  run_start: z.strictObject({ ...ignoredInput,
    run_id: maybe, state: state.optional(), reason: maybe, result: z.strictObject(runResult).optional(), stale_server: z.literal(true).optional(),
    field: maybe, workspace_file: maybe, config_error: configError,
    refused, gate, worktree: z.union([runResult.worktree.unwrap(), z.literal("new")]).optional(), review, project_policy: projectPolicy,
    waiting_on: waitingOn,
    // A dry run (#65).
    dry_run: z.literal(true).optional(), admitted: z.boolean().optional(), backend: maybe, kind: maybe, role: maybe, model: maybe,
    effort: maybe, service_tier: serviceTier.optional(), timeout_s: count, caps: z.record(z.string(), z.unknown()).optional(), would_queue: z.boolean().optional(),
    review_by: maybe,
    // Routing (#118): the rung, the floor and why the pick chose it; a refusal names the floor it missed.
    rung: maybe, floor: routeFloor, reasons: z.array(text).optional(),
    // The child's MCP servers and tool rules after delegation filtering (#114).
    child_mcp: z.union([z.array(z.string()), z.literal("inherit")]).optional(),
    child_mcp_tools: z.record(z.string(), z.union([
      z.strictObject({ allow: z.array(z.string()) }), z.strictObject({ block: z.array(z.string()) }),
    ])).optional(),
  }).meta({ oneOf: [
    { required: ["state"], properties: { worktree: { type: "object" } }, propertyNames: { enum: ORDINARY_KEYS } },
    {
      properties: { dry_run: { const: true }, admitted: { const: true }, worktree: { const: "new" } },
      required: ["dry_run", "admitted", "backend", "kind", "role", "model", "timeout_s", "caps", "would_queue"],
      propertyNames: { enum: ADMITTED_KEYS },
    },
    {
      properties: { dry_run: { const: true }, admitted: { const: false } },
      required: ["dry_run", "admitted", "reason"], propertyNames: { enum: REFUSED_KEYS },
    },
  ] }),
  run_status: z.strictObject({ ...ignoredInput,
    run_id: text, state, reason: maybe, after_event: count, service_tier: serviceTier.optional(),
    events: z.array(z.strictObject({ t: z.number(), type: text, name: maybe, n: count })).optional(), elapsed_s: count,
    review: z.strictObject({ run_id: text }).optional(), project_policy: projectPolicy, waiting_on: waitingOn,
    // What a running run is doing, from its events log (#66).
    progress: z.strictObject({
      tool_calls: z.int().nonnegative(), last_event_at: count, last_event: maybe, last_tool: maybe,
      files_changed: progressFiles.optional(),
    }).optional(),
    result: z.strictObject({ reason: maybe, refused, gate, ...runResult }).optional(),
  }),
  run_result: z.strictObject({ ...ignoredInput, ...fullResult }),
  run_batch: batchOutput,
  batch_status: batchOutput,
  batch_cancel: batchOutput,
  run_send: z.strictObject({ ...ignoredInput, run_id: text, state, reason: maybe, error: maybe }),
  run_cancel: z.strictObject({ ...ignoredInput, run_id: text, state, reason: maybe }),
  runs_list: z.strictObject({ ...ignoredInput,
    runs: z.array(z.strictObject({
      run_id: text, state, reason: maybe, model: text, effort: maybe, refused,
      tier: maybe, escalated_from: maybe, review_of: maybe, review_run: maybe, project_policy: projectPolicy, waiting_on: waitingOn,
      ...routeLabels,
      request: z.strictObject({ backend: text, kind: text, cwd: text, role: maybe, timeout_s: z.number(), review_by: maybe }),
      created_at: z.number(), started_at: count, finished_at: count, retried: z.boolean().optional(),
    })),
    reason: maybe,
  }),
  config_preview: z.strictObject({ ...ignoredInput,
    preview_id: maybe, target: maybe, managed: z.boolean().optional(), config: z.json().optional(),
    diff: maybe, loosening: names.optional(), next: maybe, questions: names.optional(),
    overlay_overrides: names.optional(), reason: maybe,
  }),
  config_apply: z.strictObject({ ...ignoredInput, reason: maybe, command: maybe, config: maybe, backup: maybe }),
};

const runId = z.string().min(1).max(128);
// Input objects are not strict: unknown keys are dropped (and flagged as ignored_input), so their names are never echoed back.
// No property descriptions (docs/tools.md has them): agy 1.5.20 drops a tool whose declaration
// (description + input schema) passes its size budget (#17).
const startInput = z.object({
  ...runRequestSchema.shape,
  // A refine, not a regex: agy compiles a published pattern as Go RE2, which rejects \0 (#10).
  review_target: z.string().refine((v) => validReviewTarget.test(v)).optional(),
  cwd: z.string(),
  service_tier: z.string().optional(),
  // Checked by runRequestSchema; published bare to stay inside agy's size budget (#17, #35).
  resume_session: z.string().refine((v) => validSessionId.test(v)).optional(),
  fork: z.boolean().optional(),
  compact: z.boolean().optional(),
  images: z.array(z.string()).optional(),
  read_dirs: z.array(z.string()).optional(),
  review_by: z.string().optional(),
  skills: z.array(z.string()).optional(),
  // Gemini (agy) rejects an object with no properties and then hides the whole tool.
  // Extra keys are kept, but not published: agy rejects `additionalProperties: {}` (#12).
  output_schema: z.looseObject({ type: z.string().optional() }).meta({ additionalProperties: undefined }).optional(),
  // Limits and role names still hold; only the published copy leaves them out, for the same budget (#207).
  role: runRequestSchema.shape.role.meta({ enum: undefined }),
  timeout_s: runRequestSchema.shape.timeout_s.meta({ minimum: undefined, maximum: undefined }),
  wait_s: waitSeconds.optional().meta({ minimum: undefined, maximum: undefined }),
});

const local = (readOnly: boolean) => ({
  readOnlyHint: readOnly, destructiveHint: false, idempotentHint: readOnly, openWorldHint: false,
});
const annotations = {
  // Asks the vendors' CLIs for their catalogues.
  agents_list: { ...local(true), openWorldHint: true },
  run_start: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run_batch: { ...local(false), openWorldHint: true },
  batch_status: local(true),
  batch_cancel: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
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
  /** The launcher whose real path is watched for an upgrade; default `agent-mcp`. */
  launcherName?: string;
  /** How long a launcher check stays valid, in milliseconds. */
  staleTtlMs?: number;
  configTtlMs?: number;
  /** How often a running server prunes old runs (#33); a nested server never does. */
  pruneIntervalMs?: number;
  /** The polls that wait for a finished run; a test watches them. */
  waiters?: ReturnType<typeof finishWaiters>;
}

type ConfigSnapshot = { config: Config; adapters: ReadonlyMap<string, Adapter>; error?: "invalid_config" };
type ConfigSource = { current(): ConfigSnapshot; refresh(force?: boolean): void };
type Context = {
  source: ConfigSource;
  manager: RunManager;
  version: string;
  deadlineMs: number;
  progressMs: number;
  /** True once, and from then on, the launcher no longer resolves to the file it did at startup. */
  stale: () => boolean;
  /** True once the server has begun to exit: every tool answers server_exiting. */
  stopping: () => boolean;
  /** What the server is busy with, which a reconnect would interrupt (#63, #80). */
  waitingOn: () => { calls: number; held: number; runs: number; preparing: number };
  /**
   * Runs finished since the last final reply, oldest first; taking them empties the queue. `reported` marks a run
   * a reply already showed as final, so a notice that arrives after it is not shown again (#40). `next` resolves
   * when the next notice is queued.
   */
  notices: { take(): Fields[]; reported(run_id: string): void; waiting(): boolean; next(): { arrived: Promise<undefined>; cancel(): void } };
  /** Counts a tool call from entry until a final reply; `key` parks an input-required reply until released (#28). */
  calls: { enter(id: unknown): void; leave(id: unknown, key?: unknown): void; release(key: unknown): void };
};

async function describeBackend(manager: RunManager, id: string, adapter: Adapter, enabled: boolean, at: number) {
  const none = {
    models: [] as string[], efforts: [] as string[], modes: [] as string[], agents: [] as string[],
    model_tiers: {} as Record<string, string[]>,
    model_efforts: {} as Record<string, { supported: string[]; default?: string }>,
  };
  const base = { id, capabilities: adapter.capabilities() };
  if (!enabled) return { ...base, available: false, version: undefined, problems: ["disabled in config"], ...none };
  // Fixed problem text: a rejection can carry the child's stderr.
  const late = { available: false, version: undefined, problems: ["version check failed or timed out"] };
  const [probe, info] = await Promise.all([
    within(Promise.resolve().then(() => adapter.probe()).catch(() => late), at, () => late),
    within(Promise.resolve().then(() => manager.info(adapter)).catch(() => undefined), at, () => undefined),
  ]);
  const { models, efforts, modes, agents, model_efforts: rawModelEfforts, model_tiers: rawModelTiers } = info ?? none;
  // Listings come from CLI output, so anything that is not shaped like a name is dropped.
  const safe = (list: string[]) => list.filter((item) => safeName.test(item));
  const model_efforts: Record<string, { supported: string[]; default?: string }> = Object.create(null);
  for (const [model, entry] of Object.entries(rawModelEfforts ?? {})) {
    if (!safeName.test(model)) continue;
    model_efforts[model] = {
      supported: safe(entry.supported),
      ...(entry.default && safeName.test(entry.default) ? { default: entry.default } : {}),
    };
  }
  const model_tiers: Record<string, string[]> = Object.create(null);
  for (const [model, tiers] of Object.entries(rawModelTiers ?? {})) {
    if (safeName.test(model)) model_tiers[model] = safe(tiers);
  }
  return {
    ...base, available: probe.available, version: probe.version,
    problems: [...probe.problems, ...(info ? [] : ["model and agent discovery failed or timed out"])],
    models: safe(models), efforts: safe(efforts), modes: safe(modes), agents: safe(agents),
    model_efforts, model_tiers,
  };
}

function createServer({ source, manager, version, deadlineMs, progressMs, stale, stopping, calls, notices, waitingOn }: Context): McpServer {
  type PendingConfirmation = { previewId: string; digest: string; at: number };
  const confirmations = new Map<string, PendingConfirmation>();
  const server = new McpServer({ name: "agent-mcp", version }, {
    instructions: "agent-mcp runs other coding agents (Codex, Claude, agy) for you. Call agents_list first to see which are "
      + "available. Start work with run_start: kind (implement, review or ask), role and an absolute cwd. Then run_status with "
      + "until: \"terminal\" until the run is final, and read its answer with run_result. The answer is advice: check the verdict "
      + "and the changed files yourself. Use run_batch for several opinions at once, and runs_list to find a run whose id you lost. "
      + "Fix the cause of a refusal; do not repeat the same call.",
    inputRequired: { roundTimeoutMs: Math.max(1, deadlineMs) },
    requestState: { verify: (token) => {
      // A one-use nonce maps to the exact preview and overlay shown to the owner.
      const pending = confirmations.get(token);
      confirmations.delete(token);
      calls.release(token);
      return pending ?? null;
    } },
  });
  // Let the legacy shim re-enter the tool when the elicitation request fails or times out.
  // oxlint-disable-next-line typescript/unbound-method -- the Proxy's apply trap calls the SDK request with its receiver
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
    const elicitation = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities())?.elicitation;
    // A bare `elicitation: {}` means form support.
    return Boolean(elicitation && (elicitation.form || !elicitation.url));
  };
  let configWrite = Promise.resolve();
  /** The tools whose dropped reply fields have been logged (once each per server process). */
  const fitted = new Set<string>();

  /** Registers a tool whose every answer, failures included, matches its output schema. */
  function tool<Name extends keyof typeof outputSchemas, Input extends z.ZodObject>(
    name: Name,
    description: string,
    inputSchema: Input,
    handle: (input: z.output<Input>, at: number, ctx: ServerContext, snapshot: ConfigSnapshot) =>
      Promise<z.input<(typeof outputSchemas)[Name]> | InputRequiredResult>,
    failure: (input: z.output<Input>, reason: string, snapshot: ConfigSnapshot) => z.input<(typeof outputSchemas)[Name]>,
  ) {
    const outputSchema: z.ZodObject = outputSchemas[name];
    // Accept unknown keys so they can be reported, without publishing additionalProperties (#12, #32).
    // No $schema either: clients don't read it, and it costs agy's per-tool byte budget (#17, #118).
    const accepting = inputSchema.loose().meta({ additionalProperties: undefined, $schema: undefined });
    const config = { description, inputSchema: accepting as z.ZodObject, outputSchema, annotations: annotations[name] };
    const known = Object.keys(inputSchema.shape);
    server.registerTool(name, config, async (raw: Record<string, unknown>, ctx: ServerContext) => {
      calls.enter(ctx.mcpReq.id);
      let key: unknown;
      try {
        const reply = await answer(raw, ctx);
        // A modern client re-enters with a new id, so only the requestState it sends back names the parked call.
        if (isInputRequiredResult(reply)) {
          const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
          key = envelope?.[CLIENT_CAPABILITIES_META_KEY] ? reply.requestState : ctx.mcpReq.id;
        }
        return reply;
      } finally {
        calls.leave(ctx.mcpReq.id, key);
      }
    });

    async function answer(raw: Record<string, unknown>, ctx: ServerContext): Promise<CallToolResult | InputRequiredResult> {
      const ignored = Object.keys(raw).some((key) => !known.includes(key));
      const batchTarget = name === "run_batch" && Object.hasOwn(raw, "review_target");
      // Handlers only ever see the declared keys; the names of the others are never echoed.
      const input = Object.fromEntries(known.filter((key) => Object.hasOwn(raw, key)).map((key) => [key, raw[key]]));
      const at = Date.now() + deadlineMs;
      const done = progress(ctx, name);
      let output: z.input<(typeof outputSchemas)[Name]> | InputRequiredResult;
      // A call that starts or continues a run never uses a policy the owner has already replaced.
      if (name === "run_start" || name === "run_batch" || name === "run_send") source.refresh(true);
      else if (name === "agents_list" || name === "config_preview" || name === "config_apply") source.refresh();
      const snapshot = source.current();
      // The tool itself failed, so the reply describes the call, not the run.
      let toolFailed = stopping();
      try {
        output = toolFailed ? failure(input as z.output<Input>, "server_exiting", snapshot)
          : batchTarget ? failure(input as z.output<Input>, "review_target_unsupported", snapshot)
          : await handle(input as z.output<Input>, at, ctx, snapshot);
      } catch (error) {
        toolFailed = true;
        const reason = error instanceof PolicyError ? error.reason : "internal_error";
        if (reason === "internal_error") {
          log(name === "config_preview" || name === "config_apply" ? `${name} failed` : error);
        }
        output = failure(input as z.output<Input>, reason, snapshot);
      } finally {
        done();
      }
      if (isInputRequiredResult(output)) return output;
      // Drops undefined fields, so the wire form is what the schema describes.
      const structuredContent = JSON.parse(JSON.stringify(output)) as Record<string, unknown>;
      // No key names in the log: they are stored data.
      if (dropUnknownKeys(outputSchema, structuredContent) && !fitted.has(name)) {
        fitted.add(name);
        log(`${name}: dropped reply fields this version does not declare`);
      }
      if (ignored) structuredContent.ignored_input = true;
      const isBatch = name === "run_batch" || name === "batch_status" || name === "batch_cancel";
      // A dry run_start (#65) has neither `refused` nor `state`: its answer, admitted or refused, is not an error.
      const isError = isBatch ? structuredContent.state === "failed" : name === "run_start"
        ? structuredContent.refused === true || (structuredContent.state === "failed" && !structuredContent.run_id)
        : (name === "run_status" || name === "run_result" || name === "run_send" || name === "run_cancel")
          && (toolFailed || structuredContent.reason === "not_found");
      const backend = name === "run_start" && typeof input.backend === "string" ? input.backend : undefined;
      // A final reply takes every queued notice; one about the run this reply already reports is dropped.
      // The SDK drops a cancelled call's reply, so that one takes and reports nothing.
      const dropped = ctx.mcpReq.signal.aborted;
      // The runs this reply reports: its own run, or a batch's members (#36).
      const reports = [structuredContent, ...(Array.isArray(structuredContent.members) ? structuredContent.members : [])]
        .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && typeof entry.run_id === "string");
      // A tool failure reports no run, so the run's own notice still goes out.
      const own = new Set(toolFailed ? [] : reports.map((entry) => entry.run_id as string));
      for (const entry of reports) {
        // A real final report carries the verdict or result; a tool error that names the run (a read past its
        // deadline) does not, and must not hide the run's own notice later.
        const final = entry.verdict !== undefined || entry.result !== undefined || entry.refused === true;
        if (!dropped && final && FINAL_STATES.has(String(entry.state))) {
          notices.reported(entry.run_id as string);
        }
      }
      const finished = (dropped ? [] : notices.take()).filter((run) => !own.has(run.run_id));
      if (finished.length) structuredContent.finished = finished;
      const text = fallbackText(name, structuredContent, backend)
        + finished.map((run) => `\nagent-mcp: run ${run.run_id} ${run.state} (${run.backend} ${run.kind})`).join("")
        + (ignored ? "\nwarning: unknown input keys were ignored" : "");
      return { content: [{ type: "text", text }], structuredContent,
        ...(isError && { isError: true }) };
    }
  }

  /** The run a call with a progress token reports on: run_status's, or run_start's once admitted (#66). */
  const watched = new WeakMap<ServerContext, { run_id?: string }>();
  const watch = (ctx: ServerContext, run_id: string) => {
    const live = watched.get(ctx);
    if (live) live.run_id = run_id;
  };

  function progress(ctx: ServerContext, name: string): () => void {
    const progressToken = ctx.mcpReq._meta?.progressToken;
    if (progressToken === undefined) return () => {};
    const live: { run_id?: string } = {};
    watched.set(ctx, live);
    let ticks = 0;
    let said: string | undefined;
    let asking = false;
    const tail = newTail();
    // A tick sends the latest answer, so one that arrives after done() is never sent.
    const timer = setInterval(() => {
      ticks++;
      if (live.run_id && !asking) {
        asking = true;
        manager.describe(live.run_id, tail).then((text) => { said = text; }, () => {
          said = undefined;
          log("progress: a run could not be described");
        })
          .finally(() => { asking = false; });
      }
      void ctx.mcpReq.notify({
        method: "notifications/progress", params: { progressToken, progress: ticks, message: `${name}: ${said ?? "waiting"}` },
      }).catch(log);
    }, progressMs).unref();
    return () => clearInterval(timer);
  }

  const unknown = (run_id: string) => ({ run_id, state: "failed" as const, reason: "not_found" });
  const failedRun = ({ run_id }: { run_id: string }, reason: string) => ({ run_id, state: "failed" as const, reason });

  tool("agents_list", "List backends, their models, modes and capabilities.",
    z.object({ backend: z.string().min(1).optional() }),
    async ({ backend }, at, _ctx, { config, adapters, error }) => {
      const raw = process.env.AGENT_MCP_DEPTH ?? "0";
      const depth = /^\d+$/.test(raw) ? Number(raw) : config.policy.max_depth;
      const chosen = [...adapters].filter(([id]) => !backend || id === backend);
      // An unreadable probes file verifies nothing.
      let records: Probes = {};
      try {
        if (chosen.length) records = readProbes(stateDir());
      } catch (error) {
        log(error);
      }
      const backends = await Promise.all(chosen.map(async ([id, adapter]) => {
        const enabled = config.backends[id]?.enabled !== false;
        const [described, windows] = await Promise.all([
          describeBackend(manager, id, adapter, enabled, at),
          enabled ? within(manager.quota(adapter), at, () => undefined) : undefined,
        ]);
        const quota = windows?.filter((window) => safeName.test(window.name) && Number.isFinite(window.used_percent));
        const installed = described.version;
        const record = records[id] as BackendProbe | undefined;
        const guard = guardFor(record, installed, config.policy.guard_probe[id]);
        return {
          ...described,
          ...(quota && { quota }),
          probes: {
            model: adapter.handshake || installed === adapter.testedVersion
              ? "not_needed" as const : recordedStatus(probeFor(record, installed)?.ok),
            guard: config.policy.guard_probe[id] ? recordedStatus(guard?.passed) : "not_needed" as const,
            ...(adapter.handshake && {
              acp: recordedStatus(probeFor(records[ACP_PROBE_KEY(id)] as BackendProbe | undefined, installed)?.ok),
            }),
          },
          // A transport with a handshake (agy on ACP) is gated by it, not by the CLI version (#87).
          doctor: adapter.handshake && enabled
            ? await within(adapter.handshake().catch(() => undefined), at, () => undefined) === adapter.testedHandshake ? "verified" : "failed"
            : gateState(described.version, adapter.testedVersion, record),
          delegation_allowed: described.available && enabled && depth < config.policy.max_depth,
          mcp_allowlist: described.capabilities.mcp_allowlist,
        };
      }));
      const notice = backends.flatMap(({ id, version, probes }) => {
        // A backend that is off, or whose CLI is not installed here, needs no probe.
        if (config.backends[id]?.enabled === false || version === undefined) return [];
        const statuses = Object.values(probes);
        const issue = statuses.includes("failed") ? "failed" : statuses.includes("missing") ? "missing" : undefined;
        if (!issue) return [];
        const command = issue === "failed" ? `--probe --backend ${id}` : "--probe-if-changed";
        return [`${id} ${version ?? "unknown"} probe ${issue}: run \`agent-mcp doctor ${command}\``];
      }).join("; ");
      return {
        backends, depth, max_depth: config.policy.max_depth,
        reason: chosen.length ? undefined : "backend_unavailable",
        server: { version, stale: stale(), config_error: error, waiting_on: waitingOn(), notice: notice || undefined },
      };
    },
    (_input, reason, { config, error }) => ({
      backends: [], depth: 0, max_depth: config.policy.max_depth, reason,
      server: { version, stale: stale(), config_error: error, waiting_on: waitingOn() },
    }));

  tool("run_start", "Start a subagent run.", startInput,
    async (input, at, ctx, { error }) => ({
      ...await manager.start(input, { deadlineAt: at, onAdmitted: (run_id) => watch(ctx, run_id) }),
      ...stale() && { stale_server: true as const },
      config_error: error,
    }),
    (_input, reason, { error }) => ({ state: "failed" as const, reason, ...stale() && { stale_server: true as const }, config_error: error }));

  const failedBatch = (_input: unknown, reason: string) => ({ state: "failed" as const, reason });
  tool("run_batch", "Ask several providers to review or answer the same prompt.",
    z.object({ ...batchRequestSchema.shape, backends: z.array(text), kind: text, skills: z.array(z.string()).optional() }),
    async (input, at, _ctx, { error }) => ({ ...await manager.startBatch(input, { deadlineAt: at }), config_error: error }),
    (input, reason, { error }) => ({ ...failedBatch(input, reason), config_error: error }));
  tool("batch_status", "Wait for batch members and read their results.",
    z.object({ batch_id: runId, wait_s: waitSeconds.default(20) }),
    async ({ batch_id, wait_s }, at) => manager.batchStatus(batch_id, wait_s, { deadlineAt: at }), failedBatch);

  tool("batch_cancel", "Cancel every run of a batch.",
    z.object({ batch_id: runId }),
    async ({ batch_id }, at) => manager.cancelBatch(batch_id, { deadlineAt: at }), failedBatch);

  /** The run_result wire shape, shared by run_result and a terminal run_status. */
  tool("run_status",
    "Poll a run. Waits up to wait_s for new events or a state change; until \"terminal\" waits for the end, \"any\" also for another run's end; a finished run carries its result.",
    z.object({
      run_id: runId, after_event: z.int().nonnegative().optional(), wait_s: waitSeconds.default(20),
      until: z.enum(["event", "terminal", "any"]).optional(),
    }),
    async ({ run_id, after_event, wait_s, until }, at, ctx) => {
      const run = await manager.get(run_id, { deadlineAt: at });
      if (!run) return unknown(run_id);
      watch(ctx, run_id);
      const any = until === "any";
      const read = (seconds: number) =>
        manager.status(run_id, { after_event, wait_s: seconds, until: any ? "terminal" : until, deadlineAt: at });
      // A notice only ends the wait; the reply takes it into `finished`. The poll that lost the race runs on to its
      // own end, which is harmless: it only reads.
      const polled = read(any && notices.waiting() ? 0 : wait_s);
      const notice = any ? notices.next() : undefined;
      const first = await (notice ? Promise.race([polled, notice.arrived]) : polled).finally(() => notice?.cancel());
      const status = first ?? (any ? await read(0) : undefined) ?? { run_id, state: run.state, reason: "deadline_exceeded" };
      if ((UNFINISHED as readonly string[]).includes(status.state)) return status;
      const result = await manager.result(run_id, { deadlineAt: at });
      if (!result) return status;
      const { run_id: _id, state: _state, ...rest } = wire(status, run_id, result);
      return { ...status, result: rest };
    },
    failedRun);

  tool("run_result", "Fetch a finished run's answer, verdict and changed files.",
    z.object({ run_id: runId }),
    async ({ run_id }, at) => {
      const run = await manager.get(run_id, { deadlineAt: at });
      if (!run) return unknown(run_id);
      const result = await manager.result(run_id, { deadlineAt: at });
      if (!result) {
        const unfinished = (UNFINISHED as readonly string[]).includes(run.state);
        return { run_id, state: run.state, reason: unfinished ? "not_finished" : "deadline_exceeded" };
      }
      return wire(run, run_id, result);
    },
    failedRun);

  tool("run_send", "Send a message to a running run: steer the turn (Codex, Claude) or queue a follow_up.",
    z.object({ run_id: runId, message: z.string().min(1), how: z.enum(["steer", "follow_up"]) }),
    async ({ run_id, message, how }, at) =>
      await manager.send(run_id, message, how, { deadlineAt: at }) ?? unknown(run_id),
    failedRun);

  tool("run_cancel", "Cancel a run. May answer cancelling; poll run_status for the end state.",
    z.object({ run_id: runId }),
    async ({ run_id }, at) => await manager.cancel(run_id, { deadlineAt: at }) ?? unknown(run_id),
    failedRun);

  tool("runs_list", "List recent runs, newest first.",
    z.object({
      state: z.enum([...RUN_STATES, "active"]).optional(), limit: z.int().min(1).max(200).optional(),
      cwd: z.string().refine(isAbsolute, "must be an absolute path").optional(),
      backend: runRequestSchema.shape.backend.optional(), kind: runRequestSchema.shape.kind.optional(),
    }),
    async (input, at) => {
      const schema = outputSchemas.runs_list.shape.runs.element;
      let hidden = 0;
      // A record this version cannot show (an unknown state, a missing field) must not fail the whole list.
      const shows = (run: unknown) => {
        const row: unknown = JSON.parse(JSON.stringify(run));
        dropUnknownKeys(schema, row);
        const shown = schema.safeParse(row).success;
        if (!shown) hidden++;
        return shown;
      };
      const runs = await manager.list({ ...input, deadlineAt: at, shows });
      if (hidden) log(`runs_list left out ${hidden} runs this version cannot show`);
      return { runs };
    },
    (_input, reason) => ({ runs: [], reason }));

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
      } else {
        const base = baseConfig();
        if (!base) return { reason: "invalid_config", target };
        if (!ctx.mcpReq.inputResponses && !ctx.mcpReq.droppedInputResponseKeys?.length) {
          return inputRequired({ inputRequests: { settings: inputRequired.elicit({
            message: "Choose agent-mcp settings. Leave fields blank to keep the current settings. "
              + "Set worker permissions or sandbox only for a worker with that backend configured.",
            requestedSchema: configForm,
          }) } });
        }
        const answers = acceptedContent(ctx.mcpReq.inputResponses, "settings", configForm);
        if (!answers) return { reason: "declined" };
        value = formPatch(answers, base);
      }
      return previewConfig(value);
    },
    (_input, reason) => ({ reason }));

  tool("config_apply", "Apply a saved configuration preview with owner confirmation.",
    z.object({ preview_id: text }),
    async ({ preview_id }, at, ctx) => {
      const prepared = await prepareConfigApply(preview_id);
      if ("reason" in prepared) return prepared;
      const { change, loosening, digest } = prepared;
      if (await isManaged(prepared.target, change.before)) return prepared.managed;
      const command = `agent-mcp config apply ${preview_id}`;
      const owner = { reason: "owner_action", command };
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
            ...looseningLines(loosening),
            ...prepared.confirmationLines,
            printable(change.diff || "No visible changes in the redacted diff."),
            `Apply preview ${preview_id}?`,
            `To confirm in your terminal, run ${command}`,
          ].join("\n"),
          requestedSchema: confirmation,
        }) } });
      } else if (loosening.length) {
        return owner;
      }

      const write = configWrite.then(async () =>
        await writeConfigPreview(prepared, () => ctx.mcpReq.signal.aborted || Date.now() >= at) ?? owner);
      configWrite = write.then(() => {}, () => {});
      return write;
    },
    (_input, reason) => ({ reason }));

  // A resource read is a request in progress too, so waiting_on counts it (#28).
  // Every resource here is a template: its callback is (uri, variables, ctx).
  const counted = <V, R>(read: (uri: URL, variables: V, ctx: ServerContext) => Promise<R>) =>
    async (uri: URL, variables: V, ctx: ServerContext): Promise<R> => {
      const id = Symbol("resource");
      calls.enter(id);
      try {
        return await read(uri, variables, ctx);
      } finally {
        calls.leave(id);
      }
    };
  const json = (uri: URL, value: unknown) =>
    ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value) }] });
  server.registerResource("run", new ResourceTemplate("agent-mcp://runs/{id}", { list: undefined }),
    { description: "A run's metadata and verdict", mimeType: "application/json" },
    counted(async (uri, { id }) => {
      const run = await manager.get(String(id));
      if (!run) throw new ResourceNotFoundError(uri.href);
      return json(uri, run);
    }));
  server.registerResource("run-final", new ResourceTemplate("agent-mcp://runs/{id}/final", { list: undefined }),
    { description: "A finished run's full final answer", mimeType: "text/markdown" },
    counted(async (uri, { id }) => {
      const text = await manager.finalText(String(id));
      if (text === undefined) throw new ResourceNotFoundError(uri.href);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    }));
  server.registerResource("run-diff", new ResourceTemplate("agent-mcp://runs/{id}/diff", { list: undefined }),
    { description: "The diff a finished run made in its worktree", mimeType: "text/x-diff" },
    counted(async (uri, { id }) => {
      const text = await manager.diffText(String(id));
      if (text === undefined) throw new ResourceNotFoundError(uri.href);
      return { contents: [{ uri: uri.href, mimeType: "text/x-diff", text }] };
    }));
  // Two templates: the SDK matches a query variable only when it is present.
  for (const [name, template] of [
    ["run-events", "agent-mcp://runs/{id}/events"], ["run-events-page", "agent-mcp://runs/{id}/events{?after}"],
  ]) {
    server.registerResource(name, new ResourceTemplate(template, { list: undefined }),
      { description: "A run's event log, paged; pass `next` back as ?after=", mimeType: "application/json" },
      counted(async (uri, { id, after }) => {
        const from = Number(after ?? 0);
        const page = Number.isSafeInteger(from) && from >= 0
          ? await manager.events(String(id), from, EVENTS_PER_PAGE) : undefined;
        if (!page) throw new ResourceNotFoundError(uri.href);
        return json(uri, page);
      }));
  }

  const prompt = (content: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: content } }] });
  server.registerPrompt("handoff", {
    description: "Hand a task to another agent",
    argsSchema: z.object({ task: z.string().describe("What the other agent should do") }),
  }, ({ task }) => prompt([
    "Hand the task below to a subagent with agent-mcp.",
    "1. Call agents_list and pick a backend.",
    "2. Call run_start with kind `implement` (in a linked git worktree) or `ask`, and a self-contained prompt.",
    "3. Poll run_status with until set to terminal. A terminal status carries result; call run_result only when result is missing.",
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
      + " plain native review on Codex. If the reviewer must follow your own instructions, leave it out and name the target in"
      + " the prompt: with review_target, Codex ignores the prompt and the result says prompt_ignored. On agy (ACP),"
      + " review_target puts the target's diff in agy's prompt, and your prompt is still followed.",
    "2. Poll run_status with until set to terminal. A terminal status carries result; call run_result only when result is missing.",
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

/** The fixed hint of a classified failure (#89), or undefined. */
function classifiedHint(result: Record<string, any> | undefined): string | undefined {
  return (result?.error === "auth_required" || result?.error === "quota_exhausted") && typeof result.hint === "string"
    ? result.hint : undefined;
}

/** A path on one line, quoted: folder names of a checkout are not ours. */
const fileText = (path: string) => printable(`file: ${JSON.stringify(path)}`);

/** What a text-only client reads. A finished run's answer is part of it; progress and other output are not. */
export function fallbackText(name: keyof typeof outputSchemas, output: Record<string, any>, backend?: string): string {
  const configHint = output.config_error ? "\nhint: the config file does not load; the previous policy is in force" : "";
  if ((name === "run_batch" || name === "batch_status" || name === "batch_cancel") && output.members) {
    const members: Record<string, any>[] = output.members;
    // A classified failure adds its code and fixed hint (#89).
    const states = members.map(m => m.backend + " " + m.state + (m.reason ? " (" + m.reason + ")" : "")
      + (m.workspace_file ? `, ${fileText(m.workspace_file)}` : "")
      + (classifiedHint(m.result) ? `, error: ${m.result.error}\nhint: ${m.result.hint}` : ""));
    const answers = members.flatMap(m => {
      const answer = m.result?.final_text || JSON.stringify(m.result?.structured_output);
      return answer ? ["## " + m.backend + "\n" + answer] : [];
    });
    return [output.batch_id, ...states, ...answers].join("\n")
      + [...new Set(members.map(m => reasonHint(m.reason)))].join("") + configHint;
  }
  if (name === "config_preview") {
    return [
      output.reason, output.target && `Target: ${output.target}`, output.managed && "Managed configuration",
      output.preview_id && `Preview: ${output.preview_id}`, ...(output.questions ?? []),
      ...looseningLines(output.loosening ?? []), output.diff && printable(output.diff),
      output.overlay_overrides?.length && `Overlay overrides: ${output.overlay_overrides.join(", ")}`, output.next,
    ].filter(Boolean).join("\n");
  }
  if (name === "config_apply") {
    return [output.reason ?? "Configuration written", output.command, output.config,
      output.backup && `Backup: ${output.backup}`].filter(Boolean).join("\n");
  }
  if (name === "runs_list") return [`${output.runs.length} runs`, output.reason].filter(Boolean).join(", ");
  const reconnect = !(output.stale_server || output.server?.stale) ? "" : "\nhint: agent-mcp was upgraded; reconnect this client to use it (Claude Code: /mcp → agent-mcp → Reconnect)";
  if (name === "agents_list") {
    return [
      `depth ${output.depth} of ${output.max_depth}`, output.reason,
      ...output.backends.map((backend: Record<string, unknown>) =>
        `${String(backend.id)} available=${String(backend.available)} delegation_allowed=${String(backend.delegation_allowed)}`),
    ].filter(Boolean).join("; ") + (output.server?.notice ? `\n${output.server.notice}` : "") + reconnect;
  }
  if (name === "run_start" && output.dry_run) {
    // Never the model: it can be caller text (#65). backend is a configured adapter id; kind and role are enums.
    const head = output.admitted
      ? `admitted: ${output.kind} as ${output.role} on ${output.backend}, timeout ${output.timeout_s}s${output.would_queue ? ", would queue" : ""}`
      : `refused: ${output.reason}${output.workspace_file ? `, ${fileText(output.workspace_file)}` : ""}`;
    const hint = reasonHint(output.reason) || (!["backend_unverified", "acp_probe_failed"].includes(output.reason ?? "") ? ""
      : backend && safeName.test(backend) ? `\nhint: run \`agent-mcp doctor --probe --backend ${backend}\``
      : "\nhint: run `agent-mcp doctor --probe` for this backend");
    return `${head}${hint}${configHint}${reconnect}`;
  }
  const { state, reason, run_id } = output;
  // The nested result's code shows only for the two classified failures, as before for every other code (#89).
  const error = output.error ?? (classifiedHint(output.result) ? output.result.error : undefined);
  const answer = name === "run_result" ? output.final_text
    : name === "run_start" || name === "run_status" ? output.result?.final_text : undefined;
  const knownId = !["not_found", "deadline_exceeded", "internal_error"].includes(reason);
  // What the run waits on or does (#66): an enum, a count and a checked tool name.
  const waiting = ["global", "backend", "role", "project"].includes(output.waiting_on) && `waiting on ${output.waiting_on}`;
  const { progress } = output;
  const doing = Number.isInteger(progress?.tool_calls) && `${progress.tool_calls} tool calls`
    + (typeof progress.last_tool === "string" && safeName.test(progress.last_tool) ? `, last ${progress.last_tool}` : "")
    + (Number.isInteger(progress.files_changed) ? `, files changed: ${progress.files_changed}` : "");
  const head = [state, waiting, doing, reason && `reason: ${reason}`, output.field && `field: ${output.field}`, output.workspace_file && fileText(output.workspace_file), error && `error: ${error}`, knownId && run_id && `run_id: ${run_id}`]
    .filter(Boolean).join(", ");
  // A classified failure's hint is fixed text from failureHint (#89).
  const fixedHint = classifiedHint(output) ?? classifiedHint(output.result);
  const failureHint = fixedHint ? `\nhint: ${fixedHint}` : "";
  const hint = reasonHint(reason) || (failureHint ? failureHint
    : !["backend_unverified", "acp_probe_failed"].includes(reason ?? "") ? "" : backend && safeName.test(backend)
    ? `\nhint: run \`agent-mcp doctor --probe --backend ${backend}\``
    : "\nhint: run `agent-mcp doctor --probe` for this backend");
  // A text-only client must see the chained review too, not only the implementer's answer (#35).
  const chained = name === "run_result" ? output.review : output.result?.review;
  const reviewed = chained && [`review ${chained.state}${chained.reason ? `: ${chained.reason}` : ""}`
    + (classifiedHint(chained) ? `, error: ${chained.error}\nhint: ${classifiedHint(chained)}` : reasonHint(chained.reason)), chained.final_text]
    .filter(Boolean).join("\n");
  return `${[answer ? `${head}\n${answer}` : head, reviewed].filter(Boolean).join("\n")}${hint}${configHint}${reconnect}`;
}

export { backendAdapters };

/** Who waits for the next finished run. A wait that ends for another reason is cancelled, or it would stay until then. */
export function finishWaiters() {
  const waiting = new Set<(value: undefined) => void>();
  return {
    size: () => waiting.size,
    next() {
      let wake: (value: undefined) => void;
      const arrived = new Promise<undefined>((resolve) => { waiting.add(wake = resolve); });
      return { arrived, cancel: () => { waiting.delete(wake); } };
    },
    wake() {
      for (const wake of waiting) wake(undefined);
      waiting.clear();
    },
  };
}

export async function serve(options: ServeOptions = {}): Promise<void> {
  // A reader that went away (EPIPE) loses the log lines, never the server: an unhandled stream error would end the
  // process mid-call (#63).
  process.stderr.on("error", () => {});
  // Every file in the Nix store has the same modification time, so the time alone misses a switch.
  const readIdentities = () => configFiles().map((path) => {
    try {
      const info = statSync(path);
      return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : null;
    }
  });
  let identities = readIdentities();
  let checkedAt = Date.now();
  const config = loadConfig();
  const adapters = options.adapters ?? backendAdapters(config);
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  // Finished runs wait here for the next final tool reply; at most 20, oldest dropped (#40).
  const queued: Fields[] = [];
  // Runs a reply already showed as final, until their own notice arrives (milliseconds later) or 10 minutes pass.
  const shown = new Map<string, number>();
  const waiters = options.waiters ?? finishWaiters();
  const notices: Context["notices"] = {
    take: () => queued.splice(0),
    waiting: () => queued.length > 0,
    next: () => waiters.next(),
    reported: (run_id) => {
      const now = Date.now();
      for (const [id, at] of shown) if (now - at > 600_000) shown.delete(id);
      shown.set(run_id, now);
    },
  };
  const manager = new RunManager({
    config, adapters, stateDir: stateDir(),
    reconcileOnStart: false, // serve() reconciles below, before its first prune
    onFinished: (fields) => {
      if (shown.delete(fields.run_id)) return;
      queued.push(fields);
      if (queued.length > 20) queued.shift();
      waiters.wake();
    },
  });
  let snapshot: ConfigSnapshot = { config, adapters };
  const source: ConfigSource = {
    current: () => snapshot,
    refresh(force = false) {
      const now = Date.now();
      if (!force && now - checkedAt < (options.configTtlMs ?? 2000)) return;
      checkedAt = now;
      const next = readIdentities();
      if (next.length === identities.length && next.every((identity, i) => identity === identities[i])) return;
      identities = next;
      let replacement: ConfigSnapshot;
      try {
        if (next.includes(null)) throw new Error("config stat failed");
        const config = loadConfig();
        replacement = { config, adapters: options.adapters ?? backendAdapters(config) };
      } catch {
        identities = []; // The cause can lie outside the file (EMFILE), so the next check loads again.
        if (!snapshot.error) log("invalid_config");
        snapshot = { ...snapshot, error: "invalid_config" };
        return;
      }
      manager.useConfig(replacement.config, replacement.adapters);
      snapshot = replacement;
      log("config reloaded");
    },
  };
  // The store is the owner's: a server inside a child may run on another retain_days. An odd depth counts as nested.
  const nested = (process.env.AGENT_MCP_DEPTH ?? "0") !== "0";
  const prune = async () => {
    if (nested) return;
    const { runs, batches } = await manager.prune();
    if (runs || batches) log(`pruned ${runs} runs, ${batches} batches`);
  };
  void manager.reconcile().then(prune).catch(() => log("prune failed"));
  // An uncached reload first, so a retain_days the owner just changed on disk applies even without a tool call.
  // A config that failed to load keeps the old policy, so no scheduled deletion runs on it.
  setInterval(() => {
    source.refresh(true);
    if (source.current().error) return;
    void prune().catch(() => log("prune failed"));
  }, options.pruneIntervalMs ?? 86_400_000).unref();
  const watch = staleness({ name: options.launcherName ?? "agent-mcp", ttlMs: options.staleTtlMs });
  let noticed = false;
  const stale = () => {
    const now = watch.stale();
    if (now && !noticed) {
      noticed = true;
      log(new Error("agent-mcp was upgraded; this server is stale until the client reconnects"));
    }
    return now;
  };
  const deadlineMs = options.deadlineMs ?? TOOL_BUDGET_MS;
  let stopping = false;
  let inFlight = 0;
  /** Calls waiting for the client's input, by request id or requestState, until answered or abandoned. */
  const held = new Map<unknown, NodeJS.Timeout>();
  const waitingOn = () => ({ calls: inFlight, held: held.size, ...manager.load() });
  const release = (key: unknown) => {
    clearTimeout(held.get(key));
    held.delete(key);
  };
  const calls: Context["calls"] = {
    release,
    enter(id) {
      release(id);
      inFlight++;
    },
    leave(id, key) {
      inFlight--;
      // The legacy shim re-enters with the same id within its round timeout (deadlineMs); the margin covers that hop.
      if (key !== undefined) held.set(key, setTimeout(() => held.delete(key), deadlineMs + 1_000).unref());
    },
  };
  const context: Context = {
    source, manager, version, stale, stopping: () => stopping, calls, notices, waitingOn,
    deadlineMs, progressMs: options.progressMs ?? 8_000,
  };
  const wire = new StdioServerTransport();
  serveStdio(() => createServer(context), { transport: wire, onerror: log });

  // Child agents would otherwise outlive the client, unsupervised.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const deadlineAt = Date.now() + (options.shutdownMs ?? SHUTDOWN_BUDGET_MS);
    // Replies already started are written before the exit: the calls end with server_exiting or their answer.
    // After shutdown: a call that arrived meanwhile has answered server_exiting; flush its bytes too.
    const settle = async () => {
      const until = Math.max(deadlineAt, Date.now()) + 500;
      do {
        while (inFlight > 0 && Date.now() < until) await sleep(10);
        await within(new Promise((resolve) => process.stdout.write("", resolve)), until, () => undefined);
      } while (inFlight > 0 && Date.now() < until);
    };
    void manager.shutdown({ deadlineAt }).catch(log).then(settle).finally(() => process.exit(0));
  };
  process.stdin.once("end", stop).once("close", stop);
  // The transport also closes on a broken stdout or an oversized request, with stdin still open.
  const closed = wire.onclose;
  wire.onclose = () => { closed?.(); stop(); };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
}
