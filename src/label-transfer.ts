// `runs labels export | import`: route-memory labels moved between hosts that share a ladder.
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type { Routing } from "./config.ts";
import { PolicyError } from "./policy.ts";
import { parsed } from "./report.ts";
import { appendLabel, framed, MAX_RECORD, readAll, valid, type RouteLine } from "./route-memory.ts";
import { validTier } from "./run-schemas.ts";
import { BACKENDS, validId } from "./states.ts";

const DAY_MS = 86_400_000;

/** The same rung id can mean another model on another host, so labels only move between equal ladders. */
function ladderHash({ ladder }: Routing): string {
  const pair = (value?: { model: string; effort?: string }) => value && { model: value.model, effort: value.effort };
  const rungs = ladder.map(({ id, claude, codex, agy }) => ({ id, claude: pair(claude), codex: pair(codex), agy: pair(agy) }));
  return createHash("sha256").update(JSON.stringify(rungs)).digest("hex");
}

export async function exportLabels(stateDir: string, routing: Routing): Promise<string> {
  return [{ agent_mcp_labels: 1, ladder: ladderHash(routing) }, ...await readAll(stateDir)]
    .map((line) => `${JSON.stringify(line)}\n`).join("");
}

/** A line from another host, rebuilt from the known fields only; undefined when any of them is not what `runs label` writes. */
function rebuild(raw: string, routing: Routing, now: number): RouteLine | undefined {
  if (Buffer.byteLength(raw) >= MAX_RECORD) return;
  const line = parsed(raw);
  if (!valid(line)) return;
  const { run_id, root, backend, rung, work_class, domain, model, effort, outcome, tokens } = line;
  const [date, attempt] = [Date.parse(line.date), Date.parse(line.attempt_at)];
  if (!BACKENDS.includes(backend) || !routing.ladder.some(({ id }) => id === rung)
    || !validTier.test(work_class) || (domain !== undefined && !validTier.test(domain))
    || !validId.test(run_id) || !validId.test(root)
    || (tokens !== undefined && !(Number.isFinite(tokens) && tokens >= 0))
    || Math.max(date, attempt) > now + DAY_MS) return;
  const rebuilt: RouteLine = {
    date: new Date(date).toISOString(), run_id, root, attempt_at: new Date(attempt).toISOString(), backend, rung, work_class,
    ...(domain !== undefined && { domain }), ...(model !== undefined && { model }),
    ...(effort !== undefined && { effort }), outcome, ...(tokens !== undefined && { tokens }),
  };
  return framed(rebuilt).length < MAX_RECORD ? rebuilt : undefined;
}

/** The input's lines; undefined, as soon as that is known, for one too long to be a record. */
async function* linesOf(input: AsyncIterable<string> | Iterable<string>): AsyncGenerator<string | undefined> {
  let line = "";
  let dropped = false;
  for await (const chunk of input) {
    for (const [i, part] of chunk.split("\n").entries()) {
      if (i) {
        if (!dropped) yield line;
        line = "";
        dropped = false;
      }
      if (dropped) continue;
      if (line.length + part.length < MAX_RECORD) {
        line += part;
        continue;
      }
      yield undefined;
      dropped = true;
    }
  }
  if (!dropped) yield line;
}

/** Appends the labels of an export that are newer than the local ones. A refusal writes nothing. */
export async function importLabels(stateDir: string, routing: Routing, input: AsyncIterable<string> | Iterable<string>, now: number) {
  const counts = { imported: 0, skipped: 0, invalid: 0 };
  let newest: Map<string, number> | undefined;
  // The header is read in the loop too: leaving a loop is what closes the input.
  for await (const raw of linesOf(input)) {
    if (!newest) {
      const header = parsed(raw === undefined || Buffer.byteLength(raw) >= MAX_RECORD ? "" : raw);
      if (header?.agent_mcp_labels !== 1) throw new PolicyError("not_a_label_export", "the input has no label export header");
      if (header.ladder !== ladderHash(routing)) throw new PolicyError("ladder_mismatch", "the labels are for another ladder");
      // shortcut: a `runs label` that lands between this read and an append can lose to an older imported line, lock the log if that ever matters
      newest = new Map((await readAll(stateDir)).map((line) => [line.run_id, Date.parse(line.date)]));
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      continue;
    }
    if (raw?.trim() === "") continue;
    const line = raw === undefined ? undefined : rebuild(raw, routing, now);
    if (!line) {
      counts.invalid++;
      continue;
    }
    const at = Date.parse(line.date);
    // The last line of a run wins whatever its date, so an older one must never be appended.
    if (at <= (newest.get(line.run_id) ?? -Infinity)) {
      counts.skipped++;
      continue;
    }
    await appendLabel(stateDir, line);
    newest.set(line.run_id, at);
    counts.imported++;
  }
  return counts;
}
