import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import type { Adapter, BackendOutcome, Failure, RunEvent, RunHandle, RunSpec, Usage } from "./backends/types.ts";
import { UnsupportedError } from "./backends/types.ts";
import { fields as notifyFields, runOnFinish, type Fields } from "./notify.ts";
import { reviewPrompt, roleContract } from "./roles.ts";
import type { Config } from "./config.ts";
import {
  capFor, checkDepth, checkGuards, checkProtected, checkWorkspace, childEnv, childMcp, GIT_SAFE, ownerGone, PolicyError, stripSecrets,
  processIdentity, removeStaleLock, resolveCwd, resolveModel, SCHEMA_LIMIT_MS, schemaCheck, schemaMatch, snapshot, verdict,
  type ProcessOwner, type Snapshot,
} from "./policy.ts";
import { fileIdentity } from "./binary.ts";
import { debugLog } from "./debuglog.ts";
import { gateState, probeFor, readProbesOrEmpty, type BackendProbe } from "./probes.ts";
import { checkWorktreeBase, createWorktree, type Created } from "./worktrees.ts";
import { effectiveConfig, loadProjectPolicy, type ProjectPolicy } from "./project.ts";

const name = z.string().min(1);
const toolName = /^[\w.:@\/-]{1,64}$/;
const waitSeconds = z.number().min(0).max(50);
const validId = /^[A-Za-z0-9_-]{1,128}$/;
const validTier = /^[A-Za-z0-9._-]{1,64}$/;
const validVersion = /^[0-9A-Za-z.+_-]{1,64}$/;
const tokenFields = ["input_tokens", "output_tokens", "total_tokens"] as const;
export const runRequestSchema = z.strictObject({
  // Optional: config.defaults supplies it by role, then kind (#38).
  backend: name.optional(),
  kind: z.enum(["implement", "review", "ask"]),
  // Optional only for a dry run (#65): start refuses a request without one otherwise.
  prompt: z.string().refine((text) => Boolean(text.trim())).optional(),
  cwd: name.refine(isAbsolute),
  role: z.enum(["manager", "reviewer", "worker", "explorer"]).optional(),
  model: name.optional(),
  effort: name.optional(),
  tier: z.string().refine((value) => validTier.test(value)).optional(),
  escalated_from: z.string().refine((value) => validId.test(value)).optional(),
  mode: name.optional(),
  agent: name.optional(),
  output_schema: z.record(z.string(), z.unknown()).refine((schema) => schemaCheck(schema) !== undefined).optional(),
  resume_session: name.optional(),
  review_target: z.custom<RunSpec["review_target"]>((value) =>
    typeof value === "string" && /^(uncommitted|(?:base|commit):[^\s\0]+)$/.test(value)).optional(),
  // min, not positive: agy rejects exclusiveMinimum (#15). The max keeps timeout_s * 1000 a valid setTimeout delay.
  timeout_s: z.int().min(1).max(2_147_483).optional(),
  // The base to branch a new worktree from ("HEAD" for cwd's); implement only (#34). Checked in prepare.
  worktree: z.string().optional(),
  // A second backend that reviews the implement run's diff when it succeeds (#35).
  review_by: name.optional(),
  wait_s: waitSeconds.optional(), // config.defaults.wait_s when absent (#38)
  // Run the admission checks and answer, without starting anything (#65).
  dry_run: z.boolean().optional(),
});
// Strict-mode compatible (#59): Codex sends schemas with strict: true, which needs every property required and no
// additional properties, so the optional fields are nullable instead.
export const FINDINGS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["findings", "not_checked"], properties: {
    findings: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["file", "line", "severity", "summary"], properties: {
        file: { type: ["string", "null"] }, line: { type: ["integer", "null"] },
        severity: { type: "string", enum: ["important", "nit"] }, summary: { type: "string" },
      },
    } },
    not_checked: { type: ["string", "null"] },
  },
};
export const batchRequestSchema = runRequestSchema.pick({
  kind: true, prompt: true, cwd: true, role: true, timeout_s: true, wait_s: true,
}).extend({
  prompt: runRequestSchema.shape.prompt.unwrap(),
  kind: z.enum(["review", "ask"]),
  backends: z.array(name).min(2).max(5).refine(ids => new Set(ids).size === ids.length),
  findings: z.boolean().optional(),
});
type BatchMember = {
  backend: string; run_id?: string; state: RunState | "pending"; reason?: string; result?: ReturnType<typeof resultWire>;
  project_policy?: "applied" | "invalid";
};
type BatchRecord = {
  batch_id: string; created_at: number; admission_deadline: number; kind: "review" | "ask"; members: BatchMember[];
};
const batchFailure = (reason: string) => ({ state: "failed" as const, reason });
function batchReply(batch_id: string, members: BatchMember[]) {
  return { batch_id, state: members.every(m => finished.has(m.state)) ? "done" as const : "running" as const, members };
}

export type RunRequest = z.input<typeof runRequestSchema>;
type RunLabels = Pick<RunRequest, "tier" | "escalated_from">;

type Verdict = ReturnType<typeof verdict>;
type Stopped = "cancelled" | "timed_out";
// reviewing: the implement run has its verdict and waits for its chained review (#35).
export type RunState = Verdict["status"] | "queued" | "running" | "cancelling" | "reviewing";
type Deadline = { deadlineAt: number };
type ResultFields = {
  structured_output?: unknown;
  usage?: Usage;
  changed_files: { status: string; path: string; from?: string }[];
  /** tool_call events the backend reported (#59). */
  tool_calls?: number;
  error?: string;
  /** Fixed text for a classified failure (#89); never backend text. */
  hint?: string;
};
type TokenTotal = { sum: number | null; observed_runs: number };
type UsageGroup = {
  backend: string;
  model: string;
  tier: string | null;
  runs: number;
  passed: number;
  escalations: number;
  tokens: Record<(typeof tokenFields)[number], TokenTotal>;
};
type Refusal = {
  refused?: true;
  /** A repository's .agent-mcp.json was found: "applied" when valid, "invalid" when it refused the run (#38). */
  project_policy?: "applied" | "invalid";
  gate?: { installed_version?: string; tested_version?: string; state: "unverified" | "failed" };
};
type CreatedWorktree = { path: string; branch: string };
/**
 * A dry run's answer (#65): no run_id and no state, since no run exists. `state` and `reason` are declared so callers
 * of start() can still read them on its wider result.
 */
type DryReply = { dry_run: true; state?: undefined; project_policy?: Refusal["project_policy"] } & ({
  admitted: true; reason?: undefined; backend: string; kind: RunSpec["kind"]; role: string; model: string; effort?: string;
  timeout_s: number; caps: Record<string, unknown>; would_queue: boolean; worktree?: "new"; review_by?: string;
} | { admitted: false; reason: string; gate?: Refusal["gate"] });
/** The review chained to an implement run (#35). */
type Review = {
  run_id?: string; backend?: string; state: RunState | "skipped"; reason?: string;
  final_text?: string; truncated?: true; final?: string;
  /** Only for a classified failure of the reviewer (#89). */
  error?: string; hint?: string;
};
type RunResult = ResultFields & RunLabels & Refusal & {
  /** The worktree agent-mcp created for this run (#34). */
  worktree?: CreatedWorktree;
  review?: Review;
  /** Codex native review: the target replaced the prompt (#32). */
  prompt_ignored?: true;
  /** final_text was cut at policy.max_result_chars; `final` is the resource with all of it (#33). */
  truncated?: true;
  final?: string;
  diff?: string;
  final_text: string; verdict?: Verdict; reason?: string; session_id?: string; log: string;
};
type Status = {
  run_id: string;
  state: RunState;
  reason?: string;
  after_event: number;
  events: { t: number; type: string; name?: string }[];
  elapsed_s: number;
  review?: { run_id: string };
  project_policy?: "applied" | "invalid";
  waiting_on?: WaitingOn;
  progress?: Progress;
};
/** The limit a queued run waits on (#66). */
export type WaitingOn = "global" | "backend" | "role" | "project";
const WAITING = new Set<unknown>(["global", "backend", "role", "project"]);
/** A stored reason is shown only when it is one of the four names: meta.json is read unchecked. */
const validWaiting = (value: unknown): WaitingOn | undefined => WAITING.has(value) ? value as WaitingOn : undefined;
/** What a running run is doing, from its events log (#66). */
type Progress = { tool_calls: number; last_event_at?: number; last_event?: string; last_tool?: string };
const eventType = /^[a-z_]{1,32}$/;
const parsed = (line: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

/** Parses only the lines that can count: those naming a tool call, and the last line. */
function progressOf(lines: string[]): Progress {
  let tool_calls = 0;
  // A line can name a tool only in plain text or through a \u escape; every other line is skipped unparsed.
  const maybe = (line: string, word: string) => line.includes(word) || line.includes("\\u");
  for (const line of lines) if (maybe(line, '"tool_call"') && parsed(line)?.type === "tool_call") tool_calls++;
  const last = lines.length ? parsed(lines[lines.length - 1]!) : undefined;
  let last_tool: string | undefined;
  for (let i = lines.length - 1; i >= 0 && !last_tool; i--) {
    if (!maybe(lines[i]!, '"tool_')) continue;
    const event = parsed(lines[i]!);
    if ((event?.type === "tool_call" || event?.type === "tool_result") && typeof event.name === "string" && toolName.test(event.name)) {
      last_tool = event.name;
    }
  }
  return {
    tool_calls,
    ...(last && typeof last.t === "number" && Number.isFinite(last.t) && { last_event_at: last.t }),
    ...(last && { last_event: typeof last.type === "string" && eventType.test(last.type) ? last.type : "?" }),
    ...(last_tool && { last_tool }),
  };
}

export type Meta = RunLabels & Refusal & {
  /** Why this queued run waits; cleared when it leaves the queue (#66). */
  waiting_on?: WaitingOn;
  prompt_ignored?: true;
  worktree?: CreatedWorktree;
  review?: Review;
  /** This run reviews that implement run (#35). */
  review_of?: string;
  /** diff.patch holds this run's change (#33). */
  has_diff?: true;
  run_id: string;
  request: Pick<RunSpec, "cwd" | "kind" | "timeout_s" | "role"> & { backend: string; review_by?: string };
  model: string;
  effort?: string;
  caps?: ReturnType<typeof capFor>; // Refused runs have no capability grant.
  state: RunState;
  reason?: string;
  verdict?: Verdict;
  session_id?: string;
  created_at: number;
  started_at?: number;
  finished_at?: number;
  owner: ProcessOwner;
  server_id: string;
  pgid?: number;
  pgid_start_time?: string;
  worktree_lock?: string;
  retried?: true;
  result?: ResultFields;
};
type Run = {
  meta: Meta;
  /** A lost event line was logged once already (#67). */
  eventLost?: boolean;
  adapter: Adapter;
  transientErrors: string[];
  toolCalls: number;
  /** How many waiting_on writes advise() has queued (#66). */
  advised?: number;
  spec: RunSpec;
  before: Snapshot;
  /** Paths agent-mcp put into a created worktree; left out of both snapshots (#34). */
  exclude: string[];
  /** The backend version that passed the gate. */
  version?: string;
  /** The identity of the gated binary file (#59). */
  binaryIdentity?: string;
  release?: () => Promise<void>;
  handle?: RunHandle;
  stop?: Stopped;
  stopping?: Promise<void>;
  stopStarted: Promise<void>;
  resolveStopStarted: () => void;
  finishing?: boolean;
  /** The backend ended on its own; a stop during the cleanup that follows no longer changes the outcome (#63). */
  settled?: boolean;
  /** finish() left the run reviewing; followReview() owns the rest (#35). */
  reviewing?: boolean;
  /** The run's final record was written: only then is it announced (#40). */
  persisted?: boolean;
  /** The project policy this run was admitted under; a chained review applies it to the owner's current config (#38). */
  policy?: ProjectPolicy;
  /** The run's git top level and its project cap, counted in drain() (#38). */
  project?: { key: string; cap?: number };
  review?: Run;
  /** A stop asked for while reviewing, kept until the review is attached. */
  reviewStop?: Stopped;
  result?: RunResult;
  writes: Promise<void>;
  done: Promise<void>;
  resolveDone: () => void;
};
const terminal = (state: RunState): state is Verdict["status"] =>
  state !== "queued" && state !== "running" && state !== "cancelling" && state !== "reviewing";
/** The persisted terminal states; unlike terminal(), anything else (missing, unknown) is not finished. */
const finished = new Set<unknown>(["succeeded", "failed", "cancelled", "timed_out"]);
/** The states a run has a process or a review for, so its log can say what it does (#66). */
const ACTIVE = new Set<unknown>(["running", "cancelling", "reviewing"]);
const STATES = new Set<unknown>(["queued", ...ACTIVE, ...finished]);
const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const VERSION_TTL_MS = 30_000;
/** How long after a batch's admission deadline a reader still treats a pending member as being admitted (#36). */
const BATCH_GRACE_MS = 5_000;
const exec = promisify(execFile);

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function atomicMeta(dir: string, meta: Meta | BatchRecord, filename = "meta.json"): Promise<void> {
  const temp = join(dir, `${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify(meta), { mode: 0o600 });
  await rename(temp, join(dir, filename));
}

/** The index of active runs (#37): one empty file per accepted run, so a status line reads only these. */
async function markActive(stateDir: string, id: string): Promise<void> {
  const dir = join(stateDir, "active");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, id), "", { flag: "wx", mode: 0o600 });
}

async function clearActive(stateDir: string, id: string): Promise<void> {
  await unlink(join(stateDir, "active", id)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

function emptyOutcome(status: BackendOutcome["status"], error?: string): BackendOutcome {
  return { status, error, final_text: "", exit_code: null, signal: null, denied_actions: [] };
}

// If TERM takes out the leader, verify surviving members before sending KILL.
async function groupMembers(pgid: number, leader: string) {
  const identity = processIdentity(pgid);
  if (identity && (identity.start_time !== leader || identity.pgid !== pgid || identity.session !== pgid)) return [];
  const members: { pid: number; start_time: string }[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const member = processIdentity(pid);
    if (member?.pgid === pgid && member.session === pgid && member.state !== "Z" && member.start_time) {
      members.push({ pid, start_time: member.start_time });
    }
  }
  return members;
}

function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

async function stopGroup(pgid: number | undefined, startTime: string | undefined, grace: number): Promise<void> {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 1) return;
  const linux = process.platform === "linux";
  if (linux && !startTime) return;
  const members = linux ? await groupMembers(pgid, startTime!) : [];
  const sameGroup = () => linux ? members.some(({ pid, start_time }) => {
    const identity = processIdentity(pid);
    return identity?.start_time === start_time && identity.pgid === pgid && identity.session === pgid
      && identity.state !== "Z";
  }) : signalGroup(pgid, 0);
  if (!sameGroup() || !signalGroup(pgid, "SIGTERM")) return;
  const killAt = Date.now() + grace;
  while (Date.now() < killAt) {
    if (!sameGroup()) return;
    await sleep(Math.min(50, Math.max(0, killAt - Date.now())), undefined, { ref: false });
  }
  if (!sameGroup() || !signalGroup(pgid, "SIGKILL")) return;
  // Bounded: a member stuck in uninterruptible sleep must not hold the worktree lock forever.
  const giveUpAt = Date.now() + grace;
  while (sameGroup() && Date.now() < giveUpAt) await sleep(25, undefined, { ref: false });
}

const gitEnv = (): NodeJS.ProcessEnv => stripSecrets(Object.fromEntries(Object.entries(process.env)
  .filter((entry): entry is [string, string] => !entry[0].startsWith("GIT_") && entry[1] !== undefined)));
const DIFF_CAP = 1_048_576;

/**
 * Runs argv and publishes at most DIFF_CAP bytes of its stdout to `file` (0600, via a temp file and rename).
 * Cutting the output kills the child and still counts as success; any other failure leaves no file (#33).
 */
export async function captureDiff(argv: string[], file: string, env: NodeJS.ProcessEnv = gitEnv()): Promise<boolean> {
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    const child = spawn(argv[0]!, argv.slice(1), { env, stdio: ["ignore", "pipe", "ignore"] });
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
    child.stdout.on("data", (chunk: Buffer) => {
      if (cut) return;
      // Overflow shows on the first extra byte, so exactly DIFF_CAP bytes is kept whole.
      if (chunk.length > DIFF_CAP - size) {
        chunks.push(chunk.subarray(0, DIFF_CAP - size));
        cut = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    const [code, signal] = await closed;
    // Publish only a clean exit, or the kill this function sent after cutting the output.
    const clean = code === 0 && signal === null;
    if (!clean && !(cut && signal === "SIGKILL")) return false;
    const body = Buffer.concat(cut ? [...chunks, Buffer.from("\n# agent-mcp: diff truncated at 1 MiB\n")] : chunks);
    await writeFile(temp, body, { mode: 0o600, flag: "wx" });
    await rename(temp, file);
    return true;
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    return false;
  }
}

async function changedFiles(cwd: string, before: Snapshot, after: Snapshot): Promise<ResultFields["changed_files"]> {
  if (before.workspace_unverified || after.workspace_unverified || before.tree === after.tree) return [];
  const env = gitEnv();
  const { stdout } = await exec("git", [
    "-C", cwd, ...GIT_SAFE, "diff", "--name-status", "-z", "--no-ext-diff", "-M", before.tree, after.tree, "--",
  ], { env });
  const fields = stdout.split("\0");
  const files: ResultFields["changed_files"] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    const path = fields[i++];
    files.push(/^[RC]/.test(status) ? { status, from: path, path: fields[i++] } : { status, path });
  }
  return files;
}

/** What the caller can do about a classified failure (#89). Fixed text only; the backend name is a config key. */
export function failureHint(failure: Failure, backend: string): string {
  if (failure === "quota_exhausted") return `the ${backend} subscription is out of quota; try later or use another backend`;
  const how = backend === "codex" ? "run `codex login`" : backend === "claude" ? "run /login in claude" : "sign in again";
  return `log in to ${backend} again: ${how}`;
}

/** A result carries a fixed code only: backend error text can name accounts. The text stays in the event log. */
function errorCode(error: string, transient: string[]): string {
  if (error.startsWith("unsupported:")) return "unsupported";
  if (error.startsWith("owner_action:")) return "owner_action";
  if (["approval_unanswered", "backend_unverified", "cleanup_failed", "interrupted"].includes(error)) return error;
  if (error === "agent selection could not be verified" || error === "agy agent discovery failed"
    || /^unknown (agy|claude) agent: /.test(error)) return "agent_selection";
  // A transient pattern never yields a classified code: those come only from a structured field (#89).
  const transientCode = transient.find((pattern) => error.includes(pattern));
  return transientCode && transientCode !== "auth_required" && transientCode !== "quota_exhausted" ? transientCode : "backend_error";
}

/** What may leave the store about a run: no owner, process or lock details, and never the prompt. */
function summary({ run_id, request, state, reason, model, effort, tier, escalated_from, created_at, started_at, finished_at, retried, refused, review_of, review, project_policy, waiting_on }: Meta) {
  const waiting = state === "queued" ? validWaiting(waiting_on) : undefined;
  return { run_id, request, state, reason, model, effort, tier, escalated_from, created_at, started_at, finished_at, retried,
    ...(waiting && { waiting_on: waiting }),
    ...(refused && { refused }), ...(project_policy && { project_policy }), ...(review_of && { review_of }), ...(review?.run_id && { review_run: review.run_id }) };
}

/** The run_result wire shape, shared by the MCP tools and `agent-mcp runs result` (#37). */
export function resultWire(run: { state: RunState; reason?: string }, run_id: string, result: RunResult) {
  const { verdict, reason, ...fields } = result;
  return {
    run_id, state: verdict?.status ?? run.state, verdict,
    reason: verdict ? verdict.reason : reason ?? run.reason, ...fields,
  };
}

function redactPrompt(value: unknown, prompt: string): unknown {
  if (typeof value === "string") return value.replaceAll(prompt, "[redacted]");
  if (Array.isArray(value)) return value.map((item) => redactPrompt(item, prompt));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key.replaceAll(prompt, "[redacted]"), redactPrompt(item, prompt)]));
  }
  return value;
}

export class RunManager {
  private setup: { readonly config: Config; readonly adapters: ReadonlyMap<string, Adapter> };
  private readonly directory: string;
  private readonly now: () => number;
  private readonly serverId: string;
  private readonly killAfterMs: number;
  private readonly schemaLimitMs: number;
  private readonly owner: ProcessOwner;
  private readonly ready: Promise<void>;
  private readonly active = new Map<string, Run>();
  private readonly queue: Run[] = [];
  private running = 0;
  /** Runs already announced (#40): every exit path may call announce(), only the first one counts. */
  private readonly announced = new Set<string>();
  private readonly onFinished?: (fields: Fields) => void;
  /** Active runs per `backend:<id>` and `role:<role>`, for the per-backend and per-role caps (#38). */
  private readonly runningBy = new Map<string, number>();
  private reaping?: Promise<void>;
  private closed = false;
  /** prepare() calls in progress, including a chained review's (#28). */
  private preparing = 0;
  private readonly stateDir: string;
  private readonly versions = new WeakMap<Adapter, { key?: string; until: number; value: Promise<string | undefined> }>();

  constructor(options: {
    config: Config;
    adapters: Map<string, Adapter>;
    stateDir: string;
    now?: () => number;
    serverId?: string;
    killAfterMs?: number;
    /** Tests only: the output_schema check's time limit (#82). */
    schemaLimitMs?: number;
    reconcileOnStart?: boolean;
    /** false: only read an existing store, never create it or change its mode (a dry-run prune). */
    createStore?: boolean;
    /** Called once per finished run this manager owns, with fixed fields only (#40). */
    onFinished?: (fields: Fields) => void;
  }) {
    this.onFinished = options.onFinished;
    this.setup = { config: options.config, adapters: options.adapters };
    this.stateDir = options.stateDir;
    this.directory = join(options.stateDir, "runs");
    this.now = options.now ?? Date.now;
    this.serverId = options.serverId ?? randomUUID();
    this.killAfterMs = options.killAfterMs ?? 10_000;
    this.schemaLimitMs = options.schemaLimitMs ?? SCHEMA_LIMIT_MS;
    this.owner = { pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? null };
    this.ready = options.createStore === false ? Promise.resolve()
      : mkdir(this.directory, { recursive: true, mode: 0o700 }).then(() => chmod(this.directory, 0o700));
    // Inspection reconciles by default. A report counts only already-published terminal records.
    if (options.reconcileOnStart !== false) void this.reconcile().catch(() => {});
  }

  /** True while a run is active or being prepared: an exit now would interrupt it (#28). */
  busy(): boolean {
    const { runs, preparing } = this.load();
    return runs + preparing > 0;
  }

  /** What keeps the manager busy, as counts (#63). */
  load(): { runs: number; preparing: number } {
    return { runs: this.active.size, preparing: this.preparing };
  }

  useConfig(config: Config, adapters: ReadonlyMap<string, Adapter>): void {
    this.setup = { config, adapters };
    this.drain();
  }

  private dir(id: string): string {
    if (!validId.test(id)) throw new PolicyError("run_not_found", "unknown run id");
    return join(this.directory, id);
  }

  private async meta(id: string): Promise<Meta | undefined> {
    return readJson<Meta>(join(this.dir(id), "meta.json"));
  }

  private deadline(options?: Partial<Deadline>): number {
    return Math.min(options?.deadlineAt ?? Infinity, this.now() + 50_000);
  }

  private async within<T, F>(task: Promise<T>, at: number, fallback: () => F): Promise<T | F> {
    const delay = at - this.now();
    if (delay <= 0) {
      void task.catch(() => {});
      return fallback();
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([task, new Promise<F>((resolve) => {
        timer = setTimeout(() => resolve(fallback()), delay).unref();
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async start(input: unknown, options: Deadline & { onAdmitted?: (run_id: string) => void }) {
    const at = this.deadline(options);
    if (this.now() >= at) return { state: "failed" as const, reason: "deadline_exceeded" };
    const request = runRequestSchema.safeParse(input);
    if (!request.success) return { state: "failed" as const, reason: "invalid_request" };
    if (!request.data.dry_run && request.data.prompt === undefined) return { state: "failed" as const, reason: "invalid_request" };
    let expired = false;
    const prepared = await this.within(this.check(request.data, at, () => expired || this.now() >= at), at, () => {
      expired = true;
      return undefined;
    });
    if (!prepared) return { state: "failed" as const, reason: "deadline_exceeded" };
    if ("dry_run" in prepared) return prepared;
    if ("reason" in prepared) return { state: "failed" as const, ...prepared };
    const run = prepared;
    options.onAdmitted?.(run.meta.run_id);
    const wait_s = request.data.wait_s ?? this.setup.config.defaults.wait_s;
    await this.within(run.done, Math.min(at, this.now() + wait_s * 1000), () => undefined);
    const { run_id, state, reason, worktree, review, project_policy } = run.meta;
    const waiting = state === "queued" ? validWaiting(run.meta.waiting_on) : undefined;
    return { run_id, state, reason, ...(waiting && { waiting_on: waiting }), ...(project_policy && { project_policy }), ...(worktree && { worktree }), ...(review && { review }), ...(run.result && { result: run.result }) };
  }

  async startBatch(input: unknown, options: Deadline) {
    const at = this.deadline(options);
    if (this.now() >= at) return batchFailure("deadline_exceeded");
    if (input && typeof input === "object" && Object.hasOwn(input, "review_target")) {
      return batchFailure("review_target_unsupported");
    }
    const parsed = batchRequestSchema.safeParse(input);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(issue => issue.path[0]);
      return batchFailure(fields.includes("kind") ? "batch_kind_unsupported"
        : fields.includes("backends") ? "batch_backends_invalid" : "invalid_request");
    }
    const { backends, findings, wait_s, ...shared } = parsed.data;
    const batch_id = randomUUID();
    const dir = join(this.stateDir, "batches");
    const members: BatchMember[] = backends.map(backend => ({
      backend: this.setup.adapters.has(backend) ? backend : "?", state: "pending",
    }));
    const record = { batch_id, created_at: this.now(), admission_deadline: at, kind: shared.kind, members };
    const runs = new Map<string, Run>();
    const refusals = new Map<string, RunResult>();
    // Serialize snapshots even when a slow write outlives this call.
    let writing: Promise<unknown> = mkdir(dir, { recursive: true, mode: 0o700 }).then(() => chmod(dir, 0o700));
    // A failed write stops admission like a missed deadline; the reply is built from memory, so the caller
    // still gets the batch_id and every admitted run_id.
    const save = (until = at) => {
      const snapshot = { ...record, members: members.map(m => ({ ...m })) };
      writing = writing.catch(() => {}).then(() => atomicMeta(dir, snapshot, batch_id + ".json"));
      return this.within(writing.then(() => true, () => false), until, () => false);
    };
    let saved = await save();
    for (const member of members) {
      if (!saved || this.now() >= at) break;
      if (member.backend === "?") Object.assign(member, batchFailure("backend_unavailable"));
      else {
        const request = runRequestSchema.parse({
          ...shared, backend: member.backend, output_schema: findings ? FINDINGS_SCHEMA : undefined,
        });
        let expired = false;
        const prepared = await this.within(this.prepare(request, at, () => expired || this.now() >= at), at, () => {
          expired = true;
          return undefined;
        });
        if (!prepared) break;
        if ("reason" in prepared) {
          Object.assign(member, batchFailure(prepared.reason));
          if ("project_policy" in prepared && prepared.project_policy) member.project_policy = prepared.project_policy;
          if ("run_id" in prepared) {
            member.run_id = prepared.run_id;
            refusals.set(prepared.run_id, this.toResult(prepared, ""));
          }
        } else {
          member.run_id = prepared.meta.run_id;
          member.state = prepared.meta.state;
          if (prepared.meta.project_policy) member.project_policy = prepared.meta.project_policy;
          runs.set(prepared.meta.run_id, prepared);
        }
      }
      saved = await save();
    }
    if (members.some(m => m.state === "pending")) {
      for (const m of members) if (m.state === "pending") Object.assign(m, batchFailure("deadline_exceeded"));
      // Past the deadline by now: a short budget of its own, so other readers see the outcome, not "pending".
      await save(this.now() + 500);
      if (members.every(m => !m.run_id)) return batchFailure("deadline_exceeded");
    }
    await this.within(Promise.all([...runs.values()].map(run => run.done)), Math.min(at, this.now() + (wait_s ?? this.setup.config.defaults.wait_s) * 1000), () => undefined);
    if (this.now() < at) {
      try {
        return await this.batchView(batch_id, { deadlineAt: at });
      } catch (error) {
        if (!(error instanceof PolicyError && error.reason === "deadline_exceeded")) throw error;
      }
    }
    // Waiting or reading exhausted the deadline. Use only results already in memory.
    return batchReply(batch_id, members.map(member => {
      if (!member.run_id) return member;
      const run = runs.get(member.run_id);
      const result = run?.result ?? refusals.get(member.run_id);
      const state = run?.meta.state ?? "failed";
      const reason = run?.meta.reason ?? member.reason;
      return { ...member, state, reason, ...(result && { result: resultWire({ state, reason }, member.run_id, result) }) };
    }));
  }

  async batchView(batch_id: string, options: Deadline) {
    if (!validId.test(batch_id)) return batchFailure("not_found");
    const record = await this.bounded(readJson<BatchRecord>(join(this.stateDir, "batches", batch_id + ".json")), options);
    if (!record || record.batch_id !== batch_id || !Array.isArray(record.members)
      || record.members.some(m => m.run_id !== undefined && (typeof m.run_id !== "string" || !validId.test(m.run_id)))) return batchFailure("not_found");
    const members = await Promise.all(record.members.map(async (member): Promise<BatchMember> => {
      const id = member.run_id;
      // A reader can beat the final rename, or the admitting process can exit with pending members.
      // The grace covers an admission accepted just before the deadline whose record write is still queued.
      if (!id) return member.state === "pending" && this.now() >= record.admission_deadline + BATCH_GRACE_MS
        ? { ...member, ...batchFailure("deadline_exceeded") } : member;
      const run = await this.get(id, options);
      if (!run) return { ...member, ...batchFailure("not_found") };
      const result = terminal(run.state) ? await this.result(id, options) : undefined;
      if (terminal(run.state) && !result) throw new PolicyError("deadline_exceeded", "result unavailable");
      return { ...member, state: run.state, reason: run.reason, ...(result && { result: resultWire(run, id, result) }) };
    }));
    return batchReply(batch_id, members);
  }

  async batchStatus(batch_id: string, wait_s: number, options: Deadline) {
    const at = this.deadline(options);
    const duration = Math.min(at - this.now(), Math.max(0, Math.min(wait_s, 50)) * 1000);
    const stop = performance.now() + duration;
    let latest: Awaited<ReturnType<RunManager["batchView"]>> = batchFailure("deadline_exceeded");
    do {
      try {
        latest = await this.batchView(batch_id, { deadlineAt: at });
      } catch (error) {
        if (!(error instanceof PolicyError && error.reason === "deadline_exceeded")) throw error;
        break;
      }
      const remaining = stop - performance.now();
      if (latest.state !== "running" || remaining <= 0) break;
      await sleep(Math.min(250, remaining));
    } while (this.now() < at);
    return latest;
  }

  /** Admission for the batch and chained-review callers, which never send dry_run. */
  private async prepare(...args: Parameters<RunManager["prepareRun"]>) {
    const prepared = await this.check(...args);
    if (prepared && "dry_run" in prepared) throw new Error("dry run outside start");
    return prepared;
  }

  /** Admission, real or dry (#65). */
  private async check(...args: Parameters<RunManager["prepareRun"]>) {
    this.preparing++;
    try {
      return await this.prepareRun(...args);
    } finally {
      this.preparing--;
    }
  }

  private async prepareRun(
    request: z.output<typeof runRequestSchema>, at: number, expired: () => boolean,
    link?: { review_of: string; exclude: string[]; policy?: ProjectPolicy; project?: Run["project"]; project_policy?: Meta["project_policy"] },
  ) {
    const review_of = link?.review_of;
    const { adapters } = this.setup;
    // The owner's config until the project policy has loaded; the effective one after it (#38).
    let config = this.setup.config;
    let project: Run["project"];
    let policy: ProjectPolicy | undefined;
    let project_policy: Meta["project_policy"];
    const run_id = randomUUID();
    const runDir = this.dir(run_id);
    const { kind, prompt } = request;
    // A dry run checks admission and answers: no reconcile, no worktree, no lock, no record, nothing queued (#65).
    const dry = request.dry_run === true;
    // Resolved inside the try below, so a missing one is a recorded refusal that names no backend (#38).
    let backend = "";
    // Recomputed once the project policy has loaded: it may lower the default (#38).
    let timeout_s = request.timeout_s ?? config.policy.default_timeout_s;
    const role = request.role ?? (kind === "implement" ? "worker" : kind === "review" ? "reviewer" : "explorer");
    // Recorded only when it names a known backend: anything else may be caller text, and runs_list is shared.
    const review_by = request.review_by !== undefined && adapters.has(request.review_by) ? request.review_by : undefined;
    // Recorded only once resolved: a refused raw path is caller input, and runs_list is shared.
    let cwd = "";
    let model: ReturnType<typeof resolveModel> = { model: "" };
    let gate: Refusal["gate"];
    let reason: string;
    let release: Run["release"];
    let made: Created | undefined;
    let created = false;
    let marked = false;
    let accepted = false;
    try {
      if (this.closed) return { reason: "server_exiting" };
      // The cwd resolves once, under the owner's policy; the project policy is read from it and checked against the
      // same resolved path, so a second resolution can never land in another checkout (#38).
      const resolved = await resolveCwd(request.cwd, config);
      cwd = resolved;
      if (link) {
        // The parent's project restrictions over the owner's current config: a backend the owner disabled meanwhile
        // stays disabled for the review.
        ({ policy, project, project_policy } = link);
        if (policy) config = effectiveConfig(config, policy.value, policy.top);
      }
      else {
        try {
          const loaded = await loadProjectPolicy(resolved, config);
          ({ config, project, policy } = loaded);
          project_policy = loaded.state;
        } catch (error) {
          if (error instanceof PolicyError && error.reason === "project_policy_invalid") project_policy = "invalid";
          throw error;
        }
      }
      if (project_policy === "applied") await checkProtected(resolved, config);
      timeout_s = request.timeout_s ?? config.policy.default_timeout_s;
      backend = request.backend ?? config.defaults.roles[role] ?? config.defaults.kinds[kind] ?? "";
      if (!backend) throw new PolicyError("backend_required", "no backend given and no default configured");
      if (timeout_s > config.policy.max_timeout_s) throw new PolicyError("invalid_timeout", "timeout exceeds policy");
      const depth = checkDepth(process.env, config);
      await this.ready;
      if (kind === "implement" && !dry) await this.reconcile({ deadlineAt: at });
      if (expired()) return;
      const adapter = adapters.get(backend);
      if (!adapter || config.backends[backend]?.enabled === false) {
        throw new PolicyError("backend_unavailable", "backend is unavailable");
      }
      if (request.review_by !== undefined) {
        if (kind !== "implement") throw new PolicyError("review_unsupported", "review_by is only for implement runs");
        if (request.review_by === backend) throw new PolicyError("review_same_backend", "the reviewer must be another backend");
        if (!review_by || config.backends[review_by]?.enabled === false) {
          throw new PolicyError("review_backend_unavailable", "the review backend is unavailable");
        }
      }
      // Version gate, before a worktree is locked. A hung CLI ends with the deadline.
      // A run that writes always asks the binary again; the read-only kinds may use the cache.
      // The run is bound to this path, so the checked version is the one that runs (#59).
      let path: string | undefined;
      try {
        path = adapter.binary();
      } catch {}
      // No binary found: nothing can be checked, and allow_unverified covers an unchecked version, not a missing file (#77).
      if (path === undefined) throw new PolicyError("binary_not_found", "backend binary not found");
      const binaryIdentity = fileIdentity(path);
      const lookup = kind === "implement" ? adapter.version(path).catch(() => undefined) : this.version(adapter, path);
      const installed = await this.within(lookup, at, () => null);
      if (installed === null) return;
      const probes = readProbesOrEmpty(this.stateDir)[backend] as BackendProbe | undefined;
      // A transport with a protocol handshake (agy on ACP) is gated by it, not by the CLI version, and allow_unverified
      // does not cover a mismatch: an unknown protocol cannot be trusted to ask before acting (#87).
      const handshake = adapter.handshake && await this.within(adapter.handshake(path).catch(() => undefined), at, () => null);
      if (handshake === null) return;
      if (adapter.handshake && handshake !== adapter.testedHandshake) {
        gate = { ...(installed && validVersion.test(installed) && { installed_version: installed }), state: "failed" };
        throw new PolicyError("backend_unverified", "backend handshake did not pass the gate");
      }
      const state = adapter.handshake ? "verified" : gateState(installed, adapter.testedVersion, probes);
      if (state !== "verified" && !(config.backends[backend]?.allow_unverified && kind !== "implement")) {
        gate = {
          ...(installed && validVersion.test(installed) && { installed_version: installed }),
          ...(validVersion.test(adapter.testedVersion) && { tested_version: adapter.testedVersion }),
          state,
        };
        throw new PolicyError("backend_unverified", "backend version did not pass the gate");
      }
      if (request.worktree !== undefined) {
        if (kind !== "implement") throw new PolicyError("worktree_unsupported", "worktree is only for implement runs");
        if (dry) await checkWorktreeBase({ source: cwd, base: request.worktree, config, offline: true });
        else {
          made = await createWorktree({ source: cwd, runId: run_id, kind, base: request.worktree, config, stateDir: this.stateDir });
          cwd = made.path;
        }
      }
      // A new worktree is on a fresh branch with an empty index, so a dry run has nothing more to check there.
      const workspace = dry && request.worktree !== undefined ? { workspace_unverified: false as const, lock: undefined, release: undefined }
        : await checkWorkspace(kind, cwd, config, { ...this.owner, run_id }, dry ? { probe: true } : undefined);
      release = workspace.workspace_unverified ? undefined : workspace.release;
      model = resolveModel(config, role, backend, request);
      const roleSettings = config.roles[role]!;
      const settings = roleSettings[backend];
      const caps = capFor(kind, backend, settings, request);
      const spec: RunSpec = {
        // A dry run has no prompt; its spec only feeds the checks below and never reaches an adapter's start.
        kind, prompt: prompt ?? "", cwd, role, instructions: roleContract(role, kind, request.output_schema !== undefined), ...model, ...caps, agent: request.agent ?? settings.agent,
        profile: settings.profile, output_schema: request.output_schema, resume_session: request.resume_session,
        review_target: request.review_target, timeout_s, env: {}, child_mcp: roleSettings.child_mcp,
        depth: depth + 1, runDir, binary: path,
        credential_paths: [...new Set([...config.policy.credential_paths, ...config.policy.extra_credential_paths])],
      };
      spec.child_mcp = childMcp(roleSettings, kind, adapter.capabilities(spec).mcp_allowlist);
      await checkGuards(backend, kind, config, { version: installed, guard: probeFor(probes, installed)?.guard });
      spec.env = childEnv(process.env, backend, config, depth, kind);
      if (dry) {
        if (expired()) return;
        if (this.closed) return { reason: "server_exiting" };
        return {
          dry_run: true, admitted: true, backend, kind, role, ...model, timeout_s, caps, would_queue: this.wouldQueue(backend, role, project),
          ...(project_policy && { project_policy }), ...(request.worktree !== undefined && { worktree: "new" as const }),
          ...(review_by && { review_by }),
        } satisfies DryReply as DryReply;
      }
      // A chained review reads the parent's created worktree: its copied files stay out of these snapshots too (#35).
      const exclude = [...made?.placed ?? [], ...link?.exclude ?? []];
      const before = await snapshot(cwd, exclude);
      if (expired()) return;
      const meta: Meta = {
        run_id, request: { backend, kind, cwd, role, timeout_s, ...(review_by && { review_by }) }, ...model,
        tier: request.tier, escalated_from: request.escalated_from, caps, state: "queued",
        // Codex's native review takes a target or instructions, never both (ReviewTarget), so the prompt is dropped.
        ...(backend === "codex" && kind === "review" && request.review_target && { prompt_ignored: true as const }),
        ...(made && { worktree: { path: made.path, branch: made.branch } }), ...(review_of && { review_of }),
        ...(project_policy && { project_policy }), created_at: this.now(), owner: this.owner, server_id: this.serverId,
        worktree_lock: workspace.workspace_unverified ? undefined : workspace.lock,
      };
      await mkdir(runDir, { mode: 0o700 });
      created = true;
      await writeFile(join(runDir, "events.ndjson"), "", { mode: 0o600 });
      await atomicMeta(runDir, meta);
      // Before the last checks, so the map, the queue and acceptance below follow with no await between them.
      await markActive(this.stateDir, run_id);
      marked = true;
      if (expired()) return;
      if (this.closed) return { reason: "server_exiting" };
      let resolveDone!: () => void;
      let resolveStopStarted!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      const stopStarted = new Promise<void>((resolve) => { resolveStopStarted = resolve; });
      const run: Run = {
        meta, adapter, spec, before, exclude, release, version: installed, binaryIdentity, transientErrors: [], toolCalls: 0, policy, project,
        writes: Promise.resolve(), done, resolveDone, stopStarted, resolveStopStarted,
      };
      this.active.set(run_id, run);
      this.queue.push(run);
      accepted = true;
      this.drain();
      return run;
    } catch (error) {
      if (expired()) return;
      if (this.closed) return { reason: "server_exiting" };
      if (!(error instanceof PolicyError)) {
        // The cause goes to the owner's debug log only; the reply keeps its fixed code (#67).
        await debugLog(this.stateDir, "admission", error, run_id, request.prompt);
        return { reason: "preflight_failed" };
      }
      reason = error.reason;
    } finally {
      if (!accepted) {
        if (marked) await clearActive(this.stateDir, run_id).catch(() => {});
        // Remove a created worktree while its lock is still held, so no run can start in it meanwhile.
        await made?.rollback();
        await release?.();
        if (created) await rm(runDir, { recursive: true, force: true });
      }
    }
    if (expired()) return;
    if (this.closed) return { reason: "server_exiting" };
    if (["deadline_exceeded", "server_exiting", "invalid_request"].includes(reason)) return { reason };
    if (dry) {
      return { dry_run: true, admitted: false, reason, ...(gate && { gate }), ...(project_policy && { project_policy }) } satisfies DryReply as DryReply;
    }
    const now = this.now();
    try {
      await this.refuse(runDir, {
        run_id, request: { backend, kind, cwd, role, timeout_s, ...(review_by && { review_by }) }, model: model.model,
        state: "failed", reason, refused: true, gate, ...(review_of && { review_of }), ...(project_policy && { project_policy }),
        created_at: now, finished_at: now,
        owner: this.owner, server_id: this.serverId,
      });
    } catch (error) {
      await debugLog(this.stateDir, "refusal_record", error, run_id, request.prompt);
      return { reason: "preflight_failed" };
    }
    if (expired() || this.closed) {
      await rm(runDir, { recursive: true, force: true });
      return expired() ? undefined : { reason: "server_exiting" };
    }
    return { run_id, reason, refused: true as const, ...(gate && { gate }), ...(project_policy && { project_policy }) };
  }

  private async refuse(runDir: string, meta: Meta): Promise<void> {
    await this.ready;
    await mkdir(runDir, { mode: 0o700 });
    try {
      await atomicMeta(runDir, meta);
    } catch (error) {
      await rm(runDir, { recursive: true, force: true });
      throw error;
    }
  }

  /** The installed version, cached for a short time so that each run does not spawn the CLI for it. */
  private version(adapter: Adapter, path: string | undefined): Promise<string | undefined> {
    let cached = this.versions.get(adapter);
    // A new path, or another file at the same path, is another program: its version is asked at once (#59).
    const key = path === undefined ? undefined : `${path}\0${fileIdentity(path)}`;
    if (!cached || cached.key !== key || this.now() >= cached.until) {
      const entry = { key, until: this.now() + VERSION_TTL_MS, value: adapter.version(path).catch(() => undefined) };
      this.versions.set(adapter, entry);
      // A failed lookup is asked again.
      void entry.value.then((found) => { if (!found) this.versions.delete(adapter); });
      cached = entry;
    }
    return cached.value;
  }

  /**
   * Starts queued runs in order while under max_concurrent_runs. A run whose backend or role is at its own cap
   * (#38) keeps its place, and the runs behind it that are under their caps start meanwhile.
   */
  /** Whether a run of this backend, role and project is under its own caps (#38). */
  private fits(backend: string, role: string | undefined, project?: Run["project"]): boolean {
    return !this.blockedBy(backend, role, project);
  }

  /** The first of the run's own caps that is reached, in a fixed order (#66). */
  private blockedBy(backend: string, role: string | undefined, project?: Run["project"]): Exclude<WaitingOn, "global"> | undefined {
    const { policy } = this.setup.config;
    const count = (key: string) => this.runningBy.get(key) ?? 0;
    const backendCap = policy.max_concurrent_per_backend[backend];
    const roleCap = policy.max_concurrent_per_role[role as keyof typeof policy.max_concurrent_per_role];
    const projectCap = project?.cap;
    if (backendCap !== undefined && count(`backend:${backend}`) >= backendCap) return "backend";
    if (roleCap !== undefined && count(`role:${role}`) >= roleCap) return "role";
    if (projectCap !== undefined && count(`project:${project!.key}`) >= projectCap) return "project";
    return undefined;
  }

  /** Whether a run admitted now would wait in this server's queue (#65). Other servers' runs are not seen. */
  private wouldQueue(backend: string, role: string | undefined, project?: Run["project"]): boolean {
    return this.queue.length > 0 || this.running >= this.setup.config.policy.max_concurrent_runs || !this.fits(backend, role, project);
  }

  private drain(): void {
    const { policy } = this.setup.config;
    const count = (key: string) => this.runningBy.get(key) ?? 0;
    const free = (run: Run) => this.fits(run.meta.request.backend, run.spec.role, run.project);
    while (this.running < policy.max_concurrent_runs) {
      for (let i = this.queue.length - 1; i >= 0; i--) if (this.queue[i]!.stop) this.queue.splice(i, 1);
      const index = this.queue.findIndex(free);
      if (index === -1) break;
      const [run] = this.queue.splice(index, 1) as [Run];
      run.transientErrors = [...policy.transient_errors];
      // Every run in a git work tree counts for its project, capped or not, so a cap added later sees it (#38).
      const keys = [`backend:${run.meta.request.backend}`, `role:${run.spec.role}`, ...run.project ? [`project:${run.project.key}`] : []];
      for (const key of keys) this.runningBy.set(key, count(key) + 1);
      this.running++;
      void this.execute(run).finally(() => {
        // Emptied keys go, so a long-lived server doesn't keep every checkout path.
        for (const key of keys) {
          if (count(key) <= 1) this.runningBy.delete(key);
          else this.runningBy.set(key, count(key) - 1);
        }
        this.running--;
        this.drain();
      }).catch((error) => debugLog(this.stateDir, "run_execution", error, run.meta.run_id, run.spec.prompt));
    }
    // Each run still queued records why, written only on a change (#66). A run that fits waits for a slot.
    for (const run of this.queue) {
      if (run.stop) continue;
      const waiting = this.running >= policy.max_concurrent_runs ? "global"
        : this.blockedBy(run.meta.request.backend, run.spec.role, run.project) ?? "global";
      if (waiting !== run.meta.waiting_on) this.advise(run, waiting);
    }
  }

  /** A bookkeeping write: a failure is retried by the next drain() and never breaks the run's later writes. */
  private advise(run: Run, waiting: WaitingOn): void {
    run.meta.waiting_on = waiting;
    const meta = { ...run.meta };
    // Only the newest reason's failure resets it: an older one failing must not erase a newer value.
    const n = run.advised = (run.advised ?? 0) + 1;
    run.writes = run.writes.then(() => atomicMeta(run.spec.runDir, meta).catch((error) => {
      if (run.advised === n && run.meta.waiting_on === waiting) run.meta.waiting_on = undefined;
      return debugLog(this.stateDir, "meta_write", error, run.meta.run_id, run.spec.prompt);
    }));
  }

  private persist(run: Run, changes: Partial<Meta>): Promise<void> {
    Object.assign(run.meta, changes);
    const meta = { ...run.meta };
    run.writes = run.writes.then(() => atomicMeta(run.spec.runDir, meta));
    return run.writes;
  }

  private async execute(run: Run): Promise<void> {
    const timer = setTimeout(() => this.requestStop(run, "timed_out"), run.spec.timeout_s * 1000).unref();
    try {
      await this.persist(run, { state: "running", started_at: this.now(), waiting_on: undefined });
      let outcome = emptyOutcome("failed");
      const record = (event: RunEvent) => {
        if (run.finishing) return;
        if (event.type === "tool_call") run.toolCalls++;
        // A lost event line is not worth the run; a failed meta write before it still rejects the chain.
        run.writes = run.writes.then(() =>
          appendFile(join(run.spec.runDir, "events.ndjson"), `${JSON.stringify(event)}\n`).catch((error) => {
            // Once per run: a full disk must not flood the debug log.
            if (run.eventLost) return;
            run.eventLost = true;
            return debugLog(this.stateDir, "event_append", error, run.meta.run_id, run.spec.prompt);
          }));
        void run.writes.catch(() => {});
      };
      while (!run.stop) {
        try {
          // The binary may have changed while the run was queued, or before a retry: a file replaced at the same path
          // is another program (#59).
          if ((run.spec.binary && fileIdentity(run.spec.binary) !== run.binaryIdentity) || (run.spec.kind === "implement"
            && (await run.adapter.version(run.spec.binary).catch(() => undefined) !== run.version
              || (run.adapter.handshake && await run.adapter.handshake(run.spec.binary).catch(() => undefined)
                !== run.adapter.testedHandshake)))) {
            outcome = emptyOutcome("failed", "backend_unverified");
            break;
          }
          if (run.stop) break;
          const handle = await run.adapter.start(run.spec, record);
          run.handle = handle;
          void handle.done.catch(() => {});
          await this.persist(run, {
            pgid: handle.pid,
            pgid_start_time: handle.pid ? processIdentity(handle.pid)?.start_time : undefined,
          });
          // A handle that arrives after shutdown gave up on the run is killed at once.
          if (this.closed && run.finishing) await stopGroup(run.meta.pgid, run.meta.pgid_start_time, 0);
          if (run.stop) this.stopHandle(run);
          outcome = await (run.stop ? run.stopping!.then(() => emptyOutcome(run.stop!)) : Promise.race([
            handle.done,
            run.stopStarted.then(() => run.stopping!).then(() => emptyOutcome(run.stop!)),
          ]));
        } catch (error) {
          // Chained into the run's writes, which finish awaits: a slow log must not run into the run's timeout.
          run.writes = run.writes.finally(() => debugLog(this.stateDir, "adapter", error, run.meta.run_id, run.spec.prompt));
          outcome = emptyOutcome("failed", error instanceof UnsupportedError
            ? `unsupported: ${error.message}` : error instanceof Error ? error.message : undefined);
          if (outcome.error) record({ t: this.now(), type: "error", text: outcome.error });
        }
        const failure = outcome.status === "failed" || (outcome.status === "succeeded" && outcome.exit_code !== 0);
        const error = outcome.error;
        // A sign-in or quota failure is never retried, whatever a transient pattern says (#89).
        if (run.stop || run.meta.retried || !failure || !error || outcome.failure ||
          !run.transientErrors.some((pattern) => error.includes(pattern))) break;
        if (run.handle) await stopGroup(run.meta.pgid, run.meta.pgid_start_time, this.killAfterMs);
        run.handle = undefined;
        await this.persist(run, { retried: true, pgid: undefined, pgid_start_time: undefined });
      }
      clearTimeout(timer);
      if (!run.stop) run.settled = true;
      // Processes the run left behind are stopped before the final snapshot (#59). Best effort: only a group whose
      // leader's start time was recorded can be told apart from a reused pgid.
      if (!run.stop && run.meta.pgid) {
        const stopped = process.platform === "linux" && run.meta.pgid_start_time
          ? await stopGroup(run.meta.pgid, run.meta.pgid_start_time, 2_000).then(() => true, () => false) : false;
        if (!stopped) record({ t: this.now(), type: "error", text: "cleanup_unverified" });
      }
      await this.finish(run, outcome);
    } finally {
      clearTimeout(timer);
      // Not awaited: the review needs a slot of its own, and this run would hold one while it waits (#35).
      if (run.reviewing) void this.followReview(run).catch((error) => debugLog(this.stateDir, "follow_review", error, run.meta.run_id, run.spec.prompt));
      else await this.dispose(run);
    }
  }

  private requestStop(run: Run, status: Stopped): void {
    if (run.meta.state === "reviewing" || ((run.finishing || run.settled) && !terminal(run.meta.state))) {
      // The implementer is done (or finishing): stop a review it may chain; followReview() ends the run (#35).
      run.reviewStop ??= status;
      if (run.review) this.requestStop(run.review, status);
      return;
    }
    if (run.stop || run.finishing || run.settled || terminal(run.meta.state)) return;
    run.stop = status;
    const queued = run.meta.state === "queued";
    void this.persist(run, { state: "cancelling", waiting_on: undefined }).catch(() => {});
    if (queued) {
      this.queue.splice(this.queue.indexOf(run), 1);
      void this.finish(run, emptyOutcome(status)).finally(() => this.dispose(run)).catch(() => {});
    } else if (run.handle) {
      this.stopHandle(run);
    }
  }

  private stopHandle(run: Run): void {
    if (run.stopping) return;
    const handle = run.handle!;
    // Graceful cancel first (bounded: the handle may wait on exit itself), then TERM/KILL the group.
    const graceful = Promise.resolve().then(() => handle.cancel()).catch(() => {});
    run.stopping = this.within(graceful, this.now() + this.killAfterMs, () => undefined)
      .then(() => stopGroup(run.meta.pgid, run.meta.pgid_start_time, this.killAfterMs));
    void run.stopping.catch(() => {});
    run.resolveStopStarted();
  }

  private async finish(run: Run, outcome: BackendOutcome): Promise<void> {
    await run.stopping;
    const after = await snapshot(run.spec.cwd, run.exclude).catch((): Snapshot => ({ workspace_unverified: true }));
    const files = await changedFiles(run.spec.cwd, run.before, after).catch(() => []);
    // Only a run that would otherwise succeed waits for its schema. The check runs before `finishing`, so a stop during
    // it is handled like a stop during the snapshot above (#82).
    const schema = run.spec.output_schema && !run.stop && verdict(run.before, after, outcome, run.spec.kind).status === "succeeded"
      ? await schemaMatch(run.spec.output_schema, outcome.structured_output, this.schemaLimitMs) : undefined;
    run.finishing = true;
    await run.stopping;
    if (run.stop) outcome = { ...outcome, status: run.stop };
    // A classified failure returns no answer: a signed-out reply can carry account text (#89).
    const failure = outcome.status === "failed" ? outcome.failure : undefined;
    if (failure) outcome = { ...outcome, final_text: "", structured_output: undefined };
    const decision = verdict(run.before, after, outcome, run.spec.kind, schema);
    const session = outcome.session_id ?? run.handle?.sessionId();
    const prompt = run.spec.prompt;
    await run.writes;
    if (!failure) await writeFile(join(run.spec.runDir, "final.md"), outcome.final_text, { mode: 0o600 });
    const before = run.before;
    const has_diff = files.length > 0 && !before.workspace_unverified && !after.workspace_unverified
      && await captureDiff(["git", "-C", run.spec.cwd, ...GIT_SAFE, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M",
        before.tree, after.tree, "--"], join(run.spec.runDir, "diff.patch"));
    const review_by = run.meta.request.review_by;
    const chained = review_by !== undefined && decision.status === "succeeded" && has_diff;
    // A chained review keeps the lock, so no other implement changes the tree it reads.
    if (!chained) await run.release?.();
    const result: ResultFields = {
      ...(failure ? { error: failure, hint: failureHint(failure, run.meta.request.backend) }
        : outcome.error && { error: errorCode(outcome.error, run.transientErrors) }),
      // A short prompt is common text: redacting it would mangle answers that merely contain it (#59).
      structured_output: [...prompt].length >= 32 ? redactPrompt(outcome.structured_output, prompt) : outcome.structured_output,
      usage: outcome.usage && Object.fromEntries(
        tokenFields
          .filter((key) => Number.isFinite(outcome.usage?.[key]))
          .map((key) => [key, outcome.usage?.[key]]),
      ),
      changed_files: files,
      tool_calls: run.toolCalls,
    };
    const meta: Meta = {
      ...run.meta,
      state: chained ? "reviewing" : decision.status, reason: decision.reason, verdict: decision,
      ...(!chained && { finished_at: this.now() }),
      session_id: session, result, ...(has_diff && { has_diff: true as const }),
      ...(review_by !== undefined && !chained && {
        review: { state: "skipped" as const, reason: decision.status === "succeeded" ? "no_diff" : "implement_not_succeeded" },
      }),
    };
    await atomicMeta(run.spec.runDir, meta);
    run.meta = meta;
    if (!chained) run.persisted = true;
    if (chained) run.reviewing = true;
    else run.result = this.toResult(meta, outcome.final_text);
  }

  /**
   * Runs the review chained to a reviewing implement run, then ends that run with its own verdict (#35).
   * The only place that finalizes it: the lock is released after the review run has stopped.
   */
  private async followReview(run: Run): Promise<void> {
    const backend = run.meta.request.review_by!;
    let child: Run | undefined;
    let review: Review = { backend, state: "cancelled", reason: "cancelled" };
    try {
      if (!run.reviewStop) {
        const diff = await readFile(join(run.spec.runDir, "diff.patch"), "utf8");
        const prompt = reviewPrompt(run.spec.prompt, run.meta.result?.changed_files ?? [], diff);
        const at = this.now() + 45_000;
        const request = runRequestSchema.parse({
          backend, kind: "review", role: "reviewer", prompt, cwd: run.spec.cwd, wait_s: 0,
        });
        // A stop asked for meanwhile counts as expiry, so the review is never queued.
        const prepared = await this.prepare(request, at, () => this.now() >= at || !!run.reviewStop, {
          review_of: run.meta.run_id, exclude: run.exclude,
          policy: run.policy, project: run.project, project_policy: run.meta.project_policy,
        });
        if (!prepared && run.reviewStop) review = { backend, state: "cancelled", reason: "cancelled" };
        else if (!prepared || "reason" in prepared) {
          const run_id = prepared && "run_id" in prepared ? prepared.run_id : undefined;
          review = { ...(run_id && { run_id }), backend, state: "failed", reason: prepared?.reason ?? "deadline_exceeded" };
        } else {
          child = prepared;
          run.review = child;
          const run_id = child.meta.run_id;
          await this.persist(run, { review: { run_id, backend, state: "queued" } });
          if (run.reviewStop) this.requestStop(child, run.reviewStop);
          await child.done;
          const result = await this.result(run_id);
          review = {
            run_id, backend, state: child.meta.state, ...(child.meta.reason && { reason: child.meta.reason }),
            ...(result && { final_text: result.final_text }),
            ...(result?.truncated && { truncated: true as const, final: result.final }),
            // A reviewer that is signed out or out of quota says so here too (#89).
            ...(result?.hint && { error: result.error, hint: result.hint }),
          };
        }
      }
    } catch (error) {
      await debugLog(this.stateDir, "review_chain", error, run.meta.run_id, run.spec.prompt);
      if (child) {
        this.requestStop(child, "cancelled");
        await child.done;
      }
      review = { ...(child && { run_id: child.meta.run_id }), backend, state: "failed", reason: "review_failed" };
    }
    try {
      await run.writes.catch(() => {});
      const text = await readFile(join(run.spec.runDir, "final.md"), "utf8").catch(() => "");
      // In memory first: if the write fails, dispose() must not turn the implement verdict into run_store_failed.
      Object.assign(run.meta, { state: run.meta.verdict!.status, finished_at: this.now(), review });
      run.result = this.toResult(run.meta, text);
      await atomicMeta(run.spec.runDir, { ...run.meta });
      run.persisted = true;
    } finally {
      await run.release?.().catch(() => {});
      await this.dispose(run);
    }
  }

  private async dispose(run: Run): Promise<void> {
    try {
      if (!terminal(run.meta.state)) {
        if (run.handle) this.stopHandle(run);
        await run.stopping;
        await run.release?.();
        const decision: Verdict = { status: "failed", reason: "run_store_failed", workspace_unverified: true };
        await atomicMeta(run.spec.runDir, Object.assign(run.meta, {
          state: "failed", reason: decision.reason, verdict: decision, finished_at: this.now(),
        }));
        run.persisted = true;
      }
    } finally {
      await clearActive(this.stateDir, run.meta.run_id).catch(() => {});
      this.active.delete(run.meta.run_id);
      if (run.persisted) this.announce(run.meta);
      run.resolveDone();
    }
  }

  async cancel(id: string, options: Deadline) {
    const at = this.deadline(options);
    const run = this.active.get(id);
    if (!run) {
      const meta = await this.get(id, options);
      return meta ? { run_id: id, state: meta.state, ...(terminal(meta.state) ? {} : { reason: "run_not_owned" }) }
        : undefined;
    }
    if (this.now() >= at) return { run_id: id, state: run.meta.state };
    // The backend already ended on its own and the run is cleaning up: its outcome stands, and a review it would chain
    // is stopped (#63). It still waits like any cancel, so a caller that stops every run sees the real end state.
    if (run.settled && !run.stop && run.meta.state === "running") {
      this.requestStop(run, "cancelled");
      const state = await this.within(run.done.then(() => run.meta.state), at, () => run.meta.state);
      return { run_id: id, state, reason: "run_finished" };
    }
    this.requestStop(run, "cancelled");
    const state = await this.within(run.done.then(() => run.meta.state), at,
      () => terminal(run.meta.state) || run.meta.state === "reviewing" ? run.meta.state : "cancelling" as const);
    return { run_id: id, state };
  }

  async send(id: string, message: string, how: "steer" | "follow_up", options: Deadline) {
    const at = this.deadline(options);
    const run = this.active.get(id);
    if (!run) {
      const meta = await this.get(id, options);
      if (!meta) return;
      const done = terminal(meta.state) || meta.state === "reviewing";
      return { run_id: id, state: meta.state, error: done ? "run_finished" : "run_not_owned" };
    }
    const answer = (error?: string) => ({ run_id: id, state: run.meta.state, ...(error && { error }) });
    if (terminal(run.meta.state) || run.stop || run.finishing) return answer("run_finished");
    if (!run.adapter.capabilities(run.spec)[how]) return answer("unsupported");
    const handle = run.handle;
    if (!handle) return answer("not_running");
    if (this.now() >= at) return answer("deadline_exceeded");
    // Fixed words only: a backend's rejection can quote its own protocol or the message.
    const sent = handle.send(message, how).then(() => undefined,
      (error: unknown) => error instanceof UnsupportedError ? "unsupported" : "not_accepting_input");
    return answer(await this.within(sent, at, () => "deadline_exceeded"));
  }

  /** Undefined means there is no such run; a read that is too slow throws instead. */
  async get(id: string, options?: Partial<Deadline>) {
    if (!validId.test(id)) return;
    const read = async () => {
      const meta = await this.meta(id);
      return meta && { ...summary(meta), caps: meta.caps, verdict: meta.verdict, session_id: meta.session_id };
    };
    return this.bounded(read(), options);
  }

  /** One page of a run's full event log, which holds transcript text. */
  async events(id: string, after: number, limit: number, options?: Partial<Deadline>) {
    if (!(await this.get(id, options))) return;
    const lines = await this.bounded(this.log(id), options);
    const events = lines.slice(after, after + limit).map((line) => JSON.parse(line) as RunEvent);
    const next = after + events.length;
    return { events, total: lines.length, ...(next < lines.length && { next }) };
  }

  /** Stops every run this server owns, because the stdio server is going away. */
  async shutdown(options: Deadline): Promise<void> {
    this.closed = true;
    // All stops are requested before any slot frees up, so no queued run starts.
    await Promise.allSettled([...this.active.keys()].map((id) => this.cancel(id, options)));
    // Chained reviews first: a reviewing parent's lock may go only after its review's process is gone (#35).
    const runs = [...this.active.values()];
    await Promise.allSettled(runs.filter((run) => run.meta.review_of).map((run) => this.abandon(run)));
    await Promise.allSettled(runs.filter((run) => !run.meta.review_of).map((run) => this.abandon(run)));
  }

  /** A run that outlasted the shutdown budget is killed and recorded now, because this process is about to exit. */
  private async abandon(run: Run): Promise<void> {
    if (terminal(run.meta.state)) return;
    if (run.meta.state === "reviewing") {
      // The implementer is done: end with its own verdict once the review's process is gone.
      if (run.review) {
        await this.abandon(run.review);
        // abandon() sends KILL without waiting; give the review's process a moment to be gone before the lock goes.
        const gone = run.review.handle?.done.then(() => undefined, () => undefined) ?? Promise.resolve();
        await this.within(gone, this.now() + 500, () => undefined);
      }
      await run.release?.();
      Object.assign(run.meta, {
        state: run.meta.verdict!.status, finished_at: this.now(),
        review: { ...run.meta.review, backend: run.meta.request.review_by, state: "cancelled", reason: "cancelled" },
      });
      const meta = { ...run.meta };
      run.writes = run.writes.catch(() => {}).then(() => atomicMeta(run.spec.runDir, meta));
      const written = await run.writes.then(() => true, () => false);
      await clearActive(this.stateDir, run.meta.run_id).catch(() => {});
      if (written) this.announce(run.meta);
      return;
    }
    run.stop ??= "cancelled";
    run.finishing = true;
    await stopGroup(run.meta.pgid, run.meta.pgid_start_time, 0);
    // The adapter's own cleanup may not get to run, and reaping skips finished runs.
    await rm(join(run.spec.runDir, "mcp.json"), { force: true }).catch(() => {});
    await run.release?.();
    const decision: Verdict = { status: "cancelled", reason: "cancelled", workspace_unverified: true };
    Object.assign(run.meta, { state: "cancelled", reason: decision.reason, verdict: decision, finished_at: this.now() });
    const meta = { ...run.meta };
    run.writes = run.writes.catch(() => {}).then(() => atomicMeta(run.spec.runDir, meta));
    await run.writes;
    await clearActive(this.stateDir, run.meta.run_id).catch(() => {});
    this.announce(run.meta);
  }

  /**
   * Tells the owner a run finished (#40): the on_finish command and the server's notice line. Once per run, after
   * its final record; never for a refusal, a chained review (its implement run speaks for it) or an unfinished run.
   * Never throws into the run lifecycle.
   */
  private announce(meta: Meta): void {
    if (!terminal(meta.state) || meta.refused || meta.review_of || this.announced.has(meta.run_id)) return;
    this.announced.add(meta.run_id);
    try {
      const { config, adapters } = this.setup;
      const fields = notifyFields(meta, new Set(adapters.keys()));
      if (config.notifications.on_finish) runOnFinish(config.notifications.on_finish, fields, config.notifications.timeout_s);
      this.onFinished?.(fields);
    } catch {
      // A notification is never worth a run.
    }
  }

  private async bounded<T>(task: Promise<T>, options?: Partial<Deadline>): Promise<T> {
    const late = Symbol();
    const found = await this.within(task, this.deadline(options), () => late);
    if (found === late) throw new PolicyError("deadline_exceeded", "the deadline passed");
    return found as T;
  }

  private async log(id: string): Promise<string[]> {
    const log = await readFile(join(this.dir(id), "events.ndjson"), "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return "";
    });
    const lines = log.split("\n");
    lines.pop(); // A concurrent append may still be writing its last line.
    return lines;
  }

  async status(id: string, options: Deadline & { after_event?: number; wait_s?: number; until?: "event" | "terminal" }) {
    const at = this.deadline(options);
    const duration = Math.min(at - this.now(), Math.min(50, Math.max(0, options.wait_s ?? 0)) * 1000);
    const cursor = Math.max(0, Math.floor(options.after_event ?? 0));
    let latest: Status | undefined;
    const poll = this.poll(id, cursor, performance.now() + duration, options.until ?? "event", (status) => { latest = status; });
    return this.within(poll, at, () => latest);
  }

  /** One line for a progress notification (#66): fixed words, counts and checked names only. */
  async describe(id: string): Promise<string | undefined> {
    const meta = await this.meta(id);
    if (!meta || !STATES.has(meta.state)) return;
    const waiting = meta.state === "queued" ? validWaiting(meta.waiting_on) : undefined;
    if (waiting) return `queued, waiting on ${waiting}`;
    if (!ACTIVE.has(meta.state)) return meta.state;
    const { tool_calls, last_tool } = progressOf(await this.log(id));
    return `${meta.state}, ${tool_calls} tool calls${last_tool ? `, last ${last_tool}` : ""}`;
  }

  private async poll(id: string, cursor: number, stop: number, mode: "event" | "terminal", update: (status: Status) => void) {
    let initial: RunState | undefined;
    do {
      const meta = await this.meta(id);
      if (!meta) return;
      const status: Status = {
        run_id: id, state: meta.state, reason: meta.reason, after_event: cursor, events: [],
        elapsed_s: ((meta.finished_at ?? this.now()) - meta.created_at) / 1000,
        ...(meta.review?.run_id && { review: { run_id: meta.review.run_id } }),
        ...(meta.project_policy && { project_policy: meta.project_policy }),
        ...(meta.state === "queued" && validWaiting(meta.waiting_on) && { waiting_on: meta.waiting_on }),
      };
      if (mode === "terminal") update(status);
      if (mode === "event" || terminal(meta.state) || performance.now() >= stop) {
        const lines = await this.log(id);
        // At most 100 per call; the cursor carries on from there.
        const events = lines.slice(cursor, cursor + 100).map((line) => {
          const event = JSON.parse(line) as RunEvent;
          const { t } = event;
          // The type is shown only when it is a plain word, as in the follow view (#66).
          const type = typeof event.type === "string" && eventType.test(event.type) ? event.type : "?";
          return {
            t, type,
            ...((event.type === "tool_call" || event.type === "tool_result") &&
              typeof event.name === "string" && toolName.test(event.name) && { name: event.name }),
          };
        });
        status.events = events;
        status.after_event += events.length;
        if (ACTIVE.has(meta.state)) status.progress = progressOf(lines);
        update(status);
        if (terminal(meta.state) || performance.now() >= stop ||
          (mode === "event" && (events.length || (initial && initial !== meta.state)))) return status;
      }
      initial = meta.state;
      await sleep(Math.min(25, Math.max(0, stop - performance.now())), undefined, { ref: false });
    } while (true);
  }

  private toResult({ run_id, verdict, reason, refused, gate, session_id, tier, escalated_from, prompt_ignored, has_diff, result, worktree, review, project_policy }:
    Pick<Meta, "run_id" | "verdict" | "reason" | "refused" | "gate" | "session_id" | "tier" | "escalated_from" |
      "prompt_ignored" | "has_diff" | "result" | "worktree" | "review" | "project_policy">, full: string): RunResult {
    const max = this.setup.config.policy.max_result_chars;
    const cut = full.length > max;
    const final_text = cut ? full.slice(0, max) : full;
    return {
      final_text, verdict, session_id, changed_files: [],
      ...(cut && { truncated: true as const, final: `agent-mcp://runs/${run_id}/final` }),
      ...(has_diff && { diff: `agent-mcp://runs/${run_id}/diff` }),
      ...result, tier, escalated_from, log: `agent-mcp://runs/${run_id}/events`,
      ...(!verdict && { reason }), ...(refused && { refused }), ...(gate && { gate }), ...(project_policy && { project_policy }), ...(prompt_ignored && { prompt_ignored }),
      ...(worktree && { worktree }), ...(review && { review }),
    };
  }

  async result(id: string, options?: Deadline) {
    const read = async () => {
      const meta = await this.meta(id);
      if (!meta || !terminal(meta.state)) return;
      const final_text = await readFile(join(this.dir(id), "final.md"), "utf8").catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return "";
      });
      return this.toResult(meta, final_text);
    };
    return this.within(read(), this.deadline(options), () => undefined);
  }

  /** The full final answer of a finished run, for the final resource; undefined when there is none. */
  async finalText(id: string): Promise<string | undefined> {
    return this.finishedFile(id, "final.md");
  }

  /** The stored diff of a finished run, for the diff resource; undefined when there is none. */
  async diffText(id: string): Promise<string | undefined> {
    return this.finishedFile(id, "diff.patch");
  }

  /** A file of a finished run of this store: a persisted terminal state, a matching id, regular files only. */
  private async finishedFile(id: string, name: string): Promise<string | undefined> {
    if (!validId.test(id)) return;
    const dir = join(this.directory, id);
    try {
      if (!(await lstat(join(dir, "meta.json"))).isFile() || !(await lstat(join(dir, name))).isFile()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return;
      throw error;
    }
    const meta = await this.meta(id);
    if (meta?.run_id !== id || !finished.has(meta.state)) return;
    return readFile(join(dir, name), "utf8").catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    });
  }

  /**
   * For `runs news` (#37): runs that aren't refusals or chained reviews, split into finished ones that ended after
   * `since` (newest first) and ones not finished yet, whose finished_at, once published, may be earlier than now.
   */
  async newsRecords(since: number): Promise<{ finished: Meta[]; pending: Meta[] }> {
    await this.ready;
    const records = (await this.records().catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    })).filter((meta) => !meta.refused && !meta.review_of);
    return {
      finished: records.filter((meta) => finished.has(meta.state) && typeof meta.finished_at === "number"
        && meta.finished_at > since).sort((a, b) => b.finished_at! - a.finished_at!),
      pending: records.filter((meta) => !finished.has(meta.state)),
    };
  }

  async list(options: Partial<Deadline> & { state?: RunState; limit?: number } = {}) {
    const read = async () => {
      await this.ready;
      const records = await this.records();
      return records.filter((meta) => !options.state || meta.state === options.state)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, Math.max(0, options.limit ?? 50))
        .map(summary);
    };
    return this.bounded(read(), options);
  }

  async report(options: Partial<Deadline> & { since: number; until: number }) {
    const deadlineAt = this.deadline(options);
    const read = async () => {
      await this.ready;
      const { since, until } = options;
      const groups = new Map<string, UsageGroup>();
      for (const meta of await this.records({ deadlineAt })) {
        if (!terminal(meta.state)) continue;
        const { finished_at, model, state, tier, escalated_from } = meta;
        const backend = meta.request?.backend;
        if (!["succeeded", "failed", "cancelled", "timed_out"].includes(state)
          || finished_at === undefined || !Number.isInteger(finished_at)
          || !Number.isFinite(new Date(finished_at).getTime())
          || typeof backend !== "string" || !backend || typeof model !== "string" || !model
          || (tier !== undefined && (typeof tier !== "string" || !validTier.test(tier)))
          || (escalated_from !== undefined && (typeof escalated_from !== "string" || !validId.test(escalated_from)))) {
          throw new Error("invalid terminal run metadata");
        }
        if (finished_at < since || finished_at >= until) continue;

        const key = JSON.stringify([backend, model, tier ?? null]);
        let group = groups.get(key);
        if (!group) {
          group = {
            backend, model, tier: tier ?? null, runs: 0, passed: 0, escalations: 0,
            tokens: {
              input_tokens: { sum: null, observed_runs: 0 },
              output_tokens: { sum: null, observed_runs: 0 },
              total_tokens: { sum: null, observed_runs: 0 },
            },
          };
          groups.set(key, group);
        }
        group.runs++;
        if (state === "succeeded") group.passed++;
        if (escalated_from !== undefined) group.escalations++;
        for (const field of tokenFields) {
          const value = meta.result?.usage?.[field];
          if (typeof value !== "number" || !Number.isInteger(value) || value < 0) continue;
          const total = group.tokens[field];
          total.sum = (total.sum ?? 0) + value;
          total.observed_runs++;
        }
      }
      return {
        since: new Date(since).toISOString(),
        until: new Date(until).toISOString(),
        groups: [...groups.values()].sort((a, b) =>
          compare(a.backend, b.backend) || compare(a.model, b.model) || compare(a.tier ?? "", b.tier ?? ""))
          .map((group) => ({ ...group, pass_rate: group.passed / group.runs, escalation_rate: group.escalations / group.runs })),
      };
    };
    return this.bounded(read(), { deadlineAt });
  }

  private async records(report?: Deadline): Promise<Meta[]> {
    const result: Meta[] = [];
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (report && this.now() >= report.deadlineAt) throw new PolicyError("deadline_exceeded", "the deadline passed");
      if (!entry.isDirectory() || !validId.test(entry.name)) continue;
      const meta = await this.meta(entry.name);
      if (report && meta?.refused === true) continue;
      if (meta?.run_id === entry.name) result.push(meta);
      else if (report && meta !== undefined) throw new Error("invalid run id in metadata");
    }
    return result;
  }

  /**
   * Removes finished runs and batches older than policy.retain_days, and config previews past their one hour, and
   * returns how many of each this call removed (#33, #59).
   * Keeps anything it can't prove is an old, finished run of this store: symlinks, bad names, odd metadata.
   */
  async prune(options: Partial<Deadline> & { dryRun?: boolean } = {}): Promise<{ runs: number; batches: number; previews: number }> {
    await this.ready;
    const at = this.deadline(options);
    // A preview is refused after an hour whatever retain_days says, so it goes even when that is 0.
    // Only files that are agent-mcp previews, by the preview reader's own schema. Imported here: configure.ts
    // reaches doctor.ts, which imports this module.
    const { previewSchema } = await import("./configure.ts");
    const previews = await this.pruneFiles("config-previews", at, options.dryRun, async (record) => {
      const preview = previewSchema.safeParse(record);
      return preview.success && this.now() - Date.parse(preview.data.created_at) > 3_600_000;
    });
    const days = this.setup.config.policy.retain_days;
    if (!days) return { runs: 0, batches: 0, previews };
    const cutoff = this.now() - days * 86_400_000;
    const runs = await this.pruneRuns(cutoff, at, options.dryRun);
    // After the runs: a batch goes once it is old and none of its members is still unfinished.
    const batches = await this.pruneFiles("batches", at, options.dryRun, async (record, id) => {
      if (record.batch_id !== id || typeof record.created_at !== "number" || record.created_at >= cutoff
        || !Array.isArray(record.members)) return false;
      for (const member of record.members as { run_id?: unknown }[]) {
        if (member?.run_id === undefined) continue;
        if (typeof member.run_id !== "string" || !validId.test(member.run_id)) return false;
        const meta = await this.meta(member.run_id);
        if (meta && !finished.has(meta.state)) return false;
      }
      return true;
    });
    return { runs, batches, previews };
  }

  /** Removes the `<id>.json` regular files of a state subdirectory whose JSON passes `expired`; counts them. */
  private async pruneFiles(
    name: string, at: number, dryRun: boolean | undefined,
    expired: (record: Record<string, unknown>, id: string) => Promise<boolean>,
  ): Promise<number> {
    const dir = join(this.stateDir, name);
    // Never follow a symlinked directory out of the store (#59).
    const found = await lstat(dir).catch(() => undefined);
    if (!found?.isDirectory()) return 0;
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("the run store could not be read");
    });
    let count = 0;
    for (const entry of entries) {
      if (this.now() >= at) break;
      const id = entry.name.slice(0, -".json".length);
      if (!entry.isFile() || !entry.name.endsWith(".json") || !validId.test(id)) continue;
      const record = await readJson<Record<string, unknown>>(join(dir, entry.name)).catch(() => undefined);
      if (!record || typeof record !== "object" || !(await expired(record, id).catch(() => false))) continue;
      if (dryRun || await unlink(join(dir, entry.name)).then(() => true, () => false)) count++;
    }
    return count;
  }

  private async pruneRuns(cutoff: number, at: number, dryRun: boolean | undefined): Promise<number> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("the run store could not be read");
    });
    let count = 0;
    for (const entry of entries) {
      if (this.now() >= at) break;
      if (!entry.isDirectory()) continue;
      // A claim a crashed or failed pass left behind: finish removing it. It is never counted.
      if (/^\.pruning-[A-Za-z0-9_-]{1,128}-[0-9a-f-]{36}$/.test(entry.name)) {
        if (!dryRun) await rm(join(this.directory, entry.name), { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (!validId.test(entry.name)) continue;
      const dir = join(this.directory, entry.name);
      const seen = await this.expired(dir, entry.name, cutoff);
      if (!seen) continue;
      if (dryRun) {
        count++;
        continue;
      }
      // The rename is the claim: when two servers prune at once, only one of them gets it.
      const claimed = join(this.directory, `.pruning-${entry.name}-${randomUUID()}`);
      try {
        await rename(dir, claimed);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write("agent-mcp: could not claim a run to prune\n");
        continue;
      }
      // Remove only what was checked: same directory (device and inode) and still an expired, finished run.
      const now = await this.expired(claimed, entry.name, cutoff);
      if (!now || now.dev !== seen.dev || now.ino !== seen.ino) {
        await rename(claimed, dir).catch(() => process.stderr.write("agent-mcp: a claimed run could not be put back\n"));
        continue;
      }
      try {
        await rm(claimed, { recursive: true });
        await clearActive(this.stateDir, entry.name).catch(() => {});
        count++;
      } catch {
        process.stderr.write("agent-mcp: could not remove a pruned run\n");
      }
    }
    return count;
  }

  /** The directory's identity when it holds an expired, finished run with this id; undefined otherwise. */
  private async expired(dir: string, id: string, cutoff: number): Promise<{ dev: number; ino: number } | undefined> {
    try {
      const info = await lstat(dir);
      if (!info.isDirectory() || !(await lstat(join(dir, "meta.json"))).isFile()) return;
      const meta = await readJson<Meta>(join(dir, "meta.json"));
      if (meta?.run_id !== id || !finished.has(meta.state)) return;
      // Fall back to created_at only when finished_at is absent, not when it is null or malformed.
      const time = meta.finished_at === undefined ? meta.created_at : meta.finished_at;
      if (typeof time !== "number" || !Number.isFinite(time) || time >= cutoff) return;
      return { dev: info.dev, ino: info.ino };
    } catch {
      return;
    }
  }

  async reconcile(options?: Deadline): Promise<void> {
    this.reaping ??= this.reap().finally(() => { this.reaping = undefined; });
    await this.within(this.reaping, this.deadline(options), () => undefined);
  }

  private async reap(): Promise<void> {
    await this.ready;
    if (process.platform !== "linux") return;
    const orphans = (await this.records()).filter((meta) => !terminal(meta.state) && ownerGone(meta.owner));
    // Two passes: chained reviews are stopped before a reviewing parent's lock is removed (#35).
    await Promise.all(orphans.filter((meta) => meta.state !== "reviewing").map((meta) => this.reapOne(meta)));
    await Promise.all(orphans.filter((meta) => meta.state === "reviewing").map((meta) => this.reapOne(meta)));
    await this.sweepActive();
  }

  /** Removes index entries whose run is final or gone: reaped orphans, hard kills, interrupted prunes (#37). */
  private async sweepActive(): Promise<void> {
    const names = await readdir(join(this.stateDir, "active")).catch(() => [] as string[]);
    await Promise.all(names.filter((name) => validId.test(name)).map(async (name) => {
      // A read error other than "missing" is no proof the run ended: keep the entry for the next sweep.
      const meta = await this.meta(name).then((found) => found ?? "missing" as const, () => undefined);
      if (meta === "missing" || (meta && finished.has(meta.state))) await clearActive(this.stateDir, name).catch(() => {});
    }));
  }

  private async reapOne(meta: Meta): Promise<void> {
    const { pgid, pgid_start_time, run_id, worktree_lock } = meta;
    // stopGroup checks a live leader's start time and finds survivors when the leader is gone.
    if (pgid && pgid_start_time) await stopGroup(pgid, pgid_start_time, this.killAfterMs);
    if (meta.state === "reviewing") {
      // A review may have started after the first listing: look again now that the owner is known to be gone (#35).
      const reviews = (await this.records()).filter((other) => other.review_of === run_id && !terminal(other.state));
      await Promise.all(reviews.filter((other) => ownerGone(other.owner)).map((other) => this.reapOne(other)));
    }
    if (worktree_lock) removeStaleLock(worktree_lock, run_id);
    // The Claude adapter's MCP config may hold tokens; its own cleanup died with the owner.
    await rm(join(this.dir(run_id), "mcp.json"), { force: true });
    const current = await this.meta(run_id);
    if (!current || terminal(current.state)) return;
    if (current.state === "reviewing" && current.verdict) {
      // The implementer finished; only its review was cut short (#35).
      await atomicMeta(this.dir(run_id), {
        ...current, state: current.verdict.status, finished_at: this.now(),
        review: { ...current.review, backend: current.request.review_by, state: "failed", reason: "server_exited" },
      });
      return;
    }
    const decision: Verdict = { status: "failed", reason: "server_exited", workspace_unverified: true };
    await atomicMeta(this.dir(run_id), {
      ...current, waiting_on: undefined, state: "failed", reason: decision.reason, verdict: decision, finished_at: this.now(),
    });
  }
}
