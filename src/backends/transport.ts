import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable } from "node:stream";
import type { Config } from "../config.ts";
import { herdrWarn, herdrWrap } from "../herdr.ts";
import { sessionIdOf } from "../run-schemas.ts";
import { stripSecrets } from "../secrets.ts";
import { EVENT_UNHANDLED, type BackendOutcome, type EventSink } from "./types.ts";

/** `herdr` is set for runs only: they may be spawned through the herdr wrapper. */
export type Launch = { cwd?: string; env: Record<string, string>; run_id?: string; herdr?: { config: Config; label: string } };

/** How long after a backend exits its output may stay open before launch stops reading it (#63). */
const CLOSE_GRACE_MS = 2_000;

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

/** A backend child in its own process group, speaking NDJSON on stdout. Every adapter uses it. */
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

/** A child's stderr: its last 4096 characters, and the first configured transient pattern seen in them. */
export function stderrTail(patterns: readonly string[]) {
  let text = "";
  let transient: string | undefined;
  return {
    // Only fixed or configured text may leave the server: stderr may name accounts or paths.
    read: (chunk: string) => {
      text = (text + chunk).slice(-4096);
      transient ??= patterns.find((pattern) => text.includes(pattern));
    },
    get text() { return text; },
    get transient() { return transient; },
  };
}
