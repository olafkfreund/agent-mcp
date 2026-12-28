import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { configSchema } from "../src/config.ts";
import { exportLabels, importLabels } from "../src/label-transfer.ts";
import { PolicyError } from "../src/policy.ts";
import { appendLabel, MAX_RECORD, readAll, readLabels, routeLog, type RouteLine } from "../src/route-memory.ts";
import { pick } from "../src/routing.ts";

const ladder = [
  { id: "r0", codex: { model: "luna", effort: "low" } },
  { id: "r3", codex: { model: "sol", effort: "medium" } },
  { id: "r6", codex: { model: "astra", effort: "high" }, claude: { model: "opus" } },
];
const parse = (rungs: unknown) => configSchema.parse({ routing: { ladder: rungs, start: { standard: "r6" } } }).routing!;
const routing = parse(ladder);
const now = Date.parse("2026-12-20T00:00:00.000Z");

function state(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-mcp-labels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const line = (run_id: string, extra: object = {}): RouteLine => ({
  date: "2026-12-14T10:00:00.000Z", run_id, root: run_id, attempt_at: "2026-12-14T09:00:00.000Z",
  backend: "codex", rung: "r0", work_class: "implement-step", outcome: "pass", ...extra,
});
const header = async (t: TestContext) => (await exportLabels(state(t), routing)).trimEnd();
const refused = (reason: string) => (error: unknown) => error instanceof PolicyError && error.reason === reason;

test("label transfer: a round trip changes the second host's pick, and importing twice adds nothing", async (t) => {
  const [first, second] = [state(t), join(state(t), "not", "made", "yet")];
  const labels = [line("a", { domain: "security", tokens: 12 }), line("b")];
  for (const label of labels) await appendLabel(first, label);
  const picked = async () => pick(routing, await readLabels(second, 0), { backend: "codex", work_class: "implement-step" }, now);
  assert.equal((await picked() as { rung: string }).rung, "r6", "a cold start");

  const text = await exportLabels(first, routing);
  assert.match(text, /^\{"agent_mcp_labels":1,"ladder":"[0-9a-f]{64}"\}\n/);
  assert.deepEqual(await importLabels(second, routing, text, now), { imported: 2, skipped: 0, invalid: 0 });
  assert.equal((await picked() as { rung: string }).rung, "r0");
  assert.deepEqual(await readAll(second), labels);
  assert.equal(statSync(routeLog(second)).mode & 0o777, 0o600);

  const before = readFileSync(routeLog(second), "utf8");
  assert.deepEqual(await importLabels(second, routing, text, now), { imported: 0, skipped: 2, invalid: 0 });
  assert.equal(readFileSync(routeLog(second), "utf8"), before);
});

test("label transfer: an older label never replaces a newer one, in the log or in the input", async (t) => {
  const dir = state(t);
  await appendLabel(dir, line("a", { outcome: "model-fail" }));
  const input = [
    await header(t),
    ...[
      line("a", { date: "2026-12-13T10:00:00.000Z" }), // older than the local label
      line("a", { date: "2026-12-14T11:00:00+01:00" }), // the same moment in another zone
      line("b", { date: "2026-12-16T10:00:00.000Z", outcome: "brief-fail" }),
      line("b", { date: "2026-12-15T10:00:00.000Z" }), // older than the line above
    ].map((entry) => JSON.stringify(entry)),
  ].join("\n");
  assert.deepEqual(await importLabels(dir, routing, input, now), { imported: 1, skipped: 3, invalid: 0 });
  assert.deepEqual((await readAll(dir)).map(({ run_id, outcome }) => [run_id, outcome]), [["a", "model-fail"], ["b", "brief-fail"]]);

  const newer = `${await header(t)}\n${JSON.stringify(line("a", { date: "2026-12-17T10:00:00.000Z" }))}\n`;
  assert.deepEqual(await importLabels(dir, routing, newer, now), { imported: 1, skipped: 0, invalid: 0 });
  assert.equal((await readAll(dir)).find(({ run_id }) => run_id === "a")?.outcome, "pass");
});

test("label transfer: a missing header or another ladder writes nothing", async (t) => {
  const dir = state(t);
  const body = JSON.stringify(line("a"));
  for (const text of ["", "not json", "null", body, `{"agent_mcp_labels":2,"ladder":"x"}\n${body}`, `${body}\n${await header(t)}`]) {
    await assert.rejects(importLabels(dir, routing, text, now), refused("not_a_label_export"), text);
  }
  // The same rung ids, one other model; and the same rungs in another order.
  for (const other of [ladder.with(0, { id: "r0", codex: { model: "other", effort: "low" } }), ladder.toReversed()]) {
    const text = await exportLabels(state(t), parse(other));
    await assert.rejects(importLabels(dir, routing, `${text}${body}\n`, now), refused("ladder_mismatch"));
  }
  assert.ok(!existsSync(routeLog(dir)));

  // The order of the keys in the config file does not matter.
  const reordered = parse(ladder.map((rung) => Object.fromEntries(Object.entries(rung).toReversed()
    .map(([key, value]) => [key, typeof value === "string" ? value : Object.fromEntries(Object.entries(value).toReversed())]))));
  assert.equal(await exportLabels(state(t), reordered), await exportLabels(state(t), routing));
});

test("label transfer: hostile lines are counted and never written; only known fields are kept", async (t) => {
  const dir = state(t);
  const bad: object[] = [
    line("x1", { backend: "gemini" }), line("x2", { backend: "__proto__" }), line("x3", { rung: "r9" }),
    line("x4", { work_class: "a\u001b[2J" }), line("x5", { domain: "a/b" }), line("x6", { domain: null }),
    line("../x7"), line("x8", { root: "a b" }), line("x9", { outcome: "great" }),
    line("x10", { tokens: -1 }), line("x11", { tokens: "12" }), line("x12", { tokens: null }),
    line("x13", { date: "2099-01-01T00:00:00.000Z" }), line("x14", { attempt_at: "2099-01-01T00:00:00.000Z" }),
    line("x15", { date: "yesterday" }), line("x16", { note: "x".repeat(4096) }), [], {},
  ];
  const input = [
    await header(t), ...bad.map((entry) => JSON.stringify(entry)), "{torn", "null",
    JSON.stringify(line("x17")).replace("{", '{"tokens":1e999,'),
    "", JSON.stringify(line("ok", { note: "SENTINEL", date: "2026-12-20T23:00:00Z", tokens: 0 })),
  ].join("\r\n");
  assert.deepEqual(await importLabels(dir, routing, input, now), { imported: 1, skipped: 0, invalid: bad.length + 3 });
  assert.deepEqual(await readAll(dir), [line("ok", { date: "2026-12-20T23:00:00.000Z", tokens: 0 })]);
  assert.doesNotMatch(readFileSync(routeLog(dir), "utf8"), /SENTINEL|x\d/);
});

test("runs labels export and import move labels between two hosts", { timeout: 60_000 }, async (t) => {
  const host = (config: object) => {
    const root = state(t);
    mkdirSync(join(root, "config", "agent-mcp"), { recursive: true });
    writeFileSync(join(root, "config", "agent-mcp", "config.json"), JSON.stringify(config));
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
    const run = (args: string[], input = "") => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "runs", "labels", ...args], { env, cwd: root });
      let [stdout, stderr] = ["", ""];
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject).on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.on("error", () => {}).end(input);
    });
    return { root, stateDir: join(root, "state", "agent-mcp"), run };
  };
  const [first, second, unrouted] = [host({ routing: { ladder } }), host({ routing: { ladder } }), host({})];
  mkdirSync(first.stateDir, { recursive: true });
  await appendLabel(first.stateDir, line("a"));
  const exported = await first.run(["export"]);
  assert.deepEqual([exported.code, exported.stderr], [0, ""]);
  assert.deepEqual(await second.run(["import", "-"], exported.stdout), { code: 0, stdout: '{"imported":1,"skipped":0,"invalid":0}\n', stderr: "" });
  assert.deepEqual(await readAll(second.stateDir), [line("a")]);
  const file = join(second.root, "labels.ndjson");
  writeFileSync(file, `${exported.stdout}not json\n`);
  assert.equal((await second.run(["import", file])).stdout, '{"imported":0,"skipped":1,"invalid":1}\n');

  assert.deepEqual(await second.run(["import", "-"], "nope"), { code: 1, stdout: "", stderr: "agent-mcp runs labels: not_a_label_export\n" });
  for (const args of [["export"], ["import", "-"]]) {
    assert.deepEqual(await unrouted.run(args), { code: 1, stdout: "", stderr: "agent-mcp runs labels: routing_unconfigured\n" });
  }
  for (const args of [[], ["send"], ["import"], ["export", "extra"]]) assert.equal((await second.run(args)).code, 2, args.join(" "));
});

test("label transfer: a label keeps the model and effort it was earned with", async (t) => {
  const [first, second] = [state(t), state(t)];
  const labels = [line("paired", { model: "old", effort: "low" }), line("bare", { model: "opus" }), line("earlier")];
  for (const label of labels) await appendLabel(first, label);
  await importLabels(second, routing, await exportLabels(first, routing), now);
  assert.deepEqual(await readAll(second), labels, "without its model a label would count for any pair on the rung");
});

test("label transfer: an oversized line is counted and the rest is imported, however the input is cut", async (t) => {
  const head = await header(t);
  const record = JSON.stringify(line("long", { model: "" }));
  // Fits as a line, but not with the two line breaks the log adds.
  const edge = JSON.stringify(line("long", { model: "m".repeat(MAX_RECORD - 1 - record.length) }));
  assert.equal(edge.length, MAX_RECORD - 1);
  const text = [head, edge, "x".repeat(3 * MAX_RECORD), `${" ".repeat(MAX_RECORD)}x`, JSON.stringify(line("after"))].join("\n");
  const chunks = function* (size: number) { for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size); };
  for (const size of [1, 1000, text.length]) {
    const dir = state(t);
    assert.deepEqual(await importLabels(dir, routing, chunks(size), now), { imported: 1, skipped: 0, invalid: 3 }, String(size));
    assert.deepEqual((await readAll(dir)).map(({ run_id }) => run_id), ["after"]);
  }
});

test("label transfer: an endless line is refused or dropped without being kept", async (t) => {
  let sent = 0;
  let closed = 0;
  const endless = async function* (first: string) {
    try {
      yield first;
      while (sent < 1000) { sent++; yield "x".repeat(65_536); }
    } finally {
      closed++;
    }
  };
  await assert.rejects(importLabels(state(t), routing, endless(""), now), refused("not_a_label_export"));
  // A real header, padded past the limit, is no header.
  await assert.rejects(importLabels(state(t), routing, endless((await header(t)).padEnd(MAX_RECORD)), now), refused("not_a_label_export"));
  // The limit is in bytes, also for a header with few characters (#246).
  const wide = JSON.stringify({ ...JSON.parse(await header(t)), note: "\u20ac".repeat(MAX_RECORD / 3) });
  assert.ok(wide.length < MAX_RECORD && Buffer.byteLength(wide) > MAX_RECORD);
  for (const input of [[`${wide}\n`], [wide.slice(0, 600), wide.slice(600), "\n"]]) {
    await assert.rejects(importLabels(state(t), routing, input, now), refused("not_a_label_export"));
  }
  assert.ok(sent < 5, `${sent} chunks read`);
  assert.equal(closed, 2, "a refusal closes the input");
});
