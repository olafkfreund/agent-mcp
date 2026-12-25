// Two real servers on one state folder: what the second one does about the runs of a first one that was killed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processIdentity } from "../src/policy.ts";
import type { FakeOptions } from "./fake-adapter.ts";

type Output = Record<string, any>;
const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const live = (pid: number) => {
  const identity = processIdentity(pid);
  return !!identity && identity.state !== "Z";
};

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  const stop = Date.now() + 15_000;
  do {
    const value = await read();
    if (done(value)) return value;
    await sleep(25);
  } while (Date.now() < stop);
  assert.fail("condition did not arrive");
}

/** A first server with one implement run in a linked worktree whose child is alive, and a way to start the second. */
async function firstRun(t: TestContext, extra: Partial<FakeOptions>) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-crash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const cwd = join(root, "linked");
  const capture = join(root, "capture");
  const configDir = join(root, "config", "agent-mcp");
  for (const dir of [repo, capture, configDir]) await mkdir(dir, { recursive: true });
  await writeFile(join(configDir, "config.json"), JSON.stringify({ roles: { worker: { claude: { model: "m" } } } }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const git = (...args: string[]) => execFileSync("git", [
    "-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args,
  ], { env, stdio: "pipe" });
  git("init", "-b", "base");
  git("commit", "--allow-empty", "-m", "base");
  git("worktree", "add", "-b", "worker", cwd);

  async function server(fake: FakeOptions) {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [file("fake-server.ts"), JSON.stringify({ fakes: [fake], deadlineMs: 15_000 })], env, stderr: "ignore",
    });
    const client = new Client({ name: "test", version: "0" });
    t.after(() => client.close());
    await client.connect(transport);
    const start = async (): Promise<Output> => (await client.callTool({
      name: "run_start", arguments: { backend: "claude", kind: "implement", prompt: "work", cwd, wait_s: 0 },
    })).structuredContent as Output;
    return { start, pid: transport.pid! };
  }

  const first = await server({ id: "claude", args: ["--sleep", "60000", "--capture", capture], ...extra });
  const { run_id } = await first.start();
  assert.ok(run_id);
  const child = Number(await until(() => readFile(join(capture, "spawns"), "utf8").catch(() => ""), Boolean));
  t.after(() => { try { process.kill(-child, "SIGKILL"); } catch { /* gone */ } });
  const state = join(root, "state", "agent-mcp");
  const metaPath = join(state, "runs", run_id, "meta.json");
  const meta = async (): Promise<Output> => JSON.parse(await readFile(metaPath, "utf8"));
  const { worktree_lock } = await meta();
  assert.ok(worktree_lock);
  return {
    first, run_id, child, meta, metaPath, lock: worktree_lock as string, marker: join(state, "active", run_id),
    second: () => server({ id: "claude", args: ["--replay", file("fixtures/agy/ask.ndjson")] }),
  };
}

const linux = process.platform === "linux";
for (const [name, holdAfterSpawn] of [["while its run is running", false], ["before it recorded the run's group", true]] as const) {
  test(`the next server stops the agent of a server killed ${name}`, { skip: !linux, timeout: 60_000 }, async (t) => {
    const { first, run_id, child, meta, lock, marker, second } = await firstRun(t, { holdAfterSpawn });
    const before = await until(meta, ({ state, pgid }) => state === "running" && (holdAfterSpawn || pgid !== undefined));
    assert.equal(before.pgid, holdAfterSpawn ? undefined : child);
    process.kill(first.pid, "SIGKILL");
    await until(() => live(first.pid), (alive) => !alive);
    assert.ok(live(child), "the agent outlives its server");
    assert.deepEqual([existsSync(lock), existsSync(marker)], [true, true]);

    const next = await second();
    const ended = await until(meta, ({ state }) => state !== "running");
    assert.deepEqual([ended.state, ended.reason], ["failed", "server_exited"]);
    assert.equal(live(child), false, "the agent was still at work when its record ended");
    await until(() => existsSync(lock) || existsSync(marker), (left) => !left);
    const started = await next.start();
    assert.ok(started.run_id && started.run_id !== run_id, JSON.stringify(started));
  });
}

test("a second server beside a live one leaves its run alone", { skip: !linux, timeout: 60_000 }, async (t) => {
  // The handle is held: without a recorded group, only the owner says that this run is not to be touched.
  const { child, meta, metaPath, lock, marker, second } = await firstRun(t, { holdAfterSpawn: true });
  await until(meta, ({ state }) => state === "running");
  const read = () => Promise.all([metaPath, lock, marker].map((path) => readFile(path, "utf8")));
  const before = await read();
  // Its admission waits for a recovery pass of its own.
  assert.equal((await (await second()).start()).reason, "worktree_locked");
  assert.deepEqual(await read(), before);
  assert.ok(live(child));
});
