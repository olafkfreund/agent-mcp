import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { UnsupportedError, type RunEvent, type RunSpec } from "../src/backends/types.ts";
import { fakeAdapter, fakeBackend } from "./fake-adapter.ts";

const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}.ndjson`, import.meta.url));
const lines = (text: string) => text.split("\n").filter(Boolean);

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-mcp-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spec: RunSpec = {
    kind: "ask",
    prompt: "say ok",
    cwd: dir,
    model: "fake-model",
    timeout_s: 30,
    env: { SENTINEL_NAME: "sentinel-value" },
    child_mcp: [],
    depth: 1,
    runDir: dir,
  };
  const read = (file: string) => readFileSync(join(dir, file), "utf8");
  return { dir, spec, read };
}

test("replay emits only the backend's side of every fixture format", () => {
  const replay = (name: string) =>
    lines(execFileSync(fakeBackend, ["--replay", fixture(name)], { input: "", encoding: "utf8" })).map((l) =>
      JSON.parse(l),
    );
  const records = (name: string) => lines(readFileSync(fixture(name), "utf8")).map((l) => JSON.parse(l));

  for (const name of ["codex/ask-schema-review", "codex/steer-interrupt"]) {
    const expected = records(name).filter((r) => r.dir === "in").map((r) => r.msg);
    assert.deepEqual(replay(name), expected);
  }
  for (const name of ["claude/strict-mcp-interrupt", "agy/multiturn-sigint"]) {
    const expected = records(name).filter((r) => r.ev).map((r) => r.ev);
    assert.deepEqual(replay(name), expected);
  }
  for (const name of ["agy/ask", "agy/mcp-allowed", "agy/mcp-deny"]) {
    assert.deepEqual(replay(name), records(name));
  }
});

test("FAKE_BACKEND_ARGS drives the script when an adapter owns argv; --exit sets the code", (t) => {
  const { dir, read } = setup(t);
  assert.throws(
    () =>
      execFileSync(fakeBackend, ["app-server", "--listen", "stdio://"], {
        input: "one\ntwo\n",
        env: { PATH: process.env.PATH, FAKE_BACKEND_ARGS: JSON.stringify(["--capture", dir, "--exit", "3"]) },
      }),
    (error: { status?: number }) => error.status === 3,
  );
  assert.deepEqual(JSON.parse(read("argv.ndjson")), ["app-server", "--listen", "stdio://"]);
  assert.deepEqual(lines(read("stdin.ndjson")), ["one", "two"]);
});

test("the adapter captures argv, stdin and env names, counts spawns and ignores noise", async (t) => {
  const { dir, spec, read } = setup(t);
  const adapter = fakeAdapter({ args: ["--replay", fixture("agy/ask"), "--capture", dir, "--noise"] });
  const events: RunEvent[] = [];
  for (let i = 0; i < 2; i++) {
    const handle = await adapter.start(spec, (event) => events.push(event));
    const outcome = await handle.done;
    assert.equal(outcome.status, "succeeded");
    assert.equal(outcome.final_text, "ok\n");
    assert.equal(outcome.session_id, "9e32a423-015e-4018-b8fd-d3c0e426d6ef");
  }
  assert.ok(events.some((event) => event.type === "message_delta" && event.text === "ok"));
  assert.equal(lines(read("spawns")).length, 2);
  assert.equal(JSON.parse(lines(read("argv.ndjson"))[0]!).at(-1), "--noise");
  assert.deepEqual(JSON.parse(lines(read("stdin.ndjson"))[0]!), { prompt: "say ok" });
  const names: string[] = JSON.parse(read("env.json"));
  assert.ok(names.includes("SENTINEL_NAME"));
  assert.ok(!names.includes("HOME"));
  assert.doesNotMatch(read("env.json"), /sentinel-value/);
});

test("follow_up reaches stdin; an unsupported steer is rejected; exit code fails the run", async (t) => {
  const { dir, spec, read } = setup(t);
  const adapter = fakeAdapter({
    capabilities: { steer: false },
    args: ["--replay", fixture("agy/ask"), "--capture", dir, "--sleep", "300", "--exit", "1"],
  });
  const handle = await adapter.start(spec, () => {});
  await assert.rejects(handle.send("now", "steer"), UnsupportedError);
  await handle.send("next", "follow_up");
  const outcome = await handle.done;
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.exit_code, 1);
  assert.deepEqual(JSON.parse(lines(read("stdin.ndjson"))[1]!), { how: "follow_up", message: "next" });
});

test("a child that ignores SIGTERM is killed by process group", { timeout: 10_000 }, async (t) => {
  const { dir, spec } = setup(t);
  const adapter = fakeAdapter({
    args: ["--capture", dir, "--sleep", "60000", "--ignore-term"],
    killAfterMs: 200,
  });
  const handle = await adapter.start(spec, () => {});
  t.after(() => handle.cancel());
  while (!existsSync(join(dir, "env.json"))) await sleep(20);
  await handle.cancel();
  const outcome = await handle.done;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.signal, "SIGKILL");
  assert.throws(() => process.kill(-handle.pid!, 0), { code: "ESRCH" });
});

test("a start that cannot spawn rejects", async (t) => {
  const { dir, spec } = setup(t);
  await assert.rejects(fakeAdapter().start({ ...spec, cwd: join(dir, "absent") }, () => {}), { code: "ENOENT" });
});
