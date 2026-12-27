// `agent-mcp runs cancel <id>` (cli:7): a request file in the store that only the server owning the run acts on.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { requestCancel, takeCancel } from "../src/cancel.ts";
import { configSchema } from "../src/config.ts";
import type { Fields } from "../src/notify.ts";
import { processIdentity, type ProcessOwner } from "../src/owner.ts";
import { RunManager, type RunRequest } from "../src/runs.ts";
import { fakeAdapter } from "./fake-adapter.ts";

const linux = process.platform === "linux";
const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const commandsUrl = new URL("../src/commands.ts", import.meta.url).href;
const replay = fileURLToPath(new URL("fixtures/agy/ask.ndjson", import.meta.url));
const deadline = () => ({ deadlineAt: Date.now() + 20_000 });
const ID = "d8536527-9ff3-4b65-88ea-d3f398f8ab3b";

async function store(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "xdg", "agent-mcp");
  await mkdir(join(stateDir, "runs"), { recursive: true });
  const env = {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, XDG_STATE_HOME: join(root, "xdg"), XDG_CONFIG_HOME: join(root, "config"),
  };
  const ask = async (args: string[], extra: Record<string, string> = {}) => {
    try {
      return { code: 0, ...await exec(process.execPath, args, { env: { ...env, ...extra }, cwd: root }) };
    } catch (error) {
      const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
      return { code, stdout, stderr };
    }
  };
  /** The real command line. */
  const cancel = (id: string, extra?: Record<string, string>) => ask([cli, "runs", "cancel", id], extra);
  /** The same command with short waits. */
  const quick = (id: string, waits: { tickMs?: number; pickupMs?: number; stopMs?: number }) => ask(["--input-type=module", "-e",
    `import { cancelCommand } from ${JSON.stringify(commandsUrl)};
     process.exitCode = await cancelCommand([${JSON.stringify(id)}], ${JSON.stringify(waits)});`]);
  const request = (id: string) => join(stateDir, "runs", id, "cancel");
  const plant = async (state: string, owner: ProcessOwner, id = ID) => {
    await mkdir(join(stateDir, "runs", id), { recursive: true });
    await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({
      run_id: id, request: { backend: "agy", kind: "ask" }, state, created_at: Date.now(), owner,
    }));
  };
  return { root, stateDir, cancel, quick, request, plant };
}

/** This process is alive and has no manager for the planted run: an older server, or one that hangs. */
const foreign = (): ProcessOwner => ({ pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? null });

/** The ids of the finish notices. A notice follows the final record, which is all the command waits for. */
async function noticed(finished: Fields[]) {
  for (const stop = Date.now() + 10_000; !finished.length && Date.now() < stop;) await sleep(10);
  return finished.map(({ run_id }) => run_id);
}

/** A server with an agy that never ends on its own, in a linked worktree with a lock. */
async function server(t: TestContext, made: Awaited<ReturnType<typeof store>>, { agy = ["--sleep", "60000"], cap = 4 } = {}) {
  const finished: Fields[] = [];
  const adapters = new Map([
    ["agy", fakeAdapter({ args: agy })],
    ["codex", fakeAdapter({ args: ["--sleep", "60000"] })],
  ]);
  const start = adapters.get("agy")!.start;
  adapters.get("agy")!.start = async (spec, sink) => {
    if (spec.kind === "implement") await writeFile(join(spec.cwd, "changed.txt"), "work\n");
    return start(spec, sink);
  };
  const role = { agy: { model: "fake-model" }, codex: { model: "fake-model" } };
  const config = configSchema.parse({
    backends: { agy: { enabled: true }, codex: { enabled: true } },
    roles: { explorer: role, worker: role, reviewer: role }, policy: { max_concurrent_runs: cap },
  });
  const manager = new RunManager({
    config, adapters, stateDir: made.stateDir, killAfterMs: 250, onFinished: (fields) => finished.push(fields),
  });
  t.after(() => manager.shutdown(deadline()));
  const cwd = join(made.root, "main");
  const linked = join(made.root, "linked");
  const git = async (dir: string, ...args: string[]) => (await exec("git", [
    "-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null", ...args,
  ])).stdout.trim();
  await mkdir(cwd);
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
  const run = async (input: Partial<RunRequest>, state: string) => {
    const started = await manager.start({ backend: "agy", kind: "ask", prompt: "x", cwd, wait_s: 0, ...input }, deadline());
    assert.ok("run_id" in started && started.run_id, JSON.stringify(started));
    const id = started.run_id;
    await reaches(manager, id, state);
    return id;
  };
  return { manager, finished, linked, lock, run };
}

async function reaches(manager: RunManager, id: string, state: string) {
  for (const stop = Date.now() + 15_000; Date.now() < stop; await sleep(20)) {
    if ((await manager.get(id))?.state === state) return;
  }
  assert.fail(`${id} never became ${state}`);
}

test("a request in the store stops another server's running run once", { skip: !linux, timeout: 60_000 }, async (t) => {
  const made = await store(t);
  const { manager, finished, linked, lock, run } = await server(t, made);
  const id = await run({ kind: "implement", cwd: linked }, "running");
  assert.ok(existsSync(lock));
  const other = new RunManager({ config: configSchema.parse({}), adapters: new Map(), stateDir: made.stateDir });
  assert.equal((await other.cancel(id, deadline()))?.reason, "run_not_owned", "the MCP tool's answer does not change");

  assert.deepEqual(await made.cancel(id), { code: 0, stdout: `${JSON.stringify({ run_id: id, state: "cancelled" })}\n`, stderr: "" });
  assert.equal((await manager.get(id))?.verdict?.reason, "cancelled");
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(made.request(id)), false);
  assert.deepEqual(await noticed(finished), [id]);
});

test("a queued run and a run under review are stopped the same way", { skip: !linux, timeout: 60_000 }, async (t) => {
  const first = await store(t);
  const busy = await server(t, first, { cap: 1 });
  const running = await busy.run({}, "running");
  const queued = await busy.run({}, "queued");
  assert.deepEqual(JSON.parse((await first.cancel(queued)).stdout), { run_id: queued, state: "cancelled" });
  assert.equal((await busy.manager.get(running))?.state, "running");
  assert.deepEqual(await noticed(busy.finished), [queued]);

  const second = await store(t);
  const reviewed = await server(t, second, { agy: ["--replay", replay] });
  const id = await reviewed.run({ kind: "implement", cwd: reviewed.linked, review_by: "codex" }, "reviewing");
  // The implementer's own result stands: the real state is printed, not an assumed `cancelled`.
  assert.deepEqual(await second.cancel(id), { code: 0, stdout: `${JSON.stringify({ run_id: id, state: "succeeded" })}\n`, stderr: "" });
  assert.equal((await reviewed.manager.result(id, deadline()))?.review?.state, "cancelled");
  assert.equal(existsSync(reviewed.lock), false);
  assert.deepEqual(await noticed(reviewed.finished), [id]);
});

test("an owner that never looks: the request is taken back", { skip: !linux, timeout: 30_000 }, async (t) => {
  const made = await store(t);
  await made.plant("running", foreign());
  const { code, stdout } = await made.quick(ID, { tickMs: 20, pickupMs: 200 });
  assert.deepEqual([code, JSON.parse(stdout)], [1, { run_id: ID, state: "running", reason: "not_picked_up" }]);
  assert.equal(existsSync(made.request(ID)), false);
});

test("an owner that takes the request but does not finish: still_stopping", { skip: !linux, timeout: 30_000 }, async (t) => {
  const made = await store(t);
  await made.plant("running", foreign());
  const asked = made.quick(ID, { tickMs: 20, pickupMs: 5_000, stopMs: 6_000 });
  while (!await takeCancel(made.stateDir, ID)) await sleep(10);
  await made.plant("cancelling", foreign());
  const { code, stdout } = await asked;
  assert.deepEqual([code, JSON.parse(stdout)], [1, { run_id: ID, state: "cancelling", reason: "still_stopping" }]);
});

test("a finished run, a dead owner and an unknown id need no request", { skip: !linux, timeout: 60_000 }, async (t) => {
  const made = await store(t);
  await made.plant("failed", foreign());
  assert.deepEqual(await made.cancel(ID), { code: 0, stdout: `${JSON.stringify({ run_id: ID, state: "failed" })}\n`, stderr: "" });
  assert.equal(existsSync(made.request(ID)), false);

  await made.plant("running", { pid: 2 ** 22 - 3, start_time: "1" });
  assert.deepEqual(await made.cancel(ID), { code: 0, stdout: `${JSON.stringify({ run_id: ID, state: "failed" })}\n`, stderr: "" });
  assert.equal(JSON.parse(await readFile(join(made.stateDir, "runs", ID, "meta.json"), "utf8")).reason, "server_exited");
  assert.equal(existsSync(made.request(ID)), false);

  // A record outside the store, where ../x would lead.
  await mkdir(join(made.stateDir, "x"));
  await writeFile(join(made.stateDir, "x", "meta.json"), JSON.stringify({ run_id: "../x", state: "running", owner: foreign() }));
  for (const id of ["../x", "unknown"]) {
    assert.deepEqual(await made.cancel(id), { code: 1, stdout: "", stderr: "agent-mcp runs cancel: no such run\n" }, id);
  }
  assert.equal(existsSync(join(made.stateDir, "x", "cancel")), false);
});

test("a dead owner's run that reconcile has to keep: not_recovered", { skip: !linux, timeout: 30_000 }, async (t) => {
  const made = await store(t);
  // An unreadable record may be this parent's review, so the parent stays as it is (#224).
  await made.plant("reviewing", { pid: 2 ** 22 - 3, start_time: "1" });
  await mkdir(join(made.stateDir, "runs", "bad"));
  await writeFile(join(made.stateDir, "runs", "bad", "meta.json"), "{");
  const { code, stdout } = await made.cancel(ID);
  assert.deepEqual([code, JSON.parse(stdout)], [1, { run_id: ID, state: "reviewing", reason: "not_recovered" }]);
  assert.equal(existsSync(made.request(ID)), false);
});

test("a delegated agent may not ask", { skip: !linux, timeout: 30_000 }, async (t) => {
  const made = await store(t);
  await made.plant("running", foreign());
  for (const depth of ["1", "x"]) {
    assert.deepEqual(await made.cancel(ID, { AGENT_MCP_DEPTH: depth }),
      { code: 1, stdout: "", stderr: "agent-mcp runs cancel: delegated\n" }, depth);
  }
  assert.equal(existsSync(made.request(ID)), false);
  await made.plant("failed", foreign());
  for (const depth of ["", "0"]) assert.equal((await made.cancel(ID, { AGENT_MCP_DEPTH: depth })).code, 0, depth);
});

test("the request is a private regular file; a folder or a link in its place does nothing", { skip: !linux, timeout: 60_000 }, async (t) => {
  const made = await store(t);
  const { manager, run } = await server(t, made);
  await made.plant("running", foreign());
  assert.equal(await requestCancel(made.stateDir, ID), true);
  assert.equal((await stat(made.request(ID))).mode & 0o777, 0o600);
  assert.equal(await requestCancel(made.stateDir, ID), true, "an earlier request stands");
  assert.equal(await takeCancel(made.stateDir, ID), true);
  assert.equal(await takeCancel(made.stateDir, ID), false);
  assert.equal(await requestCancel(made.stateDir, "missing"), false);

  const [folder, linked] = [await run({}, "running"), await run({}, "running")];
  const target = join(made.root, "target");
  await writeFile(target, "keep");
  await mkdir(made.request(folder));
  await symlink(target, made.request(linked));
  for (const id of [folder, linked]) {
    const { code, stdout } = await made.cancel(id);
    assert.deepEqual([code, JSON.parse(stdout)], [1, { run_id: id, state: "running", reason: "request_failed" }]);
  }
  await sleep(1_500);
  for (const id of [folder, linked]) assert.equal((await manager.get(id))?.state, "running");
  assert.ok((await lstat(made.request(folder))).isDirectory());
  assert.ok((await lstat(made.request(linked))).isSymbolicLink());
  assert.equal(await readFile(target, "utf8"), "keep");
});

test("a server looks only at its own runs, and only while it has some", { skip: !linux, timeout: 60_000 }, async (t) => {
  const started = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  const made = await store(t);
  const { manager, run } = await server(t, made);
  const watches = () => started.mock.calls.filter(({ arguments: [, ms] }) => ms === 1_000).map(({ result }) => result as NodeJS.Timeout);
  assert.equal(watches().length, 0);
  await made.plant("running", foreign());
  assert.equal(await requestCancel(made.stateDir, ID), true);

  const ids = [await run({}, "running"), await run({}, "running")];
  assert.equal(watches().length, 1);
  assert.equal(watches()[0]!.hasRef(), false);
  for (const id of ids) assert.equal(await requestCancel(made.stateDir, id), true);
  for (const id of ids) await reaches(manager, id, "cancelled");
  assert.ok(existsSync(made.request(ID)), "another server's request stays");

  await sleep(1_500);
  assert.ok(cleared.mock.calls.some(({ arguments: [timer] }) => timer === watches()[0]));
  const last = await run({}, "running");
  assert.equal(watches().length, 2, "a later run is watched again");
  assert.equal(await requestCancel(made.stateDir, last), true);
  await reaches(manager, last, "cancelled");
});
