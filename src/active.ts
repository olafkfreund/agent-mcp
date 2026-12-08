// `agent-mcp runs --active [--short]` (#37): the active runs from the index, for a status line.
// Node built-ins and ./policy.ts only: no config, no zod, no reconcile, no writes.
import { open, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ownerGone, type ProcessOwner } from "./policy.ts";

const validId = /^[A-Za-z0-9_-]{1,128}$/; // as in src/runs.ts
const ORDER = ["queued", "running", "reviewing", "cancelling"] as const;
type Active = (typeof ORDER)[number];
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
      return meta.run_id === name && ORDER.includes(meta.state) && !ownerGone(meta.owner) ? meta : undefined;
    } catch {
      return undefined;
    }
  }));
  return runs.filter((run): run is Record => run !== undefined).sort((a, b) => b.created_at - a.created_at);
}

/** One status-line line, or "" when nothing is active. */
export function activeLine(runs: Pick<Record, "state">[]): string {
  const counts = ORDER.map((state) => [state, runs.filter((run) => run.state === state).length] as const)
    .filter(([, count]) => count > 0);
  return counts.length ? `agent-mcp: ${counts.map(([state, count]) => `${count} ${state}`).join(", ")}` : "";
}

/** The fields `runs list` prints: summary() in src/runs.ts, repeated to keep this path light. */
function summary(meta: Record) {
  const { run_id, request, state, reason, model, effort, tier, escalated_from, created_at, started_at, finished_at,
    retried, refused, review_of, review } = meta as Record & { review?: { run_id?: string } };
  return { run_id, request, state, reason, model, effort, tier, escalated_from, created_at, started_at, finished_at, retried,
    ...(refused ? { refused } : {}), ...(review_of ? { review_of } : {}), ...(review?.run_id ? { review_run: review.run_id } : {}) };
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
    for (const run of runs) process.stdout.write(`${JSON.stringify(summary(run))}\n`);
  }
  return 0;
}

const backends = new Set<unknown>(["codex", "agy", "claude"]);
const kinds = new Set<unknown>(["implement", "review", "ask"]);
const finalStates = ["succeeded", "failed", "cancelled", "timed_out"];
const states = new Set<unknown>([...ORDER, ...finalStates]);
const modelName = /^[A-Za-z0-9._:\/-]{1,64}$/;
const eventType = /^[a-z_]{1,32}$/;
const toolName = /^[\w.:@\/-]{1,64}$/;
const waitingOn = new Set<unknown>(["global", "backend", "role", "project"]);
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
type Cursor = { offset: number; partial: Buffer; state?: string; waiting?: string };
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
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(0, size - cursor.offset)));
    let partial = cursor.partial.length ? [cursor.partial] : [];
    let previousDelta = false;
    while (cursor.offset < size && !signal.aborted) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - cursor.offset), cursor.offset);
      if (!bytesRead || signal.aborted) break;
      cursor.offset += bytesRead;
      const bytes = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        const fragment = bytes.subarray(start, end);
        const event = JSON.parse((partial.length ? Buffer.concat([...partial, fragment]) : fragment).toString("utf8"));
        partial = [];
        start = end + 1;
        const type = typeof event?.type === "string" && eventType.test(event.type) ? event.type : "?";
        const delta = type === "message_delta";
        if (!delta || !previousDelta) {
          const name = (type === "tool_call" || type === "tool_result") &&
            typeof event.name === "string" && toolName.test(event.name) ? ` ${event.name}` : "";
          line(delta ? "message" : type + name, Number.isFinite(event?.t) ? event.t : NaN);
        }
        previousDelta = delta;
      }
      if (start < bytesRead) partial.push(Buffer.from(bytes.subarray(start)));
    }
    cursor.partial = partial.length === 1 ? partial[0] : Buffer.concat(partial);
  } finally {
    await file.close();
  }
}

/** Follow the published records without reconciling them or loading configuration. */
export async function followCommand(args: string[], {
  tickMs = 500, now = Date.now, out = (line) => process.stdout.write(line), stateDir = activeStateDir(),
}: FollowOptions = {}): Promise<number> {
  const [flag, named] = args;
  const fail = (code: number) => {
    process.stderr.write("agent-mcp runs: follow failed\n");
    return code;
  };
  // An id never starts with "-": `runs --follow --short` is a usage error, not a missing run.
  if (flag !== "--follow" || args.length > 2 || (named !== undefined && (!validId.test(named) || named.startsWith("-")))) {
    return fail(2);
  }

  const controller = new AbortController();
  const { signal } = controller;
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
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
          if (finalStates.includes(state)) {
            if (!first) await followEvents(join(dir, "events.ndjson"), cursor, line, signal);
            if (!signal.aborted && (named || !first)) line(finalLine(meta));
          } else if (ownerGone(meta.owner) || state === "?") {
            // Its server died in any active state, or the record holds a state this build doesn't know:
            // nothing will move it forward, so say so and stop following it.
            line("gone");
          } else {
            const waiting = state === "queued" && waitingOn.has(meta.waiting_on) ? meta.waiting_on : undefined;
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
  }
}
