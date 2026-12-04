// `agent-mcp runs --active [--short]` (#37): the active runs from the index, for a status line.
// Node built-ins and ./policy.ts only: no config, no zod, no reconcile, no writes.
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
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
