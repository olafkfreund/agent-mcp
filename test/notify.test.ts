import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { argv, env, fields, runOnFinish } from "../src/notify.ts";

const id = "1a1c54cc-953b-46a0-b6a2-7a818d7eff19";
const backends = new Set(["claude", "codex", "agy"]);
const linux = process.platform === "linux";

async function dir(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-notify-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function until(check: () => boolean | Promise<boolean>, ms = 30_000) {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await check()) return;
    await sleep(25);
  }
  assert.fail("condition did not arrive");
}

/** A file can exist before its content is written; an empty PID file would read as PID 0. */
const written = (path: string) => existsSync(path) && readFileSync(path, "utf8").trim() !== "";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("fields keep only closed-set values", () => {
  assert.deepEqual(fields({ run_id: id, state: "succeeded", request: { backend: "codex", kind: "review" } }, backends),
    { run_id: id, backend: "codex", kind: "review", state: "succeeded" });
  assert.deepEqual(fields({ run_id: "not-a-uuid", state: "weird", request: { backend: "private", kind: "obey" } }, backends),
    { run_id: "?", backend: "?", kind: "?", state: "?" });
  assert.equal(fields({ run_id: id, state: "failed", request: { backend: "Codex" } }, backends).backend, "?");
});

test("argv fills the four placeholders and nothing else; env is the allowlist plus the fields", () => {
  const f = { run_id: id, backend: "claude", kind: "implement", state: "failed" };
  assert.deepEqual(argv(["notify-send", "agent-mcp", "{backend} {kind} {state}", "$HOME {run_id} {other}"], f),
    ["notify-send", "agent-mcp", "claude implement failed", `$HOME ${id} {other}`]);
  const made = env(f, { PATH: "/bin", HOME: "/h", DISPLAY: ":0", ANTHROPIC_API_KEY: "SECRET", OTHER: "x" });
  assert.equal(env(f, { PATH: "/bin::rel:./x:/usr/bin" }).PATH, "/bin:/usr/bin", "no empty or relative PATH entry");
  assert.deepEqual(made, {
    PATH: "/bin", HOME: "/h", DISPLAY: ":0",
    AGENT_MCP_RUN_ID: id, AGENT_MCP_BACKEND: "claude", AGENT_MCP_KIND: "implement", AGENT_MCP_STATE: "failed",
  });
});

test("the command gets the substituted argv and exactly the allowed environment", { skip: !linux }, async (t) => {
  const root = await dir(t);
  const out = join(root, "seen.json");
  const recorder = join(root, "recorder");
  await writeFile(recorder, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n`, { mode: 0o700 });
  process.env.ANTHROPIC_API_KEY_TEST_SENTINEL = "SECRET";
  t.after(() => { delete process.env.ANTHROPIC_API_KEY_TEST_SENTINEL; });
  runOnFinish([recorder, "{state}", "{run_id}"], { run_id: id, backend: "codex", kind: "ask", state: "succeeded" }, 5, () => {});
  await until(() => written(out));
  await sleep(50);
  const seen = JSON.parse(await readFile(out, "utf8"));
  assert.deepEqual(seen.argv, ["succeeded", id]);
  const keys = Object.keys(seen.env).sort();
  for (const key of keys) {
    assert.ok(["PATH", "HOME", "USER", "LANG", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR",
      "AGENT_MCP_RUN_ID", "AGENT_MCP_BACKEND", "AGENT_MCP_KIND", "AGENT_MCP_STATE"].includes(key), key);
  }
  assert.equal(seen.env.AGENT_MCP_STATE, "succeeded");
  assert.ok(!JSON.stringify(seen).includes("SECRET"));
});

test("the deadline kills the whole group, even a TERM-ignoring grandchild whose leader already exited", { skip: !linux }, async (t) => {
  const root = await dir(t);
  const pidFile = join(root, "grandchild.pid");
  const leader = join(root, "leader");
  await writeFile(leader, `#!/bin/sh\n${process.execPath} -e 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)' &\nexit 0\n`, { mode: 0o700 });
  const lines: string[] = [];
  runOnFinish([leader], { run_id: id, backend: "codex", kind: "ask", state: "succeeded" }, 1, (line) => lines.push(line));
  await until(() => written(pidFile));
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(alive(pid), "still running after its leader exited");
  await until(() => !alive(pid), 6000);
  await until(() => lines.length === 1);
  assert.deepEqual(lines, ["agent-mcp: on_finish failed"], "a timeout is a failure");
});

test("a missing executable and a non-zero exit each log one fixed line and nothing else", { skip: !linux }, async (t) => {
  const root = await dir(t);
  const f = { run_id: id, backend: "codex", kind: "ask", state: "failed" };
  const missing: string[] = [];
  runOnFinish([join(root, "no-such-SENTINEL")], f, 5, (line) => missing.push(line));
  const failing = join(root, "failing");
  await writeFile(failing, "#!/bin/sh\necho CHILD-OUTPUT-SENTINEL\nexit 7\n", { mode: 0o700 });
  const nonzero: string[] = [];
  runOnFinish([failing, "ARG-SENTINEL"], f, 5, (line) => nonzero.push(line));
  await until(() => missing.length > 0 && nonzero.length > 0);
  await sleep(200);
  assert.deepEqual(missing, ["agent-mcp: on_finish failed"]);
  assert.deepEqual(nonzero, ["agent-mcp: on_finish failed"]);
});
