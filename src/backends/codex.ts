import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Config } from "../config.ts";
import { pinnedBinary } from "../binary.ts";
import { herdrWarn, herdrWrap } from "../herdr.ts";
import { childEnv, git, toolAllowed } from "../policy.ts";
import { processIdentity } from "../owner.ts";
import { stripSecrets } from "../secrets.ts";
import { stopGroup } from "../process-group.ts";
import { parseStatusPage, type StatusParams, type StatusRow } from "./codex-mcp-status.ts";
import { EVENT_UNHANDLED, UnsupportedError, type Adapter, type BackendOutcome, type EventSink, type Failure, type QuotaWindow, type RunHandle, type RunSpec } from "./types.ts";
import { sessionIdOf } from "../run-schemas.ts";
import { safeToolName, toolName } from "../states.ts";
import type { CodexErrorInfo } from "./codex-protocol/0.178/v2/CodexErrorInfo.ts";
import type { ApplyPatchApprovalResponse } from "./codex-protocol/0.178/ApplyPatchApprovalResponse.ts";
import type { ExecCommandApprovalResponse } from "./codex-protocol/0.178/ExecCommandApprovalResponse.ts";
import type { InitializeParams } from "./codex-protocol/0.178/InitializeParams.ts";
import type { AgentMessageDeltaNotification } from "./codex-protocol/0.178/v2/AgentMessageDeltaNotification.ts";
import type { CommandExecutionRequestApprovalResponse } from "./codex-protocol/0.178/v2/CommandExecutionRequestApprovalResponse.ts";
import type { ErrorNotification } from "./codex-protocol/0.178/v2/ErrorNotification.ts";
import type { FileChangeRequestApprovalResponse } from "./codex-protocol/0.178/v2/FileChangeRequestApprovalResponse.ts";
import type { GetAccountRateLimitsResponse } from "./codex-protocol/0.178/v2/GetAccountRateLimitsResponse.ts";
import type { ItemCompletedNotification } from "./codex-protocol/0.178/v2/ItemCompletedNotification.ts";
import type { ItemStartedNotification } from "./codex-protocol/0.178/v2/ItemStartedNotification.ts";
import type { McpServerElicitationRequestResponse } from "./codex-protocol/0.178/v2/McpServerElicitationRequestResponse.ts";
import type { ModelListResponse } from "./codex-protocol/0.178/v2/ModelListResponse.ts";
import type { PermissionsRequestApprovalResponse } from "./codex-protocol/0.178/v2/PermissionsRequestApprovalResponse.ts";
import type { ReviewStartParams } from "./codex-protocol/0.178/v2/ReviewStartParams.ts";
import type { ReviewStartResponse } from "./codex-protocol/0.178/v2/ReviewStartResponse.ts";
import type { SandboxPolicy } from "./codex-protocol/0.178/v2/SandboxPolicy.ts";
import type { ThreadCompactStartParams } from "./codex-protocol/0.178/v2/ThreadCompactStartParams.ts";
import type { ThreadCompactStartResponse } from "./codex-protocol/0.178/v2/ThreadCompactStartResponse.ts";
import type { ThreadForkParams } from "./codex-protocol/0.178/v2/ThreadForkParams.ts";
import type { ThreadForkResponse } from "./codex-protocol/0.178/v2/ThreadForkResponse.ts";
import type { ThreadResumeParams } from "./codex-protocol/0.178/v2/ThreadResumeParams.ts";
import type { ThreadResumeResponse } from "./codex-protocol/0.178/v2/ThreadResumeResponse.ts";
import type { ThreadStartParams } from "./codex-protocol/0.178/v2/ThreadStartParams.ts";
import type { ThreadStartResponse } from "./codex-protocol/0.178/v2/ThreadStartResponse.ts";
import type { ThreadTokenUsageUpdatedNotification } from "./codex-protocol/0.178/v2/ThreadTokenUsageUpdatedNotification.ts";
import type { TokenUsageBreakdown } from "./codex-protocol/0.178/v2/TokenUsageBreakdown.ts";
import type { TurnCompletedNotification } from "./codex-protocol/0.178/v2/TurnCompletedNotification.ts";
import type { TurnDiffUpdatedNotification } from "./codex-protocol/0.178/v2/TurnDiffUpdatedNotification.ts";
import type { TurnInterruptParams } from "./codex-protocol/0.178/v2/TurnInterruptParams.ts";
import type { TurnStartParams } from "./codex-protocol/0.178/v2/TurnStartParams.ts";
import type { TurnStartResponse } from "./codex-protocol/0.178/v2/TurnStartResponse.ts";
import type { TurnSteerParams } from "./codex-protocol/0.178/v2/TurnSteerParams.ts";
import type { DenialKind } from "../denials.ts";

export const codexTestedVersion = "0.178.0";
// Multi-agent features on the tested Codex version (0.178, #145); update alongside codexTestedVersion.
const multiAgentFeatures = ["multi_agent", "multi_agent_v2"] as const;

const exec = promisify(execFile);
const login = ["-c", "forced_login_method=chatgpt"];
const input = (text: string, images: RunSpec["images"] = []): TurnStartParams["input"] => [
  { type: "text", text, text_elements: [] },
  ...images.map(({ mime, data }) => ({ type: "image" as const, url: `data:${mime};base64,${data}` })),
];
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Every row of mcpServerStatus/list, following nextCursor (#114). */
async function statusRows(
  request: <T>(method: string, params: object) => Promise<T>, params: StatusParams,
  { strict = false }: { strict?: boolean } = {},
) {
  const rows: StatusRow[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  // Only a null cursor ends the catalog; a repeated one would never end it.
  do {
    const page = parseStatusPage(await request("mcpServerStatus/list", { ...params, ...(cursor !== null && { cursor }) }));
    rows.push(...page.rows);
    cursor = page.next;
    if (strict && cursor === "") throw new Error("mcpServerStatus/list returned an empty cursor");
    if (cursor !== null && seen.has(cursor)) throw new Error("mcpServerStatus/list repeated a cursor");
    if (cursor !== null) seen.add(cursor);
  } while (cursor !== null);
  return rows;
}

const disabledStatus = JSON.stringify("disabled");

/**
 * Checks the thread's own MCP inventory before the first turn (#114, #146): on a restricted run every row must be in
 * `allowed` (or be a stdio or streamable_http server agent-mcp disabled whose runtimeStatus is `"disabled"`), and
 * every ruled server must match the enabled_tools written for it with no environment or plugin registration and no
 * failed catalog.
 */
async function checkThreadTools(
  request: <T>(method: string, params: object) => Promise<T>, threadId: string,
  allowed: string[] | undefined, enabled: Map<string, string[]>, disabled: Set<string>, timeoutMs: number,
): Promise<string[]> {
  let rows: StatusRow[];
  if (allowed !== undefined) {
    const timeout = new AbortController();
    try {
      rows = await Promise.race([
        statusRows(request, { threadId, detail: "toolsAndAuthOnly" }, { strict: true }),
        sleep(timeoutMs, undefined, { signal: timeout.signal, ref: false }).then(() => {
          throw new Error("mcp_inventory_unexpected");
        }),
      ]);
    } catch {
      throw new Error("mcp_inventory_unexpected");
    } finally {
      timeout.abort();
    }
    const allowSet = new Set(allowed);
    const unexpected = rows
      .filter((row) => !allowSet.has(row.name) && !(disabled.has(row.name) && JSON.stringify(row.runtimeStatus) === disabledStatus))
      .map((row) => row.name);
    if (unexpected.length) return unexpected;
  } else {
    rows = await statusRows(request, { threadId, detail: "toolsAndAuthOnly" }).catch(() => {
      throw new Error("tool_rules_unenforced: Codex thread tool check failed");
    });
  }
  for (const [server, tools] of enabled) {
    const mine = rows.filter((row) => row.name === server);
    if (!mine.length && tools.length) throw new Error(`tool_rules_unenforced: ${server} is missing from the thread`);
    for (const row of mine) {
      if (row.environmentId !== null || row.pluginId !== null || row.toolsError !== null
        || row.tools.some((tool) => !tools.includes(tool))) {
        throw new Error(`tool_rules_unenforced: ${server} on the thread does not match its tool rules`);
      }
    }
  }
  return [];
}

/**
 * Sign-in and quota failures, from Codex's structured error code only (#89). A signed-out app-server reports a 401 as
 * an object member, `{ httpConnectionFailed: { httpStatusCode: 401 } }` (live check, #89).
 */
export function failureOf(info: CodexErrorInfo | null | undefined): Failure | undefined {
  if (info === "unauthorized") return "auth_required";
  if (info && typeof info === "object"
    && Object.values(info).some((value) => (value as { httpStatusCode?: unknown } | null)?.httpStatusCode === 401)) {
    return "auth_required";
  }
  if (info === "usageLimitExceeded" || info === "sessionBudgetExceeded" || info === "rateLimitExceeded"
    || info === "apiKeySpendLimitExceeded" || info === "projectSpendLimitExceeded"
    || info === "organizationSpendLimitExceeded" || info === "gatewaySpendLimitExceeded") return "quota_exhausted";
  return undefined;
}

/** The final `turn.failed` message of `codex exec --json` when the login is missing or rejected (#89). */
export const execUnauthorized = /^unexpected status 401 Unauthorized\b/;

/** `herdr` is set for runs only: they may be spawned through the herdr wrapper. */
export type Launch = { cwd?: string; env: Record<string, string>; run_id?: string; herdr?: { config: Config; label: string } };
type RpcId = string | number;
type RpcMessage = {
  id?: RpcId;
  method?: string;
  params?: unknown;
  error?: { message: string };
  result?: unknown;
};
type ActiveTurn = { id?: string; review?: boolean; compact?: (turn: TurnCompletedNotification["turn"]) => void };

function sandboxFor(spec: RunSpec): NonNullable<ThreadStartParams["sandbox"]> {
  if (spec.kind !== "implement") return "read-only";
  const sandbox = spec.sandbox ?? "read-only";
  if (sandbox === "read-only" || sandbox === "workspace-write" || sandbox === "danger-full-access") return sandbox;
  throw new Error("invalid Codex sandbox");
}

/**
 * Where to deny a credential path in Codex's sandbox (#96). bwrap can't mount on a symlink, so the path is denied at
 * its real location: an existing file or directory at its realpath, an absent path under its resolved ancestors, and a
 * dangling symlink at its target, which may appear mid-run. A path this user can't reach (a loop, EACCES, ENOTDIR) or
 * that resolves to a device such as /dev/null holds nothing Codex could read, so it is left out. Resolution is the
 * OS's (realpath(3)), so a link target's `..` applies after the link is followed (#162); `hops` counts links only.
 */
function denyTarget(path: string, hops = 0): string | undefined {
  if (hops > 40) return undefined;
  // Linux follows a final link before a trailing `/`, so the link itself would never be read.
  path = path.replace(/\/+$/, "") || "/";
  try {
    const real = realpathSync.native(path);
    const stat = statSync(real);
    return stat.isFile() || stat.isDirectory() ? real : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  let link: string | undefined;
  try {
    link = readlinkSync(path);
  } catch {}
  if (link !== undefined) {
    if (isAbsolute(link)) return denyTarget(link, hops + 1);
    // Not join/resolve: they fold the link's `..` before the OS follows the links in front of it (#162).
    const dir = denyTarget(dirname(path), hops);
    return dir === undefined ? undefined : denyTarget(`${dir === "/" ? "" : dir}/${link}`, hops + 1);
  }
  const parent = dirname(path);
  if (parent === path) return path;
  const real = denyTarget(parent, hops);
  return real === undefined ? undefined : join(real, basename(path));
}

/**
 * A named permission profile denying the credential paths (#88). A session sandbox mode wins over
 * default_permissions, so the profile replaces it. Only :read-only and :workspace can be extended,
 * so full access and an empty list keep the plain sandbox mode.
 */
function permissionsFor(spec: RunSpec) {
  const sandbox = sandboxFor(spec);
  const targets = (spec.credential_paths ?? []).map((path) => denyTarget(path)).filter((path) => path !== undefined);
  if (!targets.length || sandbox === "danger-full-access") return { sandbox };
  const filesystem = Object.fromEntries(targets.map((path) => [path, "deny" as const]));
  return { sandbox, profile: { extends: sandbox === "read-only" ? ":read-only" : ":workspace", filesystem } };
}

const expectedSandbox: Record<NonNullable<ThreadStartParams["sandbox"]>, SandboxPolicy["type"]> = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess",
};

// Codex reports canonical paths. A `.` or `..` part is malformed, since Node's realpath folds `..` before links,
// and so is an empty part (`//`, a trailing `/`), which would make lstat follow a final link.
const dotted = (path: string) => path !== "/" && path.split("/").slice(1).some((part) => part === "" || part === "." || part === "..");

/** Where the OS resolves a path (realpath(3), so a link target's `..` follows the link); a missing tail is
 * appended to its nearest existing ancestor. Undefined when it cannot be resolved, a dangling link included, or
 * when it is neither a file nor a directory. */
function nativeTarget(path: string): string | undefined {
  const tail: string[] = [];
  // `path` is canonical (see `dotted`), so every ancestor is too and lstat sees a final link itself.
  for (let current = path; ;) {
    try {
      const real = realpathSync.native(current);
      const stat = statSync(real);
      if (!(stat.isFile() || stat.isDirectory())) return undefined;
      return join(real, ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    try {
      lstatSync(current);
      return undefined;
    } catch {}
    const parent = dirname(current);
    if (parent === current) return undefined;
    tail.unshift(basename(current));
    current = parent;
  }
}

/** First mismatched or malformed effective setting from a Codex thread reply (#147). */
function settingsMismatch(
  reply: Partial<Pick<ThreadStartResponse, "cwd" | "approvalPolicy" | "sandbox">>,
  spec: RunSpec,
  sandbox: NonNullable<ThreadStartParams["sandbox"]>,
) {
  const cwd: unknown = reply.cwd;
  if (cwd !== undefined) {
    if (typeof cwd !== "string" || !isAbsolute(cwd) || dotted(cwd)) return "cwd";
    // The cwd must exist: no missing-tail resolution here.
    try {
      if (realpathSync.native(cwd) !== realpathSync.native(spec.cwd)) return "cwd";
    } catch {
      return "cwd";
    }
  }
  const approval: unknown = reply.approvalPolicy;
  if (approval !== undefined && approval !== "never") return "approvalPolicy";
  const policy: unknown = reply.sandbox;
  if (policy !== undefined) {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) return "sandbox";
    const { type, networkAccess, writableRoots } = policy as {
      type?: unknown; networkAccess?: unknown; writableRoots?: unknown;
    };
    const expected = expectedSandbox[sandbox];
    if (type !== expected) return "sandbox";
    if ((expected === "readOnly" || expected === "workspaceWrite") && networkAccess !== false) {
      return "sandbox.networkAccess";
    }
    if (expected === "workspaceWrite") {
      if (!Array.isArray(writableRoots)) return "sandbox.writableRoots";
      const base = nativeTarget(spec.cwd);
      if (base === undefined) return "sandbox.writableRoots";
      const prefix = base.endsWith(sep) ? base : base + sep;
      for (const root of writableRoots as unknown[]) {
        if (typeof root !== "string" || !isAbsolute(root) || dotted(root)) return "sandbox.writableRoots";
        const real = nativeTarget(root);
        if (real === undefined || (real !== base && !real.startsWith(prefix))) return "sandbox.writableRoots";
      }
    }
  }
  return undefined;
}

function reviewTarget(spec: RunSpec): ReviewStartParams["target"] {
  const target = spec.review_target;
  if (!target) return { type: "custom", instructions: spec.prompt };
  if (target === "uncommitted") return { type: "uncommittedChanges" };
  if (target.startsWith("base:")) return { type: "baseBranch", branch: target.slice(5) };
  return { type: "commit", sha: target.slice(7), title: null };
}

function parseStructured(text: string, schema: RunSpec["output_schema"], sink: EventSink): unknown {
  if (!schema) return;
  try {
    return JSON.parse(text);
  } catch {
    sink({ t: Date.now(), type: "warning", text: "Codex final message is not valid JSON" });
  }
}

/** How long after a backend exits its output may stay open before launch stops reading it (#63). */
const CLOSE_GRACE_MS = 2_000;

/** Between SIGTERM and SIGKILL for what an inspection's app-server left in its process group. */
const INSPECT_KILL_MS = 500;

/** The longest output line kept in memory; a backend that never ends its line would otherwise exhaust it. */
const MAX_LINE_CHARS = 64 * 1024 * 1024;

/**
 * Lines end at \n only: readline also ends them at U+2028 and U+2029, which JSON allows inside a string (#221).
 * A line over `maxChars` is dropped with everything after it, and `onTooLong` is called once.
 */
export function readLines(
  input: Readable, onLine: (line: string) => void, onTooLong: () => void, maxChars = MAX_LINE_CHARS,
): void {
  // Parts of the open line, joined once: searching one growing string again would be quadratic on a long line.
  let parts: string[] = [];
  let length = 0;
  let tooLong = false;
  const emit = () => {
    const line = parts.join("");
    parts = [];
    length = 0;
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  input.setEncoding("utf8").on("data", (chunk: string) => {
    if (tooLong) return;
    const pieces = chunk.split("\n");
    for (const [index, piece] of pieces.entries()) {
      length += piece.length;
      if (length > maxChars) {
        tooLong = true;
        parts = [];
        onTooLong();
        return;
      }
      if (piece) parts.push(piece);
      if (index < pieces.length - 1) emit();
    }
  }).once("end", () => { if (parts.length) emit(); });
}

/** A backend child in its own process group, speaking NDJSON on stdout. The agy adapter uses it too. */
export async function launch<T>(
  binary: string, argv: string[], options: Launch, sink: EventSink, receive: (message: T) => void,
  onStderr?: (text: string) => void,
) {
  const { herdr, run_id, ...spawnOptions } = options;
  async function spawned(command: string, args: string[], extra?: Record<string, string>) {
    const child = spawn(command, args, {
      // The exclusions apply to the final environment, whatever the wrapper's variables added.
      // Recovery stops the whole session of a process with this id (stopTagged): only a detached child may carry it.
      ...spawnOptions, env: stripSecrets({ ...spawnOptions.env, ...extra, ...(run_id && { AGENT_MCP_RUN_ID: run_id }) }), detached: true,
      stdio: ["pipe", "pipe", onStderr ? "pipe" : "ignore"],
    });
    if (onStderr) child.stderr!.setEncoding("utf8").on("data", onStderr);
    child.stdin!.on("error", () => {});
    await once(child, "spawn");
    return child;
  }
  const wrap = herdr && herdrWrap(herdr.config, herdr.label);
  const child = wrap
    ? await spawned(wrap.command, [...wrap.args, binary, ...argv], wrap.env).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      herdrWarn(herdr.label, "the wrapper was not found");
      return spawned(binary, argv);
    })
    : await spawned(binary, argv);
  let exited = false;
  let exitTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let signalled = false;
  const closed = new Promise<Pick<BackendOutcome, "exit_code" | "signal">>((resolve) => {
    let graceTimer: NodeJS.Timeout | undefined;
    child.on("error", () => {});
    child.once("exit", (exit_code, signal) => {
      exited = true;
      clearTimeout(exitTimer);
      clearTimeout(killTimer);
      // A process the backend left behind can hold stdout open forever; stop waiting for it after a grace. The run's
      // own cleanup stops that process; nothing here signals after exit (#63).
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        sink({ t: Date.now(), type: "warning", text: "output_held_open" });
        resolve({ exit_code, signal });
      }, CLOSE_GRACE_MS).unref();
    });
    child.once("close", (exit_code, signal) => {
      clearTimeout(graceTimer);
      resolve({ exit_code, signal });
    });
  });
  let unhandled: { error: unknown } | undefined;
  // Also for the part of a record's handling that runs later, such as in a write callback.
  function guarded(handle: () => void) {
    if (unhandled) return;
    try {
      handle();
    } catch (error) {
      // Uncaught, it would end the server and every run in it (#224).
      unhandled = { error };
      sink({ t: Date.now(), type: "error", text: EVENT_UNHANDLED });
      terminate();
    }
  }
  readLines(child.stdout!, (line) => {
    if (unhandled) return;
    let message: T;
    try {
      message = JSON.parse(line);
    } catch {
      // The line itself is not kept: it can carry anything, and events are persisted.
      sink({ t: Date.now(), type: "warning", text: "ignored a non-JSON output line" });
      return;
    }
    if (!message || typeof message !== "object") return;
    guarded(() => receive(message));
  }, () => guarded(() => { throw new Error("backend output line too long"); }));

  // Whether the signal reached the group.
  function signalGroup(signal: NodeJS.Signals) {
    if (exited || !child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  }

  function terminate() {
    if (exited || killTimer) return;
    signalled = signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), 10_000).unref();
  }

  function shutdown() {
    if (exited || exitTimer) return false;
    child.stdin!.end();
    exitTimer = setTimeout(terminate, 5_000).unref();
    return true;
  }

  // Our SIGTERM ended it: by signal, or by the conventional 128+15 code a child that traps SIGTERM exits with (#158).
  const stoppedByUs = (exit: Pick<BackendOutcome, "exit_code" | "signal">) =>
    signalled && (exit.signal !== null || exit.exit_code === 143);
  return { pid: child.pid, stdin: child.stdin!, closed, shutdown, signalGroup, terminate, stoppedByUs, guarded, unhandled: () => unhandled };
}

const deeper = (value: unknown, levels: number): boolean => typeof value === "object" && value !== null &&
  (levels === 0 || Object.values(value).some((item) => deeper(item, levels - 1)));

/** The outcome carries what a CLI sent: a wrong optional value is dropped, a wrong answer, error or denial list fails the run. */
function checkOutcome(raw: BackendOutcome): [BackendOutcome, { error: string }?] {
  const outcome = { ...raw };
  const notes = raw.diagnostic ? [raw.diagnostic] : [];
  if (raw.session_id !== undefined && !sessionIdOf(raw.session_id)) {
    outcome.session_id = undefined;
    notes.push("unusable session_id dropped");
  }
  // redactPrompt() recurses deeper than JSON.stringify, so the limit is well below both.
  if (deeper(raw.structured_output, 200)) {
    outcome.structured_output = undefined;
    notes.push("structured_output nested deeper than 200 levels dropped");
  }
  const denials = Array.isArray(raw.denied_actions) && raw.denied_actions.every((item) => typeof item === "string");
  const wrong = [
    typeof raw.final_text !== "string" && "final_text",
    raw.error != null && typeof raw.error !== "string" && "error",
    !denials && "denied_actions",
  ].filter(Boolean);
  if (notes.length) outcome.diagnostic = notes.join("; ");
  if (!wrong.length) return [outcome];
  Object.assign(outcome, { final_text: "", structured_output: undefined }, !denials && { denied_actions: [] });
  if (typeof outcome.error !== "string") outcome.error = undefined;
  return [outcome, { error: [...notes, `unusable outcome fields: ${wrong.join(", ")}`].join("; ") }];
}

/** Wraps every adapter's `done`: a record that could not be handled fails the run, whatever was recorded before (#224). */
export async function outcomeOf(
  child: Pick<Awaited<ReturnType<typeof launch>>, "unhandled">, done: Promise<BackendOutcome>,
): Promise<BackendOutcome> {
  const [outcome, unusable] = checkOutcome(await done);
  const unhandled = child.unhandled() ?? unusable;
  if (!unhandled) return outcome;
  return {
    ...outcome, status: "failed", diagnostic: String(unhandled.error),
    // Credentials left on disk outrank this too.
    error: outcome.error === "cleanup_failed" ? outcome.error : EVENT_UNHANDLED,
    // A classified failure's answer can carry account text (#89): dropped with the class.
    ...(outcome.failure && { failure: undefined, final_text: "", structured_output: undefined }),
  };
}

// A Codex that does not answer its first requests would hold the run until its own timeout. turn/start has no limit.
const START_LIMITS = { initializeMs: 30_000, threadMs: 300_000 };

async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("backend_start_timeout")), ms).unref();
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function connect(
  binary: string, overrides: string[], options: Launch, sink: EventSink,
  notify: (message: RpcMessage) => void,
) {
  let nextId = 0;
  const pending = new Map<RpcId, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  const child = await launch<RpcMessage>(binary, [...login, ...overrides, "app-server", "--listen", "stdio://"], options, sink, (msg) => {
    if (typeof msg.method === "string") {
      notify(msg);
    } else if (msg.id !== undefined) {
      const request = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) request?.reject(new Error(typeof msg.error.message === "string" ? msg.error.message : "Codex request failed"));
      else request?.resolve(msg.result);
    }
  });
  void child.closed.then(() => {
    for (const request of pending.values()) request.reject(new Error("Codex app-server exited"));
    pending.clear();
  });

  function write(fields: object, callback: (error?: Error | null) => void = () => {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...fields })}\n`, callback);
  }

  function request<T>(method: string, params: object): Promise<T> {
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (result) => resolve(result as T), reject });
      write({ id, method, params }, (error) => {
        if (!error) return;
        pending.delete(id);
        reject(error);
      });
    });
  }

  async function initialize() {
    const clientInfo: Omit<InitializeParams["clientInfo"], "title"> = { name: "agent-mcp", version: "0.0.0" };
    await request("initialize", { clientInfo, capabilities: null });
    write({ method: "initialized" });
  }

  return { ...child, initialize, request, write };
}

const decline = { decision: "decline" } satisfies CommandExecutionRequestApprovalResponse & FileChangeRequestApprovalResponse;
const noPermissions = { permissions: {}, scope: "turn" } satisfies PermissionsRequestApprovalResponse;
const legacyDecline = { decision: "abort" } satisfies ExecCommandApprovalResponse & ApplyPatchApprovalResponse;
const noElicitation = { action: "decline", content: null, _meta: null } satisfies McpServerElicitationRequestResponse;
const declines = new Map<string, object>([
  ["item/commandExecution/requestApproval", decline],
  ["item/fileChange/requestApproval", decline],
  ["item/permissions/requestApproval", noPermissions],
  ["execCommandApproval", legacyDecline],
  ["applyPatchApproval", legacyDecline],
  ["mcpServer/elicitation/request", noElicitation],
]);
// The kind of call each declined request is about (#123); the request's params are never read.
const declineKinds = new Map<string, DenialKind>([
  ["item/commandExecution/requestApproval", "command"], ["execCommandApproval", "command"],
  ["applyPatchApproval", "patch"], ["item/fileChange/requestApproval", "path"],
  ["item/permissions/requestApproval", "permissions"], ["mcpServer/elicitation/request", "elicitation"],
]);

async function startAppServer(
  binary: string, overrides: string[], spec: RunSpec, sink: EventSink, approvalTimeoutMs: number,
  herdr: Launch["herdr"], enabled = new Map<string, string[]>(), timeoutMs = 15_000, disabled = new Set<string>(), startLimits = START_LIMITS,
): Promise<RunHandle> {
  const { sandbox, profile } = permissionsFor(spec);
  let sessionId: string | undefined;
  let active: ActiveTurn | undefined;
  let compactedTurnId: string | undefined;
  let cancelled = false;
  let interruptTimer: NodeJS.Timeout | undefined;
  let interruptSent = false;
  let terminal = false;
  let shuttingDown = false;
  let inventoryCheck = false;
  const queued: string[] = [];
  const approvalTimers = new Set<NodeJS.Timeout>();
  let completedTurn: TurnCompletedNotification["turn"] | undefined;
  let reviewDone = false;
  /** The message that sent the last text; one whose stream broke off never completes. */
  let textItem: string | undefined;
  let lastFiles: number | undefined;
  let pendingFiles: number | undefined;
  let nextDiffAt = 0;
  let diffTimer: NodeJS.Timeout | undefined;
  let baseline: Pick<TokenUsageBreakdown, "inputTokens" | "cachedInputTokens" | "outputTokens" | "totalTokens"> | undefined = spec.resume_session
    ? undefined
    : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
  // Usage belongs to a turn by id (#141): this run's own ids come from the start replies; an update for a turn
  // not yet known waits until the reply names it. A resumed or forked run's baseline is the highest earlier turn
  // total seen before its first own update, then frozen.
  const ownTurns = new Set<string>();
  let pendingUsage: ThreadTokenUsageUpdatedNotification[] = [];
  let ownUsageSeen = false;
  let retrying = false;
  // Thread totals only grow, so an older snapshot arriving late never lowers the baseline or rewinds usage.
  let ownLatest = -1;
  const outcome: Omit<BackendOutcome, "exit_code" | "signal"> = { status: "failed", final_text: "", denied_actions: [] };

  const rpc = await connect(binary, overrides, { cwd: spec.cwd, env: spec.env, run_id: spec.run_id, herdr }, sink, (msg) => receive(msg));

  function sendDiff(files: number) {
    lastFiles = files;
    nextDiffAt = performance.now() + 5_000;
    sink({ t: Date.now(), type: "diff", files });
  }

  function flushDiff() {
    clearTimeout(diffTimer);
    diffTimer = undefined;
    const files = pendingFiles;
    pendingFiles = undefined;
    if (files !== undefined && files !== lastFiles) sendDiff(files);
  }

  // Fixed text, once per turn: a retried error is not a failure, and its message stays out of the log.
  function warnRetry() {
    if (retrying) return;
    retrying = true;
    sink({ t: Date.now(), type: "warning", text: "backend_retrying" });
  }

  function finish(status: BackendOutcome["status"], error?: string, failure?: Failure) {
    if (terminal) return;
    terminal = true;
    if (status === "failed" && active?.compact) error = "session compaction failed";
    flushDiff();
    if (status === "failed" && failure) outcome.failure = failure;
    clearTimeout(interruptTimer);
    for (const timer of approvalTimers) clearTimeout(timer);
    if (error) sink({ t: Date.now(), type: "error", text: error });
    outcome.status = status;
    outcome.error = error;
    shuttingDown = rpc.shutdown();
  }

  function answer(id: RpcId, method: string) {
    const result = declines.get(method);
    const reply = result ? { id, result } : { id, error: { code: -32601, message: "Method not supported" } };
    const timer = setTimeout(() => finish("failed", "approval_unanswered"), approvalTimeoutMs).unref();
    approvalTimers.add(timer);
    if (result && !active?.compact) {
      outcome.denied_actions.push(method);
      sink({ t: Date.now(), type: "permission_denied", name: method, kind: declineKinds.get(method)! });
    }
    rpc.write(reply, (error) => {
      if (error) return; // Failed writes leave the request unanswered.
      clearTimeout(timer);
      approvalTimers.delete(timer);
      rpc.guarded(() => { if (!terminal && !approvalTimers.size && completedTurn) completeTurn(completedTurn); });
    });
  }

  function completeTurn(turn: TurnCompletedNotification["turn"]) {
    completedTurn = undefined;
    active = undefined;
    if (turn.error) finish(cancelled ? "cancelled" : "failed", turn.error.message, failureOf(turn.error.codexErrorInfo));
    else if (cancelled || turn.status === "interrupted") finish("cancelled");
    else if (turn.status !== "completed") finish("failed", `Codex turn status: ${turn.status}`);
    else if (queued.length) startTurn(input(queued.shift()!));
    else {
      outcome.structured_output = parseStructured(outcome.final_text, spec.output_schema, sink);
      finish("succeeded");
    }
  }

  function receive(msg: RpcMessage) {
    const method = msg.method!;
    if (typeof msg.id === "number" || typeof msg.id === "string") {
      if (!terminal) answer(msg.id, method);
      return;
    }
    const threadId = sessionId ?? (spec.fork ? undefined : spec.resume_session);
    if (terminal || !msg.params || typeof msg.params !== "object") return;
    const params = msg.params as { threadId?: string; turnId?: string };
    if (!threadId || params.threadId !== threadId) {
      if (spec.fork && !sessionId && params.threadId && method === "thread/tokenUsage/updated") {
        pendingUsage.push(msg.params as ThreadTokenUsageUpdatedNotification);
      }
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const update = msg.params as ThreadTokenUsageUpdatedNotification;
      if (!ownTurns.has(update.turnId) && active && !active.id && !active.compact && update.turnId !== compactedTurnId) {
        pendingUsage.push(update);
      } else usageUpdate(update);
      return;
    }
    if (active?.compact) {
      if (method === "turn/started" && !active.id) {
        active.id = (msg.params as TurnCompletedNotification).turn.id;
        if (cancelled) interrupt();
      } else if (method === "turn/completed" && !compactedTurnId) {
        const { turn } = msg.params as TurnCompletedNotification;
        compactedTurnId = turn.id;
        active.compact(turn);
      } else if (method === "error") {
        const { error, willRetry } = msg.params as ErrorNotification;
        if (willRetry) warnRetry();
        else finish(cancelled ? "cancelled" : "failed", error.message, failureOf(error.codexErrorInfo));
      }
      return;
    }
    if (compactedTurnId && (params.turnId === compactedTurnId
      || ((method === "turn/started" || method === "turn/completed")
        && (msg.params as TurnCompletedNotification).turn.id === compactedTurnId))) return;
    if (!active || (active.id && params.turnId && params.turnId !== active.id)) return;
    const t = Date.now();
    switch (method) {
      case "turn/diff/updated": {
        if (!active.id || params.turnId !== active.id || completedTurn) return;
        const { diff } = msg.params as TurnDiffUpdatedNotification;
        if (typeof diff !== "string") return;
        pendingFiles = diff.match(/(?:^|\n)diff --git /g)?.length ?? 0;
        const delay = Math.ceil(nextDiffAt - performance.now());
        if (delay <= 0) flushDiff();
        else diffTimer ??= setTimeout(flushDiff, delay).unref();
        break;
      }
      case "turn/started": {
        const { turn } = msg.params as TurnCompletedNotification;
        // A review's turn/started names another turn; its id comes from the review/start reply.
        if (!active.review && !active.id) ownTurn(active, turn.id);
        if (cancelled) interrupt();
        break;
      }
      case "item/agentMessage/delta": {
        const { itemId, delta } = msg.params as AgentMessageDeltaNotification;
        sink({ t, type: "message_delta", text: delta, ...(itemId !== textItem && { first: true }) });
        textItem = itemId;
        break;
      }
      case "item/started":
      case "item/completed": {
        const { item } = msg.params as ItemStartedNotification | ItemCompletedNotification;
        if (method === "item/completed" && item.type === "exitedReviewMode") {
          outcome.final_text = item.review;
          reviewDone = true;
          sink({ t, type: "message", text: item.review });
        }
        if (method === "item/completed" && item.type === "agentMessage") {
          if (!reviewDone) outcome.final_text = item.text;
          sink({ t, type: "message", text: item.text });
        }
        if (item.type === "commandExecution" || item.type === "fileChange" || item.type === "mcpToolCall"
          || item.type === "collabAgentToolCall" || item.type === "webSearch") {
          const name = item.type === "mcpToolCall" ? `${item.server}/${item.tool}` : item.type;
          if (method === "item/started") sink({ t, type: "tool_call", name, id: item.id });
          else sink({ t, type: "tool_result", name, id: item.id, ok: !("status" in item) || item.status === "completed" });
        }
        if (method === "item/completed" && item.type === "subAgentActivity") {
          sink({ t, type: "subagent", name: safeToolName(item.agentPath), status: safeToolName(item.kind) });
        }
        break;
      }
      case "error": {
        const { error, willRetry } = msg.params as ErrorNotification;
        if (willRetry) warnRetry();
        else finish(cancelled ? "cancelled" : "failed", error.message, failureOf(error.codexErrorInfo));
        break;
      }
      case "turn/completed": {
        const { turn } = msg.params as TurnCompletedNotification;
        if (active.id && turn.id !== active.id) return;
        flushDiff();
        // Completed before its start reply was handled (same stdout chunk): the completion names this run's turn.
        if (!active.id) ownTurn(active, turn.id);
        if (approvalTimers.size && !cancelled) completedTurn = turn;
        else completeTurn(turn);
        break;
      }
    }
  }

  function interrupt() {
    if (interruptSent || !active?.id || !sessionId) return;
    interruptSent = true;
    const params: TurnInterruptParams = { threadId: sessionId, turnId: active.id };
    void rpc.request("turn/interrupt", params).catch(() => {});
  }

  function ownTurn(turn: ActiveTurn, id: string) {
    turn.id = id;
    ownTurns.add(id);
    const pending = pendingUsage;
    pendingUsage = [];
    for (const update of pending) usageUpdate(update);
  }

  function usageUpdate({ turnId, tokenUsage: { total } }: ThreadTokenUsageUpdatedNotification) {
    if (!ownTurns.has(turnId)) {
      if (spec.resume_session && !ownUsageSeen && total.totalTokens > (baseline?.totalTokens ?? -1)) {
        baseline = { inputTokens: total.inputTokens, cachedInputTokens: total.cachedInputTokens, outputTokens: total.outputTokens, totalTokens: total.totalTokens };
      }
      return;
    }
    ownUsageSeen = true;
    if (total.totalTokens < ownLatest) return;
    ownLatest = total.totalTokens;
    if (!baseline) return;
    const input_tokens = total.inputTokens - baseline.inputTokens;
    const output_tokens = total.outputTokens - baseline.outputTokens;
    const total_tokens = total.totalTokens - baseline.totalTokens;
    if (input_tokens < 0 || output_tokens < 0 || total_tokens < 0) {
      outcome.usage = undefined;
      return;
    }
    const cached_input_tokens = total.cachedInputTokens - baseline.cachedInputTokens;
    // absent unless the figure is known and not negative; a negative one must not hide the other figures
    outcome.usage = { input_tokens, output_tokens, total_tokens, ...(cached_input_tokens >= 0 && { cached_input_tokens }) };
    sink({ t: Date.now(), type: "usage", usage: outcome.usage });
  }

  function startTurn(turnInput: TurnStartParams["input"], review = false) {
    retrying = false;
    if (terminal || cancelled || !sessionId) return;
    const turn: ActiveTurn = { review };
    active = turn;
    if (lastFiles !== undefined && lastFiles !== 0) sendDiff(0);
    reviewDone = false;
    outcome.final_text = "";
    const params: TurnStartParams = {
      threadId: sessionId, input: turnInput, effort: spec.effort as TurnStartParams["effort"],
      outputSchema: spec.output_schema as TurnStartParams["outputSchema"],
    };
    const reviewParams: ReviewStartParams = { threadId: sessionId, target: reviewTarget(spec) };
    const request = review ? rpc.request<ReviewStartResponse>("review/start", reviewParams)
      : rpc.request<TurnStartResponse>("turn/start", params);
    void request.then(({ turn: started }) => {
      if (active !== turn || terminal) return;
      if (!turn.id) ownTurn(turn, started.id);
      if (cancelled) interrupt();
    }).catch((error) => finish(cancelled ? "cancelled" : "failed", errorText(error)));
  }

  async function compact(threadId: string) {
    const completion = new Promise<void>((resolve, reject) => {
      active = { compact(turn) {
        if (cancelled) finish("cancelled");
        if (turn.status === "completed" && !turn.error) resolve();
        else {
          // Settled here to keep the sign-in or quota class (#89); finish sets the error text.
          finish("failed", undefined, failureOf(turn.error?.codexErrorInfo));
          reject(new Error("session compaction failed"));
        }
      } };
    });
    const params: ThreadCompactStartParams = { threadId };
    await Promise.race([
      Promise.all([rpc.request<ThreadCompactStartResponse>("thread/compact/start", params), completion]),
      rpc.closed.then(() => { throw new Error("session compaction failed"); }),
    ]);
    if (terminal || cancelled) return;
    active = undefined;
    sink({ t: Date.now(), type: "status", status: "compacted" });
  }

  void (async () => {
    await bounded(rpc.initialize(), startLimits.initializeMs);
    if (terminal) return;
    const native = spec.kind === "review" && !spec.output_schema;
    const params: ThreadStartParams = {
      ...(spec.service_tier && { serviceTier: spec.service_tier }),
      model: spec.model, cwd: spec.cwd, ...(!profile && { sandbox }), approvalPolicy: "never", developerInstructions: spec.instructions,
      config: {
        ...(spec.web !== undefined && { web_search: spec.web ? "live" : "disabled" }),
        ...(spec.role === "reviewer" && { "memories.use_memories": false, "memories.generate_memories": false }),
        ...(profile && { default_permissions: "agent-mcp", permissions: { "agent-mcp": profile } }),
        ...(native && { review_model: spec.model, ...(spec.effort && { model_reasoning_effort: spec.effort }) }),
      },
    };
    const resume: ThreadResumeParams | undefined = spec.resume_session
      ? { ...params, threadId: spec.resume_session, excludeTurns: true } : undefined;
    const reply = await bounded(resume && spec.fork
      ? rpc.request<ThreadForkResponse>("thread/fork", { ...resume, ephemeral: false } satisfies ThreadForkParams)
      : resume ? rpc.request<ThreadResumeResponse>("thread/resume", resume)
      : rpc.request<ThreadStartResponse>("thread/start", { ...params, ephemeral: false }), startLimits.threadMs);
    if (terminal) return;
    const { thread } = reply;
    const safeName = (value: unknown) => typeof value === "string" && toolName.test(value) ? value : undefined;
    const model = safeName(reply.model);
    const provider = safeName(reply.modelProvider);
    sink({ t: Date.now(), type: "status", status: "init", ...(model && { model }), ...(provider && { provider }) });
    const id: unknown = thread?.id;
    if (typeof id !== "string" || !id || (resume && (spec.fork ? id === resume.threadId : id !== resume.threadId))) {
      throw new Error("effective_settings_mismatch: thread");
    }
    sessionId = id;
    for (const update of pendingUsage) {
      if (update.threadId === id) usageUpdate(update);
    }
    pendingUsage = [];
    const field = settingsMismatch(reply, spec, sandbox);
    if (field) throw new Error(`effective_settings_mismatch: ${field}`);
    if (spec.service_tier && reply.serviceTier !== spec.service_tier) {
      sink({ t: Date.now(), type: "warning", text: "Codex service tier differs from the requested tier" });
    }
    if (spec.child_mcp !== "inherit" || enabled.size) {
      const allowed = spec.child_mcp === "inherit" ? undefined : spec.child_mcp;
      if (allowed !== undefined) inventoryCheck = true;
      let unexpected: string[];
      try {
        unexpected = await checkThreadTools(rpc.request, thread.id, allowed, enabled, disabled, timeoutMs);
      } finally {
        inventoryCheck = false;
      }
      if (terminal) return;
      if (unexpected.length) {
        outcome.diagnostic = `mcp_inventory_unexpected: ${unexpected.filter((name) => toolName.test(name)).join(", ")}`;
        finish("failed", "mcp_inventory_unexpected");
        return;
      }
    }
    if (terminal || cancelled) return;
    if (spec.compact) await compact(id);
    // A review with a schema runs as an ordinary read-only turn: review/start takes no output schema.
    startTurn(input(spec.prompt, spec.images), native);
  })().catch((error) => finish(cancelled ? "cancelled" : "failed", errorText(error)));

  const done = outcomeOf(rpc, rpc.closed.then((exit): BackendOutcome => {
    if (!terminal) {
      if (inventoryCheck) finish("failed", "mcp_inventory_unexpected");
      else if (approvalTimers.size) finish("failed", "approval_unanswered");
      else if (cancelled) finish("cancelled");
      else finish("failed", "Codex app-server exited before the turn completed");
    }
    return { ...outcome, ...exit, exit_code: shuttingDown ? 0 : exit.exit_code, session_id: sessionId };
  }));

  return {
    pid: rpc.pid, sessionId: () => sessionId, done,
    async send(message, how) {
      if (terminal || cancelled) throw new Error("run is not accepting input");
      if (how === "follow_up") {
        queued.push(message);
        return;
      }
      if (!active?.id || active.compact || active.review || !sessionId || completedTurn) {
        throw new UnsupportedError("steer requires an active Codex turn");
      }
      const params: TurnSteerParams = { threadId: sessionId, expectedTurnId: active.id, input: input(message) };
      await rpc.request("turn/steer", params);
    },
    async cancel() {
      if (!terminal && !cancelled) {
        cancelled = true;
        if (active && !completedTurn && !(active.compact && compactedTurnId)) {
          interrupt();
          interruptTimer = setTimeout(() => finish("cancelled"), 5_000).unref();
        } else {
          finish("cancelled");
        }
      }
      await done;
    },
  };
}

function execUsage(raw: BackendOutcome["usage"]): BackendOutcome["usage"] {
  const { input_tokens, output_tokens, cached_input_tokens } = raw ?? {};
  if (!Number.isFinite(input_tokens) || !Number.isFinite(output_tokens)) return undefined;
  return { input_tokens: input_tokens!, output_tokens: output_tokens!, total_tokens: input_tokens! + output_tokens!,
    ...(Number.isFinite(cached_input_tokens) && { cached_input_tokens }) };
}

type ExecEvent =
  | { type: "thread.started"; thread_id: string }
  | { type: "item.started" | "item.completed"; item: { id?: string; type: string; text?: string; status?: string; server?: unknown; tool?: unknown } }
  | { type: "turn.completed"; usage: BackendOutcome["usage"] }
  | { type: "turn.failed"; error: { message: string } }
  | { type: "error"; message: string };

async function startExec(
  binary: string, overrides: string[], spec: RunSpec, sink: EventSink, herdr: Launch["herdr"],
): Promise<RunHandle> {
  const native = spec.kind === "review" && !spec.output_schema;
  const launchOptions = { cwd: spec.cwd, env: spec.env };
  // A stop is not raced against start(), so the check has its own limit.
  const inGit = await git(spec.cwd, ["rev-parse", "--is-inside-work-tree"], undefined, undefined, 5_000).then((out) => out === "true", () => false);
  const last = join(spec.runDir, "last.md");
  const schema = join(spec.runDir, "schema.json");
  if (spec.output_schema) await writeFile(schema, JSON.stringify(spec.output_schema), { mode: 0o600 });

  const { sandbox, profile } = permissionsFor(spec);
  // JSON string escapes are valid TOML basic strings, so each path key reads back unchanged; TOML also needs DEL escaped.
  const permissions = profile && ["-c", 'default_permissions="agent-mcp"', "-c",
    `permissions.agent-mcp={extends=${JSON.stringify(profile.extends)},filesystem={${
      Object.keys(profile.filesystem).map((path) => `${JSON.stringify(path).replaceAll("\x7f", "\\u007f")}="deny"`).join(",")}}}`];
  const argv = [...login, ...overrides, ...(permissions ?? []), "-c", 'approval_policy="never"'];
  if (spec.instructions) argv.push("-c", `developer_instructions=${JSON.stringify(spec.instructions)}`);
  if (spec.effort) argv.push("-c", `model_reasoning_effort=${JSON.stringify(spec.effort)}`);
  if (spec.web !== undefined) argv.push("-c", spec.web ? 'web_search="live"' : 'web_search="disabled"');
  if (spec.service_tier) argv.push("-c", `service_tier=${JSON.stringify(spec.service_tier)}`);
  if (native) argv.push("-c", `review_model=${JSON.stringify(spec.model)}`);
  if (spec.role === "reviewer") argv.push("-c", "memories.use_memories=false", "-c", "memories.generate_memories=false");
  argv.push("exec");
  if (!permissions) argv.push("--sandbox", sandbox);
  if (spec.profile) argv.push("-p", spec.profile);
  argv.push("-C", spec.cwd);
  if (native) argv.push("review");
  else if (spec.resume_session) argv.push("resume");
  argv.push("--json", "-m", spec.model, "-o", last);
  if (spec.output_schema) argv.push("--output-schema", schema);
  if (!inGit) argv.push("--skip-git-repo-check");
  const target = native ? reviewTarget(spec) : undefined;
  if (target?.type === "uncommittedChanges") argv.push("--uncommitted");
  else if (target?.type === "baseBranch") argv.push("--base", target.branch);
  else if (target?.type === "commit") argv.push("--commit", target.sha);
  else if (!native && spec.resume_session) argv.push("--", spec.resume_session, "-");
  else argv.push("-");

  let sessionId = spec.resume_session;
  let finalText = "";
  let completed = false;
  let cancelled = false;
  let error: string | undefined;
  let turnFailed: string | undefined;
  let usage: BackendOutcome["usage"];
  const child = await launch<ExecEvent>(binary, argv, { ...launchOptions, run_id: spec.run_id, herdr }, sink, (event) => {
    const t = Date.now();
    switch (event.type) {
      case "thread.started": sessionId = event.thread_id; break;
      case "item.started":
      case "item.completed": {
        if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
          finalText = event.item.text;
          sink({ t, type: "message", text: finalText });
        }
        // The same names as the app-server's tool events, for every kind of tool item (#59).
        const name = event.item?.type === "command_execution" ? "commandExecution"
          : event.item?.type === "file_change" ? "fileChange"
          : event.item?.type === "web_search" ? "webSearch"
          : event.item?.type === "mcp_tool_call" ? (typeof event.item.server === "string" && typeof event.item.tool === "string"
            ? `${event.item.server}/${event.item.tool}` : "mcpToolCall")
          : undefined;
        if (name) {
          if (event.type === "item.started") sink({ t, type: "tool_call", name, id: event.item.id });
          else sink({ t, type: "tool_result", name, id: event.item.id, ok: event.item.status === undefined || event.item.status === "completed" });
        }
        break;
      }
      case "turn.completed":
        completed = true;
        usage = execUsage(event.usage);
        if (usage) sink({ t, type: "usage", usage });
        break;
      case "turn.failed":
        error = turnFailed = event.error?.message;
        break;
      case "error":
        // Reconnect attempts arrive as `error` events; whether one was final is known only at the end.
        error = event.message;
        sink({ t, type: "warning", text: "backend_error_reported" });
        break;
    }
  });
  child.stdin.end(argv.at(-1) === "-" ? spec.prompt : undefined);
  const done = outcomeOf(child, child.closed.then(async (exit): Promise<BackendOutcome> => {
    const status = cancelled ? "cancelled" : completed && exit.exit_code === 0 ? "succeeded" : "failed";
    if (status === "succeeded" && !finalText) finalText = await readFile(last, "utf8").catch(() => "");
    if (status === "failed" && error) child.guarded(() => sink({ t: Date.now(), type: "error", text: error! }));
    // Reconnect messages ("Reconnecting... (unexpected status 401 …)") don't classify; only the final failure counts.
    const failure = status === "failed" && typeof turnFailed === "string" && execUnauthorized.test(turnFailed)
      ? "auth_required" as const : undefined;
    return {
      ...exit, status, error: status === "failed" ? error : undefined, usage, final_text: finalText, session_id: sessionId, denied_actions: [],
      ...(failure && { failure }),
      structured_output: status === "succeeded" ? parseStructured(finalText, spec.output_schema, sink) : undefined,
    };
  }));

  return {
    pid: child.pid, sessionId: () => sessionId, done,
    async send(_message, how) { throw new UnsupportedError(`${how} is not supported in Codex exec mode`); },
    async cancel() {
      cancelled = true;
      child.terminate();
      await done;
    },
  };
}

export type McpServer = {
  name: string;
  enabled?: boolean;
  transport: {
    type?: string; command?: string; args?: string[]; env?: Record<string, string> | null;
    env_vars?: (string | { name: string })[] | null;
  };
};

/** Whether an entry of `codex mcp list` starts agent-mcp. Only a stdio entry can: an HTTP one takes no `env`. */
export function isAgentMcp({ name, transport: { command, args } }: McpServer): boolean {
  return typeof command === "string" && (basename(command) === "agent-mcp" || /^agent[-_]mcp$/.test(name)
    || Boolean(args?.some((arg) => arg.includes("agent-mcp"))));
}

/** What a nested server needs to find the owner's config, overlay and state: Codex passes MCP servers no environment. */
export const NESTED_ENV = ["AGENT_MCP_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"];

export function codexAdapter(config: Config, options: {
  approvalTimeoutMs?: number; discoveryTimeoutMs?: number; startLimits?: typeof START_LIMITS;
} = {}): Adapter {
  const settings = config.backends.codex;
  const binary = pinnedBinary(settings.binary ?? "codex");
  const useExec = (spec?: RunSpec) => settings.profile_mode === "exec" || Boolean(spec?.profile);

  async function mcpOverrides(spec: RunSpec) {
    // Fresh on every launch: a server added since the last run must be disabled too (A1).
    const profile = spec.profile ? ["-p", spec.profile] : [];
    const rules = spec.child_mcp_tools ?? {};
    const ruled = Object.keys(rules);
    const servers = exec(spec.binary ?? binary(), [...login, ...profile, "mcp", "list", "--json"], {
        cwd: spec.cwd, env: spec.env, timeout: 5_000, killSignal: "SIGKILL",
      }).then(({ stdout }) => {
        const entries = JSON.parse(stdout) as McpServer[];
        if (!Array.isArray(entries) || entries.some((entry) => !entry || typeof entry.name !== "string"
          || !/^[a-zA-Z0-9_-]+$/.test(entry.name) || !entry.transport)) throw new Error("invalid MCP server list");
        return entries;
      }).catch(() => {
        throw new Error(`${ruled.length ? "tool_rules_unenforced: " : ""}Codex MCP server discovery failed`);
      });
    // Codex Apps is built in and absent from "mcp list".
    const overrides = spec.child_mcp !== "inherit" && !spec.child_mcp.includes("codex_apps")
      ? ["--disable", "apps"] : [];
    const disabled = new Set<string>();
    for (const server of await servers) {
      const { name, transport } = server;
      const path = `mcp_servers.${name}`;
      if (spec.child_mcp !== "inherit" && !spec.child_mcp.includes(name)) {
        overrides.push("-c", `${path}.enabled=false`);
        // "disabled" was confirmed live for stdio and streamable_http servers only (#146); others are never exempt.
        if (name !== "codex_apps" && (transport.type === "stdio" || transport.type === "streamable_http")) disabled.add(name);
      }
      if (isAgentMcp(server)) {
        overrides.push("-c", `${path}.env.AGENT_MCP_DEPTH=${JSON.stringify(spec.env.AGENT_MCP_DEPTH ?? String(spec.depth))}`);
        for (const key of NESTED_ENV) {
          const value = spec.env[key];
          if (value === undefined || Object.hasOwn(transport.env ?? {}, key)) continue;
          // TOML needs DEL escaped too.
          overrides.push("-c", `${path}.env.${key}=${JSON.stringify(value).replaceAll("\x7f", "\\u007f")}`);
        }
      }
    }
    // Tool rules (#114): the positive enabled_tools list from each ruled server's own catalog, discovered in the
    // run's launch context. disabled_tools is never written: a tool added later stays off.
    const enabled = new Map<string, string[]>();
    if (ruled.includes("codex_apps")) throw new Error("tool_rules_unenforced: Codex Apps tools cannot be ruled");
    const listed = new Set((await servers).map(({ name }) => name));
    for (const server of ruled) {
      if (!listed.has(server)) throw new Error(`tool_rules_unenforced: ${server} is not in codex mcp list`);
    }
    // One app-server answers for all of them; each server adds its share to the time limit.
    const catalogs = !ruled.length ? new Map<string, StatusRow[]>() : await inspect(spec.env, async (rpc) => {
      const found = new Map<string, StatusRow[]>();
      for (const server of ruled) {
        found.set(server, await statusRows(rpc.request, { serverName: server, detail: "toolsAndAuthOnly" }));
      }
      return found;
    }, {
      binary: spec.binary ?? binary(), args: [...profile, ...overrides], cwd: spec.cwd, run_id: spec.run_id,
      timeoutMs: (options.discoveryTimeoutMs ?? 15_000) * ruled.length,
    }).catch(() => {
      throw new Error("tool_rules_unenforced: Codex tool discovery failed");
    });
    for (const [server, rows] of catalogs) {
      const [row] = rows;
      if (rows.length !== 1 || row.name !== server || row.toolsError !== null) {
        throw new Error("tool_rules_unenforced: Codex tool discovery failed");
      }
      if (row.pluginId !== null || row.environmentId !== null) {
        throw new Error(`tool_rules_unenforced: ${server} is a plugin or environment registration`);
      }
      const tools = row.tools.filter((tool) => toolAllowed(rules, server, tool));
      enabled.set(server, tools);
      overrides.push("-c", `mcp_servers.${server}.enabled_tools=${JSON.stringify(tools)}`);
    }
    return { overrides, enabled, disabled };
  }

  const probeEnv = () => childEnv(process.env, "codex", config, 0);
  async function inspect<T>(
    env: Launch["env"], read: (rpc: Awaited<ReturnType<typeof connect>>) => Promise<T>,
    { binary: path = binary(), args = [], cwd, run_id, timeoutMs = 5_000 }: { binary?: string; args?: string[]; cwd?: string; run_id?: string; timeoutMs?: number } = {},
  ) {
    const rpc = await connect(path, args, { env, cwd, run_id }, () => {}, () => {});
    const timeout = new AbortController();
    let startTime: string | undefined;
    try {
      // No await since connect(): until Node collects the child, its process id cannot belong to another process.
      startTime = rpc.pid ? processIdentity(rpc.pid)?.start_time : undefined;
      return await Promise.race([
        rpc.initialize().then(() => read(rpc)),
        sleep(timeoutMs, undefined, { signal: timeout.signal, ref: false }).then(() => {
          throw new Error("Codex app-server inspection timed out");
        }),
      ]);
    } finally {
      timeout.abort();
      rpc.shutdown();
      await rpc.closed;
      // stopGroup() waits on unref'd timers: without a ref'd handle `agent-mcp doctor` exits mid-await (#7).
      const keepAlive = setInterval(() => {}, 60_000);
      await stopGroup(rpc.pid, startTime, INSPECT_KILL_MS).catch(() => false);
      clearInterval(keepAlive);
    }
  }

  async function version(path?: string) {
    return Promise.resolve().then(() => exec(path ?? binary(), ["--version"], { env: probeEnv(), timeout: 5_000, killSignal: "SIGKILL" }))
      .then(({ stdout }) => /^codex-cli\s+(\S+)/.exec(stdout.trim())?.[1], () => undefined);
  }

  /** The model listing under way: a probe that finds one needs no app-server of its own. */
  let describing: Promise<unknown> | undefined;

  return {
    id: "codex",
    testedVersion: codexTestedVersion,
    binary,
    version,
    capabilities(spec) {
      const app = !useExec(spec);
      const native = spec?.kind === "review" && !spec.output_schema;
      return {
        // A native review turn takes no steer, and exec cannot resume one.
        steer: app && !native, interrupt: app, follow_up: app, resume: app || !native, fork: app, compact: app,
        native_review: true, output_schema: !spec?.review_target,
        images: app && !native,
        // Exec mode has no thread to check, so it cannot enforce tool rules (#114).
        mcp_allowlist: !app && Object.keys(spec?.child_mcp_tools ?? {}).length ? "unenforced" : "enforced",
        // Full access can't carry the deny profile; every other run is blocked but unsignalled.
        credential_paths: spec?.kind === "implement" && spec.sandbox === "danger-full-access" ? "unenforced" : "partial",
      };
    },
    async probe() {
      const found = await version();
      if (!found) return { available: false, problems: ["Codex version check failed"] };
      try {
        if (!await describing?.then(() => true, () => false)) await inspect(probeEnv(), async () => {});
        return { available: true, version: found, auth: "unknown", problems: [] };
      } catch {
        return { available: false, version: found, problems: ["Codex initialize failed"] };
      }
    },
    describe() {
      const listing = inspect(probeEnv(), async (rpc) => {
        const models = new Set<string>();
        const efforts = new Set<string>();
        const model_tiers: Record<string, string[]> = Object.create(null);
        const model_efforts: Record<string, { supported: string[]; default?: string }> = Object.create(null);
        let cursor: string | null = null;
        do {
          const page: ModelListResponse = await rpc.request("model/list", cursor ? { cursor } : {});
          for (const model of page.data) {
            models.add(model.model);
            model_tiers[model.model] = (model.serviceTiers ?? []).map((tier) => tier.id);
            for (const choice of model.supportedReasoningEfforts) efforts.add(choice.reasoningEffort);
            const def: string | null | undefined = model.defaultReasoningEffort;
            model_efforts[model.model] = {
              supported: model.supportedReasoningEfforts.map((c) => c.reasoningEffort),
              ...(def ? { default: def } : {}),
            };
          }
          cursor = page.nextCursor;
        } while (cursor);
        return { models: [...models], efforts: [...efforts], modes: [], agents: [], model_efforts, model_tiers };
      });
      describing = listing;
      const settled = () => { if (describing === listing) describing = undefined; };
      void listing.then(settled, settled);
      return listing;
    },
    async quota(launch) {
      try {
        const reply = await inspect(launch?.env ?? probeEnv(),
          (rpc) => rpc.request<GetAccountRateLimitsResponse>("account/rateLimits/read", {}), launch);
        const windows: QuotaWindow[] = [];
        for (const window of [reply?.rateLimits?.primary, reply?.rateLimits?.secondary]) {
          if (!window) continue;
          const { usedPercent, windowDurationMins, resetsAt } = window;
          if (!Number.isFinite(usedPercent) || usedPercent < 0
            || typeof windowDurationMins !== "number" || !Number.isSafeInteger(windowDurationMins) || windowDurationMins <= 0
            || typeof resetsAt !== "number" || resetsAt < 0 || !Number.isSafeInteger(resetsAt * 1_000)
            || !Number.isInteger(resetsAt)) continue;
          windows.push({
            name: windowDurationMins === 10_080 ? "weekly" : windowDurationMins === 300 ? "5h" : `${windowDurationMins}m`,
            used_percent: usedPercent >= 100 && reply.ordinaryUsageAllowed !== true ? 100 : Math.min(99, usedPercent),
            resets_at: resetsAt * 1_000,
          });
        }
        return windows;
      } catch {
        throw new Error("Codex quota read failed");
      }
    },
    async start(spec, sink) {
      if (spec.review_target && spec.output_schema) throw new UnsupportedError("Codex review does not support an output schema with a review target");
      const execMode = useExec(spec);
      if (execMode && spec.fork) throw new UnsupportedError("Codex exec does not support forking a session");
      if (execMode && spec.compact) throw new UnsupportedError("Codex exec does not support compacting a session");
      // With a schema the review is an ordinary turn, which exec can resume (#62).
      if (execMode && spec.kind === "review" && spec.resume_session && !spec.output_schema) {
        throw new UnsupportedError("Codex exec review does not support resuming a session");
      }
      const { overrides, enabled, disabled } = await mcpOverrides(spec);
      if (spec.allow_delegate !== true) {
        for (const feature of multiAgentFeatures) overrides.push("--disable", feature);
      }
      for (const [name, tools] of enabled) sink({ t: Date.now(), type: "tool_rules", name, tools });
      const herdr = { config, label: "codex" };
      const path = spec.binary ?? binary();
      return execMode ? startExec(path, overrides, spec, sink, herdr)
        : startAppServer(path, overrides, spec, sink, options.approvalTimeoutMs ?? 30_000, herdr, enabled,
          options.discoveryTimeoutMs ?? 15_000, disabled, options.startLimits);
    },
  };
}
