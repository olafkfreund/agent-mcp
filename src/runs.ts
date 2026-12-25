import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { MAX_DENIALS, type Denial } from "./denials.ts";
import { appendFile, chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { z } from "zod";
import type { Adapter, BackendInfo, BackendOutcome, Failure, RunEvent, RunHandle, RunSpec, Usage } from "./backends/types.ts";
import { EVENT_UNHANDLED, UnsupportedError } from "./backends/types.ts";
import { fields as notifyFields, runOnFinish, type Fields } from "./notify.ts";
import { reviewPrompt, roleContract } from "./roles.ts";
import type { Config } from "./config.ts";
import {
  capFor, checkBranchAndIndex, checkDepth, checkGuards, checkProtected, checkWorkspace, childEnv, childMcp, effectiveRules, GIT_SAFE, LAUNCH_REFUSALS, PolicyError, versionAtLeast,
  IMAGES_LIMIT, resolveCwd, resolveModel, resolveImages, resolveReadDirs, resolveSkills, SCHEMA_LIMIT_MS, schemaMatch, scratchObjects, snapshot, verdict,
  type SchemaMatch, type Snapshot,
} from "./policy.ts";
import { ownerGone, processIdentity, removeStaleLock, selfOwner, type ProcessOwner } from "./owner.ts";
import { fileIdentity } from "./binary.ts";
import { appendLabel, readAll, readLabels } from "./route-memory.ts";
import { floorOf, next, pick, rungOf, type RouteAttempt, type RouteOutcome, type RoutingBackend } from "./routing.ts";
import { takeCancel } from "./cancel.ts";
import { skillFolders } from "./config.ts";
import { debugLog } from "./debuglog.ts";
import { gitEnv } from "./git-env.ts";
import { ACP_PROBE_KEY, gateState, probeFor, readProbesOrEmpty, type BackendProbe } from "./probes.ts";
import { checkWorktreeBase, createWorktree, type Created } from "./worktrees.ts";
import { effectiveConfig, loadProjectPolicy, type ProjectPolicy } from "./project.ts";
import { within } from "./deadline.ts";
import { inProject } from "./project-filter.ts";
import type { QuotaLaunch, QuotaWindow } from "./backends/types.ts";
import { maskEvent, maskSecrets, StreamMask } from "./secrets.ts";
import { captureDiff, changedFiles, diffSize, WHOLE_TREE } from "./diff.ts";
import { stopTagged } from "./orphans.ts";
import { processTable, stopGroup } from "./process-group.ts";
import { aggregate, compare, parsed, progress, routeReport } from "./report.ts";
import { addUsage, loggedUsage } from "./usage.ts";
import {
  batchFailure, batchReply, batchRequestSchema, FINDINGS_SCHEMA, parseRoute, runRequestSchema, sessionIdOf, validVersion,
  type BatchMember, type BatchRecord, type DryReply, type Meta, type Refusal, type ResultFields, type Review,
  type RouteLabels, type RunResult, type RunState, type Status, type Verdict, type WaitingOn,
} from "./run-schemas.ts";
import { atomicMeta, clearActive, markActive, readJson, readNewLines } from "./run-store.ts";
import {
  ACTIVE, eventType, FINAL_STATES, RUN_STATES, safeToolName, summary, terminal, toolName, UNFINISHED, validId, validWaiting,
} from "./states.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { cleanupTokenExpired, putBackDir, putBackFile, type CleanupToken } from "./cleanup.ts";
import { CLAIM_NAME_RE, publishOwner, sweepClaims, type LeftClaim } from "./prune-claims.ts";

export { captureDiff } from "./diff.ts";
export { batchRequestSchema, FINDINGS_SCHEMA, runRequestSchema } from "./run-schemas.ts";
type Role = NonNullable<z.output<typeof runRequestSchema>["role"]>;
export type { Meta, RunRequest, RunState, WaitingOn } from "./run-schemas.ts";

type PruneItem =
  | { kind: "run"; id: string; dev: number; ino: number; finished_at: number }
  | { kind: "batch" | "preview"; id: string; sha256: string };

type PruneResult = {
  runs: number;
  batches: number;
  previews: number;
  total: number;
  reason?: string;
  left: { id: string; path: string }[];
};

const pruneFolders = { run: "runs", batch: "batches", preview: "config-previews" } as const;

type PruneHook = (id: string, path: string) => void | Promise<void>;
type PruneHooks = { afterClaim?: PruneHook; afterCheck?: PruneHook; afterCommit?: () => void | Promise<void> };

export function nextDelay(previousMs: number, changed: boolean): number {
  return changed ? 25 : Math.min(previousMs * 2, 250);
}

function missingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

/** Where one reader of a run's event log has got to, and what it has counted so far. */
export function newTail() {
  return { cursor: { offset: 0, partial: Buffer.alloc(0) }, activity: progress() };
}

async function resolveNearest(path: string): Promise<string> {
  let cur = path.replace(/(?<=.)\/+$/, "");
  const tail: string[] = [];
  while (true) {
    try {
      const real = await realpath(cur);
      return tail.length ? `${real === "/" ? "" : real}/${tail.join("/")}` : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return tail.length ? `${cur === "/" ? "" : cur}/${tail.join("/")}` : cur;
      }
      const parent = dirname(cur);
      if (parent === cur) return path;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

async function resolveSymlinkTarget(path: string, hops = 0): Promise<string | undefined> {
  if (hops > 40) return undefined;
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  const resolved = await resolveNearest(path);
  const info = await lstat(resolved).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    const link = await readlink(resolved).catch(() => undefined);
    if (link === undefined) return undefined;
    const parent = dirname(resolved);
    const next = isAbsolute(link) ? link : `${parent === "/" ? "" : parent}/${link}`;
    return resolveSymlinkTarget(next, hops + 1);
  }
  return resolved;
}

async function resolveCodexLogin(entry: string, cwd: string): Promise<string[]> {
  const home = entry.endsWith("/auth.json") ? (entry.slice(0, -"/auth.json".length) || "/") : dirname(entry);
  const dir = isAbsolute(home) ? home : `${cwd === "/" ? "" : cwd}/${home}`;
  const resolvedDir = await resolveNearest(dir);
  const path = `${resolvedDir === "/" ? "" : resolvedDir}/auth.json`;
  const results = isAbsolute(entry) ? [entry, path] : [path];
  const info = await lstat(path).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    const target = await resolveSymlinkTarget(path);
    if (target) results.push(target);
  }
  return results;
}

async function withCodexLogins(config: Config, cwd: string): Promise<Config> {
  const generated = config.generated_credentials;
  if (!generated?.length) return config;
  const relativeGenerated = new Set(generated.filter((entry) => !isAbsolute(entry)));
  const resolved = (await Promise.all(generated.map((entry) => resolveCodexLogin(entry, cwd)))).flat();
  const base = relativeGenerated.size
    ? config.policy.credential_paths.filter((entry) => !relativeGenerated.has(entry))
    : config.policy.credential_paths;
  return {
    ...config,
    policy: {
      ...config.policy,
      credential_paths: [...new Set([...base, ...resolved])],
    },
  };
}

type Stopped = "cancelled" | "timed_out";
type Deadline = { deadlineAt: number };
type ReconcileScope = "full" | "index";
const READ_CONCURRENCY = 16;

/** Waits for every task to settle, then rethrows the first failure: no reap or read is left running behind an error. */
async function settleAll(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** Image file bytes all unfinished runs may hold together (#207). */
const IMAGES_HELD = 40 * 1024 * 1024;
const imageBytes = (spec: RunSpec) => (spec.images ?? []).reduce((sum, image) => sum + Buffer.byteLength(image.data, "base64"), 0);
const IMAGE_ECHO = "backend message withheld: it repeats image data";
const echoesImage = (spec: RunSpec, text: string) => spec.images?.some((image) => text.includes(image.data.slice(0, 40))) ?? false;

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R | undefined>): Promise<R[]> {
  const results = Array.from<R | undefined>({ length: items.length });
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await settleAll(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results.filter((item): item is R => item !== undefined);
}
type Run = {
  meta: Meta;
  /** A lost event line was logged once already (#67). */
  eventLost?: boolean;
  adapter: Adapter;
  transientErrors: string[];
  toolCalls: number;
  /** The current attempt's newest usage event. */
  lastUsage?: Usage;
  /** The sum of the attempts that were retried. */
  carriedUsage?: Usage;
  /** Denials whose event reached events.ndjson, the first MAX_DENIALS (#123). */
  denials: Denial[];
  /** How many waiting_on writes advise() has queued (#66). */
  advised?: number;
  spec: RunSpec;
  originalPrompt: string;
  /** Set at the first launch: a run that never starts has no changes of its own (#224). */
  before?: Snapshot;
  /** Where both snapshots write their objects: `<runDir>/objects`, not the repository (scratchObjects). */
  treeEnv?: Record<string, string>;
  /** Paths agent-mcp put into a created worktree; left out of both snapshots (#34). */
  exclude: string[];
  /** The resolved folder a created worktree was asked for, checked again before each launch; its review has it too. */
  source?: string;
  /** The backend version that passed the gate. */
  version?: string;
  /** The identity of the gated binary file (#59). */
  binaryIdentity?: string;
  /** No ACP probe of the isolated launch for this version: the run carries an acp_unprobed warning (#126). */
  acpUnprobed?: boolean;
  release?: () => Promise<void>;
  handle?: RunHandle;
  stop?: Stopped;
  /** Ends the run when it has waited for queue_timeout_s. */
  queueTimer?: NodeJS.Timeout;
  /** Resolves to whether the group stop was confirmed (always false unless the handle has afterStop, #159). Never rejects. */
  stopping?: Promise<boolean>;
  /** The group stop failed: the run still ends and frees its worktree, with a cleanup_unverified event. */
  stopFailed?: boolean;
  stopStarted: Promise<void>;
  resolveStopStarted: () => void;
  finishing?: boolean;
  /** The backend ended on its own; a stop during the cleanup that follows no longer changes the outcome (#63). */
  settled?: boolean;
  /** A settled run's outcome and schema check, for a server that stops before finish() saved them (#224). */
  outcome?: BackendOutcome;
  schema?: SchemaMatch;
  /** What finish() worked out from the checked snapshots, for a server that takes the run over before it is saved (#224). */
  decided?: { verdict: Verdict; outcome: BackendOutcome; files: ResultFields["changed_files"] };
  /** Inside adapter.start(): a process may exist that no handle can stop yet (#224). */
  starting?: boolean;
  /** Who writes the final record. Checked and set with no await in between, so there is only one (#224). */
  writer?: "run" | "shutdown";
  /** finish() left the run reviewing; followReview() owns the rest (#35). */
  reviewing?: boolean;
  /** The run's final record was written: only then is it announced (#40). */
  persisted?: boolean;
  /** The project policy this run was admitted under; a chained review applies it to the owner's current config (#38). */
  policy?: ProjectPolicy;
  /** The run's git top level and its project cap, counted in drain() (#38). */
  project?: { key: string; cap?: number };
  review?: Run;
  /** A stop asked for once the backend had settled: no retry and no review starts, and a running review stops. */
  reviewStop?: Stopped;
  result?: RunResult;
  writes: Promise<void>;
  pending: string[];
  pendingDenials: Denial[];
  flushQueued: boolean;
  /** Logs the streamed text that is still held back for masking; set once the run executes. */
  releaseText?: () => void;
  done: Promise<void>;
  resolveDone: () => void;
};
const QUOTA_TTL_MS = 60_000;
const QUOTA_READ_MS = 5_000;
const STATES = new Set<unknown>(RUN_STATES);
const VERSION_TTL_MS = 30_000;
const INFO_TTL_MS = 60_000;
/** How long after a batch's admission deadline a reader still treats a pending member as being admitted (#36). */
const BATCH_GRACE_MS = 5_000;
/** How much longer a server stop may take for runs still being saved, and the last part of it, for taking them over (#224). */
const STOP_BUDGET = { save: 1_500, takeover: 500 };

function emptyOutcome(status: BackendOutcome["status"], error?: string): BackendOutcome {
  return { status, error, final_text: "", exit_code: null, signal: null, denied_actions: [] };
}

/** The store's records, and the ids of those that could not be read (#224). */
type Records = { records: Meta[]; unreadable: string[] };

function noStore(error: unknown): Records {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [], unreadable: [] };
  throw error;
}

const historyUnreadable = () => new PolicyError("routing_history_unreadable", "a run record that may be an earlier attempt cannot be read");

function classified(outcome: BackendOutcome): Failure | undefined {
  return outcome.status === "failed" ? outcome.failure : undefined;
}

/** A classified failure returns no answer: a signed-out reply can carry account text (#89). */
function withoutPrivateAnswer(outcome: BackendOutcome): BackendOutcome {
  return classified(outcome) ? { ...outcome, final_text: "", structured_output: undefined } : outcome;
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
  if (error.startsWith("review_diff_failed")) return "review_diff_failed";
  if (error.startsWith("owner_action:")) return "owner_action";
  if (["agy_settings_changed", "approval_unanswered", "backend_start_timeout", "cleanup_failed", "interrupted", "mcp_inventory_unexpected", EVENT_UNHANDLED].includes(error)
    || LAUNCH_REFUSALS.includes(error)) return error;
  if (error.startsWith("tool_rules_unenforced")) return "tool_rules_unenforced";
  if (error.startsWith("effective_settings_mismatch")) return "effective_settings_mismatch";
  if (error === "agent selection could not be verified" || error === "agy agent discovery failed"
    || /^unknown (agy|claude) agent: /.test(error)) return "agent_selection";
  // A transient pattern never yields a classified code: those come only from a structured field (#89).
  const transientCode = transient.find((pattern) => error.includes(pattern));
  return transientCode && transientCode !== "auth_required" && transientCode !== "quota_exhausted" ? transientCode : "backend_error";
}

/** A chained review as its implement run records it. */
function reviewOf(meta: Pick<Meta, "run_id" | "state" | "reason">, backend: string, result: RunResult | undefined): Review {
  return {
    run_id: meta.run_id, backend, state: meta.state, ...(meta.reason && { reason: meta.reason }),
    ...(result && { final_text: result.final_text }),
    ...(result?.truncated && { truncated: true as const, final: result.final }),
    // A reviewer that is signed out or out of quota says so here too (#89).
    ...(result?.hint && { error: result.error, hint: result.hint }),
  };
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

const exec = promisify(execFile);
const REPO_NOTE_MS = 2_000;

async function repoNote(cwd: string): Promise<string | undefined> {
  const env = { ...gitEnv(), GIT_OPTIONAL_LOCKS: "0" };
  const git = (...args: string[]) => exec("git", [...GIT_SAFE, ...args], {
    cwd, env, timeout: REPO_NOTE_MS, killSignal: "SIGKILL",
  });
  const [{ stdout: branch }, { stdout: head }, { stdout: status }] = await Promise.all([
    git("rev-parse", "--abbrev-ref", "HEAD"),
    git("rev-parse", "--short", "HEAD"),
    git("status", "--porcelain=v1", "-z", "--untracked-files=all"),
  ]);
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  const fields = status.split("\0");
  for (let i = 0; i < fields.length - 1; i++) {
    const [index, workTree] = fields[i]!;
    if (index === "?" && workTree === "?") {
      untracked++;
      continue;
    }
    if (index !== " ") staged++;
    if (workTree !== " ") unstaged++;
    if (index === "R" || workTree === "R" || index === "C" || workTree === "C") i++;
  }
  const name = branch.trim();
  return `[agent-mcp] Repository now (it may have changed since this session last ran): branch ${name === "HEAD" ? "detached" : name}, HEAD ${head.trim()}, ${staged} staged, ${unstaged} unstaged, ${untracked} untracked.`;
}

const acpWarned = new Set<string>();
/** Once per backend and version: the run is admitted as before, but nothing shows the isolated launch denies (#126). */
function acpWarn(backend: string, version: string): void {
  const key = `${backend}@${version}`;
  if (acpWarned.has(key)) return;
  acpWarned.add(key);
  process.stderr.write(`agent-mcp: ${backend} ${version} has no ACP probe for this launch; run agent-mcp doctor --probe --backend ${backend}\n`);
}

export class RunManager {
  private setup: { readonly config: Config; readonly adapters: ReadonlyMap<string, Adapter> };
  private readonly directory: string;
  private readonly now: () => number;
  private readonly serverId: string;
  private readonly killAfterMs: number;
  private readonly stopGroup: typeof stopGroup;
  private readonly repoNote: typeof repoNote;
  private readonly schemaLimitMs: number;
  private readonly appendEvents: (path: string, text: string) => Promise<void>;
  private readonly writeMeta: typeof atomicMeta;
  private readonly readMeta: (id: string) => Promise<Meta | undefined>;
  private readonly owner: ProcessOwner;
  private readonly ready: Promise<void>;
  private readonly active = new Map<string, Run>();
  /** Final records whose write failed: answered from here and written by a timer, a reconcile or the shutdown (#224). */
  private readonly unsaved = new Map<string, Meta>();
  /** Batch records whose last write failed, for batchView() until one succeeds. */
  private readonly unsavedBatches = new Map<string, BatchRecord>();
  private readonly unsavedRetryMs: number;
  private readonly stopBudget: typeof STOP_BUDGET;
  private unsavedTimer?: NodeJS.Timeout;
  private savingUnsaved?: Promise<void>;
  /** Unsaved records whose last write has not ended yet (#224). */
  private readonly writing = new Set<string>();
  /**
   * Runs of a dead server whose worktree stays locked: reviewing parents whose review may be in an unreadable record
   * (#224), and runs whose processes could not be shown to be gone.
   */
  private readonly keptParents = new Set<string>();
  /** Runs whose record could not be read last time: one may hold a worktree with its agent still at work (#224). */
  private readonly unreadableRuns = new Set<string>();
  /** Unreadable records already in the debug log (#224). */
  private readonly loggedUnreadable = new Set<string>();
  private readonly queue: Run[] = [];
  private running = 0;
  /** Runs already announced (#40): every exit path may call announce(), only the first one counts. */
  private readonly announced = new Set<string>();
  private readonly onFinished?: (fields: Fields) => void;
  private readonly acpProbe: boolean;
  /** Active runs per `backend:<id>` and `role:<role>`, for the per-backend and per-role caps (#38). */
  private readonly runningBy = new Map<string, number>();
  private reaping?: Promise<void>;
  private queuedReap?: { scope: ReconcileScope; promise: Promise<void> };
  private closed = false;
  private cancelWatch?: NodeJS.Timeout;
  /** Bytes held back for image sets being read (#207). */
  private imageRoom = 0;
  /** prepare() calls in progress, including a chained review's (#28). */
  private preparing = 0;
  /** Tasks (by root) with an automatic retry in admission; one server only, two on one state directory do not see each other. */
  private readonly retrying = new Set<string>();
  private readonly stateDir: string;
  private readonly quotas = new WeakMap<Adapter, Map<string, { until: number; value: Promise<QuotaWindow[] | undefined> }>>();
  private readonly versions = new WeakMap<Adapter, { key?: string; until: number; value: Promise<string | undefined> }>();
  private readonly infos = new WeakMap<Adapter, { key: string; until: number; value: Promise<BackendInfo> }>();

  constructor(options: {
    config: Config;
    adapters: Map<string, Adapter>;
    stateDir: string;
    now?: () => number;
    serverId?: string;
    killAfterMs?: number;
    /** Tests only: the process-group stop (#159). */
    stopGroup?: typeof stopGroup;
    repoNote?: typeof repoNote;
    /** Tests only: the output_schema check's time limit (#82). */
    schemaLimitMs?: number;
    appendEvents?: (path: string, text: string) => Promise<void>;
    /** Tests only: the write of an accepted run's record (#224). */
    writeMeta?: typeof atomicMeta;
    /** Tests only: the pause between tries to write a final record that failed. */
    unsavedRetryMs?: number;
    /** Tests only: how long a stop saves records, and the end of it kept for taking runs over. */
    stopBudget?: typeof STOP_BUDGET;
    readMeta?: (id: string) => Promise<Meta | undefined>;
    reconcileOnStart?: boolean;
    /** false: only read an existing store, never create it or change its mode (a dry-run prune). */
    createStore?: boolean;
    /** Called once per finished run this manager owns, with fixed fields only (#40). */
    onFinished?: (fields: Fields) => void;
    /** doctor --probe only: its own probe run may replace a failed ACP probe result (#126). Never a request field. */
    acpProbe?: true;
  }) {
    this.onFinished = options.onFinished;
    this.acpProbe = options.acpProbe === true;
    this.setup = { config: options.config, adapters: options.adapters };
    this.stateDir = options.stateDir;
    this.directory = join(options.stateDir, "runs");
    this.now = options.now ?? Date.now;
    this.serverId = options.serverId ?? randomUUID();
    this.killAfterMs = options.killAfterMs ?? 10_000;
    this.stopGroup = options.stopGroup ?? stopGroup;
    this.repoNote = options.repoNote ?? repoNote;
    this.schemaLimitMs = options.schemaLimitMs ?? SCHEMA_LIMIT_MS;
    this.appendEvents = options.appendEvents ?? appendFile;
    this.writeMeta = options.writeMeta ?? atomicMeta;
    this.unsavedRetryMs = options.unsavedRetryMs ?? 30_000;
    this.stopBudget = options.stopBudget ?? STOP_BUDGET;
    this.readMeta = options.readMeta ?? ((id) => this.meta(id));
    this.owner = selfOwner();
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

  /** For answers about one run only: recovery, prune and labels need what the disk says, so they use meta(). */
  private async current(id: string): Promise<Meta | undefined> {
    return this.unsaved.get(id) ?? await this.meta(id);
  }

  private deadline(options?: Partial<Deadline>): number {
    return Math.min(options?.deadlineAt ?? Infinity, this.now() + 50_000);
  }

  private within<T, F>(task: Promise<T>, at: number, fallback: () => F): Promise<T | F> {
    return within(task, at, fallback, this.now);
  }

  async start(input: unknown, options: Deadline & { onAdmitted?: (run_id: string) => void }) {
    const at = this.deadline(options);
    if (this.now() >= at) return { state: "failed" as const, reason: "deadline_exceeded" };
    const request = runRequestSchema.safeParse(input);
    if (!request.success) {
      // Only a declared key is named: anything else in a path could be caller text.
      const field = request.error.issues[0]?.path[0];
      return { state: "failed" as const, reason: "invalid_request",
        ...(typeof field === "string" && Object.hasOwn(runRequestSchema.shape, field) && { field }) };
    }
    if (!request.data.dry_run && request.data.prompt === undefined) return { state: "failed" as const, reason: "invalid_request", field: "prompt" };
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
      saved = await save(this.now() + 500);
      if (members.every(m => !m.run_id)) return batchFailure("deadline_exceeded");
    }
    if (!saved) {
      this.unsavedBatches.set(batch_id, record);
      // The write may only be late: a retry must not land before it.
      this.writing.add(batch_id);
      void writing.catch(() => {}).finally(() => this.writing.delete(batch_id));
      this.retryUnsaved();
    }
    await this.within(Promise.all([...runs.values()].map(run => run.done)), Math.min(at, this.now() + (wait_s ?? this.setup.config.defaults.wait_s) * 1000), () => undefined);
    if (saved && this.now() < at) {
      try {
        return await this.batchView(batch_id, { deadlineAt: at });
      } catch (error) {
        if (!(error instanceof PolicyError && error.reason === "deadline_exceeded")) throw error;
      }
    }
    // The record is out of date, or waiting or reading exhausted the deadline. Use only results already in memory.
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
    const record = this.unsavedBatches.get(batch_id) ?? await this.bounded(readJson<BatchRecord>(join(this.stateDir, "batches", batch_id + ".json")), options);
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

  /** Cancels every unfinished member; one that another server owns keeps running and says so. */
  async cancelBatch(batch_id: string, options: Deadline) {
    const at = this.deadline(options);
    const before = await this.batchView(batch_id, { deadlineAt: at });
    if (!("members" in before)) return before;
    // A slow stop must leave time to read the answer.
    const wait = { deadlineAt: at - Math.min(500, (at - this.now()) / 2) };
    const unowned = new Set<string>();
    await Promise.all(before.members.map(async ({ run_id, state }) => {
      if (!run_id || state === "pending" || terminal(state)) return;
      const cancelled = await this.cancel(run_id, wait);
      if (cancelled && "reason" in cancelled && cancelled.reason === "run_not_owned") unowned.add(run_id);
    }));
    const after = await this.batchView(batch_id, { deadlineAt: at });
    if (!("members" in after)) return after;
    return { ...after, members: after.members.map((member) => member.run_id && unowned.has(member.run_id)
      && member.state !== "pending" && !terminal(member.state) ? { ...member, reason: "run_not_owned" } : member) };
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
    link?: {
      review_of: string; exclude: string[]; source?: string; policy?: ProjectPolicy; project?: Run["project"]; project_policy?: Meta["project_policy"];
      /** A chained review's labels, inherited from its parent: never an automatic pick (#118). */
      labels?: { work_class: string; domain?: string };
    },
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
    let floor: RouteLabels["floor"];
    let field: string | undefined;
    let routed: { root?: string; rung?: string; picked?: string; reasons?: string[] } = {};
    let claimed: string | undefined;
    let reason: string;
    let release: Run["release"];
    let made: Created | undefined;
    let created = false;
    let marked = false;
    let accepted = false;
    let imageRoom = 0;
    try {
      if (this.closed) return { reason: "server_exiting" };
      if (request.fork && request.resume_session === undefined) throw new PolicyError("invalid_request", "fork needs resume_session", { field: "fork" });
      if (request.compact && request.resume_session === undefined) throw new PolicyError("invalid_request", "compact needs resume_session", { field: "compact" });
      if (kind === "implement" && request.read_dirs) {
        throw new PolicyError("invalid_request", "implement runs cannot grant read_dirs", { field: "read_dirs" });
      }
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
      const unresolved = config;
      config = await withCodexLogins(unresolved, resolved);
      const readDirs = request.read_dirs && await resolveReadDirs(request.read_dirs, resolved, config);
      if (request.images) {
        // Unfinished runs keep their images in memory (#207): room for the largest set is held while this one is read.
        const held = [...this.active.values()].reduce((sum, run) => sum + imageBytes(run.spec), this.imageRoom);
        if (held + IMAGES_LIMIT > IMAGES_HELD) throw new PolicyError("images_busy", "other runs hold too many images; try again when one ends");
        this.imageRoom += IMAGES_LIMIT;
        imageRoom = IMAGES_LIMIT;
      }
      const images = request.images && await resolveImages(request.images, config);
      timeout_s = request.timeout_s ?? config.policy.default_timeout_s;
      backend = request.backend ?? config.defaults.roles[role] ?? config.defaults.kinds[kind] ?? "";
      if (!backend) throw new PolicyError("backend_required", "no backend given and no default configured");
      if (request.service_tier !== undefined && backend !== "codex") {
        throw new PolicyError("service_tier_unsupported", "service_tier is only supported by Codex");
      }
      if (timeout_s > config.policy.max_timeout_s) throw new PolicyError("invalid_timeout", "timeout exceeds policy");
      const depth = checkDepth(process.env, config);
      await this.ready;
      // shortcut: runs admitted at the same time can pass the limit by their own number; check again at the push if that matters.
      // A chained review is exempt: its implement run has already been paid for.
      if (!link && this.queue.length >= config.policy.max_queued_runs) {
        throw new PolicyError("queue_full", "too many runs are queued; try again when one starts");
      }
      if (kind === "implement" && !dry) await this.reconcile({ deadlineAt: at, scope: "index" });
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
      // The ACP probe of the isolated launch: a failure refuses every kind, and allow_unverified does not lift it (#126).
      let acpUnprobed = false;
      if (adapter.handshake && !this.acpProbe) {
        const acp = probeFor(readProbesOrEmpty(this.stateDir)[ACP_PROBE_KEY(backend)] as BackendProbe | undefined, installed ?? undefined);
        if (acp?.ok === false) {
          gate = { ...(installed && validVersion.test(installed) && { installed_version: installed }), state: "failed" };
          throw new PolicyError("acp_probe_failed", "agy's ACP permission probe failed for this version");
        }
        if (!acp?.ok) {
          acpUnprobed = true;
          acpWarn(backend, installed ?? "unknown");
        }
      }
      const state = adapter.handshake ? "verified" : gateState(installed, adapter.testedVersion, probes);
      // Tool rules need a version known to enforce them: allow_unverified does not stretch that far (#114).
      // A missing role is refused later, by resolveModel.
      const rules = config.roles[role] && effectiveRules(config.roles[role]);
      if (rules && (state !== "verified"
        || (adapter.toolRulesMinVersion && !versionAtLeast(installed ?? undefined, adapter.toolRulesMinVersion)))) {
        gate = {
          ...(installed && validVersion.test(installed) && { installed_version: installed }),
          ...(validVersion.test(adapter.testedVersion) && { tested_version: adapter.testedVersion }),
          // A verified version below the floor is reported as unverified for this purpose.
          state: state === "verified" ? "unverified" : state,
        };
        throw new PolicyError("tool_rules_unverified", "this backend version is not verified to enforce tool rules");
      }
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
          config = await withCodexLogins(unresolved, cwd);
        }
      }
      // A new worktree is on a fresh branch with an empty index, so a dry run has nothing more to check there.
      const workspace = dry && request.worktree !== undefined ? { workspace_unverified: false as const, lock: undefined, release: undefined }
        : await checkWorkspace(kind, cwd, config, { ...this.owner, run_id }, { probe: dry, kept: new Set([...this.keptParents, ...this.unreadableRuns]) });
      release = workspace.workspace_unverified ? undefined : workspace.release;
      const labels = link?.labels ?? (request.route ? parseRoute(request.route) : undefined);
      // A route without a pair asks for the automatic pick (#118); a chained review only inherits labels.
      const auto = request.route !== undefined && request.model === undefined && request.effort === undefined && !link?.labels;
      const routing = config.routing;
      if (auto && !routing) throw new PolicyError("routing_unconfigured", "the config has no routing block");
      let picked: { rung: string; model: string; effort?: string; reasons: string[] } | undefined;
      if (routing) {
        floor = floorOf(routing, { role, kind, tier: request.tier, domain: labels?.domain });
        routed.root = await this.rootOf(request.escalated_from, run_id, labels !== undefined);
        if (auto) {
          // Claimed before the attempts are read and until this retry is on record: a second one would read the same chain.
          if (request.escalated_from !== undefined && !dry) {
            if (this.retrying.has(routed.root)) throw new PolicyError("retry_in_progress", "another retry of this task is being admitted");
            claimed = routed.root;
            this.retrying.add(claimed);
          }
          const target = backend as RoutingBackend;
          const allowed = config.roles[role]?.allowed_models;
          const now = this.now();
          const choice = request.escalated_from !== undefined
            ? next(routing, await this.chain(routed.root), target, floor, now, allowed)
            : pick(routing, await readLabels(this.stateDir, now - routing.memory_days * 86_400_000),
              { backend: target, work_class: labels!.work_class, domain: labels!.domain, tier: request.tier, floor }, now, allowed);
          if ("reason" in choice) {
            routed.reasons = choice.reasons;
            throw new PolicyError(choice.reason, "routing gave no rung", { floor: choice.floor });
          }
          picked = choice;
          routed = { ...routed, picked: choice.rung, reasons: choice.reasons };
        }
      }
      model = resolveModel(config, role, backend, picked ? { ...request, model: picked.model, effort: picked.effort } : request);
      // The rung's effort exactly: a rung without one leaves the role's effort out too, so pick and run agree.
      if (picked) model = { model: picked.model, ...(picked.effort !== undefined && { effort: picked.effort }) };
      if (routing) {
        // Every run's effective pair, picked or explicit; for a picked pair this is a guard.
        const index = rungOf(routing.ladder, backend as RoutingBackend, model.model, model.effort);
        if (index !== undefined) routed.rung = routing.ladder[index].id;
        if (floor) {
          const minimum = routing.ladder.findIndex((rung) => rung.id === floor!.rung);
          if (index === undefined) throw new PolicyError("off_ladder", "the model and effort are not on the routing ladder", { floor });
          if (index < minimum) throw new PolicyError("below_floor", "the model and effort are below the routing floor", { floor });
        }
      }
      const skills = request.skills && await resolveSkills(config, role, request.skills, skillFolders(config, process.env));
      const roleSettings = config.roles[role]!;
      const settings = roleSettings[backend];
      const service_tier = backend === "codex" ? request.service_tier ?? roleSettings.codex?.service_tier : undefined;
      const service = service_tier === undefined ? {} : { service_tier };
      const web = backend === "claude" || backend === "codex" ? roleSettings[backend]?.web : undefined;
      const caps = capFor(kind, backend, settings, request);
      const note = request.resume_session && !dry
        ? await within(Promise.resolve().then(() => this.repoNote(cwd)).catch(() => undefined), Date.now() + REPO_NOTE_MS, () => undefined)
        : undefined;
      const originalPrompt = prompt ?? "";
      const spec: RunSpec = {
        // A dry run has no prompt; its spec only feeds the checks below and never reaches an adapter's start.
        kind, prompt: note ? `${note}\n\n${originalPrompt}` : originalPrompt, cwd, role,
        instructions: [roleContract(role, kind, request.output_schema !== undefined), skills?.text].filter(Boolean).join("\n\n"), ...model, ...service, ...caps, agent: request.agent ?? settings.agent,
        profile: settings.profile, output_schema: request.output_schema, resume_session: request.resume_session,
        ...(request.fork && { fork: true as const }),
        ...(request.compact && { compact: true as const }),
        ...(images && { images }),
        review_target: request.review_target, timeout_s, env: {}, child_mcp: roleSettings.child_mcp,
        ...(this.acpProbe && { acp_probe: true as const }),
        ...(rules && { child_mcp_tools: rules }),
        depth: depth + 1, runDir, binary: path,
        credential_paths: [...new Set([...config.policy.credential_paths, ...config.policy.extra_credential_paths])],
        ...(readDirs?.length && { read_dirs: readDirs }),
        ...(skills && { skill_dirs: skills.dirs }),
        ...(backend === "claude" && { lean: roleSettings.claude?.lean }),
        ...(backend === "claude" && roleSettings.claude?.project_settings && { project_settings: true as const }),
        ...(web !== undefined && { web }),
        // A routed run keeps its model: a fallback could answer below the floor or under another rung's label (#208).
        ...(backend === "claude" && (request.route || request.tier || labels || floor ? { fallback_models: [] }
          : roleSettings.claude?.fallback_models && { fallback_models: roleSettings.claude.fallback_models })),
        allow_delegate: roleSettings.allow_delegate,
      };
      const able = adapter.capabilities(spec);
      if (images && !able.images) throw new PolicyError("images_unsupported", "this backend, mode or kind takes no images");
      if (spec.compact && !able.compact) throw new PolicyError("compact_unsupported", "this backend or mode cannot compact a session");
      if (spec.fork && !able.fork) throw new PolicyError("fork_unsupported", "this backend or mode cannot fork a session");
      if (spec.output_schema && !able.output_schema) throw new PolicyError("output_schema_unsupported", "this backend, mode or run takes no output schema");
      if (spec.resume_session && !able.resume) throw new PolicyError("resume_unsupported", "this backend, mode or run cannot resume a session");
      spec.child_mcp = childMcp(roleSettings, kind, able.mcp_allowlist, rules);
      await checkGuards(backend, kind, config, { version: installed, guard: probeFor(probes, installed)?.guard });
      spec.env = childEnv(process.env, backend, config, depth, kind);
      if (config.policy.quota_check) {
        // At most half the time left, so a slow quota read never turns into a missed admission deadline.
        const left = this.now() + (at - this.now()) / 2;
        const windows = await this.within(this.quota(adapter, { binary: path, env: spec.env, cwd }), left, () => undefined);
        if (windows?.some((window) => window.used_percent >= 100 && (window.resets_at === undefined || window.resets_at > this.now())
          && (!window.models || window.models.some((prefix) => model.model.startsWith(prefix))))) {
          throw new PolicyError("quota_exhausted", "the backend's quota is used up");
        }
      }
      if (dry) {
        if (expired()) return;
        if (this.closed) return { reason: "server_exiting" };
        return {
          dry_run: true, admitted: true, backend, kind, role, ...model, ...service, timeout_s, caps, would_queue: this.wouldQueue(backend, role, project),
          ...(project_policy && { project_policy }), ...(request.worktree !== undefined && { worktree: "new" as const }),
          ...(review_by && { review_by }), child_mcp: spec.child_mcp, ...(rules && { child_mcp_tools: rules }),
          ...(routed.rung && { rung: routed.rung }), ...(floor && { floor }), ...(routed.reasons && { reasons: routed.reasons }),
        } satisfies DryReply as DryReply;
      }
      // A chained review reads the parent's created worktree: its copied files stay out of these snapshots too (#35).
      const exclude = [...made?.placed ?? [], ...link?.exclude ?? []];
      const source = link?.source ?? (resolved === cwd ? undefined : resolved);
      if (expired()) return;
      // launch() tags the backend with it: recovery finds it by that when no process group was recorded (stopTagged).
      spec.run_id = run_id;
      const meta: Meta = {
        run_id, request: { backend, kind, cwd, role, timeout_s, ...(review_by && { review_by }) }, ...model, ...service,
        ...(request.fork && { forked_from: request.resume_session }),
        ...(request.compact && { compact: true as const }),
        ...(images && { images: images.length }),
        tier: request.tier, escalated_from: request.escalated_from, ...(labels), ...(routed.root && { root: routed.root }),
        ...(routed.rung && { rung: routed.rung }), ...(routed.picked && { picked: routed.picked }),
        ...(skills && { skills: skills.record }),
        ...(rules && { child_mcp_tools: rules }), caps, state: "queued",
        // Codex's native review takes a target or instructions, never both (ReviewTarget), so the prompt is dropped.
        ...(backend === "codex" && kind === "review" && request.review_target && { prompt_ignored: true as const }),
        ...(made && { worktree: { path: made.path, branch: made.branch } }), ...(review_of && { review_of }),
        ...(project_policy && { project_policy }), created_at: this.now(), owner: this.owner, server_id: this.serverId,
        worktree_lock: workspace.workspace_unverified ? undefined : workspace.lock,
      };
      await mkdir(runDir, { mode: 0o700 });
      created = true;
      await writeFile(join(runDir, "events.ndjson"), "", { mode: 0o600 });
      await atomicMeta(runDir, meta, "meta.json", true);
      // Before the last checks, so the map, the queue and acceptance below follow with no await between them.
      await markActive(this.stateDir, run_id);
      marked = true;
      if (expired()) return;
      if (this.closed) return { reason: "server_exiting" };
      // No await from here to active.set(), so of two parallel starts one sees the other.
      if (request.resume_session !== undefined && !request.fork && this.sessionBusy(backend, request.resume_session)) {
        throw new PolicyError("session_busy", "another run is using this session");
      }
      let resolveDone!: () => void;
      let resolveStopStarted!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      const stopStarted = new Promise<void>((resolve) => { resolveStopStarted = resolve; });
      const run: Run = {
        meta, adapter, spec, originalPrompt, exclude, source, release, version: installed, binaryIdentity, acpUnprobed, transientErrors: [], toolCalls: 0, denials: [], policy, project,
        writes: Promise.resolve(), pending: [], pendingDenials: [], flushQueued: false, done, resolveDone, stopStarted, resolveStopStarted,
      };
      this.active.set(run_id, run);
      this.watchCancels();
      this.queue.push(run);
      accepted = true;
      this.drain();
      if (!link && config.policy.queue_timeout_s !== undefined) {
        run.queueTimer = setTimeout(() => {
          if (run.meta.state === "queued") this.requestStop(run, "timed_out");
        }, config.policy.queue_timeout_s * 1000).unref();
      }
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
      floor = error.detail?.floor;
      field = error.detail?.field;
    } finally {
      if (claimed) this.retrying.delete(claimed);
      this.imageRoom -= imageRoom;
      if (!accepted) {
        if (marked) await clearActive(this.stateDir, run_id).catch(() => {});
        // Remove a created worktree while its lock is still held, so no run can start in it meanwhile.
        await made?.rollback();
        await release?.().catch((error) => debugLog(this.stateDir, "lock_release", error, run_id, request.prompt));
        if (created) await rm(runDir, { recursive: true, force: true });
      }
    }
    if (expired()) return;
    if (this.closed) return { reason: "server_exiting" };
    if (["deadline_exceeded", "server_exiting", "invalid_request"].includes(reason)) return { reason, ...(field && { field }) };
    if (dry) {
      return { dry_run: true, admitted: false, reason, ...(routed.reasons && { reasons: routed.reasons }), ...(gate && { gate }), ...(project_policy && { project_policy }), ...(floor && { floor }) } satisfies DryReply as DryReply;
    }
    const now = this.now();
    try {
      await this.refuse(runDir, {
        run_id, request: { backend, kind, cwd, role, timeout_s, ...(review_by && { review_by }) }, model: model.model,
        state: "failed", reason, refused: true, gate, ...(review_of && { review_of }), ...(project_policy && { project_policy }),
        ...(floor && { floor }), created_at: now, finished_at: now,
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
    return { run_id, reason, refused: true as const, ...(gate && { gate }), ...(project_policy && { project_policy }), ...(floor && { floor }) };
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

  /** Whether an unfinished run of this server, other than `except`, uses the session. A fork uses its copy, not its source. */
  private sessionBusy(backend: string, session: string, except?: Run): boolean {
    return [...this.active.values()].some((run) => {
      const { meta, spec, handle, settled, finishing } = run;
      return run !== except && meta.request.backend === backend && !settled && !finishing
        && (spec.resume_session === session ? !spec.fork : handle?.sessionId() === session);
    });
  }

  /** The quota windows of the account a launch would use, cached for a short time; undefined when they cannot be read (#201). */
  quota(adapter: Adapter, launch?: QuotaLaunch): Promise<QuotaWindow[] | undefined> {
    if (!adapter.quota) return Promise.resolve(undefined);
    const { AGENT_MCP_DEPTH: _depth, ...env } = launch?.env ?? {};
    let binary = launch?.binary;
    try {
      binary ??= adapter.binary();
    } catch {
      return Promise.resolve(undefined);
    }
    const key = JSON.stringify([binary, fileIdentity(binary), launch?.cwd, launch && env]);
    const cache = this.quotas.get(adapter) ?? new Map();
    this.quotas.set(adapter, cache);
    for (const [old, { until }] of cache) if (this.now() >= until) cache.delete(old);
    let cached = cache.get(key);
    if (!cached) {
      const read = Promise.resolve().then(() => adapter.quota!(launch)).catch(() => undefined);
      // A failed or slow read counts as unknown for the same time, so a broken CLI costs one wait, not one per run.
      cached = { until: this.now() + QUOTA_TTL_MS, value: within(read, Date.now() + QUOTA_READ_MS, () => undefined) };
      cache.set(key, cached);
    }
    return cached.value;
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

  /** The model and agent listing, kept for a minute; a failed listing, or one without models, is asked again. */
  info(adapter: Adapter): Promise<BackendInfo> {
    const path = adapter.binary();
    const key = `${path}\0${fileIdentity(path)}`;
    let cached = this.infos.get(adapter);
    if (!cached || cached.key !== key || this.now() >= cached.until) {
      const entry = { key, until: this.now() + INFO_TTL_MS, value: adapter.describe() };
      this.infos.set(adapter, entry);
      const drop = () => { if (this.infos.get(adapter) === entry) this.infos.delete(adapter); };
      void entry.value.then((found) => { if (!found.models.length) drop(); }, drop);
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
      }).catch((error) => debugLog(this.stateDir, "run_execution", error, run.meta.run_id, run.originalPrompt));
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
    run.writes = run.writes.then(() => this.writeMeta(run.spec.runDir, meta).catch((error) => {
      if (run.advised === n && run.meta.waiting_on === waiting) run.meta.waiting_on = undefined;
      return debugLog(this.stateDir, "meta_write", error, run.meta.run_id, run.originalPrompt);
    }));
  }

  private persist(run: Run, changes: Partial<Meta>): Promise<void> {
    Object.assign(run.meta, changes);
    // The stopping server's own write includes these changes (#224).
    if (run.writer === "shutdown") return run.writes;
    const meta = { ...run.meta };
    run.writes = run.writes.then(() => this.writeMeta(run.spec.runDir, meta));
    return run.writes;
  }

  private async execute(run: Run): Promise<void> {
    const timer = setTimeout(() => this.requestStop(run, "timed_out"), run.spec.timeout_s * 1000).unref();
    try {
      await this.persist(run, { state: "running", started_at: this.now(), waiting_on: undefined });
      let outcome = emptyOutcome("failed");
      let unverified = false;
      // Once per run: the group stop could not be shown to have ended every process.
      const unconfirmed = () => {
        if (unverified) return;
        unverified = true;
        record({ t: this.now(), type: "error", text: "cleanup_unverified" });
      };
      const stream = new StreamMask();
      let streamedAt = 0;
      const logText = (text: string) => {
        if (text) append({ t: streamedAt, type: "message_delta", text });
      };
      run.releaseText = () => logText(stream.flush());
      const unanswered = () => ({ ...emptyOutcome(run.stop!), usage: run.lastUsage });
      const record = (event: RunEvent) => {
        if (run.finishing) return;
        // Text comes from a CLI's JSON, and everything below reads it as a string.
        if ("text" in event && typeof event.text !== "string") event = { ...event, text: "[not text]" };
        if (event.type === "message_delta") {
          if (event.first) run.releaseText?.();
          streamedAt = event.t;
          logText(stream.feed(event.text));
          // Claude sends whole text blocks, and those of its subagents side by side: they are not one text.
          if (run.meta.request.backend === "claude") run.releaseText?.();
          return;
        }
        // Events that can arrive within a message must not split a secret in it.
        if (!["usage", "warning", "status", "diff", "subagent"].includes(event.type)) run.releaseText?.();
        if (event.type === "tool_rules") {
          event = { ...event, name: safeToolName(event.name), tools: event.tools.map(safeToolName) };
        } else if (event.type === "tool_call" || event.type === "tool_result" || event.type === "tool_denied"
          || event.type === "permission_denied") {
          event = { ...event, name: safeToolName(event.name) };
        }
        event = maskEvent(event);
        if ((event.type === "error" || event.type === "warning") && echoesImage(run.spec, event.text)) event = { ...event, text: IMAGE_ECHO };
        if (event.type === "tool_call") run.toolCalls++;
        if (event.type === "usage") run.lastUsage = event.usage;
        append(event);
      };
      const append = (event: RunEvent) => {
        run.pending.push(JSON.stringify(event) + "\n");
        if (event.type === "permission_denied") {
          const { t: _t, type: _type, ...denial } = event;
          run.pendingDenials.push(denial);
        }
        if (run.flushQueued) return;
        run.flushQueued = true;
        run.writes = run.writes.then(async () => {
          run.flushQueued = false;
          const batch = run.pending;
          const denials = run.pendingDenials;
          run.pending = [];
          run.pendingDenials = [];
          try {
            await this.appendEvents(join(run.spec.runDir, "events.ndjson"), batch.join(""));
            // Listed only once the event is on disk, so the result never names a denial the log lacks (#123).
            run.denials.push(...denials.slice(0, MAX_DENIALS - run.denials.length));
          } catch (error) {
            // Once per run: a full disk must not flood the debug log.
            if (run.eventLost) return;
            run.eventLost = true;
            return debugLog(this.stateDir, "event_append", error, run.meta.run_id, run.originalPrompt);
          }
        });
        void run.writes.catch(() => {});
      };
      // A failed check before a launch ends the run with admission's reason (#224).
      const refused = (error: unknown) => {
        if (error instanceof PolicyError) return emptyOutcome("failed", error.reason);
        run.writes = run.writes.finally(() => debugLog(this.stateDir, "preflight", error, run.meta.run_id, run.originalPrompt));
        return emptyOutcome("failed", "preflight_failed");
      };
      // The owner's newest config under the project policy the run was admitted with.
      const current = () => {
        const { config } = this.setup;
        return run.policy ? effectiveConfig(config, run.policy.value, run.policy.top) : config;
      };
      const checkOwnerPolicy = async () => {
        const config = current();
        if (config.backends[run.meta.request.backend]?.enabled === false) {
          throw new PolicyError("backend_unavailable", "backend is unavailable");
        }
        await checkProtected(run.spec.cwd, config);
        if (run.source) await checkProtected(run.source, config);
      };
      // Taken once: a retry keeps it, so the first attempt's changes still count (#224).
      const baseline = run.stop ? undefined
        : await this.takeSnapshot(run).catch((error) => { outcome = refused(error); });
      while (baseline && !run.stop) {
        try {
          // First, so a backend disabled meanwhile is not even asked its version. A run keeps all other settings (#29).
          const denied = await checkOwnerPolicy().then(() => undefined, refused);
          if (run.stop) break;
          if (denied) {
            outcome = denied;
            break;
          }
          // The binary may have changed while the run was queued, or before a retry: a file replaced at the same path
          // is another program (#59).
          if ((run.spec.binary && fileIdentity(run.spec.binary) !== run.binaryIdentity) || (run.spec.kind === "implement"
            && (await run.adapter.version(run.spec.binary).catch(() => undefined) !== run.version
              || (run.adapter.handshake && await run.adapter.handshake(run.spec.binary).catch(() => undefined)
                !== run.adapter.testedHandshake)))) {
            outcome = emptyOutcome("failed", "backend_unverified");
            break;
          }
          if (run.spec.kind === "implement" && !run.stop) {
            const refusal = await checkBranchAndIndex(run.spec.cwd, current()).then(() => undefined, refused);
            if (refusal && !run.stop) {
              outcome = refusal;
              break;
            }
          }
          if (run.stop) break;
          run.before ??= baseline;
          if (run.acpUnprobed) {
            run.acpUnprobed = false;
            record({ t: Date.now(), type: "warning", text: "acp_unprobed" });
          }
          run.starting = true;
          const handle = await run.adapter.start(run.spec, record).finally(() => { run.starting = false; });
          run.handle = handle;
          // Kept the moment it arrives: a stop during the write below no longer replaces it (#224).
          const done = handle.done.then((result) => {
            if (!run.stop) {
              run.settled = true;
              run.outcome = result;
            }
            return result;
          });
          void done.catch(() => {});
          await this.persist(run, {
            pgid: handle.pid,
            pgid_start_time: handle.pid ? processIdentity(handle.pid)?.start_time : undefined,
          });
          // A handle that arrives after shutdown gave up on the run is killed at once.
          if (this.closed && run.finishing) await stopGroup(run.meta.pgid, run.meta.pgid_start_time, 0);
          if (run.stop) this.stopHandle(run);
          outcome = await (run.stop ? run.stopping!.then(unanswered) : Promise.race([
            done,
            run.stopStarted.then(() => run.stopping!).then(unanswered),
          ]));
        } catch (error) {
          // Chained into the run's writes, which finish awaits: a slow log must not run into the run's timeout.
          const logged = echoesImage(run.spec, String(error)) ? new Error(IMAGE_ECHO) : error;
          run.writes = run.writes.finally(() => debugLog(this.stateDir, "adapter", logged, run.meta.run_id, run.originalPrompt));
          outcome = emptyOutcome("failed", error instanceof UnsupportedError
            ? `unsupported: ${error.message}` : error instanceof Error ? error.message : undefined);
          outcome.usage = run.lastUsage;
          if (outcome.error) record({ t: this.now(), type: "error", text: outcome.error });
        }
        // A stopped backend may still send the rest of a secret: finish() releases its text.
        if (!run.stop) run.releaseText();
        const failure = outcome.status === "failed" || (outcome.status === "succeeded" && outcome.exit_code !== 0);
        const error = outcome.error;
        // A sign-in or quota failure is never retried, whatever a transient pattern says (#89).
        if (run.stop || run.reviewStop || run.meta.retried || !failure || !error || outcome.failure || error === "agy_settings_changed" ||
          error === "mcp_inventory_unexpected" || error === EVENT_UNHANDLED || error === "cleanup_failed" ||
          // Nobody can tell from here whether the session was already compacted (#209).
          run.spec.compact ||
          // The copy exists and may have worked already: a retry would fork the source a second time (#202).
          (run.spec.fork && (outcome.session_id ?? run.handle?.sessionId())) ||
          !run.transientErrors.some((pattern) => error.includes(pattern))) break;
        const stopped = run.handle;
        if (stopped?.afterStop) {
          // Checked before the next attempt's start fingerprints the settings again (#159).
          const confirmed = await this.stopGroup(run.meta.pgid, run.meta.pgid_start_time, this.killAfterMs, true)
            .catch(() => false);
          if (!confirmed || !run.meta.pgid) unconfirmed();
          const stopError = await stopped.afterStop().catch(() => "cleanup_failed");
          if (stopError) {
            outcome = { ...outcome, status: "failed", error: stopError };
            break;
          }
        } else if (stopped) {
          try {
            await this.stopGroup(run.meta.pgid, run.meta.pgid_start_time, this.killAfterMs);
          } catch (error) {
            this.logStop(run, error);
            unconfirmed();
            outcome = { ...outcome, status: "failed", error: "cleanup_failed" };
            break;
          }
        }
        // A stop requested during this cleanup keeps the handle, so the final check still runs (#159 review).
        if (run.stop || run.reviewStop) break;
        run.handle = undefined;
        await this.persist(run, { retried: true, pgid: undefined, pgid_start_time: undefined });
        // A settled run frees its session, so another run may have resumed it since.
        const { resume_session, fork } = run.spec;
        const taken = resume_session !== undefined && !fork && this.sessionBusy(run.meta.request.backend, resume_session, run);
        if (run.stop || run.reviewStop || taken) {
          run.meta.retried = undefined;
          break;
        }
        run.settled = false;
        run.outcome = undefined;
        // Moved, not copied: a stop before the next launch hands this same outcome to finish().
        run.carriedUsage = addUsage(run.carriedUsage, outcome.usage);
        outcome = { ...outcome, usage: undefined };
        run.lastUsage = undefined;
      }
      clearTimeout(timer);
      if (!run.stop) {
        run.settled = true;
        run.outcome = outcome;
      }
      // Processes the run left behind are stopped before the final snapshot (#59). Best effort: only a group whose
      // leader's start time was recorded can be told apart from a reused pgid.
      const checked = run.handle?.afterStop ? run.handle : undefined;
      if (!run.stop && run.meta.pgid) {
        const stopped = process.platform === "linux" && run.meta.pgid_start_time
          ? await this.stopGroup(run.meta.pgid, run.meta.pgid_start_time, 2_000, Boolean(checked))
            .then((confirmed) => !checked || confirmed, () => false) : false;
        if (!stopped) unconfirmed();
      }
      // Here, not in finish(): record() drops events once the run is finishing (#159).
      if (checked?.afterStop) {
        if ((run.stop && !(await run.stopping)) || !run.meta.pgid) unconfirmed();
        const stopError = await checked.afterStop().catch(() => "cleanup_failed");
        if (stopError && outcome.error !== stopError) {
          outcome = { ...outcome, ...(!run.stop && { status: "failed" as const }), error: stopError };
          if (run.settled) run.outcome = outcome;
        }
      } else if (run.stop) {
        await run.stopping;
        if (run.stopFailed) unconfirmed();
      }
      if (outcome.final_text && !((run.stop ?? outcome.status) === "failed" && outcome.failure)) {
        const { kinds } = maskSecrets(outcome.final_text);
        if (kinds.length) record({ t: this.now(), type: "warning", text: "secret_pattern_in_answer: " + kinds.join(",") });
      }
      await this.finish(run, outcome);
    } finally {
      clearTimeout(timer);
      // Not awaited: the review needs a slot of its own, and this run would hold one while it waits (#35).
      if (run.reviewing) void this.followReview(run).catch((error) => debugLog(this.stateDir, "follow_review", error, run.meta.run_id, run.originalPrompt));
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
    const stop = this.within(graceful, this.now() + this.killAfterMs, () => undefined)
      .then(() => this.stopGroup(run.meta.pgid, run.meta.pgid_start_time, this.killAfterMs, handle.afterStop !== undefined));
    // A failed stop is not tried again, and the run still ends (#159).
    run.stopping = stop.catch((error) => {
      run.stopFailed = true;
      this.logStop(run, error);
      return false;
    });
    run.resolveStopStarted();
  }

  /** The first snapshot of a run creates its objects folder; a run cancelled in the queue takes only the last one. */
  private async takeSnapshot(run: Run): Promise<Snapshot> {
    run.treeEnv ??= await scratchObjects(run.spec.cwd, join(run.spec.runDir, "objects"));
    return snapshot(run.spec.cwd, run.exclude, run.treeEnv);
  }

  /** Chained into the run's writes, so a slow log does not hold up the stop. */
  private logStop(run: Run, error: unknown): void {
    run.writes = run.writes.finally(() => debugLog(this.stateDir, "group_stop", error, run.meta.run_id, run.originalPrompt));
    void run.writes.catch(() => {});
  }

  /** A lock that cannot be released never changes the run's verdict. */
  private async releaseLock(run: Run): Promise<void> {
    await run.release?.().catch((error) => debugLog(this.stateDir, "lock_release", error, run.meta.run_id, run.originalPrompt));
  }

  private async finish(run: Run, outcome: BackendOutcome): Promise<void> {
    await run.stopping;
    const after = await this.takeSnapshot(run).catch((): Snapshot => ({ workspace_unverified: true }));
    const before = run.before ?? after;
    const listed = await changedFiles(run.spec.cwd, before, after, run.treeEnv).catch(() => undefined);
    const files = listed ?? [];
    // Only a run that would otherwise succeed waits for its schema. The check runs before `finishing`, so a stop during
    // it is handled like a stop during the snapshot above (#82).
    const schema = run.schema = run.spec.output_schema && !run.stop && verdict(before, after, outcome, run.spec.kind).status === "succeeded"
      ? await schemaMatch(run.spec.output_schema, outcome.structured_output, this.schemaLimitMs) : undefined;
    run.releaseText?.();
    run.finishing = true;
    await run.stopping;
    if (run.stop) outcome = { ...outcome, status: run.stop };
    outcome = withoutPrivateAnswer(outcome);
    const decision = verdict(before, after, outcome, run.spec.kind, schema);
    run.decided = { verdict: decision, outcome, files };
    const session = sessionIdOf(outcome.session_id ?? run.handle?.sessionId());
    const prompt = run.originalPrompt;
    if (outcome.diagnostic) {
      const diagnostic = echoesImage(run.spec, outcome.diagnostic) ? IMAGE_ECHO : outcome.diagnostic;
      run.writes = run.writes.finally(() => debugLog(this.stateDir, "adapter_diagnostic", new Error(diagnostic), run.meta.run_id, prompt));
    }
    const comparable = !before.workspace_unverified && !after.workspace_unverified;
    // The trees decide, not the list: an unreadable list must not hide the change (#222).
    const changed = comparable && before.tree !== after.tree;
    const has_diff = changed && await captureDiff(["git", "-C", run.spec.cwd, ...GIT_SAFE, "diff", "--no-ext-diff", "--no-textconv",
      "--no-color", ...WHOLE_TREE, "-M", before.tree, after.tree, "--"], join(run.spec.runDir, "diff.patch"), { ...gitEnv(), ...run.treeEnv });
    const diff_size = has_diff ? await diffSize(run.spec.cwd, before, after, join(run.spec.runDir, "diff.patch"), run.treeEnv) : undefined;
    // They can hold untracked files. A failed removal must not cost the run its final record; pruning the run removes them.
    await rm(join(run.spec.runDir, "objects"), { recursive: true, force: true }).catch(() => {});
    const warnings = [...(listed ? [] : ["changed_files_unavailable"]), ...(changed && !has_diff ? ["diff_unavailable"] : [])];
    if (warnings.length) {
      const text = warnings.map((text) => JSON.stringify({ t: this.now(), type: "warning", text } satisfies RunEvent) + "\n").join("");
      run.writes = run.writes.then(() => this.appendEvents(join(run.spec.runDir, "events.ndjson"), text)
        .catch((error) => debugLog(this.stateDir, "event_append", error, run.meta.run_id, prompt)));
    }
    await run.writes;
    if (!classified(outcome)) await this.writeAnswer(run, "run", outcome.final_text);
    const review_by = run.meta.request.review_by;
    const chained = review_by !== undefined && decision.status === "succeeded" && has_diff;
    // A chained review keeps the lock, so no other implement changes the tree it reads.
    if (!chained) await this.releaseLock(run);
    const meta: Meta = {
      ...run.meta,
      state: chained ? "reviewing" : decision.status, reason: decision.reason, verdict: decision,
      ...(!chained && { finished_at: this.now() }),
      session_id: session, result: this.resultFields(run, outcome, files), ...(has_diff && { has_diff: true as const }), ...(diff_size && { diff_size }),
      ...(review_by !== undefined && !chained && {
        review: { state: "skipped" as const, reason: decision.status !== "succeeded" ? "implement_not_succeeded"
          : comparable && !changed ? "no_diff" : "diff_unavailable" },
      }),
    };
    if (run.writer) return;
    run.writer = "run";
    run.writes = run.writes.then(() => this.writeMeta(run.spec.runDir, meta));
    await run.writes;
    run.meta = meta;
    if (chained) {
      run.reviewing = true;
      // Not the final record yet: followReview() or a stopping server writes that one.
      run.writer = undefined;
    } else {
      run.persisted = true;
      run.result = this.toResult(meta, outcome.final_text);
    }
  }

  /** Through run.writes, so finish() cannot touch the answer of a run that a stopping server took over (#224). */
  private writeAnswer(run: Run, writer: NonNullable<Run["writer"]>, text: string): Promise<void> {
    run.writes = run.writes.then(async () => {
      if (run.writer && run.writer !== writer) return;
      await writeFile(join(run.spec.runDir, "final.md"), text, { mode: 0o600 });
    });
    return run.writes;
  }

  private resultFields(run: Run, outcome: BackendOutcome, changed_files: ResultFields["changed_files"]): ResultFields {
    const failure = classified(outcome);
    const prompt = run.originalPrompt;
    return {
      ...(failure ? { error: failure, hint: failureHint(failure, run.meta.request.backend) }
        : outcome.error && { error: errorCode(outcome.error, run.transientErrors) }),
      // A short prompt is common text: redacting it would mangle answers that merely contain it (#59).
      // oxlint-disable-next-line typescript/no-misused-spread -- the threshold counts Unicode code points
      structured_output: [...prompt].length >= 32 ? redactPrompt(outcome.structured_output, prompt) : outcome.structured_output,
      usage: addUsage(run.carriedUsage, outcome.usage),
      changed_files,
      tool_calls: run.toolCalls,
      ...(run.denials.length && { denials: run.denials }),
      ...(outcome.model_used && { model_used: outcome.model_used }),
    };
  }

  /**
   * Runs the review chained to a reviewing implement run, then ends that run with its own verdict (#35).
   * Only a stopping server may finalize it instead (`writer`). The lock is released after the review run has stopped.
   */
  private async followReview(run: Run): Promise<void> {
    const backend = run.meta.request.review_by!;
    let child: Run | undefined;
    let review: Review = { backend, state: "cancelled", reason: "cancelled" };
    try {
      if (!run.reviewStop) {
        const diff = await readFile(join(run.spec.runDir, "diff.patch"), "utf8");
        const prompt = reviewPrompt(run.originalPrompt, run.meta.result?.changed_files ?? [], diff);
        const at = this.now() + 45_000;
        const request = runRequestSchema.parse({
          backend, kind: "review", role: "reviewer", prompt, cwd: run.spec.cwd, wait_s: 0, tier: run.meta.tier,
        });
        // A stop asked for meanwhile counts as expiry, so the review is never queued.
        const prepared = await this.prepare(request, at, () => this.now() >= at || !!run.reviewStop, {
          review_of: run.meta.run_id, exclude: run.exclude, source: run.source,
          policy: run.policy, project: run.project, project_policy: run.meta.project_policy,
          labels: { work_class: "review", ...(run.meta.domain && { domain: run.meta.domain }) },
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
          review = reviewOf(child.meta, backend, await this.result(run_id));
        }
      }
    } catch (error) {
      await debugLog(this.stateDir, "review_chain", error, run.meta.run_id, run.originalPrompt);
      if (child) {
        this.requestStop(child, "cancelled");
        await child.done;
      }
      review = { ...(child && { run_id: child.meta.run_id }), backend, state: "failed", reason: "review_failed" };
    }
    try {
      await run.writes.catch(() => {});
      const text = await readFile(join(run.spec.runDir, "final.md"), "utf8").catch(() => "");
      if (run.writer) return;
      run.writer = "run";
      // In memory first: if the write fails, dispose() must not turn the implement verdict into run_store_failed.
      Object.assign(run.meta, { state: run.meta.verdict!.status, finished_at: this.now(), review });
      run.result = this.toResult(run.meta, text);
      await this.saveReviewed(run);
      run.persisted = true;
    } finally {
      await this.releaseLock(run);
      await this.dispose(run);
    }
  }

  /**
   * At most three tries, within one second for writes and pauses together. After that the record waits in memory for
   * retryUnsaved() or a reconcile, and its active marker stays (#224).
   */
  private async saveReviewed(run: Run): Promise<void> {
    const meta = { ...run.meta };
    const at = this.now() + 1_000;
    const late = Symbol("late");
    for (let tries = 1; ; tries++) {
      const write = run.writes = run.writes.catch(() => {}).then(() => this.writeMeta(run.spec.runDir, meta));
      const failure = await this.within(write.then(() => undefined, (error: unknown) => error ?? new Error("write failed")), at, () => late);
      if (failure === undefined) return;
      if (failure === late || tries === 3 || this.now() + 300 >= at) {
        this.unsaved.set(meta.run_id, meta);
        if (failure === late) {
          // A recovery write must not land before this one, which would then overwrite it.
          this.writing.add(meta.run_id);
          void write.catch(() => {}).finally(() => this.writing.delete(meta.run_id));
        }
        this.retryUnsaved();
        throw failure === late ? new Error("run record write timed out") : failure;
      }
      await sleep(300);
    }
  }

  /** Tries again after a pause, for as long as a final or batch record is unsaved. */
  private retryUnsaved(): void {
    if (this.unsavedTimer || !(this.unsaved.size + this.unsavedBatches.size)) return;
    this.unsavedTimer = setTimeout(() => {
      void this.writeUnsaved().finally(() => {
        this.unsavedTimer = undefined;
        this.retryUnsaved();
      });
    }, this.unsavedRetryMs).unref();
  }

  /** One pass at a time, so a record is written and announced once: a second caller waits for the first one's pass. */
  private writeUnsaved(): Promise<void> {
    return this.savingUnsaved ??= this.saveUnsaved().finally(() => { this.savingUnsaved = undefined; });
  }

  private async saveUnsaved(): Promise<void> {
    for (const [id, meta] of this.unsaved) {
      if (this.writing.has(id)) continue;
      // The failure was logged when the run ended; the next pass tries again.
      if (!(await this.writeMeta(this.dir(id), meta).then(() => true, () => false))) continue;
      this.unsaved.delete(id);
      await clearActive(this.stateDir, id).catch(() => {});
      this.announce(meta);
    }
    for (const [id, record] of this.unsavedBatches) {
      if (this.writing.has(id)) continue;
      await atomicMeta(join(this.stateDir, "batches"), record, id + ".json").then(() => this.unsavedBatches.delete(id), () => {});
    }
  }

  private async dispose(run: Run): Promise<void> {
    const taken = () => run.writer === "shutdown";
    // The timer would hold the prompt and the images until it fires.
    clearTimeout(run.queueTimer);
    try {
      await run.writes.catch(() => {});
      if (!terminal(run.meta.state) && !taken()) {
        try {
          if (run.handle) this.stopHandle(run);
          await run.stopping;
          await this.releaseLock(run);
        } finally {
          run.releaseText?.();
          // The handle may have emitted while it stopped: its events land before the terminal meta (#60 review).
          await run.writes.catch(() => {});
        }
        if (taken()) return;
        run.writer = "run";
        const decision: Verdict = { status: "failed", reason: "run_store_failed", workspace_unverified: true };
        const meta: Meta = Object.assign(run.meta, {
          state: "failed", reason: decision.reason, verdict: decision, finished_at: this.now(),
        });
        run.writes = run.writes.catch(() => {}).then(() => this.writeMeta(run.spec.runDir, meta));
        try {
          await run.writes;
        } catch (error) {
          this.unsaved.set(meta.run_id, { ...meta });
          this.retryUnsaved();
          throw error;
        }
        run.persisted = true;
      }
    } finally {
      // A final record that is still to be written keeps its marker (#224).
      if (!taken() && !this.unsaved.has(run.meta.run_id)) {
        await clearActive(this.stateDir, run.meta.run_id).catch(() => {});
      }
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

  /** Looks once a second for `runs cancel` requests, only for this server's own runs and only while it has some (cli:7). */
  private watchCancels(): void {
    if (this.cancelWatch) return;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      await Promise.all([...this.active.keys()].map(async (id) => {
        // Not awaited: a run that stops slowly must not hold up the next request.
        if (await takeCancel(this.stateDir, id)) void this.cancel(id, { deadlineAt: this.now() + 50_000 }).catch(() => {});
      }));
      busy = false;
    };
    this.cancelWatch = setInterval(() => {
      if (this.active.size) return void tick();
      clearInterval(this.cancelWatch);
      this.cancelWatch = undefined;
    }, 1_000).unref();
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
  /** A run's task root (#118): its parent's root, from the parent's record or its last log line, else the parent. */
  private async rootOf(escalated_from: string | undefined, run_id: string, routed: boolean): Promise<string> {
    if (escalated_from === undefined) return run_id;
    const unreadable: string[] = [];
    const parent = await this.readRecord(escalated_from, unreadable);
    // A refused run never started, so it is no attempt; a run without a route is in no task and keeps its plain link.
    if (routed && parent?.refused) throw new PolicyError("escalated_from_refused", "escalated_from names a refused run; name the attempt itself");
    if (parent) return parent.root ?? parent.run_id;
    const line = (await readAll(this.stateDir)).find(({ run_id: id }) => id === escalated_from);
    if (!line && unreadable.length) throw historyUnreadable();
    return line?.root ?? escalated_from;
  }

  /**
   * Every attempt of a task, oldest first (#118): its log lines whatever their age, so pruning never resets the count,
   * plus its retained routed runs without a line, which count as unlabelled.
   */
  private async chain(root: string): Promise<RouteAttempt[]> {
    const { attempts, hidden } = await this.routeAttempts();
    if (hidden) throw historyUnreadable();
    return attempts.filter((attempt) => attempt.root === root)
      .sort((a, b) => compare(a.attempt_at, b.attempt_at) || compare(a.run_id, b.run_id));
  }

  /** `hidden`: an unreadable record without a log line, which may be an attempt of any task (#224). */
  private async routeAttempts(): Promise<{ attempts: RouteAttempt[]; hidden: boolean }> {
    const lines: (RouteAttempt & { tokens?: number })[] = await readAll(this.stateDir);
    const logged = new Set(lines.map(({ run_id }) => run_id));
    await this.ready;
    // A dry run never creates the store, so it may not exist yet.
    const { records, unreadable } = await this.records().catch(noStore);
    for (const meta of records) {
      if (!meta || meta.refused || !meta.rung || !meta.work_class || logged.has(meta.run_id)) continue;
      lines.push({
        run_id: meta.run_id, root: meta.root ?? meta.run_id, attempt_at: new Date(meta.created_at).toISOString(),
        backend: meta.request.backend as RoutingBackend, rung: meta.rung, work_class: meta.work_class,
        ...(meta.domain && { domain: meta.domain }),
        ...(typeof meta.result?.usage?.total_tokens === "number" && { tokens: meta.result.usage.total_tokens }),
      });
    }
    return { attempts: lines, hidden: unreadable.some((id) => !logged.has(id)) };
  }

  private routing() {
    const { routing } = this.setup.config;
    if (!routing) throw new PolicyError("routing_unconfigured", "the config has no routing block");
    return routing;
  }

  /** runs pick (#118): the rung admission would pick, with its floor and reasons. */
  async routePick(input: { backend: string; work_class: string; domain?: string; tier?: string; role?: Role; kind?: RunSpec["kind"] }) {
    const routing = this.routing();
    const kind = input.kind ?? "implement";
    const role = input.role ?? (kind === "implement" ? "worker" : kind === "review" ? "reviewer" : "explorer");
    const floor = floorOf(routing, { role, kind, tier: input.tier, domain: input.domain });
    const now = this.now();
    return pick(routing, await readLabels(this.stateDir, now - routing.memory_days * 86_400_000), {
      backend: input.backend as RoutingBackend, work_class: input.work_class, domain: input.domain, tier: input.tier, floor,
    }, now, this.setup.config.roles[role]?.allowed_models);
  }

  /** runs next (#118): the rung a retry of this run's task would get, or why it stops. */
  async routeNext(id: string) {
    const routing = this.routing();
    const meta = await this.meta(id);
    if (!meta) throw new PolicyError("run_not_found", "unknown run id");
    if (meta.refused) throw new PolicyError("run_refused", "a refused run is no attempt");
    const { kind } = meta.request;
    const role = (meta.request.role ?? (kind === "implement" ? "worker" : kind === "review" ? "reviewer" : "explorer")) as Role;
    const floor = floorOf(routing, { role, kind, tier: meta.tier, domain: meta.domain });
    return next(routing, await this.chain(meta.root ?? meta.run_id), meta.request.backend as RoutingBackend, floor, this.now(), this.setup.config.roles[role]?.allowed_models);
  }

  /** runs report --by route (#118). */
  async routeReport({ since, until }: { since: number; until: number }) {
    return routeReport((await this.routeAttempts()).attempts, since, until);
  }

  /**
   * Labels a finished, routed run for route memory (#118). The log line is appended first and is the source of truth;
   * the meta label is a display copy, so a failure after the append is fixed by labelling again.
   */
  async label(id: string, outcome: RouteOutcome, cause?: string): Promise<NonNullable<Meta["label"]>> {
    if (!this.setup.config.routing) throw new PolicyError("routing_unconfigured", "the config has no routing block");
    const meta = await this.meta(id);
    if (!meta) throw new PolicyError("run_not_found", "unknown run id");
    if (!terminal(meta.state)) throw new PolicyError("run_not_finished", "only a finished run can be labelled");
    if (meta.refused) throw new PolicyError("run_refused", "a refused run cannot be labelled");
    if (!meta.rung || !meta.work_class) throw new PolicyError("not_routed", "the run has no rung or work class");
    // meta.reason is backend_failed on such a run; the classified code is on the result.
    if (outcome === "model-fail" && (meta.result?.error === "quota_exhausted" || meta.result?.error === "auth_required")) {
      throw new PolicyError("label_conflicts_with_failure", "the run ended for quota or sign-in, not the model; label it env-fail");
    }
    const now = this.now();
    const tokens = meta.result?.usage?.total_tokens;
    await appendLabel(this.stateDir, {
      date: new Date(now).toISOString(), run_id: meta.run_id, root: meta.root ?? meta.run_id,
      attempt_at: new Date(meta.created_at).toISOString(), backend: meta.request.backend as RoutingBackend,
      rung: meta.rung, work_class: meta.work_class, ...(meta.domain && { domain: meta.domain }), outcome,
      model: meta.model, ...(meta.effort !== undefined && { effort: meta.effort }),
      ...(typeof tokens === "number" && { tokens }),
    });
    const label = { outcome, ...(cause && { cause }), at: now };
    await atomicMeta(this.dir(id), { ...meta, label });
    return label;
  }

  async get(id: string, options?: Partial<Deadline>) {
    if (!validId.test(id)) return;
    const read = async () => {
      const meta = await this.current(id);
      return meta && { ...summary(meta), caps: meta.caps, verdict: meta.verdict, session_id: meta.session_id };
    };
    return this.bounded(read(), options);
  }

  /** One page of a run's full event log, which holds transcript text. */
  async events(id: string, after: number, limit: number, options?: Partial<Deadline>) {
    if (!(await this.get(id, options))) return;
    let total = 0;
    const page: string[] = [];
    await this.bounded(readNewLines(join(this.dir(id), "events.ndjson"), newTail().cursor, (line) => {
      if (total >= after && page.length < limit) page.push(line);
      total++;
    }).catch(missingFile), options);
    // A damaged line is skipped, but the cursor counts it (#222).
    const events = page.map(parsed).filter((event) => event !== undefined) as RunEvent[];
    const next = after + page.length;
    return { events, total, ...(next < total && { next }) };
  }

  /** Stops every run this server owns, because the stdio server is going away. */
  async shutdown(options: Deadline): Promise<void> {
    this.closed = true;
    // All stops are requested before any slot frees up, so no queued run starts.
    await Promise.allSettled([...this.active.keys()].map((id) => this.cancel(id, options)));
    const until = this.now() + this.stopBudget.save;
    const runs = [...this.active.values()];
    // Read at the first stop that needs it: one walk of /proc for each run could use up the time to save them.
    let table: ReturnType<typeof processTable> | undefined;
    const readTable = () => table ??= processTable();
    const save = async () => {
      const abandon = (some: Run[]) => Promise.allSettled(some.map((run) => this.abandon(run, until, readTable)));
      // Reviewing parents last: their lock may go only after their review's process is gone (#35).
      await this.within(abandon(runs.filter((run) => run.meta.state !== "reviewing")), until - this.stopBudget.takeover / 2, () => undefined);
      await abandon(runs.filter((run) => run.meta.state === "reviewing"));
      await Promise.allSettled(runs.filter((run) => run.writer === "run").map((run) => run.done));
      await this.writeUnsaved();
    };
    // A disk that does not answer must not keep the server alive: the next one handles what is left (#224).
    await this.within(save(), until, () => undefined);
  }

  /**
   * A run that outlasted the shutdown budget is recorded now, because this process is about to exit. A settled run may
   * first finish saving itself and keeps its own result either way; any other is killed and recorded as cancelled.
   * An implement run whose process (or whose review's) is not known to be gone keeps its lock and a record that is not final: the
   * next server's reconcile stops its group and recovers it (#224).
   */
  private async abandon(run: Run, until: number, table: typeof processTable): Promise<void> {
    if (run.settled) {
      run.reviewStop ??= "cancelled";
      await this.within(run.done, until - this.stopBudget.takeover, () => undefined);
    }
    if (run.writer) return;
    const reviewing = run.meta.state === "reviewing";
    if (!reviewing) {
      run.releaseText?.();
      run.finishing = true;
      if (!this.decisionOf(run)) run.stop ??= "cancelled";
      // The exited() check below decides about the lock.
      await stopGroup(run.meta.pgid, run.meta.pgid_start_time, 0, false, table).catch((error) => this.logStop(run, error));
      // The adapter's own cleanup may not get to run, and reaping skips finished runs.
      await rm(join(run.spec.runDir, "mcp.json"), { force: true }).catch(() => {});
    }
    const child = run.review;
    // The KILL is not waited for: give the process a moment to be gone before the lock goes. A run that has no worktree
    // to guard, its own or its implement run's, is recorded in any case.
    const guards = run.release || run.meta.review_of;
    const gone = await this.exited(reviewing ? child : run.settled ? undefined : run, this.now() + 500);
    if ((guards && !gone) || run.writer) return;
    run.writer = "shutdown";
    let changes: Partial<Meta>;
    let answer: string | undefined;
    if (reviewing) {
      // The implementer is done: it ends with its own verdict, and with the review's result if there is one.
      const backend = run.meta.request.review_by!;
      const review = child && !terminal(child.meta.state) ? this.decisionOf(child) : undefined;
      const reviewMeta = child && review && {
        ...child.meta, state: review.verdict.status, reason: review.verdict.reason, verdict: review.verdict,
        result: this.resultFields(child, review.outcome, review.files),
      };
      changes = {
        state: run.meta.verdict!.status,
        review: child && terminal(child.meta.state) ? reviewOf(child.meta, backend, child.result)
          : reviewMeta ? reviewOf(reviewMeta, backend, this.toResult(reviewMeta, review!.outcome.final_text))
            : { ...run.meta.review, backend, state: "cancelled", reason: "cancelled" },
      };
    } else {
      // Read again: finish() may have got this far meanwhile.
      const decided = this.decisionOf(run);
      const outcome = decided?.outcome;
      const decision: Verdict = decided?.verdict ?? { status: "cancelled", reason: "cancelled", workspace_unverified: true };
      const backend = run.meta.request.review_by;
      answer = outcome?.final_text;
      const usage = outcome ? undefined : addUsage(run.carriedUsage, run.lastUsage);
      changes = {
        state: decision.status, reason: decision.reason, verdict: decision,
        ...(usage && { result: { changed_files: [], usage } }),
        ...(outcome && {
          session_id: sessionIdOf(outcome.session_id ?? run.handle?.sessionId()), result: this.resultFields(run, outcome, decided!.files),
          ...(backend && {
            review: decision.status === "succeeded" ? { backend, state: "cancelled", reason: "cancelled" }
              : { state: "skipped", reason: "implement_not_succeeded" },
          }),
        }),
      };
    }
    await this.releaseLock(run);
    Object.assign(run.meta, changes, { finished_at: this.now() });
    run.writes = run.writes.catch(() => {});
    if (answer) void this.writeAnswer(run, "shutdown", answer);
    run.writes = run.writes.then(() => {
      // Denials already in the event log stay in the result of an abandoned run too (#123).
      if (run.denials.length) run.meta.result = { changed_files: [], ...run.meta.result, denials: run.denials };
      return this.writeMeta(run.spec.runDir, { ...run.meta });
    });
    await run.writes;
    if (answer !== undefined) run.result = this.toResult(run.meta, answer);
    await clearActive(this.stateDir, run.meta.run_id).catch(() => {});
    this.announce(run.meta);
  }

  /** A taken-over run's verdict: finish()'s when it got that far, else one from the settled outcome alone (#224). */
  private decisionOf(run: Run): Run["decided"] {
    if (run.decided) return run.decided;
    if (!run.settled || !run.outcome) return;
    const outcome = withoutPrivateAnswer(run.outcome);
    const unverified: Snapshot = { workspace_unverified: true };
    // An answer whose schema check did not end is not reported as a match.
    const decision = verdict(unverified, unverified, outcome, run.spec.kind, run.spec.output_schema && (run.schema ?? "timeout"));
    return { verdict: decision, outcome, files: [] };
  }

  /** Whether a run's process is known to be gone by `at`: it has none, or its handle ended. One inside adapter.start() is not (#224). */
  private exited(run: Run | undefined, at: number): Promise<boolean> {
    if (!run?.handle) return Promise.resolve(!run?.starting);
    return this.within(run.handle.done.then(() => true, () => true), at, () => false);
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

  async status(id: string, options: Deadline & { after_event?: number; wait_s?: number; until?: "event" | "terminal" }) {
    const at = this.deadline(options);
    // The poll ends 300 ms early, so that its last read, with progress, beats the deadline.
    const duration = Math.max(0, Math.min(at - this.now() - 300, Math.min(50, Math.max(0, options.wait_s ?? 0)) * 1000));
    const cursor = options.after_event === undefined ? undefined : Math.max(0, Math.floor(options.after_event));
    let latest: Status | undefined;
    const poll = this.poll(id, cursor, performance.now() + duration, options.until ?? "event", (status) => { latest = status; });
    return this.within(poll, at, () => latest);
  }

  /** One line for a progress notification (#66): fixed words, counts and checked names only. */
  async describe(id: string, tail = newTail()): Promise<string | undefined> {
    const meta = await this.meta(id);
    if (!meta || !STATES.has(meta.state)) return;
    const waiting = meta.state === "queued" ? validWaiting(meta.waiting_on) : undefined;
    if (waiting) return `queued, waiting on ${waiting}`;
    if (!ACTIVE.has(meta.state)) return meta.state;
    await readNewLines(join(this.dir(id), "events.ndjson"), tail.cursor, (line) => tail.activity.add(line)).catch(missingFile);
    const { tool_calls, last_tool, files_changed } = tail.activity.value();
    const files = files_changed === undefined ? "" : `, ${files_changed} file${files_changed === 1 ? "" : "s"} changed`;
    return `${meta.state}, ${tool_calls} tool calls${last_tool ? `, last ${last_tool}` : ""}${files}`;
  }

  private async poll(id: string, after: number | undefined, stop: number, mode: "event" | "terminal", update: (status: Status) => void) {
    const dir = this.dir(id);
    const metaPath = join(dir, "meta.json");
    const logPath = join(dir, "events.ndjson");
    const cursor = { offset: 0, partial: Buffer.alloc(0) };
    const activity = progress();
    const lines: string[] = [];
    // A wait for the end that passes no cursor gets the line count, not the events.
    const countOnly = mode === "terminal" && after === undefined;
    const from = after ?? 0;
    let count = 0;
    let meta: Meta | undefined;
    let previousMeta: Awaited<ReturnType<typeof stat>> | undefined;
    let previousLog: typeof previousMeta;
    let delay = 25;
    for (;;) {
      const [metaStat, logStat] = await Promise.all([stat(metaPath).catch(missingFile), stat(logPath).catch(missingFile)]);
      // A final record may exist in memory only, even without its folder.
      if (!metaStat && !this.unsaved.has(id)) return;
      // atomicMeta renames a new file in, so the inode catches a same-size rewrite within one mtime tick.
      const changed = this.unsaved.has(id) || metaStat?.ino !== previousMeta?.ino || metaStat?.mtimeMs !== previousMeta?.mtimeMs || metaStat?.size !== previousMeta?.size ||
        logStat?.mtimeMs !== previousLog?.mtimeMs || logStat?.size !== previousLog?.size;
      const previousState: RunState | undefined = meta?.state;
      if (!meta || changed) meta = await this.current(id);
      if (!meta) return;
      const status: Status = {
        run_id: id, state: meta.state, reason: meta.reason, after_event: from, events: [],
        ...(meta.service_tier && { service_tier: meta.service_tier }),
        elapsed_s: ((meta.finished_at ?? this.now()) - meta.created_at) / 1000,
        ...(meta.review?.run_id && { review: { run_id: meta.review.run_id } }),
        ...(meta.project_policy && { project_policy: meta.project_policy }),
        ...(meta.state === "queued" && validWaiting(meta.waiting_on) && { waiting_on: meta.waiting_on }),
      };
      if (mode === "terminal") update(status);
      if (changed) {
        // The writer appends its final events before publishing terminal metadata.
        const snapshot = terminal(meta.state) ? await stat(logPath).catch(missingFile) : logStat;
        if (snapshot && cursor.offset < snapshot.size) {
          await readNewLines(logPath, cursor, (line) => {
            activity.add(line);
            if (!countOnly && count >= from && lines.length < 100) lines.push(line);
            count++;
          }, undefined, snapshot.size).catch(missingFile);
        }
        previousMeta = metaStat;
        previousLog = logStat;
      }
      if (mode === "event" || terminal(meta.state) || performance.now() >= stop) {
        const events: Status["events"] = [];
        for (const line of lines) {
          const event = parsed(line) as RunEvent | undefined;
          if (!event) continue;
          const { t } = event;
          // The type is shown only when it is a plain word, as in the follow view (#66).
          const type = typeof event.type === "string" && eventType.test(event.type) ? event.type : "?";
          const last = events.at(-1);
          // Streamed text is one entry with a count; the cursor still counts lines.
          if (type === "message_delta" && last?.type === type) {
            last.n = (last.n ?? 1) + 1;
            continue;
          }
          events.push({
            t, type,
            ...((event.type === "tool_call" || event.type === "tool_result" || event.type === "tool_denied" || event.type === "tool_rules"
              || event.type === "permission_denied") &&
              typeof event.name === "string" && toolName.test(event.name) && { name: event.name }),
          });
        }
        status.events = events;
        status.after_event = countOnly ? count : from + lines.length; // Damaged lines count too (#222).
        if (ACTIVE.has(meta.state)) status.progress = activity.value();
        update(status);
        if (terminal(meta.state) || performance.now() >= stop ||
          (mode === "event" && (lines.length || (previousState && previousState !== meta.state)))) return status;
      }
      delay = nextDelay(delay, changed);
      await sleep(Math.min(delay, Math.max(0, stop - performance.now())), undefined, { ref: false });
    }
  }

  private toResult({ run_id, verdict, reason, refused, gate, session_id, tier, escalated_from, prompt_ignored, has_diff, diff_size, result, worktree, review, project_policy, skills,
    work_class, domain, root, rung, picked, label, floor }:
    Pick<Meta, "run_id" | "verdict" | "reason" | "refused" | "gate" | "session_id" | "tier" | "escalated_from" |
      "prompt_ignored" | "has_diff" | "diff_size" | "result" | "worktree" | "review" | "project_policy" | "skills" | keyof RouteLabels>, full: string): RunResult {
    const max = this.setup.config.policy.max_result_chars;
    const cut = full.length > max;
    const final_text = cut ? full.slice(0, max) : full;
    return {
      final_text, verdict, session_id, changed_files: [],
      ...(cut && { truncated: true as const, final: `agent-mcp://runs/${run_id}/final` }),
      ...(has_diff && { diff: `agent-mcp://runs/${run_id}/diff` }), ...(diff_size && { diff_size }),
      ...result, tier, escalated_from, log: `agent-mcp://runs/${run_id}/events`,
      ...(!verdict && { reason }), ...(refused && { refused }), ...(gate && { gate }), ...(project_policy && { project_policy }), ...(prompt_ignored && { prompt_ignored }),
      ...(worktree && { worktree }), ...(review && { review }), ...(skills && { skills }),
      ...(work_class && { work_class }), ...(domain && { domain }), ...(root && { root }), ...(rung && { rung }),
      ...(picked && { picked }), ...(label && { label }), ...(floor && { floor }),
    };
  }

  async result(id: string, options?: Deadline) {
    const read = async () => {
      const meta = await this.current(id);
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
    if (meta?.run_id !== id || !FINAL_STATES.has(meta.state)) return;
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
    const records = (await this.records().catch(noStore)).records.filter((meta) => !meta.refused && !meta.review_of);
    return {
      finished: records.filter((meta) => FINAL_STATES.has(meta.state) && typeof meta.finished_at === "number"
        && meta.finished_at > since).sort((a, b) => b.finished_at! - a.finished_at!),
      pending: records.filter((meta) => !FINAL_STATES.has(meta.state)),
    };
  }

  async list(options: Partial<Deadline> & {
    state?: RunState | "active"; limit?: number; cwd?: string; backend?: string; kind?: string;
    /** Whether the caller can show this row; one it cannot show does not count towards the limit. */
    shows?: (row: ReturnType<typeof summary<Meta>>) => boolean;
  } = {}) {
    const read = async () => {
      await this.ready;
      const { records } = await this.records();
      const { state, backend, kind } = options;
      const states: readonly (string | undefined)[] = state === "active" ? UNFINISHED : [state];
      const matching = records.filter((meta) => (!state || states.includes(meta.state))
        && (!backend || meta.request?.backend === backend) && (!kind || meta.request?.kind === kind))
        .sort((a, b) => b.created_at - a.created_at);
      const limit = Math.max(0, options.limit ?? 50);
      const belongs = options.cwd ? await inProject(this.stateDir, options.cwd) : () => true;
      const rows: ReturnType<typeof summary<Meta>>[] = [];
      for (const meta of matching) {
        if (rows.length >= limit) break;
        if (!belongs(meta)) continue;
        const row = summary(meta);
        if (options.shows?.(row) ?? true) rows.push(row);
      }
      return rows;
    };
    return this.bounded(read(), options);
  }

  /** As list(), for the records `where` keeps: it sees every record, before the sort and the limit. */
  async select(where: (meta: Meta) => boolean | Promise<boolean>, options: Partial<Deadline> & { state?: RunState; limit?: number } = {}) {
    const read = async () => {
      await this.ready;
      const kept: Meta[] = [];
      for (const meta of (await this.records()).records) {
        if ((!options.state || meta.state === options.state) && await where(meta)) kept.push(meta);
      }
      return kept.sort((a, b) => b.created_at - a.created_at).slice(0, Math.max(0, options.limit ?? 50)).map(summary);
    };
    return this.bounded(read(), options);
  }

  async report(options: Partial<Deadline> & { since: number; until: number }) {
    const deadlineAt = this.deadline(options);
    const read = async () => {
      await this.ready;
      const { since, until } = options;
      return aggregate((await this.records({ deadlineAt })).records, since, until);
    };
    return this.bounded(read(), { deadlineAt });
  }

  /** How many records of the store cannot be read, for doctor (#224). */
  async unreadableRecords(): Promise<number> {
    return (await this.records().catch(noStore)).unreadable.length;
  }

  /** The record of this id, undefined when there is none. One that cannot be read is added to `unreadable` instead (#224). */
  private async readRecord(id: string, unreadable: string[]): Promise<Meta | undefined> {
    try {
      const meta = await this.readMeta(id);
      if (meta === undefined || meta?.run_id === id) {
        this.unreadableRuns.delete(id);
        return meta;
      }
      await this.noteUnreadable(id, new Error("invalid run id in metadata"), unreadable);
    } catch (error) {
      if (error instanceof PolicyError) throw error;
      // The parser's own message quotes the record.
      await this.noteUnreadable(id, error instanceof SyntaxError ? new Error("meta.json is not valid JSON") : error, unreadable);
    }
  }

  private async noteUnreadable(id: string, error: unknown, unreadable: string[]): Promise<void> {
    unreadable.push(id);
    this.unreadableRuns.add(id);
    if (this.loggedUnreadable.has(id)) return;
    this.loggedUnreadable.add(id);
    await debugLog(this.stateDir, "meta_read", error, id);
  }

  private async records(report?: Deadline): Promise<Records> {
    const unreadable: string[] = [];
    const entries = await readdir(this.directory, { withFileTypes: true });
    if (report && this.now() >= report.deadlineAt) throw new PolicyError("deadline_exceeded", "the deadline passed");
    const names = entries.filter((entry) => entry.isDirectory() && validId.test(entry.name)).map((entry) => entry.name);
    const records = await mapPool(names, READ_CONCURRENCY, async (name) => {
      if (report && this.now() >= report.deadlineAt) throw new PolicyError("deadline_exceeded", "the deadline passed");
      const meta = await this.readRecord(name, unreadable);
      if (!report || meta?.refused !== true) return meta;
    });
    return { records, unreadable };
  }

  private async indexedRecords(): Promise<Records> {
    const unreadable: string[] = [];
    const names = await readdir(join(this.stateDir, "active")).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
      throw error;
    });
    const valid = names.filter((name) => validId.test(name));
    const records = await mapPool(valid, READ_CONCURRENCY, async (name) => {
      const info = await lstat(join(this.directory, name)).catch(async (error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") await this.noteUnreadable(name, error, unreadable);
        else this.unreadableRuns.delete(name);
      });
      if (info?.isDirectory()) return this.readRecord(name, unreadable);
    });
    return { records, unreadable };
  }

  /** Reads the bindings for eligible items without creating or reconciling the store. */
  async previewPrune(): Promise<PruneItem[]> {
    const items: PruneItem[] = [];
    const days = this.setup.config.policy.retain_days;
    const cutoff = this.now() - days * 86_400_000;
    const { previewSchema } = await import("./configure.ts");
    for (const kind of ["run", "batch", "preview"] as const) {
      if (!days && kind !== "preview") continue;
      const dir = join(this.stateDir, pruneFolders[kind]);
      if (!(await lstat(dir).catch(missingFile))?.isDirectory()) continue;
      const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => missingFile(error) ?? []);
      for (const name of names.sort((a, b) => a.localeCompare(b))) {
        if (kind !== "run" && !name.endsWith(".json")) continue;
        const id = kind === "run" ? name : name.slice(0, -".json".length);
        if (!validId.test(id)) continue;
        const path = join(dir, name);
        if (kind === "run") {
          const run = await this.expired(path, id, cutoff);
          if (run) items.push({ kind, id, ...run });
          continue;
        }
        const bytes = await this.pruneFileBytes(path).catch(() => undefined);
        if (!bytes) continue;
        let record: unknown;
        try {
          record = JSON.parse(bytes.toString("utf8"));
        } catch {
          continue;
        }
        if (kind === "batch") {
          if (!(await this.batchExpired(record, id, cutoff).catch(() => false))) continue;
        } else {
          const preview = previewSchema.safeParse(record);
          if (!preview.success || this.now() - Date.parse(preview.data.created_at) <= 3_600_000) continue;
        }
        items.push({ kind, id, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
    return items;
  }

  /** Checks the consumed token, claims its items, then deletes only after every claim passes its recheck. */
  async pruneConfirmed(
    token: CleanupToken,
    hooks?: PruneHooks,
  ): Promise<PruneResult> {
    const result: PruneResult = { runs: 0, batches: 0, previews: 0, total: token.items.length, left: [] };
    if (token.kind !== "runs-prune") return { ...result, reason: `token is for ${token.kind}; nothing was removed` };
    const planned: { id: string; kind: PruneItem["kind"]; path: string; item: CleanupToken["items"][number] }[] = [];
    const claimedRuns = new Map<string, string>();
    for (const item of token.items) {
      const { id, kind } = item;
      if (typeof id !== "string" || !validId.test(id) || (kind !== "run" && kind !== "batch" && kind !== "preview")) {
        return { ...result, reason: "invalid prune item; nothing was removed" };
      }
      const dir = join(this.stateDir, pruneFolders[kind]);
      const ext = kind === "run" ? "" : ".json";
      const path = join(dir, id + ext);
      const reason = await this.checkPruneItem(item, kind, id, path, claimedRuns);
      if (reason) return { ...result, reason: `${id}: ${reason}; nothing was removed` };
      planned.push({ id, kind, path, item });
    }
    if (!planned.length) return result;

    const owner = await publishOwner(this.stateDir).catch(() => undefined);
    if (!owner) return { ...result, reason: "could not publish prune owner; nothing was removed" };
    const claimed: ((typeof planned)[number] & { claim: string })[] = [];
    const rollback = async (reason: string) => {
      for (const previous of claimed.reverse()) {
        const putBack = previous.kind === "run" ? putBackDir : putBackFile;
        const restored = await putBack(previous.claim, previous.path);
        if ("left" in restored) result.left.push({ id: previous.id, path: restored.left });
      }
      if (result.left.length) await owner.abandon();
      else await owner.release();
      result.reason = `${reason}${result.left.length ? "" : "; nothing was removed"}`;
      return result;
    };
    for (const entry of planned) {
      const { id, kind, path, item } = entry;
      const claim = join(dirname(path), `.pruning-${id}-${owner.uuid}${kind === "run" ? "" : ".json"}`);
      let reason: string | undefined;
      try {
        await rename(path, claim);
        claimed.push({ ...entry, claim });
        if (kind === "run") claimedRuns.set(id, claim);
      } catch (error) {
        reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "item vanished before it could be claimed" : "could not claim item";
      }
      if (!reason) {
        try {
          await hooks?.afterClaim?.(id, claim);
          reason = await this.checkPruneItem(item, kind, id, claim, claimedRuns);
          if (!reason) await hooks?.afterCheck?.(id, claim);
        } catch {
          reason = "could not recheck claim";
        }
      }
      if (reason) return rollback(`${id}: ${reason}`);
    }
    try {
      await owner.commit();
    } catch {
      return rollback("could not commit prune claims");
    }

    try {
      await hooks?.afterCommit?.();
    } catch (error) {
      await owner.abandon();
      throw error;
    }
    for (const { id, kind, claim } of claimed) {
      try {
        if (kind === "run") {
          await rm(claim, { recursive: true });
          result.runs++;
        } else {
          await unlink(claim);
          result[kind === "batch" ? "batches" : "previews"]++;
        }
      } catch {
        result.left.push({ id, path: claim });
      }
    }
    if (result.left.length) await owner.abandon();
    else await owner.release();
    return result;
  }

  private async checkPruneItem(
    item: CleanupToken["items"][number], kind: PruneItem["kind"], id: string, path: string,
    claimedRuns: ReadonlyMap<string, string>,
  ): Promise<string | undefined> {
    const days = this.setup.config.policy.retain_days;
    const cutoff = this.now() - days * 86_400_000;
    try {
      if (!(await lstat(dirname(path))).isDirectory()) return "invalid store directory";
      if (kind === "run") {
        const run = days ? await this.expired(path, id, cutoff) : undefined;
        if (!run) return "run is missing or no longer eligible";
        if (run.dev !== item.dev || run.ino !== item.ino) return "run directory changed";
        if (run.finished_at !== item.finished_at) return "run timestamp changed";
      } else {
        const bytes = await this.pruneFileBytes(path);
        if (!bytes) return "item is not a regular file";
        if (createHash("sha256").update(bytes).digest("hex") !== item.sha256) return "file contents changed";
        if (kind === "batch" && (!days || !(await this.batchExpired(JSON.parse(bytes.toString("utf8")), id, cutoff, claimedRuns)))) {
          return "batch is no longer eligible";
        }
      }
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "item is missing" : "could not check item";
    }
  }

  private async pruneFileBytes(path: string): Promise<Buffer | undefined> {
    if (!(await lstat(path)).isFile()) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if ((await file.stat()).isFile()) return await file.readFile();
    } finally {
      await file.close();
    }
  }

  private async batchExpired(
    record: unknown, id: string, cutoff: number, claimedRuns?: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    if (typeof record !== "object" || record === null) return false;
    const { batch_id, created_at, members } = record as Partial<BatchRecord>;
    if (batch_id !== id || typeof created_at !== "number" || created_at >= cutoff || !Array.isArray(members)) return false;
    const missing = new Set<string>();
    const ids = new Set<string>();
    for (const member of members) {
      if (member?.run_id === undefined) continue;
      if (typeof member.run_id !== "string" || !validId.test(member.run_id)) return false;
      ids.add(member.run_id);
      const meta = await this.meta(member.run_id);
      if (meta && !FINAL_STATES.has(meta.state)) return false;
      if (!meta) missing.add(member.run_id);
      // The original path no longer holds this member after its run has been claimed.
      const claim = claimedRuns?.get(member.run_id);
      if (claim) {
        const claimedMeta = await readJson<Meta>(join(claim, "meta.json"));
        if (!claimedMeta || !FINAL_STATES.has(claimedMeta.state)) return false;
      }
    }
    if (!ids.size) return true;
    // Read after the metas (#183): another pass's claim hides a member, and a put-back in between shows it again.
    const names = await readdir(this.directory).catch(() => undefined);
    if (!names) return false;
    for (const name of names) {
      if (!CLAIM_NAME_RE.test(name)) continue;
      const member = name.slice(".pruning-".length, -37);
      if (ids.has(member) && join(this.directory, name) !== claimedRuns?.get(member)) return false;
    }
    for (const member of missing) {
      if (!names.includes(member)) continue;
      const meta = await this.meta(member);
      if (!meta || !FINAL_STATES.has(meta.state)) return false;
    }
    return true;
  }

  /** The claims a prune would leave in place, read-only: what `runs prune` lists before its token (#183). */
  async previewClaims(): Promise<LeftClaim[]> {
    await this.ready;
    return (await sweepClaims(this.stateDir, { dryRun: true })).left;
  }

  /**
   * Removes finished runs and batches older than policy.retain_days, and config previews past their one hour, and
   * returns how many of each this call removed (#33, #59).
   * Keeps anything it can't prove is an old, finished run of this store: symlinks, bad names, odd metadata.
   */
  async prune(options: Partial<Deadline> & { dryRun?: boolean; hooks?: PruneHooks } = {}): Promise<{ runs: number; batches: number; previews: number }> {
    await this.ready;
    const at = this.deadline(options);
    const { left } = await sweepClaims(this.stateDir, { dryRun: options.dryRun, deadline: at });
    for (const { path, reason } of left) process.stderr.write(`agent-mcp: prune left ${path} in place (${reason})\n`);
    // A preview is refused after an hour whatever retain_days says, so it goes even when that is 0.
    // Only files that are agent-mcp previews, by the preview reader's own schema. Imported here: configure.ts
    // reaches doctor.ts, which imports this module.
    const { previewSchema } = await import("./configure.ts");
    const previews = await this.pruneFiles("config-previews", at, options.dryRun, async (record) => {
      const preview = previewSchema.safeParse(record);
      return preview.success && this.now() - Date.parse(preview.data.created_at) > 3_600_000;
    }, options.hooks);
    const days = this.setup.config.policy.retain_days;
    const cutoff = this.now() - days * 86_400_000;
    const runs = days ? await this.pruneRuns(cutoff, at, options.dryRun, options.hooks) : 0;
    // After the runs: a batch goes once it is old and none of its members is still unfinished.
    const batches = days
      ? await this.pruneFiles("batches", at, options.dryRun, (record, id) => this.batchExpired(record, id, cutoff), options.hooks)
      : 0;
    await this.pruneFiles(
      "cleanup-previews", at, options.dryRun, async (record) => cleanupTokenExpired(record, this.now()), options.hooks,
    );
    return { runs, batches, previews };
  }

  /**
   * Removes the `<id>.json` regular files of a state subdirectory whose JSON passes `expired`; counts them.
   * Only a file that looks expired is claimed, under an owner record, and it is deleted only if the claim passes again (#183).
   */
  private async pruneFiles(
    name: string, at: number, dryRun: boolean | undefined,
    expired: (record: Record<string, unknown>, id: string) => Promise<boolean>,
    hooks?: PruneHooks,
  ): Promise<number> {
    const dir = join(this.stateDir, name);
    // Never follow a symlinked directory out of the store (#59).
    const found = await lstat(dir).catch(() => undefined);
    if (!found?.isDirectory()) return 0;
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("the run store could not be read");
    });
    // Never follows a symlink: a regular file's JSON object, or nothing.
    const read = async (path: string): Promise<Record<string, unknown> | undefined> => {
      const bytes = await this.pruneFileBytes(path).catch(() => undefined);
      if (!bytes) return;
      try {
        const record: unknown = JSON.parse(bytes.toString("utf8"));
        return record && typeof record === "object" ? record as Record<string, unknown> : undefined;
      } catch {
        return;
      }
    };
    const isExpired = async (path: string, id: string) => {
      const record = await read(path);
      return !!record && await expired(record, id).catch(() => false);
    };
    let count = 0;
    for (const entry of entries) {
      if (this.now() >= at) break;
      const id = entry.name.slice(0, -".json".length);
      if (!entry.isFile() || !entry.name.endsWith(".json") || !validId.test(id)) continue;
      const path = join(dir, entry.name);
      if (!(await isExpired(path, id))) continue;
      if (dryRun) {
        count++;
        continue;
      }
      const owner = await publishOwner(this.stateDir).catch(() => undefined);
      if (!owner) {
        process.stderr.write("agent-mcp: could not publish prune owner\n");
        break;
      }
      const claim = join(dir, `.pruning-${id}-${owner.uuid}.json`);
      try {
        await rename(path, claim);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write("agent-mcp: could not claim a file to prune\n");
        await owner.release();
        continue;
      }
      let committed = false;
      try {
        await hooks?.afterClaim?.(id, claim);
        if (await isExpired(claim, id)) {
          await hooks?.afterCheck?.(id, claim);
          await owner.commit();
          committed = true;
        }
      } catch {
        process.stderr.write("agent-mcp: could not recheck or commit file prune claim\n");
      }
      if (!committed) {
        const restored = await putBackFile(claim, path);
        if ("left" in restored) {
          process.stderr.write(`agent-mcp: prune left ${restored.left} in place (failed to put back claim)\n`);
          await owner.abandon();
        } else {
          await owner.release();
        }
        continue;
      }
      try {
        await hooks?.afterCommit?.();
        await unlink(claim);
        count++;
      } catch {
        process.stderr.write(`agent-mcp: prune left ${claim} in place (failed to delete committed claim)\n`);
        await owner.abandon();
        continue;
      }
      await owner.release();
    }
    return count;
  }

  private async pruneRuns(cutoff: number, at: number, dryRun: boolean | undefined, hooks?: PruneHooks): Promise<number> {
    // Never follow a symlinked directory out of the store, as in pruneFiles().
    const found = await lstat(this.directory).catch(() => undefined);
    if (!found?.isDirectory()) return 0;
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("the run store could not be read");
    });
    const valid = entries.filter((entry) => entry.isDirectory() && validId.test(entry.name));
    let group: Awaited<ReturnType<RunManager["expired"]>>[] = [];
    let count = 0;
    for (const [i, entry] of valid.entries()) {
      if (this.now() >= at) break;
      // Read in groups, not all runs first: a slow store would use up the deadline before the first removal.
      if (i % READ_CONCURRENCY === 0) {
        group = await Promise.all(valid.slice(i, i + READ_CONCURRENCY)
          .map(({ name }) => this.expired(join(this.directory, name), name, cutoff)));
      }
      const dir = join(this.directory, entry.name);
      const seen = group[i % READ_CONCURRENCY];
      if (!seen) continue;
      if (dryRun) {
        count++;
        continue;
      }
      const owner = await publishOwner(this.stateDir).catch(() => undefined);
      if (!owner) {
        process.stderr.write("agent-mcp: could not publish prune owner\n");
        break;
      }
      // The rename is the claim: when two servers prune at once, only one of them gets it.
      const claimed = join(this.directory, `.pruning-${entry.name}-${owner.uuid}`);
      try {
        await rename(dir, claimed);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write("agent-mcp: could not claim a run to prune\n");
        await owner.release();
        continue;
      }
      let committed = false;
      try {
        await hooks?.afterClaim?.(entry.name, claimed);
        // Remove only what was checked: same directory (device and inode) and still an expired, finished run.
        const now = await this.expired(claimed, entry.name, cutoff);
        if (now && now.dev === seen.dev && now.ino === seen.ino) {
          await hooks?.afterCheck?.(entry.name, claimed);
          await owner.commit();
          committed = true;
        }
      } catch {
        process.stderr.write("agent-mcp: could not recheck or commit run prune claim\n");
      }
      if (!committed) {
        const restored = await putBackDir(claimed, dir);
        if ("left" in restored) {
          process.stderr.write(`agent-mcp: prune left ${restored.left} in place (failed to put back claim)\n`);
          await owner.abandon();
        } else {
          await owner.release();
        }
        continue;
      }
      try {
        await hooks?.afterCommit?.();
        await rm(claimed, { recursive: true });
        count++;
      } catch {
        process.stderr.write(`agent-mcp: prune left ${claimed} in place (failed to delete committed claim)\n`);
        await owner.abandon();
        continue;
      }
      await owner.release();
    }
    return count;
  }

  /** The directory's identity when it holds an expired, finished run with this id; undefined otherwise. */
  private async expired(dir: string, id: string, cutoff: number): Promise<{ dev: number; ino: number; finished_at: number } | undefined> {
    try {
      const info = await lstat(dir);
      if (!info.isDirectory() || !(await lstat(join(dir, "meta.json"))).isFile()) return;
      const meta = await readJson<Meta>(join(dir, "meta.json"));
      if (meta?.run_id !== id || !FINAL_STATES.has(meta.state)) return;
      // Fall back to created_at only when finished_at is absent, not when it is null or malformed.
      const time = meta.finished_at === undefined ? meta.created_at : meta.finished_at;
      if (typeof time !== "number" || !Number.isFinite(time) || time >= cutoff) return;
      return { dev: info.dev, ino: info.ino, finished_at: time };
    } catch {
      return;
    }
  }

  async reconcile(options?: Partial<Deadline> & { scope?: ReconcileScope }): Promise<void> {
    const scope = options?.scope ?? "full";
    const queued = this.queuedReap;
    let pass: Promise<void>;
    if (queued && (queued.scope === scope || queued.scope === "full")) {
      pass = queued.promise;
    } else {
      const previous = this.reaping;
      const entry: { scope: ReconcileScope; promise: Promise<void> } = { scope, promise: Promise.resolve() };
      const run = async () => {
        if (this.queuedReap === entry) this.queuedReap = undefined;
        await this.reap(scope);
      };
      pass = previous ? previous.then(run) : run();
      entry.promise = pass;
      if (previous) this.queuedReap = entry;
      const tail = pass.then(() => undefined, () => undefined).finally(() => {
        if (this.reaping === tail) this.reaping = undefined;
      });
      this.reaping = tail;
    }
    await this.within(pass, this.deadline(options), () => undefined);
  }

  private async reap(scope: ReconcileScope): Promise<void> {
    await this.ready;
    await this.writeUnsaved();
    if (process.platform !== "linux") return;
    const { records } = scope === "index" ? await this.indexedRecords() : await this.records();
    const orphans = records.filter((meta) => !terminal(meta.state) && ownerGone(meta.owner));
    // Two passes: chained reviews are stopped before a reviewing parent's lock is removed (#35).
    await settleAll(orphans.filter((meta) => meta.state !== "reviewing").map((meta) => this.reapOne(meta, scope)));
    await settleAll(orphans.filter((meta) => meta.state === "reviewing").map((meta) => this.reapOne(meta, scope)));
    await this.sweepActive();
  }

  /**
   * Removes index entries whose run is final or gone: reaped orphans, hard kills, interrupted prunes (#37).
   * The check and the unlink are not atomic, and the unlink is by name. That is safe only because run ids are fresh
   * random UUIDs (`randomUUID()` in prepareRun) and never reused: a new run with this id cannot appear in between. If ids
   * ever become caller-supplied or reused, give each run generation its own marker path first (#185).
   */
  private async sweepActive(): Promise<void> {
    const names = await readdir(join(this.stateDir, "active")).catch(() => [] as string[]);
    await Promise.all(names.filter((name) => validId.test(name)).map(async (name) => {
      // A read error other than "missing" is no proof the run ended: keep the entry for the next sweep.
      const info = await lstat(join(this.directory, name)).catch((error) =>
        (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" as const : undefined);
      // A symlink or another file in the run's place proves nothing either.
      if (info !== "missing" && !info?.isDirectory()) return;
      const meta = info === "missing" ? "missing" as const
        : await this.readMeta(name).then((found) => found ?? "missing" as const, () => undefined);
      const ended = meta !== "missing" && meta?.run_id === name && FINAL_STATES.has(meta.state);
      if (meta === "missing" || ended) await clearActive(this.stateDir, name).catch(() => {});
    }));
  }

  private async reapOne(meta: Meta, scope: ReconcileScope): Promise<void> {
    const { pgid, pgid_start_time, run_id, worktree_lock } = meta;
    let stopped = true;
    // stopGroup checks a live leader's start time and finds survivors when the leader is gone. When it throws, only this
    // run waits for the next pass: the others, and the admission behind this pass, go on.
    if (pgid && pgid_start_time) {
      stopped = await stopGroup(pgid, pgid_start_time, this.killAfterMs).then(() => true, async (error) => {
        await debugLog(this.stateDir, "group_stop", error, run_id);
        return false;
      });
    }
    // Started, but its group was never recorded. Only a child of this boot, started by a version that records the boot,
    // carries the run id and can still be alive.
    else if (meta.state !== "reviewing" && meta.started_at !== undefined
      && meta.owner.boot !== undefined && meta.owner.boot === this.owner.boot) {
      stopped = await stopTagged(run_id, this.killAfterMs);
    }
    if (!stopped) {
      this.keptParents.add(run_id);
      return;
    }
    if (meta.state === "reviewing") {
      // A review may have started after the first listing: look again now that the owner is known to be gone (#35).
      const { records, unreadable } = scope === "index" ? await this.indexedRecords() : await this.records();
      const reviews = records.filter((other) => other.review_of === run_id && !terminal(other.state));
      await settleAll(reviews.filter((other) => ownerGone(other.owner)).map((other) => this.reapOne(other, scope)));
      if (unreadable.length || reviews.some((other) => this.keptParents.has(other.run_id))) {
        // One of them may be this parent's review, or its review's processes could not be stopped: still running in its
        // worktree, so the next reconcile looks again (#224).
        this.keptParents.add(run_id);
        return;
      }
    }
    this.keptParents.delete(run_id);
    if (worktree_lock) removeStaleLock(worktree_lock, run_id);
    // The Claude adapter's MCP config may hold tokens; its own cleanup died with the owner.
    await rm(join(this.dir(run_id), "mcp.json"), { force: true });
    const current = await this.readMeta(run_id);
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
    const usage = await loggedUsage(join(this.dir(run_id), "events.ndjson"));
    await atomicMeta(this.dir(run_id), {
      ...current, waiting_on: undefined, state: "failed", reason: decision.reason, verdict: decision, finished_at: this.now(),
      ...(usage && { result: { changed_files: [], ...current.result, usage } }),
    });
  }
}
