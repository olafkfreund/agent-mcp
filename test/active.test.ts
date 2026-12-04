import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { activeLine, activeRuns, activeStateDir } from "../src/active.ts";
import { configSchema } from "../src/config.ts";
import { processIdentity } from "../src/policy.ts";
import { RunManager, resultWire } from "../src/runs.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const live = { pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? "0" };
const dead = { pid: 2 ** 22 - 3, start_time: "1" };
const linux = process.platform === "linux";

async function store(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-active-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state", "agent-mcp");
  const plant = async (id: string, meta: Record<string, unknown> | undefined, indexed = true) => {
    if (meta) {
      await mkdir(join(stateDir, "runs", id), { recursive: true });
      await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({
        run_id: id, owner: live, request: { backend: "codex", kind: "ask", cwd: "/x", role: "explorer", timeout_s: 60 },
        model: "m", ...meta,
      }));
    }
    if (indexed) {
      await mkdir(join(stateDir, "active"), { recursive: true });
      await writeFile(join(stateDir, "active", id), "");
    }
  };
  const run = (args: string[], env: Record<string, string> = {}) => exec(process.execPath, [cli, ...args], {
    env: { PATH: process.env.PATH, HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), ...env },
  });
  return { root, stateDir, plant, run };
}

test("the status line counts live active runs in a fixed order and skips stale entries", { skip: !linux }, async (t) => {
  const { stateDir, plant, run } = await store(t);
  await plant("a", { state: "running", created_at: 1 });
  await plant("b", { state: "running", created_at: 3 });
  await plant("c", { state: "reviewing", created_at: 2 });
  await plant("d", { state: "queued", created_at: 4 });
  await plant("done", { state: "succeeded", created_at: 5 });
  await plant("orphan", { state: "running", created_at: 6, owner: dead });
  await plant("gone", undefined);
  await plant("bad.name", { state: "running", created_at: 7 });
  await plant("unlisted", { state: "running", created_at: 8 }, false);
  assert.deepEqual((await activeRuns(stateDir)).map((meta) => meta.run_id), ["d", "b", "c", "a"]);
  assert.equal((await run(["runs", "--active", "--short"])).stdout, "agent-mcp: 1 queued, 2 running, 1 reviewing\n");
  assert.equal(activeLine([]), "");
  const orphan = join(stateDir, "runs", "orphan", "meta.json");
  const before = await readFile(orphan, "utf8");
  await run(["runs", "--active"]);
  assert.equal(await readFile(orphan, "utf8"), before, "no reconcile");
});

test("the status line prints nothing without a store, creates nothing and ignores the config", async (t) => {
  const { root, stateDir, run } = await store(t);
  await mkdir(join(root, "config", "agent-mcp"), { recursive: true });
  await writeFile(join(root, "config", "agent-mcp", "config.json"), "{ not json");
  const { stdout } = await run(["runs", "--active", "--short"], { XDG_CONFIG_HOME: join(root, "config") });
  assert.equal(stdout, "");
  assert.equal(existsSync(stateDir), false);
  await assert.rejects(run(["runs", "--active", "--state", "running"]), (error: { code: number }) => error.code === 2);
});

test("a relative XDG_STATE_HOME falls back to HOME, as the config module does", () => {
  assert.equal(activeStateDir({ HOME: "/h", XDG_STATE_HOME: "relative" }), "/h/.local/state/agent-mcp");
  assert.equal(activeStateDir({ HOME: "/h", XDG_STATE_HOME: "/s" }), "/s/agent-mcp");
});

test("runs result prints the run_result tool's object, and says why when there is none", async (t) => {
  const { root, stateDir, plant, run } = await store(t);
  const verdict = (status: string, reason?: string) => ({ status, ...(reason && { reason }), workspace_unverified: false });
  await plant("ok", { state: "succeeded", created_at: 1, finished_at: 2, verdict: verdict("succeeded"),
    result: { changed_files: [{ status: "M", path: "a.ts" }] } }, false);
  await writeFile(join(stateDir, "runs", "ok", "final.md"), "LONG-ANSWER-TEXT");
  await plant("bad", { state: "failed", reason: "exit_nonzero", created_at: 1, finished_at: 2, verdict: verdict("failed", "exit_nonzero"),
    result: { changed_files: [] } }, false);
  await plant("refused", { state: "failed", reason: "backend_unverified", refused: true, created_at: 1, finished_at: 1 }, false);
  await plant("busy", { state: "running", created_at: 1 }, false);
  const config = { policy: { max_result_chars: 4 } };
  await mkdir(join(root, "config", "agent-mcp"), { recursive: true });
  await writeFile(join(root, "config", "agent-mcp", "config.json"), JSON.stringify(config));
  const env = { XDG_CONFIG_HOME: join(root, "config") };
  const manager = new RunManager({ config: configSchema.parse(config), adapters: new Map(), stateDir, reconcileOnStart: false });
  const at = () => ({ deadlineAt: Date.now() + 4000 });
  for (const id of ["ok", "bad", "refused"]) {
    const expected = resultWire((await manager.get(id, at()))!, id, (await manager.result(id, at()))!);
    assert.deepEqual(JSON.parse((await run(["runs", "result", id], env)).stdout), JSON.parse(JSON.stringify(expected)), id);
  }
  const ok = JSON.parse((await run(["runs", "result", "ok"], env)).stdout);
  assert.deepEqual([ok.final_text, ok.truncated, ok.final], ["LONG", true, "agent-mcp://runs/ok/final"]);
  assert.deepEqual(JSON.parse((await run(["runs", "result", "busy"], env)).stdout), { run_id: "busy", state: "running", reason: "not_finished" });
  await assert.rejects(run(["runs", "result", "absent"], env), (error: { code: number; stderr: string }) =>
    error.code === 1 && error.stderr === "agent-mcp runs: no such run\n");
});

test("the JSON lines equal runs list for the same record", { skip: !linux }, async (t) => {
  const { stateDir, plant, run } = await store(t);
  await plant("parent", {
    state: "reviewing", created_at: 2, started_at: 3, tier: "standard", review: { run_id: "child", state: "queued" },
    request: { backend: "claude", kind: "implement", cwd: "/x", role: "worker", timeout_s: 60, review_by: "codex" },
  });
  const manager = new RunManager({ config: configSchema.parse({}), adapters: new Map(), stateDir, reconcileOnStart: false });
  const listed = await manager.list({ deadlineAt: Date.now() + 4000 });
  const line = JSON.parse((await run(["runs", "--active"])).stdout);
  assert.deepEqual(line, JSON.parse(JSON.stringify(listed[0])));
  assert.equal(line.review_run, "child");
});
