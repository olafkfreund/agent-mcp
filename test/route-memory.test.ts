import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLabel, readAll, readLabels, routeLog, type RouteLine } from "../src/route-memory.ts";

function state(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-mcp-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const line = (run_id: string, extra: Partial<RouteLine> = {}): RouteLine => ({
  date: "2026-12-14T10:00:00.000Z", run_id, root: run_id, attempt_at: "2026-12-14T09:00:00.000Z",
  backend: "codex", rung: "r3", work_class: "implement-step", outcome: "pass", ...extra,
});

test("route memory: the log is created 0600 and holds no cause text", async (t) => {
  const dir = state(t);
  await appendLabel(dir, line("a", { domain: "security", tokens: 12 }));
  assert.equal(statSync(routeLog(dir)).mode & 0o777, 0o600);
  assert.deepEqual(await readAll(dir), [line("a", { domain: "security", tokens: 12 })]);
  assert.doesNotMatch(readFileSync(routeLog(dir), "utf8"), /cause/);
});

test("route memory: a record of 4 KiB or more is refused", async (t) => {
  const dir = state(t);
  await assert.rejects(appendLabel(dir, line("a", { work_class: "x".repeat(4096) })), /too long/);
  assert.deepEqual(await readAll(dir), []);
});

test("route memory: blank, malformed and torn lines are skipped, and a torn line never swallows the next record", async (t) => {
  const dir = state(t);
  await appendLabel(dir, line("a"));
  // A torn record: a writer died mid-line, leaving no trailing newline.
  appendFileSync(routeLog(dir), '{"date":"2026-12-14T10:00:00.000Z","run_id":"torn","ro');
  await appendLabel(dir, line("b"));
  appendFileSync(routeLog(dir), "\nnot json\n\n{\"run_id\":\"c\"}\n");
  assert.deepEqual((await readAll(dir)).map(({ run_id }) => run_id), ["a", "b"]);
});

test("route memory: the last label per run wins, and readLabels drops old lines", async (t) => {
  const dir = state(t);
  await appendLabel(dir, line("a", { outcome: "model-fail" }));
  await appendLabel(dir, line("b", { date: "2026-01-01T00:00:00.000Z" }));
  await appendLabel(dir, line("a", { outcome: "pass" }));
  assert.deepEqual((await readAll(dir)).map(({ run_id, outcome }) => `${run_id}:${outcome}`), ["b:pass", "a:pass"]);
  assert.deepEqual((await readLabels(dir, Date.parse("2026-06-01T00:00:00.000Z"))).map(({ run_id }) => run_id), ["a"]);
});

test("route memory: model and effort survive a write and a read, and a non-string one is skipped", async (t) => {
  const dir = state(t);
  await appendLabel(dir, line("a", { model: "sol", effort: "medium" }));
  appendFileSync(routeLog(dir), `\n${JSON.stringify({ ...line("b"), model: 5 })}\n${JSON.stringify({ ...line("c"), effort: 5 })}\n`);
  assert.deepEqual(await readAll(dir), [line("a", { model: "sol", effort: "medium" })]);
});

test("route memory: a missing log reads as empty", async (t) => {
  assert.deepEqual(await readAll(state(t)), []);
});

test("route memory: two processes appending at once leave only whole records", { timeout: 60_000 }, async (t) => {
  const dir = state(t);
  const script = join(dir, "writer.ts");
  writeFileSync(script, `import { appendLabel } from ${JSON.stringify(new URL("../src/route-memory.ts", import.meta.url).href)};
const [dir, prefix] = process.argv.slice(2);
await Promise.all(Array.from({ length: 50 }, (_, i) => appendLabel(dir, {
  date: "2026-12-14T10:00:00.000Z", run_id: prefix + i, root: prefix, attempt_at: "2026-12-14T09:00:00.000Z",
  backend: "claude", rung: "r0", work_class: "w".repeat(200), outcome: "pass",
})));
`);
  const run = (prefix: string) => new Promise<number | null>((resolve, reject) => {
    spawn(process.execPath, [script, dir, prefix], { stdio: "inherit" }).on("error", reject).on("exit", resolve);
  });
  assert.deepEqual(await Promise.all([run("x"), run("y")]), [0, 0]);
  const lines = readFileSync(routeLog(dir), "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 100);
  for (const raw of lines) JSON.parse(raw);
  assert.equal((await readAll(dir)).length, 100);
});

test("a line whose attempt_at is not a date is skipped (#118)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "route-memory-"));
  try {
    const good = { date: "2026-12-01T00:00:00Z", run_id: "a", root: "a", attempt_at: "2026-12-01T00:00:00Z", backend: "codex", rung: "r0", work_class: "w", outcome: "pass" };
    writeFileSync(routeLog(dir), `\n${JSON.stringify(good)}\n\n${JSON.stringify({ ...good, run_id: "b", attempt_at: "soon" })}\n`);
    assert.deepEqual((await readAll(dir)).map(({ run_id }) => run_id), ["a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
