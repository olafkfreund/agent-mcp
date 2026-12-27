import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RouteEntry, RouteOutcome } from "./routing.ts";

/** One label line (#118): no prompt, path or cause text, so it may outlive retain_days. */
export type RouteLine = RouteEntry & { tokens?: number };

const OUTCOMES: readonly RouteOutcome[] = ["pass", "model-fail", "brief-fail", "env-fail"];
export const MAX_RECORD = 4096;

export const routeLog = (stateDir: string) => join(stateDir, "route-memory.ndjson");

/** The bytes appendLabel() writes for a line. */
export const framed = (line: RouteLine) => Buffer.from(`\n${JSON.stringify(line)}\n`);

/**
 * Appends one record without a lock: a single write under 4 KiB to an O_APPEND descriptor lands whole across
 * processes on a local filesystem. The leading newline isolates a torn earlier record, so it never swallows this one.
 */
export async function appendLabel(stateDir: string, line: RouteLine): Promise<void> {
  const record = framed(line);
  if (record.length >= MAX_RECORD) throw new Error("route memory record too long");
  // "a" is write-only, create, append; a numeric O_APPEND|O_CREAT alone would open read-only.
  const handle = await open(routeLog(stateDir), "a", 0o600);
  try {
    // One write, never a retry loop: a retried tail would land after another writer's record.
    const { bytesWritten } = await handle.write(record, 0, record.length, null);
    if (bytesWritten !== record.length) throw new Error("short write to route memory");
  } finally {
    await handle.close();
  }
}

export const valid = (line: unknown): line is RouteLine => {
  if (!line || typeof line !== "object") return false;
  const { date, run_id, root, attempt_at, backend, rung, work_class, domain, model, effort, outcome } = line as Record<string, unknown>;
  return [date, run_id, root, attempt_at, backend, rung, work_class].every((value) => typeof value === "string")
    && [domain, model, effort].every((value) => value === undefined || typeof value === "string") && OUTCOMES.includes(outcome as RouteOutcome)
    && !Number.isNaN(Date.parse(date as string)) && !Number.isNaN(Date.parse(attempt_at as string));
};

/** Every label, the last line per run_id winning; blank, malformed and torn lines are skipped. */
export async function readAll(stateDir: string): Promise<RouteLine[]> {
  let text: string;
  try {
    text = await readFile(routeLog(stateDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const last = new Map<string, RouteLine>();
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!valid(line)) continue;
    last.delete(line.run_id); // a relabel moves to the end, so file order stays label order
    last.set(line.run_id, line);
  }
  return [...last.values()];
}

/** The labels dated at or after `since` (ms), for pick. */
export async function readLabels(stateDir: string, since: number): Promise<RouteLine[]> {
  return (await readAll(stateDir)).filter((line) => Date.parse(line.date) >= since);
}
