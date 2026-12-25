// `agent-mcp runs --active [--short]` (#37): the active runs from the index, for a status line.
// Lightweight imports only: no config, no zod, no Ajv, no reconcile, no writes.
import { constants } from "node:fs";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readNewLines } from "./run-store.ts";
import { ownerGone, type ProcessOwner } from "./policy.ts";
import {
  BACKENDS, eventType, FINAL_STATES, KINDS, RUN_STATES, summary, toolName, UNFINISHED, validId, WAITING,
} from "./states.ts";

type Active = (typeof UNFINISHED)[number];
type Record = { [key: string]: unknown; run_id: string; state: Active; created_at: number; owner: ProcessOwner };

/** stateDir() from src/config.ts, repeated so this path never loads the config module. */
export function activeStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.XDG_STATE_HOME;
  return join(value && isAbsolute(value) ? value : join(env.HOME || homedir(), ".local/state"), "agent-mcp");
}

/** Active runs listed in the index whose record is still active and whose server is alive, newest first. */
export async function activeRuns(stateDir: string): Promise<Record[]> {
  const names = await readdir(join(stateDir, "active")).catch(() => [] as string[]);
  const runs = await Promise.all(names.filter((name) => validId.test(name)).map(async (name) => {
    try {
      const meta = JSON.parse(await readFile(join(stateDir, "runs", name, "meta.json"), "utf8")) as Record;
      return meta.run_id === name && UNFINISHED.includes(meta.state) && !ownerGone(meta.owner) ? meta : undefined;
    } catch {
      return undefined;
    }
  }));
  return runs.filter((run): run is Record => run !== undefined).sort((a, b) => b.created_at - a.created_at);
}

/** One status-line line, or "" when nothing is active. */
export function activeLine(runs: Pick<Record, "state">[]): string {
  const counts = UNFINISHED.map((state) => [state, runs.filter((run) => run.state === state).length] as const)
    .filter(([, count]) => count > 0);
  return counts.length ? `agent-mcp: ${counts.map(([state, count]) => `${count} ${state}`).join(", ")}` : "";
}

export async function activeCommand(args: string[]): Promise<number> {
  const unknown = args.filter((arg) => arg !== "--active" && arg !== "--short");
  if (unknown.length) {
    process.stderr.write("agent-mcp runs: --active takes only --short\n");
    return 2;
  }
  const runs = await activeRuns(activeStateDir());
  if (args.includes("--short")) {
    const line = activeLine(runs);
    if (line) process.stdout.write(`${line}\n`);
  } else {
    const dir = join(activeStateDir(), "runs");
    for (const run of runs) {
      // A queued run has not started, and a link is not followed: both print no idle_s.
      const log = run.state === "queued" ? undefined : await lstat(join(dir, run.run_id, "events.ndjson")).catch(() => undefined);
      const idle = log?.isFile() ? { idle_s: Math.max(0, Math.floor((Date.now() - log.mtimeMs) / 1000)) } : {};
      process.stdout.write(`${JSON.stringify({ ...summary(run), ...idle })}\n`);
    }
  }
  return 0;
}

const backends = new Set<unknown>(BACKENDS);
const kinds = new Set<unknown>(KINDS);
const states = new Set<unknown>(RUN_STATES);
const modelName = /^[A-Za-z0-9._:/-]{1,64}$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

type FollowMeta = {
  run_id: unknown;
  state: string;
  owner: ProcessOwner;
  request?: { backend?: string; kind?: string };
  model?: string;
  /** Why a queued run waits (#66); shown only when it is one of the four names. */
  waiting_on?: string;
  created_at: number;
  started_at?: number;
  finished_at?: number;
  result?: { usage?: { total_tokens?: number } };
  review?: { backend?: string; state?: string };
};
/** `delta` is the event time of the last printed `message` line. */
type Cursor = { offset: number; partial: Buffer; delta?: number; state?: string; waiting?: string };
type FollowOptions = { tickMs?: number; now?: () => number; out?: (line: string) => void; stateDir?: string };
type FollowLine = (text: string, time?: number) => void;

function allowed(value: unknown, choices: Set<unknown>): string {
  return typeof value === "string" && choices.has(value) ? value : "?";
}

function clockTime(ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "?";
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

function finalLine(meta: FollowMeta): string {
  const start = meta.started_at ?? meta.created_at;
  const finish = meta.finished_at;
  const seconds = typeof finish === "number" && Number.isFinite(start) ? Math.floor((finish - start) / 1000) : NaN;
  let elapsed = "?";
  if (Number.isFinite(seconds) && seconds >= 0) {
    elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m${seconds % 60}s` : `${seconds}s`;
    if (meta.started_at == null) elapsed += " (queued)";
  }
  const tokens = meta.result?.usage?.total_tokens;
  const review = meta.review;
  return `${meta.state} in ${elapsed}`
    + (Number.isFinite(tokens) ? `, ${tokens} tokens` : "")
    + (review === undefined ? "" : review?.state === "skipped" ? ", review skipped"
      : `, review ${allowed(review?.backend, backends)} ${allowed(review?.state, states)}`);
}

async function followEvents(path: string, cursor: Cursor, line: FollowLine, signal: AbortSignal): Promise<void> {
  await readNewLines(path, cursor, (raw) => {
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return; // A damaged line is skipped (#222).
    }
    const type = typeof event?.type === "string" && eventType.test(event.type) ? event.type : "?";
    const time = Number.isFinite(event?.t) ? event.t : NaN;
    if (type === "message_delta") {
      // One line per 10 s of a stream, by event time. A damaged time prints only when it opens the stream.
      const last = cursor.delta;
      if (last === undefined || time - last >= 10_000 || (Number.isNaN(last) && !Number.isNaN(time))) {
        line("message", time);
        cursor.delta = time;
      }
      return;
    }
    cursor.delta = undefined;
    const name = (type === "tool_call" || type === "tool_result") &&
      typeof event.name === "string" && toolName.test(event.name) ? ` ${event.name}` : "";
    line(type + name, time);
  }, signal);
}

/** Follow the published records without reconciling them or loading configuration. */
export async function followCommand(args: string[], {
  tickMs = 500, now = Date.now, out = (line) => process.stdout.write(line), stateDir = activeStateDir(),
}: FollowOptions = {}): Promise<number> {
  const [flag, named, replay] = args;
  const fail = (code: number) => {
    process.stderr.write("agent-mcp runs: follow failed\n");
    return code;
  };
  // An id never starts with "-": `runs --follow --short` is a usage error, not a missing run.
  if (flag !== "--follow" || args.length > 3 || (replay !== undefined && replay !== "--replay") || (named !== undefined && (!validId.test(named) || named.startsWith("-")))) {
    return fail(2);
  }

  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.stdout.on("error", interrupt); // Nobody reads any more (`| head`).
  try {
    const runs = new Map<string, Cursor>();
    const done = new Set<string>();
    do {
      const time = now();
      const names = named ? [named] : await readdir(join(stateDir, "active")).catch((error) => {
        if (missing(error)) return [];
        throw error;
      });
      for (const id of names) {
        if (validId.test(id) && !done.has(id) && !runs.has(id)) runs.set(id, { offset: 0, partial: Buffer.alloc(0) });
      }
      if (!runs.size) return 0;
      for (const [id, cursor] of runs) {
        if (signal.aborted) return 0;
        const dir = join(stateDir, "runs", id);
        const line: FollowLine = (body, at = time) => out(`${clockTime(at)} ${id.slice(0, 8)} ${body}\n`);
        const first = cursor.state === undefined;
        try {
          const meta = JSON.parse(await readFile(join(dir, "meta.json"), { encoding: "utf8", signal })) as FollowMeta;
          if (signal.aborted) return 0;
          if (meta?.run_id !== id) throw new Error();
          const state = allowed(meta.state, states);
          if (FINAL_STATES.has(state)) {
            if (!first || replay) {
              await followEvents(join(dir, "events.ndjson"), cursor, line, signal).catch((error) => {
                if (!first || !missing(error)) throw error; // A replayed run may have no log.
              });
            }
            if (!signal.aborted && (named || !first)) line(finalLine(meta));
          } else if (ownerGone(meta.owner) || state === "?") {
            // Its server died in any active state, or the record holds a state this build doesn't know:
            // nothing will move it forward, so say so and stop following it.
            line("gone");
          } else {
            const waiting = state === "queued" && WAITING.has(meta.waiting_on) ? meta.waiting_on : undefined;
            if (state !== cursor.state || waiting !== cursor.waiting) {
              const { backend, kind } = meta.request ?? {};
              const model = typeof meta.model === "string" && modelName.test(meta.model) ? meta.model : "?";
              line(state === "queued"
                ? `queued ${allowed(backend, backends)} ${allowed(kind, kinds)} (model ${model})${waiting ? `, waiting on ${waiting}` : ""}`
                : state);
            }
            cursor.state = state;
            cursor.waiting = waiting;
            await followEvents(join(dir, "events.ndjson"), cursor, line, signal);
            continue;
          }
        } catch (error) {
          if (signal.aborted) return 0;
          if (named && first && cursor.state === undefined && missing(error)) return fail(1);
          line("gone");
        }
        runs.delete(id);
        done.add(id);
      }
      if (signal.aborted || (named && !runs.size)) return 0;
      // A run may have appeared in the index while the last one was finishing.
      if (runs.size) await sleep(tickMs, undefined, { signal });
    } while (!signal.aborted);
    return 0;
  } catch {
    return signal.aborted ? 0 : fail(1);
  } finally {
    process.off("SIGINT", interrupt);
    process.stdout.off("error", interrupt);
  }
}

/**
 * `agent-mcp runs wait <id>... [--any]`: one final line per run, then 0 when all succeeded, 1 when one ended otherwise,
 * 3 when one is gone or unknown. Reads the published records only.
 */
export async function waitCommand(args: string[], {
  tickMs = 500, out = (line) => process.stdout.write(line), stateDir = activeStateDir(),
}: Omit<FollowOptions, "now"> = {}): Promise<number> {
  let ids: string[] = [];
  let any: boolean | undefined;
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { any: { type: "boolean" } } });
    ids = positionals;
    any = values.any;
  } catch {
    // An unknown option: the usage line below.
  }
  if (!ids.length || !ids.every((id) => validId.test(id))) {
    process.stderr.write("agent-mcp runs wait: usage: runs wait <id>... [--any]\n");
    return 2;
  }

  const gone = { body: "gone", code: 3 };
  /** How the run ended, or undefined while it is still going. */
  const read = async (id: string) => {
    try {
      const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")) as FollowMeta;
      if (meta.run_id !== id) return gone;
      if (FINAL_STATES.has(meta.state)) return { body: finalLine(meta), code: meta.state === "succeeded" ? 0 : 1 };
      return states.has(meta.state) && !ownerGone(meta.owner) ? undefined : gone;
    } catch {
      return gone;
    }
  };

  const waiting = new Set(ids);
  let status = 0;
  while (true) {
    for (const id of waiting) {
      let end = await read(id);
      // Its server may write the end and exit between the read and the owner check.
      if (end === gone) end = await read(id);
      if (!end) continue;
      out(`${clockTime(Date.now())} ${id.slice(0, 8)} ${end.body}\n`);
      status = Math.max(status, end.code); // 3 wins over 1.
      waiting.delete(id);
    }
    if (!waiting.size || (any && waiting.size < new Set(ids).size)) return status;
    await sleep(tickMs);
  }
}

/** A store file's text, or undefined when it is gone, a link or no regular file. */
async function storeFile(path: string): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
  });
  if (!file) return;
  try {
    return (await file.stat()).isFile() ? await file.readFile("utf8") : undefined;
  } finally {
    await file.close();
  }
}

/** A JSON object, or an empty one for damaged text. As `parsed` in report.ts, which loads zod. */
function fields(text = ""): { [key: string]: unknown } {
  try {
    return Object(JSON.parse(text));
  } catch {
    return {};
  }
}

// The roles run_start takes; src/run-schemas.ts has the same list, but loads zod.
const ROLES = ["manager", "reviewer", "worker", "explorer"];
const known = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value);
const time = (value: unknown): value is number => Number.isFinite(value);

/**
 * Every run, or one with a page of its events, as checked values only: a record that fails a check is passed over (#234).
 * A request refused before a backend was picked is stored with an empty name.
 */
async function observe(stateDir: string, id: string | undefined, after: number, limit?: number) {
  const runs = join(stateDir, "runs");
  const folders = await readdir(runs, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const read = async (run_id: string) => {
    const meta = fields(await storeFile(join(runs, run_id, "meta.json")));
    const { backend, kind, role } = Object(meta.request);
    if (meta.run_id !== run_id || !known(RUN_STATES, meta.state) || !time(meta.created_at)
      || !(meta.finished_at === undefined || time(meta.finished_at)) || !known([...BACKENDS, ""], backend) || !known(KINDS, kind)
      || !(role === undefined || known(ROLES, role))) return;
    const row = {
      run_id, backend, kind, role, state: meta.state, created_at: meta.created_at,
      elapsed_s: ((meta.finished_at ?? Date.now()) - meta.created_at) / 1000,
    };
    if (id === undefined) return row;
    // The text after the last newline is still being written.
    const page = (await storeFile(join(runs, run_id, "events.ndjson")) ?? "").split("\n").slice(0, -1).slice(after, after + 100);
    const events = page.flatMap((line) => {
      const { t, type } = fields(line);
      return time(t) ? [{ t, type: typeof type === "string" && eventType.test(type) ? type : "?" }] : [];
    });
    return { ...row, events, after_event: after + page.length }; // Damaged lines count too.
    };
  const ids = folders.filter((folder) => folder.isDirectory() && validId.test(folder.name) && (id === undefined || id === folder.name))
    .map((folder) => folder.name);
  const rows = [];
  // In groups, so a large store does not hold every file open at once.
  for (let at = 0; at < ids.length; at += 16) {
    for (const row of await Promise.all(ids.slice(at, at + 16).map(read))) if (row) rows.push(row);
  }
  return rows.sort((a, b) => b.created_at - a.created_at).slice(0, limit);
}

/** `agent-mcp runs observe [--limit N | <id> [--after-event N]]`: run and event metadata for a viewer (#234). */
export async function observeCommand(args: string[]): Promise<number> {
  const fail = (code: number, text: string) => {
    process.stderr.write(`agent-mcp runs observe: ${text}\n`);
    return code;
  };
  let id: string | undefined;
  let after: number;
  let limit: number | undefined;
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, options: { "after-event": { type: "string" }, limit: { type: "string" } },
    });
    const cursor = values["after-event"];
    after = Number(cursor ?? 0);
    [id] = positionals;
    if (positionals.length > 1 || (id === undefined ? cursor !== undefined : !validId.test(id))
      || !/^\d+$/.test(cursor ?? "0") || !Number.isSafeInteger(after)) throw new Error("usage");
    if (values.limit !== undefined) {
      limit = Number(values.limit);
      if (id !== undefined || !/^\d+$/.test(values.limit) || !Number.isSafeInteger(limit) || limit < 1) throw new Error("usage");
    }
  } catch {
    return fail(2, "usage: runs observe [--limit N | <id> [--after-event N]]");
  }
  try {
    process.stdout.write(`${JSON.stringify(await observe(activeStateDir(), id, after, limit))}\n`);
    return 0;
  } catch {
    return fail(1, "could not read the run store");
  }
}
