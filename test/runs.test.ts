import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { UnsupportedError, type Adapter, type BackendOutcome, type EventSink, type RunEvent, type RunSpec } from "../src/backends/types.ts";
import { configSchema, loadConfig } from "../src/config.ts";
import { capFor, resolveModel } from "../src/policy.ts";
import { processIdentity, selfOwner } from "../src/owner.ts";
import { readAll } from "../src/route-memory.ts";
import { aggregate } from "../src/report.ts";
import { diffSize } from "../src/diff.ts";
import { progress } from "../src/report.ts";
import { FINDINGS_SCHEMA, RunManager, captureDiff, failureHint, resultWire, type Meta, type RunRequest, type RunState } from "../src/runs.ts";
import { atomicMeta, readJson } from "../src/run-store.ts";
import { CLEANUP_TOKEN_MS, saveCleanupToken, useCleanupToken } from "../src/cleanup.ts";
import { publishOwner } from "../src/prune-claims.ts";
import { roleContract } from "../src/roles.ts";
import { launch } from "../src/backends/transport.ts";
import { claudeDenial } from "../src/backends/claude.ts";
import { readDebugLog } from "../src/debuglog.ts";
import { fakeAdapter, fakeBackend, HELD_STDOUT } from "./fake-adapter.ts";
import { FINAL_STATES } from "../src/states.ts";
import { PolicyError } from "../src/policy.ts";
import { fakeGit, HANG, LATE, lowLimits } from "./fake-git.ts";
import { ACP_PROBE_KEY, recordProbe } from "../src/probes.ts";

const replay = fileURLToPath(new URL("fixtures/agy/ask.ndjson", import.meta.url));
const config = configSchema.parse({
  backends: { agy: { enabled: true } },
  roles: {
    explorer: { agy: { model: "fake-model" } },
    worker: { agy: { model: "fake-model" } },
  },
});
const exec = promisify(execFile);
const deadline = (ms = 20_000) => ({ deadlineAt: Date.now() + ms });
const linux = process.platform === "linux";
/** A file can exist before its content is written; an empty PID file would read as PID 0. */
const written = (path: string) => existsSync(path) && readFileSync(path, "utf8").trim() !== "";
const live = (pid: number) => {
  const identity = processIdentity(pid);
  return !!identity && identity.state !== "Z";
};

/** A stop that waits for a slow disk; for tests that expect a saved record, not one that the stop gives up in time. */
const PATIENT_STOP = { save: 4_000, takeover: 3_900 };

async function setup(t: TestContext, adapter: Adapter, options: Pick<
  ConstructorParameters<typeof RunManager>[0], "schemaLimitMs" | "appendEvents" | "acpProbe" | "repoNote" | "stopGroup" | "writeMeta"
  | "unsavedRetryMs" | "stopBudget" | "onFinished" | "killAfterMs"
> & { config?: typeof config } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-runs-"));
  const stateDir = join(root, "state");
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const adapters = new Map([["agy", adapter]]);
  const manager = new RunManager({ config, adapters, stateDir, serverId: "first", killAfterMs: 250, ...options });
  t.after(async () => {
    for (const run of await manager.list(deadline())) {
      // Some tests hold a run that never ends.
      await manager.cancel(run.run_id, deadline(4_000));
    }
    // A late write must not fail this hook: the hooks after it would be skipped, and a timer of theirs keeps the file alive.
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
  const request = { backend: "agy", kind: "ask", prompt: "run manager test", cwd, wait_s: 0 } satisfies RunRequest;
  return { root, stateDir, cwd, manager, adapters, request };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, ms = 30_000): Promise<T> {
  const stop = Date.now() + ms;
  do {
    const value = await read();
    if (done(value)) return value;
    await sleep(15);
  } while (Date.now() < stop);
  assert.fail("condition did not arrive");
}

/** A run that times out must do so on time; a caller that sees that through another state passes `ms`. */
async function statusIs(manager: RunManager, id: string, state: RunState, ms = state === "timed_out" ? 6_000 : 30_000) {
  const limit = deadline(ms);
  return until(() => manager.status(id, limit), (status) => status?.state === state, ms);
}

function idOf(started: Awaited<ReturnType<RunManager["start"]>>): string {
  assert.ok("run_id" in started && started.run_id, JSON.stringify(started));
  return started.run_id;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const { stdout } = await exec("git", [
    "-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { env });
  return stdout.trim();
}

test("only a resumed run receives the branch, HEAD and changed-file counts (#176)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = t.mock.method(adapter, "start");
  const { cwd, manager, request } = await setup(t, adapter);
  await git(cwd, "init", "-b", "main");
  await writeFile(join(cwd, "unstaged"), "original");
  await git(cwd, "add", "unstaged");
  await git(cwd, "commit", "-m", "initial");
  const head = await git(cwd, "rev-parse", "--short", "HEAD");
  await writeFile(join(cwd, "unstaged"), "modified");
  await writeFile(join(cwd, "staged"), "new");
  await git(cwd, "add", "staged");
  await mkdir(join(cwd, "new"));
  await writeFile(join(cwd, "new", "one"), "");
  await writeFile(join(cwd, "new", "two"), "");

  assert.equal((await manager.start({ ...request, wait_s: 3 }, deadline())).state, "succeeded");
  assert.equal(start.mock.calls[0]?.arguments[0].prompt, request.prompt);
  assert.equal((await manager.start({ ...request, resume_session: "session-1", wait_s: 3 }, deadline())).state, "succeeded");
  assert.equal(start.mock.calls[1]?.arguments[0].prompt,
    `[agent-mcp] Repository now (it may have changed since this session last ran): branch main, HEAD ${head}, 1 staged, 1 unstaged, 2 untracked.\n\n${request.prompt}`);
});

test("a resumed Codex review with a target still reports prompt_ignored (#176)", async (t) => {
  const adapter = fakeAdapter({ id: "codex", args: ["--replay", replay], capabilities: { native_review: true } });
  const { cwd, manager, request } = await setup(t, adapter);
  manager.useConfig(configSchema.parse({
    backends: { codex: { enabled: true } },
    roles: { reviewer: { codex: { model: "fake-model" } } },
  }), new Map([["codex", adapter]]));
  await git(cwd, "init", "-b", "main");
  await git(cwd, "commit", "--allow-empty", "-m", "initial");
  const started = await manager.start({
    ...request, backend: "codex", kind: "review", review_target: "uncommitted", resume_session: "session-1", wait_s: 3,
  }, deadline());
  assert.ok("result" in started && started.result, JSON.stringify(started));
  assert.equal(started.result.prompt_ignored, true);
});

test("a resumed dry run skips the repository probe and its capabilities spec has no note (#176)", async (t) => {
  const adapter = fakeAdapter();
  const capabilities = t.mock.method(adapter, "capabilities");
  const repoNote = t.mock.fn(async () => "repository note");
  const { manager, request } = await setup(t, adapter, { repoNote });
  const started = await manager.start({ ...request, prompt: undefined, resume_session: "session-1", dry_run: true }, deadline());
  assert.ok("admitted" in started && started.admitted, JSON.stringify(started));
  assert.equal(repoNote.mock.callCount(), 0);
  assert.deepEqual(capabilities.mock.calls.map(({ arguments: [spec] }) => spec?.prompt), [""]);
});

test("a resumed run outside git succeeds without a repository note (#176)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = t.mock.method(adapter, "start");
  const { manager, request } = await setup(t, adapter);
  assert.equal((await manager.start({ ...request, resume_session: "session-1", wait_s: 3 }, deadline())).state, "succeeded");
  assert.equal(start.mock.calls[0]?.arguments[0].prompt, request.prompt);
});

test("a stalled repository probe gives way to the adapter within its budget (#176)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const { start: begin } = adapter;
  let asked = 0;
  let handed = 0;
  const start = t.mock.method(adapter, "start", (...args: Parameters<Adapter["start"]>) => {
    handed = performance.now();
    return begin(...args);
  });
  const repoNote = t.mock.fn((_cwd: string) => {
    asked = performance.now();
    return new Promise<string | undefined>(() => {});
  });
  const { cwd, manager, request } = await setup(t, adapter, { repoNote });
  const keepAlive = setTimeout(() => {}, 30_000);
  t.after(() => clearTimeout(keepAlive));
  const limit = deadline(25_000);
  const started = await manager.start({ ...request, resume_session: "session-1", wait_s: 20 }, limit);
  assert.equal(started.state, "succeeded", JSON.stringify(started));
  // The probe may take 2 s; the rest is for a busy machine.
  assert.ok(handed - asked < 3_500, `the adapter started ${Math.round(handed - asked)} ms after the probe`);
  assert.equal(Date.now() < limit.deadlineAt, true);
  assert.deepEqual(repoNote.mock.calls.map((call) => call.arguments), [[cwd]]);
  assert.equal(start.mock.calls[0]?.arguments[0].prompt, request.prompt);
});

test("timeout kills the process group even when a grandchild ignores TERM", { skip: !linux }, async (t) => {
  const args = ["--sleep", "60000"];
  const { root, manager, request, stateDir } = await setup(t, fakeAdapter({ args }));
  const grandchild = join(root, "grandchild");
  args.push("--grandchild", grandchild);
  const id = idOf(await manager.start({ ...request, timeout_s: 1 }, deadline()));
  await until(() => written(grandchild), Boolean);
  const pid = Number(await readFile(grandchild, "utf8"));
  t.after(() => { if (live(pid)) process.kill(pid, "SIGKILL"); });
  assert.ok(live(pid));
  const metaPath = join(stateDir, "runs", id, "meta.json");
  const leader = await until(async () => JSON.parse(await readFile(metaPath, "utf8")).pgid as number, Boolean);
  await statusIs(manager, id, "timed_out");
  await until(() => [live(leader), live(pid)], (members) => members.every((member) => !member));
});

test("cancel completes and a slow cancellation returns before its deadline", async (t) => {
  const args = ["--sleep", "60000"];
  const { manager, request, stateDir, root } = await setup(t, fakeAdapter({ args }));
  args.push("--capture", root);
  const id = idOf(await manager.start(request, deadline()));
  await until(() => existsSync(join(root, "spawns")), Boolean);
  assert.equal((await manager.cancel(id, deadline(4_000)))?.state, "cancelled");

  const slow = new RunManager({
    config, stateDir, adapters: new Map([["agy", fakeAdapter({ args, cancelDelayMs: 350 })]]), killAfterMs: 600,
  });
  const slowId = idOf(await slow.start(request, deadline()));
  t.after(() => slow.cancel(slowId, deadline()).then(() => undefined));
  await until(async () => (await readFile(join(root, "spawns"), "utf8")).trim().split("\n").length, (count) => count === 2);
  const limit = deadline(60);
  const keepAlive = sleep(450);
  assert.equal((await slow.cancel(slowId, limit))?.state, "cancelling");
  assert.ok(Date.now() < limit.deadlineAt + 2_000);
  await statusIs(slow, slowId, "cancelled");
  await keepAlive;
});

test("cancel lets the graceful cancel run before signalling the group", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const start = adapter.start;
  let aliveAfterGrace: boolean | undefined;
  adapter.start = async (spec, sink) => {
    const handle = await start(spec, sink);
    const cancel = handle.cancel;
    handle.cancel = async () => {
      await sleep(100);
      aliveAfterGrace = live(handle.pid!);
      await cancel();
    };
    return handle;
  };
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "running");
  await manager.cancel(id, deadline());
  await statusIs(manager, id, "cancelled");
  assert.equal(aliveAfterGrace, true);
});

test("reload during prepare keeps the adapter and policy from entry", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const entered = deferred<void>();
  const release = deferred<string>();
  adapter.version = () => { entered.resolve(); return release.promise; };
  const models: string[] = [];
  const start = adapter.start;
  adapter.start = (spec, sink) => { models.push(spec.model); return start(spec, sink); };
  const { manager, request } = await setup(t, adapter);
  const pending = manager.start({ ...request, wait_s: 3 }, deadline());
  await entered.promise;
  try {
    manager.useConfig(configSchema.parse({ roles: { explorer: { agy: { model: "replacement" } } } }),
      new Map([["agy", fakeAdapter()]]));
  } finally {
    release.resolve("0.0.0");
    await pending;
  }
  assert.equal((await pending).state, "succeeded");
  assert.deepEqual(models, ["fake-model"]);
});

test("a hung version lookup ends with the deadline and leaves no worktree lock", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter();
  adapter.version = () => new Promise(() => {});
  const { root, cwd, manager, request } = await setup(t, adapter);
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  const keepAlive = sleep(900);
  const expires = deadline(500);
  assert.deepEqual(await manager.start({ ...request, cwd: linked, kind: "implement" }, expires),
    { state: "failed", reason: "deadline_exceeded" });
  assert.ok(Date.now() < expires.deadlineAt + 2_000);
  assert.equal(existsSync(lock), false);
  await keepAlive;
});

test("an unprobed version is refused; allow_unverified lets only review and ask through", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  let asked = 0;
  adapter.version = async () => { asked++; return "9.9.9"; };
  const { root, cwd, stateDir, manager, adapters, request } = await setup(t, adapter);
  async function refused(run: RunManager, input: RunRequest, state = "unverified") {
    const started = await run.start(input, deadline());
    const run_id = idOf(started);
    assert.deepEqual(started, {
      run_id, state: "failed", reason: "backend_unverified", refused: true,
      gate: { state, installed_version: "9.9.9", tested_version: "0.0.0" },
    });
  }
  async function executed(run: RunManager, input: RunRequest) {
    const started = await run.start({ ...input, wait_s: 3 }, deadline());
    assert.equal(started.state, "succeeded", JSON.stringify(started));
    assert.equal((await run.result(idOf(started), deadline()))?.final_text, "ok\n");
  }
  for (const kind of ["ask", "review", "implement"] as const) {
    await refused(manager, { ...request, kind });
  }
  // ask and review share the cached answer; implement asks the binary again.
  assert.equal(asked, 2);
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const roles = { explorer: { agy: { model: "m" } }, reviewer: { agy: { model: "m" } }, worker: { agy: { model: "m" } } };
  const lenient = new RunManager({
    config: configSchema.parse({ roles, backends: { agy: { enabled: true, allow_unverified: true } } }), adapters, stateDir,
  });
  for (const kind of ["ask", "review"] as const) {
    await executed(lenient, { ...request, kind });
  }
  await refused(lenient, { ...request, kind: "implement", cwd: linked });

  // A passed probe counts for that exact version only.
  await writeFile(join(stateDir, "probes.json"), JSON.stringify({ agy: { version: "9.9.8", ok: true, at: 0 } }));
  await refused(manager, request);
  await writeFile(join(stateDir, "probes.json"), JSON.stringify({ agy: { version: "9.9.9", ok: false, at: 0 } }));
  await refused(manager, request, "failed");
  await writeFile(join(stateDir, "probes.json"), JSON.stringify({ agy: { version: "9.9.9", ok: true, at: 0 } }));
  await executed(manager, request);
});

/** A backend whose binary is missing (#77): `binary()` throws until `restore()`; `starts` counts launches. */
function missingBinary() {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const control = { starts: 0, restore: () => { adapter.binary = () => process.execPath; } };
  adapter.binary = () => { throw new Error("backend binary not found"); };
  const start = adapter.start.bind(adapter);
  adapter.start = (spec, sink) => { control.starts++; return start(spec, sink); };
  return { adapter, control };
}

async function refusedMissing(run: RunManager, input: RunRequest) {
  const started = await run.start(input, deadline());
  assert.deepEqual(started, { run_id: idOf(started), state: "failed", reason: "binary_not_found", refused: true });
}

test("binary_not_found: allow_unverified does not admit a run with no binary", async (t) => {
  const { adapter, control } = missingBinary();
  const { stateDir, adapters, request } = await setup(t, adapter);
  const roles = { explorer: { agy: { model: "m" } }, reviewer: { agy: { model: "m" } }, worker: { agy: { model: "m" } } };
  const lenient = new RunManager({
    config: configSchema.parse({ roles, backends: { agy: { enabled: true, allow_unverified: true } } }), adapters, stateDir,
  });
  for (const kind of ["ask", "review"] as const) {
    await refusedMissing(lenient, { ...request, kind });
  }
  assert.equal(control.starts, 0);
  // Fixing the path admits a new request as usual.
  control.restore();
  const started = await lenient.start({ ...request, wait_s: 3 }, deadline());
  assert.equal(started.state, "succeeded", JSON.stringify(started));
});

test("binary_not_found: a missing binary is not reported as an unverified version", async (t) => {
  const { adapter, control } = missingBinary();
  const { manager, request } = await setup(t, adapter);
  await refusedMissing(manager, request);
  assert.equal(control.starts, 0);
});

test("a refused run retains only metadata and is excluded from usage reports", async (t) => {
  const adapter = fakeAdapter();
  adapter.version = async () => "1.0 evil";
  const { manager, request, stateDir } = await setup(t, adapter);
  const since = Date.now();
  const started = await manager.start(request, deadline());
  const run_id = idOf(started);
  const gate = { state: "unverified", tested_version: "0.0.0" };
  assert.deepEqual(started, { run_id, state: "failed", reason: "backend_unverified", refused: true, gate });
  const dir = join(stateDir, "runs", run_id);
  assert.deepEqual(await readdir(dir), ["meta.json"]);
  const contents = await readFile(join(dir, "meta.json"), "utf8");
  assert.ok(!contents.includes(request.prompt));
  const meta = JSON.parse(contents);
  // The cwd resolves first (#38), so the record names the resolved path, never the caller's raw one.
  assert.deepEqual(meta, {
    run_id, request: { backend: "agy", kind: "ask", cwd: await realpath(request.cwd), role: "explorer", timeout_s: config.policy.default_timeout_s },
    model: "", state: "failed", reason: "backend_unverified", refused: true, gate,
    created_at: meta.created_at, finished_at: meta.created_at,
    owner: selfOwner(), server_id: "first",
  });
  const listed = await manager.list(deadline());
  assert.equal(listed.length, 1);
  assert.deepEqual([listed[0].run_id, listed[0].refused, "gate" in listed[0]], [run_id, true, false]);
  assert.deepEqual((await manager.report({ since, until: Date.now() + 1 })).groups, []);
});

test("a version lookup that fails the gate after the deadline or shutdown leaves no refusal", async (t) => {
  for (const reason of ["deadline_exceeded", "server_exiting"]) {
    const adapter = fakeAdapter();
    const entered = deferred<void>();
    const release = deferred<string>();
    adapter.version = () => { entered.resolve(); return release.promise; };
    const { adapters, stateDir, request } = await setup(t, adapter);
    let now = Date.now();
    const manager = new RunManager({ config, adapters, stateDir, now: () => now });
    const at = now + 4000;
    const pending = manager.start(request, { deadlineAt: at });
    await entered.promise;
    if (reason === "deadline_exceeded") now = at;
    else await manager.shutdown({ deadlineAt: at });
    release.resolve("9.9.9");
    assert.deepEqual(await pending, { state: "failed", reason });
    assert.deepEqual(await readdir(join(stateDir, "runs")), []);
  }
});

test("a read past its deadline is not reported as an unknown run", async (t) => {
  const { manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const id = idOf(await manager.start({ ...request, wait_s: 2 }, deadline()));
  const late = { deadlineAt: Date.now() - 1 };
  for (const read of [manager.get(id, late), manager.events(id, 0, 1, late), manager.cancel(id, late)]) {
    await assert.rejects(read, { reason: "deadline_exceeded" });
  }
  assert.equal(await manager.get("missing", deadline()), undefined);
  assert.equal(await manager.cancel("missing", deadline()), undefined);
});

test("a run is bound to the binary that passed the gate, and the version cache follows the path (#59)", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  // A: the admitted binary, still present; B: a newer one on PATH, unverified.
  const [A, B] = ["/opt/agent/a", "/opt/agent/b"];
  let current = A;
  let flipOnLookup = false;
  adapter.binary = () => current;
  adapter.version = async (binary = current) => {
    const found = binary === A ? "0.0.0" : "9.9.9";
    if (flipOnLookup) { flipOnLookup = false; current = B; }
    return found;
  };
  const launched: (string | undefined)[] = [];
  const start = adapter.start;
  adapter.start = (spec, sink) => { launched.push(spec.binary); return start(spec, sink); };
  const { root, cwd, manager, request } = await setup(t, adapter);

  // The cached answer for A says nothing about B.
  assert.equal((await manager.start({ ...request, wait_s: 3 }, deadline())).state, "succeeded");
  current = B;
  const refused = await manager.start(request, deadline());
  assert.deepEqual([refused.reason, (refused as { gate?: { installed_version?: string } }).gate?.installed_version],
    ["backend_unverified", "9.9.9"]);

  // PATH switches after admission: the implement run still launches the admitted path.
  current = A;
  flipOnLookup = true;
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const response = await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 3 }, deadline());
  assert.equal(current, B);
  // It ran to its verdict (a run that changes nothing is empty_diff), not backend_unverified.
  assert.equal(response.reason, "empty_diff", JSON.stringify(response));
  assert.deepEqual(launched, [A, A]);
});

test("an implement run is refused when the version changes before its first start or a retry", { skip: !linux }, async (t) => {
  for (const [versions, spawns] of [[["0.0.0", "1.0.0"], 0], [["0.0.0", "0.0.0", "1.0.0"], 1]] as const) {
    const args: string[] = [];
    const adapter = fakeAdapter({ args });
    const answers: string[] = [...versions];
    adapter.version = async () => answers.length > 1 ? answers.shift() : answers[0];
    let started = 0;
    const start = adapter.start;
    adapter.start = async (spec, sink) => { started++; return start(spec, sink); };
    const { root, cwd, manager, request } = await setup(t, adapter);
    const fixture = join(root, "transient.ndjson");
    await writeFile(fixture, JSON.stringify(
      { event: "result", result: { status: "FAILED", error: "connecting to sandbox server" } }));
    args.push("--replay", fixture);
    const linked = join(root, "linked");
    await git(cwd, "init", "-b", "base");
    await git(cwd, "commit", "--allow-empty", "-m", "base");
    await git(cwd, "worktree", "add", "-b", "worker", linked);
    const response = await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 3 }, deadline());
    assert.deepEqual([response.state, response.reason], ["failed", "backend_unverified"]);
    assert.equal(started, spawns);
  }
});

test("a transport handshake gates instead of the CLI version, and allow_unverified does not cover a mismatch (#87)",
  { skip: !linux }, async (t) => {
    const loose = configSchema.parse({ ...config, backends: { agy: { enabled: true, allow_unverified: true } } });
    const gated = (handshakes: (string | undefined)[], args = ["--replay", replay]) => {
      const adapter = fakeAdapter({ args });
      // An untested CLI version with no probe: only the handshake can admit it.
      adapter.version = async () => "9.9.9";
      const answers = [...handshakes];
      Object.assign(adapter, {
        testedHandshake: "acp-1",
        handshake: async () => answers.length > 1 ? answers.shift() : answers[0],
      });
      let started = 0;
      const start = adapter.start;
      adapter.start = async (spec, sink) => { started++; return start(spec, sink); };
      return { adapter, started: () => started };
    };

    for (const mismatch of [undefined, "acp-2"]) {
      const { adapter, started } = gated([mismatch]);
      const { manager, request } = await setup(t, adapter, { config: loose });
      const refused = await manager.start(request, deadline());
      assert.deepEqual([refused.reason, (refused as { gate?: { state?: string } }).gate?.state], ["backend_unverified", "failed"]);
      assert.equal(started(), 0, "no prompt is sent");
    }

    const { adapter, started } = gated(["acp-1"]);
    const { manager, request } = await setup(t, adapter);
    assert.equal((await manager.start({ ...request, wait_s: 3 }, deadline())).state, "succeeded");
    assert.equal(started(), 1);

    // implement asks again before its first start and before a retry.
    for (const [handshakes, spawns] of [[["acp-1", undefined], 0], [["acp-1", "acp-1", undefined], 1]] as const) {
      const args: string[] = [];
      const { adapter, started } = gated([...handshakes], args);
      const { root, cwd, manager, request } = await setup(t, adapter);
      const fixture = join(root, "transient.ndjson");
      await writeFile(fixture, JSON.stringify(
        { event: "result", result: { status: "FAILED", error: "connecting to sandbox server" } }));
      args.push("--replay", fixture);
      const linked = join(root, "linked");
      await git(cwd, "init", "-b", "base");
      await git(cwd, "commit", "--allow-empty", "-m", "base");
      await git(cwd, "worktree", "add", "-b", "worker", linked);
      const response = await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 3 }, deadline());
      assert.deepEqual([response.state, response.reason], ["failed", "backend_unverified"]);
      assert.equal(started(), spawns);
    }
  });

test("an unsupported request fails as unsupported and keeps the raw error in the event log only", async (t) => {
  const adapter = fakeAdapter();
  adapter.start = async () => { throw new UnsupportedError("no schema for reviews"); };
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start(request, deadline()));
  const done = await statusIs(manager, id, "failed");
  assert.equal(done?.reason, "unsupported");
  assert.equal((await manager.result(id, deadline()))?.error, "unsupported");
  assert.match(JSON.stringify((await manager.events(id, 0, 10))?.events), /unsupported: no schema for reviews/);
});

test("an unsupported request with an output schema still fails as unsupported (#64)", async (t) => {
  const adapter = fakeAdapter();
  adapter.start = async () => { throw new UnsupportedError("no schema for reviews"); };
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start({ ...request, output_schema: { type: "object", required: ["answer"] } }, deadline()));
  assert.equal((await statusIs(manager, id, "failed"))?.reason, "unsupported");
});

test("every run carries the role contract for its role and kind", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  const seen: (string | undefined)[] = [];
  adapter.start = async (spec, sink) => {
    seen.push(spec.instructions);
    return start(spec, sink);
  };
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.match(seen[0] ?? "", /explorer subagent started by agent-mcp for a ask task/);
  assert.match(seen[0] ?? "", /Do not modify any file/);
});

test("a run carries the effective credential paths, project additions included and repeats removed (#88)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  const seen: (string[] | undefined)[] = [];
  adapter.start = async (spec, sink) => {
    seen.push(spec.credential_paths);
    return start(spec, sink);
  };
  const credentials = configSchema.parse({ ...config, policy: { credential_paths: ["/u/.ssh"], extra_credential_paths: ["/u/x"] } });
  const { root, manager, request } = await setup(t, adapter, { config: credentials });
  const project = join(root, "project");
  const other = join(root, "other");
  for (const dir of [project, other]) {
    await mkdir(dir);
    await git(dir, "init", "-q");
  }
  await writeFile(join(project, ".agent-mcp.json"), JSON.stringify({ credential_paths: ["/proj/only", "/u/.ssh"] }));
  await statusIs(manager, idOf(await manager.start({ ...request, cwd: project }, deadline())), "succeeded");
  await statusIs(manager, idOf(await manager.start({ ...request, cwd: other }, deadline())), "succeeded");
  assert.deepEqual(seen, [["/u/.ssh", "/u/x", "/proj/only"], ["/u/.ssh", "/u/x"]]);
});

test("CODEX_HOME credential paths resolve per run, follow symlinks, and gate read_dirs, skills and worktrees (#150)", async (t) => {
  const base = {
    backends: { agy: { enabled: true } },
    roles: {
      explorer: { agy: { model: "fake-model" } },
      reviewer: { skills: ["probe"], agy: { model: "fake-model" } },
      worker: { agy: { model: "fake-model" } },
    },
  };
  async function loadTempConfig(home: string, raw: Record<string, unknown>, env: Record<string, string> = {}) {
    await mkdir(join(home, ".config/agent-mcp"), { recursive: true });
    await writeFile(join(home, ".config/agent-mcp/config.json"), JSON.stringify(raw));
    return loadConfig({ HOME: home, ...env });
  }

  await t.test("relative CODEX_HOME and literal tilde resolve against run cwd without keeping relative entries", async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    const specs: RunSpec[] = [];
    adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
    const { root, manager, request, adapters } = await setup(t, adapter);
    const home = join(root, "home");
    const relConfig = await loadTempConfig(home, base, { CODEX_HOME: "rel/codex" });
    manager.useConfig(relConfig, adapters);
    await statusIs(manager, idOf(await manager.start(request, deadline())), "succeeded");
    const relSpec = specs.at(-1)!;
    assert.ok(relSpec.credential_paths?.includes(`${await realpath(relSpec.cwd)}/rel/codex/auth.json`));
    assert.ok(!relSpec.credential_paths?.includes("rel/codex/auth.json"));

    const tildeConfig = await loadTempConfig(home, base, { CODEX_HOME: "~/.codex" });
    manager.useConfig(tildeConfig, adapters);
    await statusIs(manager, idOf(await manager.start(request, deadline())), "succeeded");
    const tildeSpec = specs.at(-1)!;
    assert.ok(tildeSpec.credential_paths?.includes(`${await realpath(tildeSpec.cwd)}/~/.codex/auth.json`));
    assert.ok(tildeSpec.credential_paths?.includes(join(home, ".codex/auth.json")));
    assert.ok(!tildeSpec.credential_paths?.includes("~/.codex/auth.json"));
  });

  await t.test("explicit credential_paths is unchanged even when CODEX_HOME is a symlink", async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    const specs: RunSpec[] = [];
    adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
    const { root, manager, request, adapters } = await setup(t, adapter);
    const home = join(root, "home");
    await mkdir(join(root, "real-home"));
    await symlink(join(root, "real-home"), join(root, "home-link"));
    const explicit = [join(root, "home-link/auth.json"), "/x/link/../protected"];
    const loaded = await loadTempConfig(home, { ...base, policy: { credential_paths: explicit } }, { CODEX_HOME: join(root, "home-link") });
    manager.useConfig(loaded, adapters);
    await statusIs(manager, idOf(await manager.start(request, deadline())), "succeeded");
    assert.deepEqual(specs.at(-1)!.credential_paths, explicit);
  });

  await t.test("shared file symlink across server and coder_markers plus dangling auth.json symlink", { skip: !linux }, async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    const specs: RunSpec[] = [];
    adapter.start = async (spec, sink) => {
      specs.push(spec);
      if (spec.kind === "implement") await writeFile(join(spec.cwd, "changed.txt"), "work\n");
      return start(spec, sink);
    };
    const { root, cwd, manager, request, adapters, trees } = await mainCheckout(t, adapter);
    const home = join(root, "home");
    for (const dir of ["a", "b", "shared", "dangling"]) await mkdir(join(root, dir));
    await writeFile(join(root, "shared/login"), "fake-shared-login\n");
    await symlink(join(root, "shared/login"), join(root, "a/auth.json"));
    await symlink(join(root, "shared/login"), join(root, "b/auth.json"));
    await symlink("../missing/future-login", join(root, "dangling/auth.json"));

    const sharedCfg = await loadTempConfig(
      home,
      { ...base, worktrees: { root: trees }, policy: { coder_markers: { codex: { CODEX_HOME: join(root, "b") } } } },
      { CODEX_HOME: join(root, "a") },
    );
    manager.useConfig(sharedCfg, adapters);
    await statusIs(manager, idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline())), "succeeded");
    const sharedPaths = specs.at(-1)!.credential_paths ?? [];
    const realLogin = await realpath(join(root, "shared/login"));
    assert.ok(sharedPaths.includes(`${await realpath(join(root, "a"))}/auth.json`));
    assert.ok(sharedPaths.includes(`${await realpath(join(root, "b"))}/auth.json`));
    assert.equal(sharedPaths.filter((p) => p === realLogin).length, 1);

    const danglingCfg = await loadTempConfig(home, base, { CODEX_HOME: join(root, "dangling") });
    manager.useConfig(danglingCfg, adapters);
    await statusIs(manager, idOf(await manager.start({ ...request, cwd }, deadline())), "succeeded");
    const danglingPaths = specs.at(-1)!.credential_paths ?? [];
    assert.ok(danglingPaths.includes(`${await realpath(join(root, "dangling"))}/auth.json`));
    assert.ok(danglingPaths.includes(`${await realpath(root)}/missing/future-login`));
  });

  await t.test("CODEX_HOME equal to default ~/.codex still resolves symlinked home and auth.json", async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    const specs: RunSpec[] = [];
    adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
    const { root, manager, request, adapters } = await setup(t, adapter);
    const home = join(root, "home");
    await mkdir(home);
    await mkdir(join(root, "real-home"));
    await mkdir(join(root, "shared"));
    await writeFile(join(root, "shared/login"), "fake-default-login\n");
    await symlink(join(root, "real-home"), join(home, ".codex"));
    await symlink(join(root, "shared/login"), join(root, "real-home/auth.json"));
    const loaded = await loadTempConfig(home, base, { CODEX_HOME: join(home, ".codex") });
    manager.useConfig(loaded, adapters);
    await statusIs(manager, idOf(await manager.start(request, deadline())), "succeeded");
    const paths = specs.at(-1)!.credential_paths ?? [];
    const defaultEntry = join(home, ".codex/auth.json");
    const realHomeEntry = `${await realpath(join(root, "real-home"))}/auth.json`;
    const realLogin = await realpath(join(root, "shared/login"));
    assert.equal(paths.filter((p) => p === defaultEntry).length, 1);
    assert.equal(paths.filter((p) => p === realHomeEntry).length, 1);
    assert.equal(paths.filter((p) => p === realLogin).length, 1);
  });

  await t.test("symlink with .. resolves through the symlink target whether leaf exists or not", async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    const specs: RunSpec[] = [];
    adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
    const { root, manager, request, adapters } = await setup(t, adapter);
    const home = join(root, "home");
    await mkdir(join(root, "t/sub"), { recursive: true });
    await mkdir(join(root, "t/x"), { recursive: true });
    await mkdir(join(root, "links"), { recursive: true });
    await symlink(join(root, "t/sub"), join(root, "links/link"));
    const rawHome = `${root}/links/link/../x`;
    const loaded = await loadTempConfig(home, base, { CODEX_HOME: rawHome });
    manager.useConfig(loaded, adapters);
    await statusIs(manager, idOf(await manager.start(request, deadline())), "succeeded");
    const expected = `${await realpath(join(root, "t"))}/x/auth.json`;
    const wrong = join(root, "links/x/auth.json");
    const existingPaths = specs.at(-1)!.credential_paths ?? [];
    assert.ok(existingPaths.includes(expected));
    assert.ok(!existingPaths.includes(wrong));
    assert.ok(existingPaths.includes(`${rawHome}/auth.json`));

    await rm(join(root, "t/x"), { recursive: true });
    await statusIs(manager, idOf(await manager.start(request, deadline())), "succeeded");
    const absentPaths = specs.at(-1)!.credential_paths ?? [];
    assert.ok(absentPaths.includes(expected));
    assert.ok(!absentPaths.includes(wrong));
    assert.ok(absentPaths.includes(`${rawHome}/auth.json`));
  });

  await t.test("skill symlink to relative CODEX_HOME auth.json or its symlink target is refused", async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const { root, cwd, manager, request, adapters } = await setup(t, adapter);
    const home = join(root, "home");
    const folder = join(root, "skills");
    await mkdir(join(folder, "probe"), { recursive: true });
    await mkdir(join(folder, "codex-home"), { recursive: true });
    await writeFile(join(folder, "codex-home/auth.json"), "fake-skill-auth\n");
    await symlink(join(folder, "codex-home/auth.json"), join(folder, "probe/SKILL.md"));
    const loaded = await loadTempConfig(
      home,
      { ...base, skills: { folders: [folder] } },
      { CODEX_HOME: "../skills/codex-home" },
    );
    manager.useConfig(loaded, adapters);
    const direct = await manager.start({ ...request, kind: "review", role: "reviewer", cwd, skills: ["probe"] }, deadline());
    assert.equal("reason" in direct && direct.reason, "skill_untrusted");

    await mkdir(join(folder, "target-dir"), { recursive: true });
    await writeFile(join(folder, "target-dir/fake-login"), "fake-target-auth\n");
    await rm(join(folder, "codex-home/auth.json"));
    await symlink(join(folder, "target-dir/fake-login"), join(folder, "codex-home/auth.json"));
    await rm(join(folder, "probe/SKILL.md"));
    await symlink(join(folder, "target-dir/fake-login"), join(folder, "probe/SKILL.md"));
    const linked = await manager.start({ ...request, kind: "review", role: "reviewer", cwd, skills: ["probe"] }, deadline());
    assert.equal("reason" in linked && linked.reason, "skill_untrusted");
  });

  await t.test("read_dirs overlapping a relative CODEX_HOME is refused before adapter start", async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    let starts = 0;
    adapter.start = (spec, sink) => { starts++; return start(spec, sink); };
    const { root, manager, request, adapters } = await setup(t, adapter);
    const home = join(root, "home");
    const project = join(root, "project");
    const loginDir = join(root, "login");
    await mkdir(project);
    await mkdir(loginDir);
    const withHome = await loadTempConfig(home, base, { CODEX_HOME: "../login" });
    manager.useConfig(withHome, adapters);
    const refused = await manager.start({ ...request, cwd: project, read_dirs: [loginDir], wait_s: 3 }, deadline());
    assert.equal("reason" in refused && refused.reason, "invalid_request");
    assert.equal(starts, 0);

    const withoutHome = await loadTempConfig(home, base);
    manager.useConfig(withoutHome, adapters);
    const control = await manager.start({ ...request, cwd: project, read_dirs: [loginDir], wait_s: 3 }, deadline());
    assert.equal(control.state, "succeeded");
    assert.equal(starts, 1);
  });

  await t.test("worktree implement resolves relative CODEX_HOME against the new worktree cwd", { skip: !linux }, async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    const specs: RunSpec[] = [];
    adapter.start = async (spec, sink) => {
      specs.push(spec);
      await writeFile(join(spec.cwd, "changed.txt"), "work\n");
      return start(spec, sink);
    };
    const { root, cwd, manager, request, adapters, trees } = await mainCheckout(t, adapter);
    const home = join(root, "home");
    const loaded = await loadTempConfig(home, { ...base, worktrees: { root: trees } }, { CODEX_HOME: "rel/codex" });
    manager.useConfig(loaded, adapters);
    await statusIs(manager, idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline())), "succeeded");
    const spec = specs.at(-1)!;
    assert.ok(spec.cwd.startsWith(trees));
    assert.notEqual(spec.cwd, cwd);
    assert.ok(spec.credential_paths?.includes(`${await realpath(spec.cwd)}/rel/codex/auth.json`));
    assert.ok(!spec.credential_paths?.includes(`${await realpath(cwd)}/rel/codex/auth.json`));
  });
});

test("read_dirs admission uses resolved folders and effective policy before starting an adapter", async t => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const seen: (string[] | undefined)[] = [];
  const start = adapter.start;
  adapter.start = (spec, sink) => { seen.push(spec.read_dirs); return start(spec, sink); };
  const { manager, request, root, cwd, adapters } = await setup(t, adapter);
  const at = (name: string) => join(root, name);
  for (const dir of ["good", "workspace/sub", "credential/..private", "private", "guard/sub", "actual", "absent", "box/inner", "pbox/inner"]) {
    await mkdir(at(dir), { recursive: true });
  }
  await writeFile(at("plain-file"), "");
  await writeFile(at("private/key"), "");
  await writeFile(at("actual/key"), "");
  await symlink(at("good"), at("alias"));
  await symlink(at("actual/key"), at("key-link"));
  await symlink(at("absent"), at("alias-parent"));
  await git(cwd, "init", "-q");
  const policy = {
    credential_paths: [at("credential"), at("private/key"), at("key-link")],
    extra_credential_paths: [at("alias-parent/missing/key")], protected_paths: [at("guard"), at("box/inner")],
  };
  manager.useConfig(configSchema.parse({ ...config, policy }), adapters);
  await t.test("resolved spec drops duplicates and cwd descendants", async () => {
    const ok = await manager.start({ ...request, kind: "review", role: "explorer", read_dirs: [at("alias"), at("good"), cwd, join(cwd, "sub")], wait_s: 3 }, deadline());
    assert.equal(ok.state, "succeeded");
    assert.deepEqual(seen.at(-1), [await realpath(at("good"))]);
  });
  async function check(path: string, reason: string, dry_run = false, kind: RunSpec["kind"] = "ask") {
    const input = { ...request, dry_run, wait_s: 3 };
    const control = await manager.start({ ...input, read_dirs: [at("good")] }, deadline());
    assert.equal(dry_run ? wire(control).admitted : control.state, dry_run ? true : "succeeded");
    const count = seen.length;
    const refused = await manager.start({ ...input, kind, read_dirs: [path] }, deadline());
    assert.equal(refused.reason, reason);
    assert.equal(seen.length, count);
  }
  for (const [label, path, reason] of [
    ["relative", "relative"], ["missing", at("missing")], ["file", at("plain-file")],
    ["home", homedir()], ["root", "/"], ["credential", at("credential")],
    ["descendant", at("credential/..private")], ["contains credential file", at("private")],
    ["symlinked file", at("actual")], ["missing under symlink", at("absent")],
    ["protected", at("guard/sub"), "protected_path"], ["contains protected", at("box"), "protected_path"],
  ] as const) await t.test(label, () => check(path, reason ?? "invalid_request"));
  manager.useConfig(configSchema.parse({ ...config, policy: { credential_paths: [] } }), adapters);
  for (const path of [homedir(), dirname(homedir()), "/"]) await t.test("empty credentials " + path, () => check(path, "invalid_request"));
  await t.test("implement", () => check(at("good"), "invalid_request", false, "implement"));
  await writeFile(join(cwd, ".agent-mcp.json"), JSON.stringify({ protected_paths: [at("guard"), at("pbox/inner")], credential_paths: [at("private/key")] }));
  for (const dry of [false, true]) {
    await t.test("project protected dry=" + dry, () => check(at("guard/sub"), "protected_path", dry));
    await t.test("project contains protected dry=" + dry, () => check(at("pbox"), "protected_path", dry));
    await t.test("project credential dry=" + dry, () => check(at("private"), "invalid_request", dry));
  }
});

test("a full queue returns promptly and drains in FIFO order", async (t) => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const { manager, request } = await setup(t, adapter);
  const running: string[] = [];
  for (let i = 0; i < 4; i++) {
    const started = await manager.start(request, deadline());
    assert.equal(started.state, "running");
    running.push(idOf(started));
  }
  const expires = deadline(2_000);
  const fifth = await manager.start({ ...request, wait_s: 50 }, expires);
  assert.equal(fifth.state, "queued");
  assert.ok(Date.now() < expires.deadlineAt + 2_000);
  const sixth = await manager.start(request, deadline());
  assert.equal(sixth.state, "queued");
  const pollDeadline = deadline(60);
  assert.equal((await manager.status(idOf(fifth), { ...pollDeadline, wait_s: 10 }))?.state, "queued");
  assert.ok(Date.now() < pollDeadline.deadlineAt + 2_000);
  const poll = manager.status(idOf(fifth), { ...deadline(), wait_s: 2 });
  await sleep(50);
  await manager.cancel(running[0], deadline());
  assert.equal((await poll)?.state, "running");
  assert.equal((await manager.status(idOf(sixth), deadline()))?.state, "queued");
});

test("slow spawn answers before the deadline and can be cancelled before its handle arrives", { timeout: 30_000 }, async (t) => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const { start } = adapter;
  const gate = deferred<void>();
  adapter.start = async (...args) => { await gate.promise; return start(...args); };
  t.after(() => gate.resolve());
  const { manager, request } = await setup(t, adapter);
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  // Two seconds for the checks before the spawn: 100 ms was missed on a busy machine (#223).
  const expires = deadline(2000);
  const started = await manager.start({ ...request, wait_s: 50 }, expires);
  assert.equal(started.state, "running");
  assert.ok(Date.now() < expires.deadlineAt + 2000);
  const id = idOf(started);
  assert.equal((await manager.cancel(id, deadline(500)))?.state, "cancelling");
  gate.resolve();
  await statusIs(manager, id, "cancelled");
});

test("two managers see shared records and leave live owners alone", async (t) => {
  const { manager, request, adapters, stateDir } = await setup(t, fakeAdapter({ args: ["--sleep", "60000"] }));
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "running");
  const other = new RunManager({ config, adapters, stateDir, serverId: "second" });
  await other.reconcile();
  assert.equal((await other.status(id, deadline()))?.state, "running");
  assert.equal((await other.cancel(id, deadline()))?.reason, "run_not_owned");
  assert.equal((await other.list({ ...deadline(), state: "running", limit: 1 }))[0]?.run_id, id);
  assert.equal((await manager.cancel(id, deadline()))?.state, "cancelled");
  assert.equal((await other.status(id, deadline()))?.state, "cancelled");
});

test("a send() that rejects answers not_accepting_input without the backend's message", async (t) => {
  const adapter = fakeAdapter();
  const done = deferred<BackendOutcome>();
  adapter.start = async () => ({
    pid: undefined, sessionId: () => undefined, done: done.promise,
    send: async () => { throw new Error("SENTINEL message"); },
    cancel: async () => done.resolve({ status: "cancelled", exit_code: null, signal: null, final_text: "", denied_actions: [] }),
  });
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "running");
  // The record says running a moment before the handle is there.
  const answer = await until(() => manager.send(id, "more", "steer", deadline()), (sent) => sent?.error !== "not_running");
  assert.equal(answer?.error, "not_accepting_input");
  assert.doesNotMatch(JSON.stringify(answer), /SENTINEL/);
});

test("terminal status waits for completion and returns only the allowed event fields from the cursor", async (t) => {
  const adapter = fakeAdapter();
  const entered = deferred<EventSink>();
  const done = deferred<BackendOutcome>();
  const outcome: BackendOutcome = { status: "succeeded", exit_code: 0, signal: null, final_text: "done", denied_actions: [] };
  adapter.start = async (_spec, sink) => {
    entered.resolve(sink);
    return {
      pid: undefined, sessionId: () => undefined, send: async () => {},
      done: done.promise, cancel: async () => done.resolve(outcome),
    };
  };
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start(request, deadline()));
  const emit = await entered.promise;
  const keepAlive = setTimeout(() => {}, 3000);
  t.after(() => clearTimeout(keepAlive));
  const started = performance.now();
  const first = manager.status(id, { ...deadline(), wait_s: 2 });
  emit({ t: 1, type: "message_delta", text: "private\n" });
  const page = await first;
  assert.equal(page?.state, "running");
  assert.ok(performance.now() - started < 1500);
  assert.equal(page.after_event, 1);
  assert.deepEqual(page.events, [{ t: 1, type: "message_delta" }]);

  const poll = manager.status(id, { ...deadline(), after_event: page.after_event, wait_s: 2, until: "terminal" });
  const longName = "a".repeat(64);
  emit({ t: 2, type: "tool_call", name: "Read", id: "private", input: "private" });
  emit({ t: 3, type: "tool_result", name: "Read", id: "private", output: "private", ok: true });
  emit({ t: 4, type: "tool_call", name: longName });
  emit({ t: 5, type: "tool_call", name: `${longName}a` });
  emit({ t: 6, type: "tool_result", name: "has space", ok: false });
  const namedStatus = { t: 7, type: "status" as const, status: "private", name: "Read" };
  emit(namedStatus);
  await sleep(50);
  done.resolve(outcome);
  const status = await poll;
  assert.equal(status?.state, "succeeded");
  assert.equal(status.after_event, 7);
  assert.deepEqual(status.events, [
    { t: 2, type: "tool_call", name: "Read" },
    { t: 3, type: "tool_result", name: "Read" },
    { t: 4, type: "tool_call", name: longName },
    { t: 5, type: "tool_call", name: "unknown" },
    { t: 6, type: "tool_result", name: "unknown" },
    { t: 7, type: "status" },
  ]);
});

test("terminal status waits a second through a queued run's start and first event", async (t) => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const start = adapter.start;
  adapter.start = (spec, sink) => {
    sink({ t: 1, type: "message_delta", text: "private\n" });
    return start(spec, sink);
  };
  const { manager, request, adapters } = await setup(t, adapter);
  manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 1 } }, adapters);
  await manager.start(request, deadline());
  const queued = await manager.start(request, deadline());
  assert.equal(queued.state, "queued");

  const started = performance.now();
  const poll = manager.status(idOf(queued), { ...deadline(), after_event: 0, wait_s: 1, until: "terminal" });
  await sleep(50);
  manager.useConfig(config, adapters);
  const status = await poll;
  assert.equal(status?.state, "running");
  assert.ok(performance.now() - started >= 950);
  assert.deepEqual(status.events, [{ t: 1, type: "message_delta" }]);
});

test("usage report counts the models that answered, and only names that pass the stored test", () => {
  const record = (model_used?: string) => ({
    state: "succeeded", finished_at: 1, model: "opus", request: { backend: "claude" }, result: { model_used },
  }) as unknown as Meta;
  const [group, ...rest] = aggregate(
    [record("claude-opus-a"), record("claude-opus-b"), record("not a name")], 0, 2,
  ).groups;
  assert.deepEqual([rest.length, group?.model, group?.runs, group?.models_used],
    [0, "opus", 3, Object.assign(Object.create(null), { "claude-opus-a": 1, "claude-opus-b": 1 })]);
  // Names every object inherits pass the stored test too.
  for (const name of ["constructor", "__proto__"]) {
    const used = aggregate([record(name), record(name)], 0, 2).groups[0]?.models_used;
    assert.equal(JSON.stringify(used), `{"${name}":2}`);
  }
  assert.ok(!("models_used" in aggregate([record()], 0, 2).groups[0]!));
});

test("usage report aggregates the whole retained window by backend, model and tier", async (t) => {
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const started = await manager.start(
    { ...request, wait_s: 2, prompt: "PRIVATE-PROMPT" }, deadline(),
  );
  assert.equal(started.state, "succeeded");
  const id = idOf(started);
  const runs = join(stateDir, "runs");
  const meta = JSON.parse(await readFile(join(runs, id, "meta.json"), "utf8"));
  const since = Date.parse("2026-11-01T00:00:00Z");
  const until = since + 1000;
  const write = async (id: string, fields: object) => {
    const dir = join(runs, id);
    await mkdir(dir);
    await writeFile(join(dir, "meta.json"), JSON.stringify({
      ...meta, run_id: id, created_at: since - 1000, finished_at: since + 1,
      result: { structured_output: "PRIVATE-ACCOUNT@example.invalid" }, ...fields,
    }));
    return dir;
  };
  const oldest = await write("oldest", {
    tier: "economy", escalated_from: "absent-parent", finished_at: since,
    request: { ...meta.request, prompt: "PRIVATE-PROMPT" },
    result: { usage: { input_tokens: 0, total_tokens: 8, cached_input_tokens: 4 } },
  });
  await writeFile(join(oldest, "final.md"), "PRIVATE-ANSWER");
  await writeFile(join(oldest, "events.ndjson"), "PRIVATE-EVENT");
  await write("failed", {
    state: "failed", tier: "economy", retried: true,
    result: { usage: { input_tokens: 7, output_tokens: 2, total_tokens: -1 } },
  });
  await write("cancelled", {
    state: "cancelled", tier: "economy",
    result: { usage: { input_tokens: -1, output_tokens: 0, total_tokens: 2.5 } },
  });
  await write("timeout", {
    state: "timed_out", tier: "economy",
    result: { usage: { input_tokens: 1.5, output_tokens: "3", total_tokens: null } },
  });
  await write("legacy", {});
  await write("upper-tier", { tier: "Z", result: { usage: { input_tokens: 0 } } });
  await write("upper-model", { model: "Z" });
  await write("codex", { request: { ...meta.request, backend: "codex" } });
  await write("exclusive-end", { finished_at: until });
  for (const state of ["queued", "running", "cancelling"]) await write(state, { state });
  await mkdir(join(runs, "unpublished"));
  await Promise.all(Array.from({ length: 50 }, (_, i) =>
    write(`recent-${i}`, { created_at: since - 2, finished_at: since - 1 })));
  const listed = await manager.list();
  assert.equal(listed.length, 50);
  assert.ok(listed.every(({ run_id }) => run_id !== "oldest"));

  const report = await manager.report({ since, until });
  const absent = { sum: null, observed_runs: 0 };
  const single = (backend: string, model: string, tier: string | null) => ({
    backend, model, tier, runs: 1, passed: 1, escalations: 0, pass_rate: 1, escalation_rate: 0,
    tokens: { input_tokens: absent, output_tokens: absent, total_tokens: absent, cached_input_tokens: absent },
  });
  const zero = single("agy", "fake-model", "Z");
  assert.deepEqual(report, {
    since: "2026-11-01T00:00:00.000Z",
    until: "2026-11-01T00:00:01.000Z",
    groups: [
      single("agy", "Z", null), single("agy", "fake-model", null),
      { ...zero, tokens: { ...zero.tokens, input_tokens: { sum: 0, observed_runs: 1 } } },
      {
        backend: "agy", model: "fake-model", tier: "economy",
        runs: 4, passed: 1, escalations: 1, pass_rate: 0.25, escalation_rate: 0.25,
        tokens: {
          input_tokens: { sum: 7, observed_runs: 2 }, output_tokens: { sum: 2, observed_runs: 2 },
          total_tokens: { sum: 8, observed_runs: 1 }, cached_input_tokens: { sum: 4, observed_runs: 1 },
        },
      },
      single("codex", "fake-model", null),
    ],
  });
  assert.ok(!JSON.stringify(report).includes("PRIVATE"));
  assert.deepEqual((await manager.report({ since: until + 1, until: until + 2 })).groups, []);
  await assert.rejects(manager.report({ since, until, deadlineAt: 0 }), { reason: "deadline_exceeded" });

  const foreign = await write("invalid", { run_id: "other" });
  assert.deepEqual(await manager.report({ since, until }), report, "an unreadable record is left out (#224)");
  await rm(foreign, { recursive: true });

  for (const fields of [
    { finished_at: null }, { request: {} }, { model: "" }, { state: "unknown" },
    { tier: { private: "PRIVATE-ACCOUNT" } }, { escalated_from: "invalid parent" },
  ]) {
    const invalid = await write("invalid", fields);
    try {
      await assert.rejects(manager.report({ since, until }), /invalid .* metadata/);
      assert.ok((await manager.list()).length);
    } finally {
      await rm(invalid, { recursive: true });
    }
  }
});

for (const leaderGone of [false, true]) test(`reconciliation terminates an orphan group${leaderGone ? " whose leader exited" : ""} and removes its worktree lock`, { skip: !linux }, async (t) => {
  const { root, adapters, stateDir, request } = await setup(t, fakeAdapter());
  const helper = join(root, "owner.mjs");
  const grandchild = join(root, "grandchild");
  const lock = join(root, "agent-mcp.lock");
  const id = "orphan";
  await writeFile(helper, `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, [process.argv[2], "--sleep", "60000", "--grandchild", process.argv[3]], {
      detached: true, stdio: ["pipe", "ignore", "ignore"],
    });
    child.once("spawn", () => process.send(child.pid));
    process.once("message", () => process.exit(0));
  `);
  const ownerProcess = fork(helper, [fakeBackend, grandchild], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(ownerProcess, "exit");
  t.after(() => { ownerProcess.kill(); });
  const [pgid] = await once(ownerProcess, "message") as [number];
  t.after(() => {
    if (live(pgid)) process.kill(-pgid, "SIGKILL");
  });
  const owner = { pid: ownerProcess.pid!, start_time: processIdentity(ownerProcess.pid!)!.start_time };
  const pgid_start_time = processIdentity(pgid)!.start_time;
  await until(() => written(grandchild), Boolean);
  const grandchildPid = Number(await readFile(grandchild, "utf8"));
  t.after(() => { if (live(grandchildPid)) process.kill(grandchildPid, "SIGKILL"); });
  const dir = join(stateDir, "runs", id);
  await mkdir(dir, { mode: 0o700 });
  await writeFile(lock, JSON.stringify({ ...owner, run_id: id }));
  await mkdir(`${lock}.reap`);
  await writeFile(join(`${lock}.reap`, `${owner.pid}-${owner.start_time}-${randomUUID()}`), "");
  await writeFile(join(dir, "meta.json"), JSON.stringify({
    run_id: id, request, state: "running", owner, pgid, pgid_start_time, worktree_lock: lock, created_at: Date.now(),
  }));
  await writeFile(join(dir, "mcp.json"), "{}", { mode: 0o600 });
  ownerProcess.send("exit");
  await exited;
  if (leaderGone) {
    process.kill(pgid, "SIGKILL");
    await until(() => live(pgid), (alive) => !alive);
  }
  assert.ok(live(grandchildPid));
  const keepAlive = sleep(450);
  const manager = new RunManager({ config, adapters, stateDir, killAfterMs: 150 });
  await manager.reconcile();
  assert.equal((await manager.status(id, deadline()))?.reason, "server_exited");
  assert.equal((await manager.status(id, deadline()))?.state, "failed");
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(`${lock}.reap`), false);
  assert.equal(existsSync(join(dir, "mcp.json")), false);
  await until(() => [live(pgid), live(grandchildPid)], (members) => members.every((member) => !member));
  await keepAlive;
});

const UNSHARE = ["--user", "--pid", "--fork", "--mount-proc"];
test("a reader in another PID namespace leaves a live run alone", {
  skip: !linux || spawnSync("unshare", [...UNSHARE, "true"]).status !== 0,
}, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const { root, cwd, manager, stateDir, request } = await setup(t, adapter);
  const implement = { ...request, kind: "implement", cwd: await linkedWorktree(root, cwd) } satisfies RunRequest;
  const id = idOf(await manager.start(implement, deadline()));
  await until(() => attempts.length, (count) => count === 1);
  await statusIs(manager, id, "running");
  const files = [join(stateDir, "runs", id, "meta.json"), join(stateDir, "active", id), (await metaOf(stateDir, id)).worktree_lock as string];
  const read = () => Promise.all(files.map((path) => readFile(path, "utf8").catch(() => "missing")));
  const before = await read();
  const module = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    import { RunManager } from ${module("../src/runs.ts")};
    import { fakeAdapter } from ${module("./fake-adapter.ts")};
    const [stateDir, config, request] = process.argv.slice(1);
    const manager = new RunManager({ config: JSON.parse(config), adapters: new Map([["agy", fakeAdapter()]]), stateDir });
    await manager.reconcile();
    const started = await manager.start(JSON.parse(request), { deadlineAt: Date.now() + 20_000 });
    process.stdout.write(JSON.stringify(started), () => process.exit(0));
  `;
  const { stdout } = await exec("unshare", [
    ...UNSHARE, process.execPath, "--input-type=module", "-e", script, stateDir, JSON.stringify(config), JSON.stringify(implement),
  ], { env: { PATH: process.env.PATH, HOME: root, XDG_STATE_HOME: root }, timeout: 30_000 });
  assert.equal(JSON.parse(stdout).reason, "worktree_locked", stdout);
  assert.deepEqual(await read(), before);
  attempts[0]!.end(SUCCESS);
  await until(async () => (await metaOf(stateDir, id)).state, (state) => state !== "running");
  assert.equal(existsSync(files[2]!), false);
});

test("implement takes a worktree lock, rejects concurrent access and replaces a stale lock", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay, "--sleep", "250"] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await writeFile(join(spec.cwd, "changed"), "work\n");
    return start(spec, sink);
  };
  const { root, cwd, manager, request } = await setup(t, adapter);
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  // A reused pid with a different start time is also stale.
  await writeFile(lock, JSON.stringify({ pid: process.pid, start_time: "0", run_id: "old" }));
  const input = { ...request, cwd: linked, kind: "implement" };
  const id = idOf(await manager.start(input, deadline()));
  const lockOwner = JSON.parse(await readFile(lock, "utf8"));
  assert.deepEqual(lockOwner, { ...selfOwner(), run_id: id });
  const refused = await manager.start(input, deadline());
  assert.deepEqual(refused, { run_id: idOf(refused), state: "failed", reason: "worktree_locked", refused: true });
  await statusIs(manager, id, "succeeded");
  assert.deepEqual((await manager.result(id, deadline()))?.changed_files, [{ status: "A", path: "changed" }]);
  assert.equal(existsSync(lock), false);
  assert.equal((await manager.list(deadline())).length, 2);
});

test("a guard refusal releases the worktree lock and keeps the record", { skip: !linux }, async (t) => {
  const { root, cwd, manager, request, adapters } = await setup(t, fakeAdapter());
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  manager.useConfig(configSchema.parse({
    ...config, policy: { ...config.policy, required_guards: { agy: [{ path: join(root, "absent"), kind: "file" }] } },
  }), adapters);
  for (let i = 0; i < 2; i++) {
    const refused = await manager.start({ ...request, kind: "implement", cwd: linked }, deadline());
    const run_id = idOf(refused);
    assert.deepEqual(refused, { run_id, state: "failed", reason: "guard_missing", refused: true });
    assert.equal(existsSync(lock), false);
    const record = await manager.get(run_id, deadline());
    assert.deepEqual([record?.refused, record?.reason, record?.model], [true, "guard_missing", "fake-model"]);
  }
});

test("an inline result persists privately without leaking the prompt to metadata or status", async (t) => {
  const args: string[] = [];
  const adapter = fakeAdapter({ args });
  const start = t.mock.method(adapter, "start");
  const { root, manager, request, stateDir, adapters } = await setup(t, adapter);
  const prompt = "SENTINEL_PROMPT_DO_NOT_PERSIST_32+";
  const labels = { tier: `cheap.v2_test-${"t".repeat(50)}`, escalated_from: `missing-parent_${"r".repeat(113)}` };
  const fixture = join(root, "fixture.ndjson");
  await writeFile(fixture, [
    { event: "init", conversation_id: "session-test" },
    { step_update: { text_delta: prompt } },
    { event: "result", result: { status: "SUCCESS", response: prompt, structured_output: { echo: prompt }, usage: { input_tokens: 2 } } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  args.push("--replay", fixture);
  const started = await manager.start({ ...request, ...labels, prompt, wait_s: 2 }, deadline());
  const id = idOf(started);
  assert.ok("result" in started && started.result);
  const [spec] = start.mock.calls[0].arguments;
  assert.equal(spec.model, "fake-model");
  assert.ok(!Object.hasOwn(spec, "tier") && !Object.hasOwn(spec, "escalated_from"));
  assert.equal(started.result.final_text, prompt);
  assert.equal(started.result.verdict?.status, "succeeded");
  assert.deepEqual({ tier: started.result.tier, escalated_from: started.result.escalated_from }, labels);
  assert.deepEqual(started.result.structured_output, { echo: "[redacted]" });
  assert.equal(started.result.session_id, "session-test");
  assert.equal(started.result.usage?.input_tokens, 2);
  const runsDir = join(stateDir, "runs");
  const dir = join(runsDir, id);
  for (const path of [stateDir, runsDir, dir]) assert.equal((await stat(path)).mode & 0o777, 0o700);
  const stored = await readFile(join(dir, "meta.json"), "utf8");
  assert.ok(!stored.includes(prompt));
  const { tier, escalated_from, ...legacy } = JSON.parse(stored);
  assert.deepEqual({ tier, escalated_from }, labels);
  assert.ok(!Object.hasOwn(legacy.result, "tier") && !Object.hasOwn(legacy.result, "escalated_from"));
  assert.equal(legacy.retried, undefined);
  assert.ok((await readFile(join(dir, "events.ndjson"), "utf8")).includes(prompt));
  const status = await manager.status(id, deadline());
  assert.equal(status?.after_event, 1);
  assert.equal(status?.events[0]?.type, "message_delta");
  assert.ok(!JSON.stringify(status).includes(prompt));
  assert.deepEqual((await manager.status(id, { ...deadline(), after_event: 1, wait_s: 2 }))?.events, []);
  const other = new RunManager({ config, adapters, stateDir });
  assert.deepEqual(await other.result(id, deadline()), started.result);
  const [listed] = await other.list(deadline());
  assert.deepEqual({ tier: listed.tier, escalated_from: listed.escalated_from }, labels);
  assert.equal(listed.model, "fake-model");
  assert.equal(listed.retried, undefined);
  assert.deepEqual(await manager.start({ ...request, prompt: "" }, deadline()), { state: "failed", reason: "invalid_request", field: "prompt" });
  for (const invalid of [{ tier: "" }, { tier: "pro/fast" }, { tier: "x".repeat(65) },
    { escalated_from: "" }, { escalated_from: "../previous" }, { escalated_from: "x".repeat(129) },
    { resume_session: "--dangerously-bypass-approvals-and-sandbox" }, { resume_session: "a b" },
    { resume_session: "x\ny" }, { resume_session: "a".repeat(129) }]) {
    assert.deepEqual(await manager.start({ ...request, ...invalid }, deadline()), { state: "failed", reason: "invalid_request", field: Object.keys(invalid)[0] });
  }
  assert.equal(start.mock.calls.length, 1);
  assert.equal((await manager.list(deadline())).length, 1);
  const uuid = "01a22c98-6aca-7a01-a024-0957476084f6";
  const resumed = await manager.start({ ...request, resume_session: uuid, wait_s: 2 }, deadline());
  assert.equal(resumed.state, "succeeded");
  assert.equal(start.mock.calls[1].arguments[0].resume_session, uuid);

  const legacyDir = join(runsDir, "legacy");
  await mkdir(legacyDir, { mode: 0o700 });
  await writeFile(join(legacyDir, "meta.json"), JSON.stringify({ ...legacy, run_id: "legacy" }), { mode: 0o600 });
  const legacyResult = await other.result("legacy", deadline());
  const legacySummary = await other.get("legacy", deadline());
  assert.equal(legacyResult?.verdict?.status, "succeeded");
  assert.equal(legacySummary?.model, "fake-model");
  for (const response of [legacyResult, legacySummary]) {
    const wire = JSON.parse(JSON.stringify(response));
    assert.ok(!Object.hasOwn(wire, "tier") && !Object.hasOwn(wire, "escalated_from"));
  }
});

test("retry policy is copied at dequeue for running and queued runs", async (t) => {
  const adapter = fakeAdapter();
  const release = deferred<void>();
  const attempts: string[] = [];
  adapter.start = async (spec) => {
    attempts.push(spec.prompt);
    await release.promise;
    throw new Error("old pattern");
  };
  const { manager, adapters, request } = await setup(t, adapter);
  const policy = { ...config.policy, max_concurrent_runs: 1, transient_errors: ["old pattern"] };
  manager.useConfig({ ...config, policy }, adapters);
  const running = idOf(await manager.start({ ...request, prompt: "first" }, deadline()));
  const queued = await manager.start({ ...request, prompt: "second" }, deadline());
  assert.equal(queued.state, "queued");
  manager.useConfig({ ...config, policy: { ...policy, transient_errors: [] } }, adapters);
  release.resolve();
  await statusIs(manager, idOf(queued), "failed");
  assert.deepEqual(attempts, ["first", "first", "second"]);
  assert.equal((await manager.result(running, deadline()))?.error, "old pattern");
  assert.equal((await manager.result(idOf(queued), deadline()))?.error, "backend_error");
});

test("only transient failures retry, at most once", async (t) => {
  for (const [error, expected] of [["connecting to sandbox server", 2], ["other failure", 1]] as const) {
    const args: string[] = [];
    const { root, manager, request, stateDir } = await setup(t, fakeAdapter({ args }));
    const fixture = join(root, "failed.ndjson");
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "FAILED", error } }));
    args.push("--capture", root, "--replay", fixture);
    const response = await manager.start({ ...request, wait_s: 2 }, deadline());
    const id = idOf(response);
    assert.equal(response.state, "failed");
    const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
    assert.equal(meta.retried, expected === 2 ? true : undefined);
    assert.ok(!Object.hasOwn(meta, "escalated_from"));
    assert.equal((await readFile(join(root, "spawns"), "utf8")).trim().split("\n").length, expected);
  }
});

function usageAdapter(attempts: { tokens?: number; event?: number; error?: string; hang?: boolean; throws?: boolean }[]) {
  const adapter = fakeAdapter();
  const calls = { count: 0 };
  adapter.start = async (_spec, sink) => {
    const attempt = attempts[Math.min(calls.count++, attempts.length - 1)];
    const reported = attempt.event ?? attempt.tokens;
    if (reported !== undefined) sink({ t: 1, type: "usage", usage: { total_tokens: reported } });
    const done = deferred<BackendOutcome>();
    if (!attempt.hang) {
      done.resolve({
        status: attempt.error ? "failed" : "succeeded", exit_code: attempt.error ? 1 : 0, signal: null, final_text: "done",
        denied_actions: [], error: attempt.error, usage: attempt.tokens === undefined ? undefined : { total_tokens: attempt.tokens },
      });
    }
    return {
      pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {},
      done: attempt.throws ? Promise.reject(new Error("adapter broke")) : done.promise,
    };
  };
  return { adapter, calls };
}

test("a run's usage covers the attempt before a transient retry, and only what an outcome reported", async (t) => {
  const failed = { tokens: 1200, error: "connecting to sandbox server" };
  for (const [attempts, total, state = "succeeded"] of [
    [[failed, { tokens: 15 }], 1215],
    [[failed, {}], 1200],
    // An adapter that throws returns no outcome, so its last report stands.
    [[{ event: 900, throws: true }], 900, "failed"],
    // Codex drops wrong figures on purpose: the event log never patches an outcome the adapter returned.
    [[{ event: 900 }], undefined],
  ] as const) {
    const { manager, request, stateDir } = await setup(t, usageAdapter([...attempts]).adapter);
    const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
    const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
    assert.equal(meta.state, state);
    assert.equal(meta.result.usage?.total_tokens, total);
  }
});

test("a cancelled run the backend did not answer keeps its last reported usage", async (t) => {
  for (const [attempts, total] of [
    [[{ event: 900, hang: true }], 900],
    // A retry that reported nothing yet: the first attempt counts once.
    [[{ tokens: 1200, error: "connecting to sandbox server" }, { hang: true }], 1200],
  ] as const) {
    const { adapter, calls } = usageAdapter([...attempts]);
    const { manager, request, stateDir } = await setup(t, adapter);
    const id = idOf(await manager.start(request, deadline()));
    await until(async () => calls.count, (count) => count === attempts.length);
    await manager.cancel(id, deadline());
    const meta = await until(async () => JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")), (m) => m.state === "cancelled");
    assert.deepEqual(meta.result.usage, { total_tokens: total });
  }
});

test("a stop before the retry launches counts the failed attempt's usage once", async (t) => {
  const { adapter, calls } = usageAdapter([{ tokens: 1200, error: "connecting to sandbox server" }]);
  const version = adapter.version;
  const entered = deferred<void>();
  const released = deferred<void>();
  adapter.version = async (binary) => {
    if (calls.count === 1) {
      entered.resolve();
      await released.promise;
    }
    return version(binary);
  };
  const { root, cwd, manager, request, stateDir } = await setup(t, adapter);
  const linked = join(root, "worker");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
  await entered.promise;
  await manager.cancel(id, deadline(500));
  released.resolve();
  const meta = await until(async () => JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")), (m) => m.state === "cancelled");
  assert.equal(calls.count, 1);
  assert.deepEqual(meta.result.usage, { total_tokens: 1200 });
});

test("a fork that got its session is not retried, one that never did is (#202), a compacting run never is (#209)", async (t) => {
  for (const [session, expected, extra] of [
    ["copy", 1, { fork: true }], [undefined, 2, { fork: true }], [undefined, 1, { compact: true }],
  ] as const) {
    const adapter = fakeAdapter();
    let starts = 0;
    adapter.start = async () => {
      starts++;
      return {
        pid: undefined,
        done: Promise.resolve({ status: "failed" as const, final_text: "", exit_code: null, signal: null, denied_actions: [], error: "old pattern", session_id: session }),
        sessionId: () => session, send: async () => {}, cancel: async () => {},
      };
    };
    const { manager, adapters, request } = await setup(t, adapter);
    manager.useConfig({ ...config, policy: { ...config.policy, transient_errors: ["old pattern"] } }, adapters);
    const id = idOf(await manager.start({ ...request, resume_session: "source", ...extra }, deadline()));
    await statusIs(manager, id, "failed");
    assert.equal(starts, expected);
  }
});

test("a failed credential clean-up is not retried, whatever the transient patterns say (#224)", async (t) => {
  const adapter = fakeAdapter();
  let starts = 0;
  adapter.start = async () => {
    starts++;
    return {
      pid: undefined,
      done: Promise.resolve({ status: "failed" as const, final_text: "", exit_code: null, signal: null, denied_actions: [], error: "cleanup_failed" }),
      sessionId: () => undefined, send: async () => {}, cancel: async () => {},
    };
  };
  const { manager, adapters, request } = await setup(t, adapter);
  manager.useConfig({ ...config, policy: { ...config.policy, transient_errors: ["cleanup"] } }, adapters);
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "failed");
  assert.equal(starts, 1);
});

test("known adapter errors keep their code and everything else becomes backend_error", async (t) => {
  const args: string[] = [];
  const { root, manager, request } = await setup(t, fakeAdapter({ args }));
  const fixture = join(root, "error.ndjson");
  args.push("--replay", fixture);
  for (const [error, code] of [
    ["approval_unanswered", "approval_unanswered"], ["backend_start_timeout", "backend_start_timeout"],
    ["cleanup_failed", "cleanup_failed"], ["interrupted", "interrupted"],
    ["owner_action: accept it once", "owner_action"], ["agent selection could not be verified", "agent_selection"],
    ["unknown agy agent: someone", "agent_selection"],
    ["unsupported: agy acp cannot resume", "unsupported"],
    ["effective_settings_mismatch: sandbox.networkAccess", "effective_settings_mismatch"],
    ["x: connecting to sandbox server: user@host", "connecting to sandbox server"], ["user@host refused", "backend_error"],
  ]) {
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "FAILED", error } }));
    const response = await manager.start({ ...request, wait_s: 3 }, deadline());
    assert.equal("result" in response ? response.result?.error : undefined, code, error);
  }
});

test("a run with an output schema asks for the bare JSON instead of a summary", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  const seen: (string | undefined)[] = [];
  adapter.start = async (spec, sink) => {
    seen.push(spec.instructions);
    return start(spec, sink);
  };
  const { manager, request } = await setup(t, adapter);
  const id = idOf(await manager.start({ ...request, output_schema: { type: "object" } }, deadline()));
  await until(() => manager.status(id, deadline()), (status) => status?.state !== "queued" && status?.state !== "running");
  assert.match(seen[0] ?? "", /only the JSON value/);
  assert.doesNotMatch(seen[0] ?? "", /short summary/);
});

const slowSchema = { type: "object", properties: { s: { type: "string", pattern: "^(a+)+$" } } };
const slowOutput = { s: "a".repeat(40) + "b" };

test("schema_timeout: a run whose schema is too slow to check fails and keeps its output (#82)", { timeout: 30_000 }, async (t) => {
  const args: string[] = [];
  const { root, manager, request } = await setup(t, fakeAdapter({ args }), { schemaLimitMs: 300 });
  const fixture = join(root, "slow.ndjson");
  await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "slow", structured_output: slowOutput } }));
  args.push("--replay", fixture);
  const started = await manager.start({ ...request, output_schema: slowSchema, wait_s: 8 }, deadline(10_000));
  assert.ok("result" in started && started.result, JSON.stringify(started));
  assert.deepEqual([started.result.verdict?.status, started.result.verdict?.reason], ["failed", "schema_timeout"]);
  assert.equal(started.result.final_text, "slow");
  assert.deepEqual(started.result.structured_output, slowOutput);
});

test("shutdown during a slow schema check keeps the answer, but not as a match (#82, #224)", { timeout: 30_000 }, async (t) => {
  const args: string[] = [];
  const { root, stateDir, manager, request } = await setup(t, fakeAdapter({ args }), { schemaLimitMs: 4000 });
  const fixture = join(root, "slow.ndjson");
  await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "slow", structured_output: slowOutput } }));
  args.push("--replay", fixture);
  const id = idOf(await manager.start({ ...request, output_schema: slowSchema }, deadline()));
  // The fake backend logs no event for its result: wait for its process to end, then for the snapshot before the check.
  const metaPath = join(stateDir, "runs", id, "meta.json");
  let pgid: number | undefined;
  while (!pgid || live(pgid)) {
    pgid ??= JSON.parse(await readFile(metaPath, "utf8")).pgid;
    await sleep(20);
  }
  await sleep(500);
  await manager.shutdown(deadline(100));
  await sleep(4000);
  const meta = JSON.parse(await readFile(metaPath, "utf8"));
  assert.deepEqual([meta.state, meta.reason, meta.result.structured_output], ["failed", "schema_timeout", slowOutput]);
});

test("a run that already failed doesn't wait for its schema check (#82)", { timeout: 30_000 }, async (t) => {
  const args: string[] = [];
  const { root, manager, request } = await setup(t, fakeAdapter({ args }), { schemaLimitMs: 4000 });
  const fixture = join(root, "failed.ndjson");
  await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "ERROR", response: "slow", structured_output: slowOutput } }));
  args.push("--replay", fixture);
  const began = Date.now();
  const started = await manager.start({ ...request, output_schema: slowSchema, wait_s: 8 }, deadline(10_000));
  assert.ok("result" in started && started.result, JSON.stringify(started));
  assert.equal(started.result.verdict?.reason, "backend_failed");
  assert.ok(Date.now() - began < 3000, `took ${Date.now() - began} ms`);
});

test("schema_mismatch: a run whose answer doesn't match its schema fails and keeps its output (#64)", async (t) => {
  const args: string[] = [];
  const { root, manager, request } = await setup(t, fakeAdapter({ args }));
  const output_schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };
  const run = async (name: string, result: Record<string, unknown>) => {
    const fixture = join(root, name + ".ndjson");
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", ...result } }));
    args.splice(0, args.length, "--replay", fixture);
    const started = await manager.start({ ...request, output_schema, wait_s: 3 }, deadline());
    assert.ok("result" in started && started.result, JSON.stringify(started));
    return started.result;
  };
  const wrong = await run("wrong", { response: '{"wrong":1}', structured_output: { wrong: 1 } });
  assert.deepEqual([wrong.verdict?.status, wrong.verdict?.reason], ["failed", "schema_mismatch"]);
  assert.equal(wrong.final_text, '{"wrong":1}');
  assert.deepEqual(wrong.structured_output, { wrong: 1 });
  const prose = await run("prose", { response: "prose" });
  assert.deepEqual([prose.verdict?.status, prose.verdict?.reason], ["failed", "schema_mismatch"]);
  assert.equal(prose.final_text, "prose");
  const matching = await run("matching", { response: '{"answer":"x"}', structured_output: { answer: "x" } });
  assert.equal(matching.verdict?.status, "succeeded");
});

test("an output schema that doesn't compile is refused as invalid_request (#64)", async (t) => {
  const adapter = fakeAdapter();
  const start = t.mock.method(adapter, "start");
  const { manager, request } = await setup(t, adapter);
  const refused = await manager.start({ ...request, output_schema: { $ref: "#/nope" } }, deadline());
  assert.deepEqual(refused, { state: "failed", reason: "invalid_request", field: "output_schema" });
  assert.equal(start.mock.callCount(), 0);
  assert.equal((await manager.list(deadline())).length, 0);
});

const DAY = 86_400_000;
async function pruneStore(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-prune-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const runs = join(stateDir, "runs");
  await mkdir(runs, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const at = (days: number) => now - days * DAY;
  const plant = async (id: string, meta?: Record<string, unknown>) => {
    await mkdir(join(runs, id), { mode: 0o700 });
    if (meta) await writeFile(join(runs, id, "meta.json"), JSON.stringify({ run_id: id, ...meta }));
  };
  const manage = (retain_days = 30, serverId = "pruner", nowAt = now) => new RunManager({
    config: { ...config, policy: { ...config.policy, retain_days } }, adapters: new Map(), stateDir,
    now: () => nowAt, serverId, reconcileOnStart: false, createStore: false,
  });
  const left = async () => (await readdir(runs)).sort();
  return { root, stateDir, runs, at, plant, manage, left };
}

async function waitStore(t: TestContext) {
  const { runs, plant, manage, at } = await pruneStore(t);
  await plant("wait", { state: "running", created_at: 0 });
  const dir = join(runs, "wait");
  const finish = async () => {
    await writeFile(join(dir, "terminal.tmp"), JSON.stringify({ run_id: "wait", state: "succeeded", created_at: 0 }));
    await rename(join(dir, "terminal.tmp"), join(dir, "meta.json"));
  };
  const manager = manage();
  const wait = (after_event?: number, wait_s = 0, until: "event" | "terminal" = "event", deadlineAt = Infinity) =>
    manager.status("wait", { after_event, wait_s, until, deadlineAt });
  return { wait, finish, manager, log: join(dir, "events.ndjson"), now: at(0) };
}

test("until terminal without a cursor returns the line count and no events", async (t) => {
  const { log, wait } = await waitStore(t);
  await writeFile(log, (JSON.stringify({ t: 1, type: "text" }) + "\n").repeat(250));
  const bare = await wait(undefined, 0, "terminal");
  assert.deepEqual([bare?.events, bare?.after_event], [[], 250]);
  const first = await wait(0, 0, "terminal");
  assert.deepEqual([first?.events.length, first?.after_event], [100, 100]);
});

test("a tick reads only the log lines it has not read", async (t) => {
  const { log, manager } = await waitStore(t);
  const call = JSON.stringify({ t: 1, type: "tool_call", name: "read" }) + "\n";
  await writeFile(log, call + call);
  const tail = { cursor: { offset: 0, partial: Buffer.alloc(0) }, activity: progress() };
  assert.equal(await manager.describe("wait", tail), "running, 2 tool calls, last read");
  await writeFile(log, "x".repeat(2 * call.length - 1) + "\n" + call);
  assert.equal(await manager.describe("wait", tail), "running, 3 tool calls, last read");
  // A page counts a damaged line and leaves out a partial last one.
  await writeFile(log, call + "{torn\n" + call + '{"t":2');
  const page = await manager.events("wait", 1, 10);
  assert.deepEqual([page?.events.length, page?.total, page?.next], [1, 3, undefined]);
});

test("consecutive message deltas are one counted entry", async (t) => {
  const { log, wait } = await waitStore(t);
  const types = ["message_delta", "message_delta", "message_delta", "tool_call", "message_delta"];
  await writeFile(log, types.map((type, t) => JSON.stringify({ t, type }) + "\n").join(""));
  const status = await wait(0);
  assert.deepEqual(status?.events, [{ t: 0, type: "message_delta", n: 3 }, { t: 3, type: "tool_call" }, { t: 4, type: "message_delta" }]);
  assert.equal(status?.after_event, 5);
});

test("a poll ends before the tool deadline and keeps progress", async (t) => {
  const { wait, now } = await waitStore(t);
  const status = await wait(undefined, 3, "terminal", now + 2000);
  assert.deepEqual(status?.progress, { tool_calls: 0 });
});

test("incremental wait reads an idle log less than twice", { skip: !linux }, async (t) => {
  const { log, wait } = await waitStore(t);
  const contents = (JSON.stringify({ t: 1, type: "text", text: "a".repeat(200) }) + "\n").repeat(2000);
  await writeFile(log, contents);
  const rchar = async () => Number(/^rchar: (\d+)/m.exec(await readFile("/proc/self/io", "utf8"))![1]);
  const before = await rchar();
  const keepAlive = setInterval(() => {}, 3000);
  t.after(() => clearInterval(keepAlive));
  const status = await wait(2000, 2);
  const bytes = await rchar() - before;
  assert.deepEqual(status?.events, []);
  assert.ok(bytes < 2 * contents.length, `read ${bytes} bytes for a ${contents.length}-byte log`);
});

test("incremental wait doubles its delay to 250ms and resets on change", async () => {
  const { nextDelay } = await import("../src/runs.ts");
  let delay = 25;
  for (const expected of [50, 100, 200, 250, 250]) {
    delay = nextDelay(delay, false);
    assert.equal(delay, expected);
  }
  assert.equal(nextDelay(delay, true), 25);
});

test("incremental wait returns the final append with the terminal state", async (t) => {
  const { wait, log, finish } = await waitStore(t);
  const status = wait(0, 3, "terminal");
  await sleep(75);
  const event = { t: 1, type: "tool_call", name: "read" };
  await appendFile(log, JSON.stringify(event) + "\n");
  await finish();
  const result = await status;
  assert.equal(result?.state, "succeeded");
  assert.deepEqual(result.events, [event]);
});

test("incremental wait resumes by line across chunk and UTF-8 boundaries", async (t) => {
  const { wait, log } = await waitStore(t);
  const prefix = '{"text":"';
  const large = prefix + "a".repeat(65535 - prefix.length) + '界","t":0,"type":"message"}\n';
  const events = Array.from({ length: 104 }, (_, t) => ({ t, type: "message" }));
  const lines = (from: number, to: number) => events.slice(from, to).map(e => JSON.stringify(e) + "\n").join("");
  await writeFile(log, large + lines(1, 102));
  const first = (await wait(0))!;
  assert.deepEqual(first.events, events.slice(0, 100));
  await appendFile(log, lines(102, 104));
  const second = (await wait(first.after_event))!;
  assert.deepEqual(second.events, events.slice(100));
  assert.deepEqual((await wait(second.after_event))?.events, []);
});

test("incremental wait sees a terminal state after two idle seconds", async (t) => {
  const { wait, finish } = await waitStore(t);
  const status = wait(0, 4, "terminal");
  await sleep(2000);
  await finish();
  const published = performance.now();
  assert.equal((await status)?.state, "succeeded");
  assert.ok(performance.now() - published < 1_500);
});

test("a record whose rename fails leaves no .tmp file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-record-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "meta.json"));
  await assert.rejects(atomicMeta(dir, { run_id: "r" } as Meta), { code: "EISDIR" });
  assert.deepEqual(await readdir(dir), ["meta.json"]);
});

test("prune removes only old runs in a persisted terminal state", async (t) => {
  const { root, runs, at, plant, manage, left } = await pruneStore(t);
  for (const state of ["succeeded", "failed", "cancelled", "timed_out"]) {
    await plant(`old-${state}`, { state, created_at: at(60), finished_at: at(40) });
  }
  await plant("old-refused", { state: "failed", refused: true, created_at: at(40) });
  await plant("recent", { state: "succeeded", created_at: at(5), finished_at: at(4) });
  await plant("old-running", { state: "running", created_at: at(60) });
  await plant("old-no-state", { created_at: at(60), finished_at: at(40) });
  await plant("old-odd-state", { state: "done", created_at: at(60), finished_at: at(40) });
  await plant("old-text-time", { state: "succeeded", created_at: "0", finished_at: "0" });
  await plant("old-no-time", { state: "succeeded" });
  await plant("old-null-finish", { state: "succeeded", created_at: at(60), finished_at: null });
  await plant("no-meta");
  await plant("other-id", { state: "succeeded", created_at: at(60), finished_at: at(40) });
  await writeFile(join(runs, "other-id", "meta.json"), JSON.stringify({ run_id: "x", state: "succeeded", finished_at: at(40) }));
  await mkdir(join(runs, "bad.name"));
  await writeFile(join(runs, "bad.name", "meta.json"), JSON.stringify({ run_id: "bad.name", state: "failed", finished_at: at(40) }));
  // A symlink to a real old run, and a run whose meta.json is a symlink to an old terminal record.
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "meta.json"), JSON.stringify({ run_id: "linked-meta", state: "failed", finished_at: at(40) }));
  const outsideDir = join(root, "outside-dir");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "meta.json"), JSON.stringify({ run_id: "linked-dir", state: "failed", finished_at: at(40) }));
  await symlink(outsideDir, join(runs, "linked-dir"));
  await mkdir(join(runs, "linked-meta"));
  await symlink(join(outside, "meta.json"), join(runs, "linked-meta", "meta.json"));

  const manager = manage();
  assert.equal((await manager.prune({ dryRun: true })).runs, 5);
  assert.equal((await left()).length, 17);
  assert.equal((await manager.prune()).runs, 5);
  assert.deepEqual(await left(), [
    "bad.name", "linked-dir", "linked-meta", "no-meta", "old-no-state", "old-no-time", "old-null-finish", "old-odd-state",
    "old-running", "old-text-time", "other-id", "recent",
  ]);
  assert.ok((await readdir(outside)).includes("meta.json"));
  assert.ok((await readdir(outsideDir)).includes("meta.json"));
  assert.equal((await manage(0).prune()).runs, 0);
});

test("prune follows a reloaded retain_days, and two pruners count one run once", async (t) => {
  const { at, plant, manage, left } = await pruneStore(t);
  await plant("ten-days", { state: "succeeded", created_at: at(11), finished_at: at(10) });
  const manager = manage(30);
  assert.equal((await manager.prune()).runs, 0);
  manager.useConfig({ ...config, policy: { ...config.policy, retain_days: 7 } }, new Map());
  assert.equal((await manager.prune()).runs, 1);
  assert.deepEqual(await left(), []);

  for (let i = 0; i < 20; i++) await plant(`race-${i}`, { state: "failed", created_at: at(40), finished_at: at(40) });
  const counts = await Promise.all([manage(30, "a").prune(), manage(30, "b").prune()]);
  assert.equal(counts[0].runs + counts[1].runs, 20);
  assert.deepEqual(await left(), []);
});

test("a symlinked runs folder is not pruned", async (t) => {
  const { root, runs, at, plant, manage, left } = await pruneStore(t);
  for (const id of ["one", "two"]) await plant(id, { state: "succeeded", created_at: at(41), finished_at: at(40) });
  const outside = join(root, "outside");
  await rename(runs, outside);
  await symlink(outside, runs);
  assert.equal((await manage().prune({ dryRun: true })).runs, 0);
  assert.equal((await manage().prune()).runs, 0);
  assert.deepEqual(await left(), ["one", "two"]);
  await rm(runs);
  assert.equal((await manage().prune()).runs, 0, "a missing runs folder counts nothing");
});

test("a prune past its deadline claims nothing", async (t) => {
  const { stateDir, at, plant, left } = await pruneStore(t);
  for (let i = 0; i < 40; i++) await plant(`old-${i}`, { state: "succeeded", created_at: at(41), finished_at: at(40) });
  let clock = at(0);
  const manager = new RunManager({
    config, adapters: new Map(), stateDir, now: () => clock, reconcileOnStart: false, createStore: false,
  });
  let reads = 0;
  patchFs(t, "readFile", (read) => ((path: string, ...rest: []) => {
    if (path.endsWith("/meta.json")) reads++;
    return read(path, ...rest);
  }) as typeof read);
  assert.equal((await manager.prune({ deadlineAt: clock })).runs, 0);
  assert.equal(reads, 0);
  assert.equal((await left()).length, 40);

  // The time runs out during the first claim: that run goes, and no other run of its group is claimed.
  const claims: string[] = [];
  const hooks = { afterClaim: async (id: string) => { claims.push(id); clock += 1000; } };
  assert.equal((await manager.prune({ deadlineAt: clock + 1000, hooks })).runs, 1);
  assert.equal(claims.length, 1);
  assert.equal(reads, 17, "one group of 16, and the second look at the claimed run");
  assert.equal((await left()).length, 39);
});

test("a dry run leaves an orphaned running record untouched", async (t) => {
  const { runs, at, plant, manage } = await pruneStore(t);
  await plant("orphan", {
    state: "running", created_at: at(60), owner: { pid: 999_999_999, start_time: 1, boot_id: "gone" }, server_id: "dead",
  });
  const before = await readFile(join(runs, "orphan", "meta.json"), "utf8");
  assert.equal((await manage().prune({ dryRun: true })).runs, 0);
  assert.equal(await readFile(join(runs, "orphan", "meta.json"), "utf8"), before);
});

async function stateBytes(dir: string): Promise<Record<string, Buffer>> {
  const files: Record<string, Buffer> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files[path] = await readFile(path);
    }
  }
  return files;
}

/** Wraps one function of node:fs/promises for every module until the test ends: the prune functions have no seam of their own. */
function patchFs<K extends "readFile" | "rename">(
  t: TestContext, name: K, wrap: (original: typeof fsPromises[K]) => typeof fsPromises[K],
) {
  const original = fsPromises[name];
  t.after(() => { fsPromises[name] = original; syncBuiltinESMExports(); });
  fsPromises[name] = wrap(original);
  syncBuiltinESMExports();
}

async function confirmedPruneStore(t: TestContext) {
  const store = await pruneStore(t);
  const { stateDir, runs, at, plant } = store;
  const oldRun = (id: string) => plant(id, { state: "succeeded", created_at: at(41), finished_at: at(40) });
  const updateRun = (dir: string, id: string, fields: Record<string, unknown>) =>
    writeFile(join(dir, "meta.json"), JSON.stringify({ run_id: id, state: "succeeded", finished_at: at(40), ...fields }));
  const batch = join(stateDir, "batches", "batch.json");
  const preview = join(stateDir, "config-previews", "preview.json");
  const seedBatch = async (runId?: string) => {
    await mkdir(dirname(batch), { recursive: true });
    await writeFile(batch, JSON.stringify({
      batch_id: "batch", created_at: at(40), members: runId ? [{ run_id: runId }] : [],
    }));
  };
  const seedPreview = async () => {
    await mkdir(dirname(preview));
    await writeFile(preview, JSON.stringify({
      patch: {}, sha256_of_base_bytes: "0".repeat(64), loosening: [], created_at: new Date(at(1)).toISOString(),
    }));
  };
  const tokenFor = async (manager = store.manage()) => ({
    kind: "runs-prune" as const, created_at: new Date(at(0)).toISOString(), items: await manager.previewPrune(),
  });
  const inode = async (id: string) => (await lstat(join(runs, id))).ino;
  return { ...store, oldRun, updateRun, batch, preview, seedBatch, seedPreview, tokenFor, inode };
}

test("prune preview binds eligible items and leaves state bytes unchanged", async (t) => {
  const { stateDir, runs, at, oldRun, plant, manage, seedBatch, seedPreview, batch, preview } = await confirmedPruneStore(t);
  await oldRun("old");
  await plant("orphan", {
    state: "running", created_at: at(60), owner: { pid: 999_999_999, start_time: 1, boot_id: "gone" }, server_id: "dead",
  });
  await seedBatch("old");
  await seedPreview();
  const before = await stateBytes(stateDir);
  const items = await manage().previewPrune();
  const { dev, ino } = await lstat(join(runs, "old"));
  assert.deepEqual(items, [
    { kind: "run", id: "old", dev, ino, finished_at: at(40) },
    { kind: "batch", id: "batch", sha256: createHash("sha256").update(before[batch]).digest("hex") },
    { kind: "preview", id: "preview", sha256: createHash("sha256").update(before[preview]).digest("hex") },
  ]);
  assert.deepEqual(await stateBytes(stateDir), before);
  const id = await saveCleanupToken(stateDir, "runs-prune", items, at(0));
  const after = await stateBytes(stateDir);
  const tokenPath = join(stateDir, "cleanup-previews", `${id}.json`);
  assert.ok(after[tokenPath]);
  delete after[tokenPath];
  assert.deepEqual(after, before);
  await rm(stateDir, { recursive: true });
  assert.deepEqual(await manage().previewPrune(), []);
  assert.equal(existsSync(stateDir), false);
});

test("confirmed prune deletes exactly the token items", async (t) => {
  const { stateDir, at, oldRun, plant, manage, left, seedBatch, seedPreview, batch, preview, tokenFor } = await confirmedPruneStore(t);
  await plant("old", { state: "failed", created_at: at(40) });
  await plant("later", { state: "succeeded", finished_at: at(29) });
  await seedBatch("old");
  await seedPreview();
  const active = join(stateDir, "active");
  await mkdir(active);
  await writeFile(join(active, "old"), "");
  const token = await tokenFor();
  const id = await saveCleanupToken(stateDir, token.kind, token.items, at(0));
  const used = await useCleanupToken(stateDir, id, token.kind, at(0));
  assert.ok("token" in used);
  await oldRun("unlisted");
  const manager = manage(30, "pruner", at(-2));
  const result = await manager.pruneConfirmed(used.token);
  assert.deepEqual(result, { runs: 1, batches: 1, previews: 1, total: 3, left: [] });
  assert.deepEqual(await left(), ["later", "unlisted"]);
  for (const path of [batch, preview]) assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(active, "old")), true);
  if (linux) {
    await manager.reconcile();
    assert.equal(existsSync(join(active, "old")), false);
  }
});

for (const hook of ["afterClaim", "afterCheck", "afterCommit"] as const) {
  test(`automatic prune preserves a confirmed claim during ${hook}`, async (t) => {
    const { oldRun, manage, tokenFor, left } = await confirmedPruneStore(t);
    await oldRun("old");
    let claim = "";
    let survived = false;
    const interleave = async () => {
      await manage().prune();
      survived = existsSync(claim);
    };
    const result = await manage().pruneConfirmed(await tokenFor(), {
      async afterClaim(_id, path) {
        claim = path;
        if (hook === "afterClaim") await interleave();
      },
      afterCheck: hook === "afterCheck" ? interleave : undefined,
      afterCommit: hook === "afterCommit" ? interleave : undefined,
    });
    assert.equal(survived, true, "the automatic prune must leave the live claim in place");
    assert.equal(result.runs, 1);
    assert.deepEqual(await left(), []);
  });
}

for (const mode of ["confirmed", "automatic"] as const) {
  test(`${mode} prune preserves the active marker of a replacement run`, async (t) => {
    const { oldRun, plant, stateDir, manage, tokenFor, left } = await confirmedPruneStore(t);
    await oldRun("old");
    const active = join(stateDir, "active");
    await mkdir(active);
    const marker = join(active, "old");
    const manager = manage();
    const hooks = {
      async afterClaim() {
        await plant("old", { state: "running" });
        await writeFile(marker, "");
      },
    };
    const result = mode === "confirmed"
      ? await manager.pruneConfirmed(await tokenFor(), hooks)
      : await manager.prune({ hooks });
    assert.equal(result.runs, 1);
    assert.deepEqual(await left(), ["old"]);
    assert.equal(existsSync(marker), true);
  });
}

test("automatic prune puts a run and a batch back when the claim commit fails", async (t) => {
  const { stateDir, oldRun, manage, batch, seedBatch, left } = await confirmedPruneStore(t);
  await oldRun("old");
  await seedBatch();
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => { written.push(String(chunk)); return true; });
  const result = await manage().prune({ hooks: {
    afterCheck: () => rm(join(stateDir, "prune-owners"), { recursive: true }),
  } });
  assert.deepEqual(result, { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual(await left(), ["old"]);
  assert.deepEqual(await readdir(dirname(batch)), ["batch.json"]);
  assert.ok(written.includes("agent-mcp: could not recheck or commit run prune claim\n"));
  assert.ok(written.includes("agent-mcp: could not recheck or commit file prune claim\n"));
});

test("automatic prune releases its owner after a delete, a lost claim and a put-back, and stops without an owner", async (t) => {
  const { stateDir, oldRun, manage, left } = await confirmedPruneStore(t);
  const owners = join(stateDir, "prune-owners");
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => { written.push(String(chunk)); return true; });
  await oldRun("a");
  await oldRun("b");
  // The first claim removes the other run, so its rename finds nothing.
  const lost = await manage().prune({ hooks: {
    afterClaim: (id) => rm(join(stateDir, "runs", id === "a" ? "b" : "a"), { recursive: true, force: true }),
  } });
  assert.equal(lost.runs, 1);
  assert.deepEqual(await left(), []);
  assert.deepEqual(await readdir(owners), []);
  assert.deepEqual(written, []);

  await oldRun("a");
  await oldRun("b");
  const failed = await manage().prune({ hooks: { afterCheck: () => { throw new Error("no"); } } });
  assert.equal(failed.runs, 0);
  assert.deepEqual((await left()).sort(), ["a", "b"]);
  assert.deepEqual(await readdir(owners), []);

  await rm(owners, { recursive: true });
  await writeFile(owners, "");
  written.length = 0;
  assert.equal((await manage().prune()).runs, 0);
  assert.deepEqual((await left()).sort(), ["a", "b"]);
  assert.equal(written.filter((line) => line === "agent-mcp: could not publish prune owner\n").length, 1);
});

test("confirmed prune refuses changed bindings before claiming anything", async (t) => {
  for (const scenario of ["new inode", "changed finish", "larger retain_days", "gone", "unfinished", "batch bytes", "batch member unfinished"]) {
    await t.test(scenario, async (subtest) => {
      const { stateDir, runs, at, oldRun, plant, updateRun, manage, batch, seedBatch, tokenFor } = await confirmedPruneStore(subtest);
      await oldRun("keep");
      await oldRun("target");
      await plant("member", { state: "succeeded", finished_at: at(4) });
      await seedBatch("member");
      const token = await tokenFor();
      const target = join(runs, "target");
      switch (scenario) {
        case "new inode":
          await rename(target, join(stateDir, "previous"));
          await oldRun("target");
          break;
        case "changed finish": await updateRun(target, "target", { finished_at: at(39) }); break;
        case "gone": await rm(target, { recursive: true }); break;
        case "unfinished": await updateRun(target, "target", { state: "running" }); break;
        case "batch bytes": await appendFile(batch, "\n"); break;
        case "batch member unfinished": await updateRun(join(runs, "member"), "member", { state: "running" }); break;
      }
      const before = await stateBytes(stateDir);
      const result = await manage(scenario === "larger retain_days" ? 41 : 30).pruneConfirmed(token);
      const id = scenario.startsWith("batch") ? "batch" : scenario === "larger retain_days" ? "keep" : "target";
      assert.match(result.reason ?? "", new RegExp(`^${id}: .+; nothing was removed$`));
      assert.deepEqual([result.runs, result.batches, result.previews, result.left], [0, 0, 0, []]);
      assert.deepEqual(await stateBytes(stateDir), before);
    });
  }
});

test("confirmed prune rolls back the original inodes on a failed recheck or ENOENT", async (t) => {
  for (const vanished of [false, true]) {
    await t.test(vanished ? "third source vanished" : "second claim changed", async (subtest) => {
      const { runs, oldRun, updateRun, manage, left, inode, tokenFor } = await confirmedPruneStore(subtest);
      const ids = ["first", "second", "third", "untouched"];
      for (const id of ids) await oldRun(id);
      const before = await Promise.all(ids.map(inode));
      const claimed: string[] = [];
      const result = await manage().pruneConfirmed(await tokenFor(), {
        async afterClaim(id, path) {
          claimed.push(id);
          if (vanished && id === "second") await rm(join(runs, "third"), { recursive: true });
          if (!vanished && id === "second") await updateRun(path, id, { state: "running" });
        },
      });
      assert.match(result.reason ?? "", vanished ? /^third: .+; nothing was removed$/ : /^second: .+; nothing was removed$/);
      assert.equal(result.runs, 0);
      assert.deepEqual(result.left, []);
      assert.deepEqual(claimed, ids.slice(0, 2));
      const remaining = vanished ? ids.filter((id) => id !== "third") : ids;
      assert.deepEqual(await left(), remaining);
      assert.deepEqual(await Promise.all(remaining.map(inode)), remaining.map((id) => before[ids.indexOf(id)]));
    });
  }
});

for (const mode of ["confirmed", "automatic"] as const) {
  for (const nonempty of [false, true]) {
    test(`${mode} prune rollback keeps the ${nonempty ? "non-empty" : "empty"} replacement folder`, async (t) => {
      const { runs, oldRun, plant, updateRun, manage, tokenFor, inode } = await confirmedPruneStore(t);
      await oldRun("old");
      const originalInode = await inode("old");
      const original = join(runs, "old");
      let claim = "";
      let replacementInode = 0;
      const hooks = {
        async afterClaim(id: string, path: string) {
          claim = path;
          await plant(id, nonempty ? { state: "running" } : undefined);
          replacementInode = await inode(id);
          await updateRun(path, id, { state: "running" });
        },
      };
      const stderr = t.mock.method(process.stderr, "write", () => true);
      const manager = manage();
      if (mode === "confirmed") {
        const result = await manager.pruneConfirmed(await tokenFor(), hooks);
        assert.equal(result.runs, 0);
        assert.deepEqual(result.left, [{ id: "old", path: claim }]);
      } else {
        assert.equal((await manager.prune({ hooks })).runs, 0);
        assert.deepEqual(stderr.mock.calls.map(({ arguments: args }) => args[0]), [
          `agent-mcp: prune left ${claim} in place (failed to put back claim)\n`,
        ]);
      }
      assert.equal(await inode("old"), replacementInode);
      assert.deepEqual(await readdir(original), nonempty ? ["meta.json"] : []);
      assert.equal((await lstat(claim)).ino, originalInode);
      await rm(original, { recursive: true });
      assert.equal((await manager.prune()).runs, 0);
      assert.equal(await inode("old"), originalInode);
      assert.equal(existsSync(claim), false);
    });
  }

  for (const timing of ["before", "after"] as const) {
    test(`${mode} prune keeps an eligible replacement placed ${timing} the claim`, async (t) => {
      const { stateDir, runs, oldRun, manage, tokenFor, inode, left } = await confirmedPruneStore(t);
      await oldRun("old");
      const originalInode = await inode("old");
      const manager = manage();
      const token = await tokenFor(manager);
      let replacementInode = 0;
      const replace = async () => {
        await oldRun("old");
        replacementInode = await inode("old");
      };
      if (timing === "before") {
        // Swap after the eligibility read has bound the original inode: just before the rename that claims the run.
        patchFs(t, "rename", (move) => async (from, to) => {
          if (from === join(runs, "old") && !replacementInode) {
            await move(from, join(stateDir, "previous"));
            await replace();
          }
          return move(from, to);
        });
      }
      const hooks = { afterClaim: timing === "after" ? replace : undefined };
      const result = mode === "confirmed"
        ? await manager.pruneConfirmed(token, hooks)
        : await manager.prune({ hooks });
      assert.equal(result.runs, timing === "before" ? 0 : 1);
      assert.notEqual(replacementInode, originalInode);
      assert.equal(await inode("old"), replacementInode);
      assert.deepEqual(await left(), ["old"]);
    });
  }
}

test("confirmed prune preserves a batch replacement and reports the failed put-back", async (t) => {
  const { at, oldRun, plant, updateRun, runs, seedBatch, batch, manage, left, tokenFor } = await confirmedPruneStore(t);
  await oldRun("old");
  await plant("member", { state: "succeeded", finished_at: at(4) });
  await seedBatch("member");
  const original = await readFile(batch, "utf8");
  const result = await manage().pruneConfirmed(await tokenFor(), {
    async afterClaim(id) {
      if (id !== "batch") return;
      await writeFile(batch, "replacement");
      await updateRun(join(runs, "member"), "member", { state: "running" });
    },
  });
  assert.equal(result.reason, "batch: batch is no longer eligible");
  assert.equal(result.left.length, 1);
  const [claim] = result.left;
  assert.equal(claim.id, "batch");
  assert.equal(dirname(claim.path), dirname(batch));
  assert.match(claim.path, /\/\.pruning-batch-.*\.json$/);
  assert.equal(await readFile(claim.path, "utf8"), original);
  assert.equal(await readFile(batch, "utf8"), "replacement");
  assert.deepEqual(await left(), ["member", "old"]);
});

test("confirmed prune reports a failed delete and removes later claims", { skip: process.getuid?.() === 0 }, async (t) => {
  const { runs, oldRun, seedBatch, batch, manage, left, tokenFor } = await confirmedPruneStore(t);
  await oldRun("old");
  await seedBatch();
  const locked = join(runs, "old", "locked");
  await mkdir(locked);
  await writeFile(join(locked, "file"), "x");
  let claimedLocked = locked;
  // Restore permissions before pruneStore's cleanup, even if the assertions fail.
  try {
    const result = await manage().pruneConfirmed(await tokenFor(), {
      async afterClaim(id, path) {
        if (id !== "old") return;
        claimedLocked = join(path, "locked");
        await chmod(claimedLocked, 0o555);
      },
    });
    assert.deepEqual(result, {
      runs: 0, batches: 1, previews: 0, total: 2, left: [{ id: "old", path: dirname(claimedLocked) }],
    });
    const [claim] = await left();
    assert.match(claim, /^\.pruning-old-/);
    assert.deepEqual(await readdir(dirname(batch)), []);
  } finally {
    await chmod(claimedLocked, 0o700).catch(() => {});
  }
});

test("server prune expires cleanup tokens even when run retention is disabled", async (t) => {
  const { stateDir, at, manage } = await pruneStore(t);
  const items = [{ kind: "run", id: "old" }];
  const stale = await saveCleanupToken(stateDir, "runs-prune", items, at(0) - CLEANUP_TOKEN_MS - 1);
  const fresh = await saveCleanupToken(stateDir, "runs-prune", items, at(0) - CLEANUP_TOKEN_MS);
  const dir = join(stateDir, "cleanup-previews");
  const manager = manage(0);
  assert.deepEqual(await manager.prune({ dryRun: true }), { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual((await readdir(dir)).sort(), [stale + ".json", fresh + ".json"].sort());
  assert.deepEqual(await manager.prune(), { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual(await readdir(dir), [fresh + ".json"]);
});

test("an implement run that changes files stores its diff; one that changes nothing does not", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  let write = true;
  adapter.start = async (spec, sink) => {
    if (write) await writeFile(join(spec.cwd, "changed.txt"), "DIFF-LINE\n");
    return start(spec, sink);
  };
  const { root, cwd, manager, request } = await setup(t, adapter);
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
  await statusIs(manager, id, "succeeded");
  const result = await manager.result(id, deadline());
  assert.equal(result?.diff, `agent-mcp://runs/${id}/diff`);
  const diff = await manager.diffText(id);
  assert.match(diff ?? "", /^diff --git a\/changed\.txt b\/changed\.txt$/m);
  assert.match(diff ?? "", /^\+DIFF-LINE$/m);
  const file = join(root, "state", "runs", id, "diff.patch");
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  write = false;
  await git(linked, "add", "changed.txt");
  await git(linked, "commit", "-m", "keep");
  const quiet = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
  await statusIs(manager, quiet, "failed"); // empty_diff: an implement run that changes nothing
  assert.equal((await manager.result(quiet, deadline()))?.diff, undefined);
  assert.equal(await manager.diffText(quiet), undefined);
  assert.equal(await manager.diffText("bad.id"), undefined);
});

test("an implement result gives the size of its change (features-caller:7)", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  let change: (cwd: string) => Promise<unknown> = async () => {};
  adapter.start = async (spec, sink) => {
    await change(spec.cwd);
    return start(spec, sink);
  };
  const { root, cwd, manager, request, stateDir } = await setup(t, adapter);
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await writeFile(join(cwd, "a.txt"), "1\n2\n3\n");
  await writeFile(join(cwd, "moved"), "same content\n");
  await writeFile(join(cwd, "blob"), Buffer.from([0, 1, 2]));
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const run = async (next: typeof change, state: RunState = "succeeded") => {
    change = next;
    const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
    await statusIs(manager, id, state);
    const result = await manager.result(id, deadline());
    const file = join(stateDir, "runs", id, "diff.patch");
    const bytes = result?.diff ? (await stat(file)).size : 0;
    await git(linked, "add", ".");
    await git(linked, "commit", "--allow-empty", "-m", "keep");
    return { id, file, bytes, size: result?.diff_size };
  };

  const edit = await run((at) => writeFile(join(at, "a.txt"), "1\n3\n4\n5\n6\n"));
  assert.deepEqual(edit.size, { added: 3, deleted: 1, bytes: edit.bytes });
  const binary = await run(async (at) => {
    await rename(join(at, "moved"), join(at, "renamed"));
    await writeFile(join(at, "blob"), Buffer.from([0, 9, 9, 9]));
  });
  assert.deepEqual(binary.size, { added: 0, deleted: 0, bytes: binary.bytes });
  const big = await run((at) => writeFile(join(at, "big"), `${"x".repeat(60)}\n`.repeat(20_000)));
  assert.deepEqual(big.size, { added: 20_000, deleted: 0, bytes: big.bytes, cut: true });
  assert.equal((await run(async () => {}, "failed")).size, undefined);

  // A file of exactly 1 MiB is whole; a failed read or git call gives no size.
  const tree = await git(linked, "rev-parse", "HEAD^{tree}");
  const same = { workspace_unverified: false as const, branch: null, head: null, tree, indexTree: tree, indexEmpty: true };
  const exact = join(root, "exact.patch");
  await writeFile(exact, "x".repeat(1_048_576));
  assert.deepEqual(await diffSize(linked, same, same, exact), { added: 0, deleted: 0, bytes: 1_048_576 });
  assert.equal(await diffSize(linked, same, same, join(root, "missing")), undefined);
  assert.equal(await diffSize(root, same, same, exact), undefined);

  const metaFile = join(stateDir, "runs", edit.id, "meta.json");
  const { diff_size, ...older } = JSON.parse(await readFile(metaFile, "utf8"));
  assert.deepEqual(diff_size, edit.size);
  await writeFile(metaFile, JSON.stringify(older));
  const read = await manager.result(edit.id, deadline());
  assert.ok(read?.diff && !("diff_size" in read));
});

/** Every name in a repository's object store. */
const storedObjects = async (cwd: string) => (await readdir(join(cwd, ".git", "objects"), { recursive: true })).sort();

test("a run adds no object to the repository and leaves no objects folder", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  const during: boolean[] = [];
  adapter.start = async (spec, sink) => {
    during.push(existsSync(join(spec.runDir, "objects")));
    if (spec.kind === "implement") await writeFile(join(spec.cwd, "new.txt"), "NEW-LINE\n");
    return start(spec, sink);
  };
  const { root, cwd, manager, stateDir, request } = await setup(t, adapter);
  const linked = await linkedWorktree(root, cwd);
  await writeFile(join(cwd, "untracked.txt"), "untracked\n");
  const before = await storedObjects(cwd);
  const ask = idOf(await manager.start(request, deadline()));
  await statusIs(manager, ask, "succeeded");
  assert.deepEqual(await storedObjects(cwd), before, "ask");
  const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.deepEqual(await storedObjects(cwd), before, "implement");
  assert.deepEqual((await manager.result(id, deadline()))?.changed_files, [{ status: "A", path: "new.txt" }]);
  assert.match(await readFile(join(stateDir, "runs", id, "diff.patch"), "utf8"), /^\+NEW-LINE$/m);
  assert.deepEqual(during, [true, true]);
  for (const run of [ask, id]) assert.equal(existsSync(join(stateDir, "runs", run, "objects")), false);
});

test("an objects folder that cannot be removed does not cost the run its result", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  let locked = "";
  adapter.start = async (spec, sink) => {
    locked = join(spec.runDir, "objects", "locked");
    await mkdir(join(locked, "child"), { recursive: true });
    await chmod(locked, 0o500);
    return start(spec, sink);
  };
  const { cwd, manager, request } = await setup(t, adapter);
  await git(cwd, "init", "-b", "base");
  const id = idOf(await manager.start(request, deadline()));
  const { state } = await until(async () => (await manager.get(id))!, ({ state }) => !["queued", "running"].includes(state));
  assert.equal(existsSync(join(locked, "child")), true);
  await chmod(locked, 0o700);
  assert.equal(state, "succeeded");
});

test("captureDiff keeps exactly 1 MiB whole, cuts more with a marker, and leaves nothing on failure", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-diff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const MiB = 1_048_576;
  const exact = join(root, "exact.patch");
  assert.equal(await captureDiff(["sh", "-c", `head -c ${MiB} /dev/zero | tr '\\0' x`], exact), true);
  const whole = await readFile(exact, "utf8");
  assert.equal(whole.length, MiB);
  assert.ok(!whole.includes("truncated"));
  assert.equal((await stat(exact)).mode & 0o777, 0o600);

  const over = join(root, "over.patch");
  assert.equal(await captureDiff(["sh", "-c", `head -c ${MiB * 3} /dev/zero | tr '\\0' x`], over), true);
  const cut = await readFile(over, "utf8");
  assert.ok(cut.endsWith("\n# agent-mcp: diff truncated at 1 MiB\n"));
  assert.equal(cut.length, MiB + "\n# agent-mcp: diff truncated at 1 MiB\n".length);

  const failed = join(root, "failed.patch");
  assert.equal(await captureDiff(["sh", "-c", "printf partial; exit 3"], failed), false);
  assert.equal(await captureDiff([join(root, "no-such-binary")], failed), false);
  // The shell exits 3 while its background writer overflows the cap: a failure, not a truncation.
  assert.equal(await captureDiff(["sh", "-c", `(head -c ${MiB * 2} /dev/zero | tr '\\0' x) & exit 3`], failed), false);
  assert.deepEqual((await readdir(root)).sort(), ["exact.patch", "over.patch"]);
});

test("a run prune can't remove is not counted, and a later pass clears the leftover claim", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const { runs, at, plant, manage, left } = await pruneStore(t);
  await plant("stuck", { state: "failed", created_at: at(60), finished_at: at(40) });
  const locked = join(runs, "stuck", "locked");
  await mkdir(locked);
  await writeFile(join(locked, "file"), "x");
  await chmod(locked, 0o500);
  const manager = manage();
  assert.equal((await manager.prune()).runs, 0);
  const [claim] = await left();
  assert.match(claim ?? "", /^\.pruning-stuck-/);
  await chmod(join(runs, claim!, "locked"), 0o700);
  assert.equal((await manager.prune({ dryRun: true })).runs, 0);
  assert.equal((await left()).length, 1, "a dry run leaves the claim alone");
  assert.equal((await manager.prune()).runs, 0);
  assert.deepEqual(await left(), []);
});

/** A main checkout on `main` and a manager whose worktree root and state are in the test's directory (#34). */
async function mainCheckout(t: TestContext, adapter: Adapter, policy: Record<string, unknown> = {}, worktrees: Record<string, unknown> = {}) {
  const context = await setup(t, adapter);
  const { root, cwd, manager, adapters } = context;
  await git(cwd, "init", "-b", "main");
  await writeFile(join(cwd, "tracked.txt"), "tracked\n");
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-m", "base");
  const trees = join(root, "trees");
  manager.useConfig(configSchema.parse({ ...config, worktrees: { root: trees, ...worktrees }, policy: { ...config.policy, ...policy } }), adapters);
  const branches = () => git(cwd, "branch", "--list", "agent/*");
  const records = async () => (await readdir(join(context.stateDir, "worktrees")).catch(() => [])).length;
  return { ...context, trees, branches, records };
}

test("implement with worktree creates one from the main checkout and runs there", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await writeFile(join(spec.cwd, "changed.txt"), "work\n");
    return start(spec, sink);
  };
  const { cwd, manager, request, trees } = await mainCheckout(t, adapter);
  const started = await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline());
  const id = idOf(started);
  assert.ok(!("dry_run" in started) && "worktree" in started && started.worktree, "the immediate reply names the worktree");
  const { path, branch } = started.worktree;
  assert.equal(branch, `agent/implement-${id.slice(0, 8)}`);
  assert.ok(path.startsWith(trees));
  await statusIs(manager, id, "succeeded");
  const result = await manager.result(id, deadline());
  assert.deepEqual(result?.worktree, { path, branch });
  assert.deepEqual(result?.changed_files, [{ status: "A", path: "changed.txt" }]);
  assert.equal(await git(path, "diff", "--cached", "--name-only"), "");
  assert.equal(await git(cwd, "status", "--porcelain"), "", "the source checkout is unchanged");
  assert.equal(await git(cwd, "branch", "--show-current"), "main");
});

test("the immediate reply names the worktree while the run is still running", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay, "--sleep", "1000"] });
  const { manager, request } = await mainCheckout(t, adapter);
  const started = await manager.start({ ...request, kind: "implement", worktree: "HEAD", wait_s: 0 }, deadline());
  assert.ok(!("dry_run" in started) && "state" in started && ["queued", "running"].includes(started.state), JSON.stringify(started));
  assert.ok(!("dry_run" in started) && "worktree" in started && started.worktree?.branch.startsWith("agent/implement-"));
});

test("worktree is refused for ask and review, from a protected checkout, and rolled back after a later refusal", { skip: !linux }, async (t) => {
  const { root, cwd, manager, request, adapters, branches, records, trees } = await mainCheckout(t, fakeAdapter());
  for (const kind of ["ask", "review"] as const) {
    const refused = await manager.start({ ...request, kind, worktree: "HEAD" }, deadline());
    assert.equal("reason" in refused && refused.reason, "worktree_unsupported", kind);
  }
  const guarded = configSchema.parse({ ...config, worktrees: { root: trees }, policy: { ...config.policy, protected_paths: [cwd] } });
  manager.useConfig(guarded, adapters);
  const protectedRun = await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline());
  assert.equal("reason" in protectedRun && protectedRun.reason, "protected_path");
  manager.useConfig(configSchema.parse({
    ...config, worktrees: { root: trees },
    policy: { ...config.policy, required_guards: { agy: [{ path: join(root, "absent"), kind: "file" }] } },
  }), adapters);
  const guardRun = await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline());
  assert.equal("reason" in guardRun && guardRun.reason, "guard_missing");
  assert.ok(!("worktree" in guardRun));
  assert.equal(await branches(), "");
  assert.equal(await records(), 0);
  assert.deepEqual(await readdir(join(trees, "workspace", "agent")).catch(() => []), []);
  assert.equal(await git(cwd, "worktree", "list", "--porcelain").then((list) => list.split("\n\n").length), 1);
});

test("a copied secret stays out of the run's tree and diff, even when the child unignores it", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await writeFile(join(spec.cwd, ".gitignore"), "");
    await writeFile(join(spec.cwd, "changed.txt"), "work\n");
    return start(spec, sink);
  };
  const { cwd, manager, request } = await mainCheckout(t, adapter, {}, { copy: [".env"] });
  await writeFile(join(cwd, ".gitignore"), ".env\n");
  await git(cwd, "add", ".gitignore");
  await git(cwd, "commit", "-m", "ignore");
  await writeFile(join(cwd, ".env"), "SECRET-VALUE\n");
  const id = idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline()));
  await statusIs(manager, id, "succeeded");
  const result = await manager.result(id, deadline());
  assert.deepEqual(result?.changed_files?.map(({ path }) => path).sort(), [".gitignore", "changed.txt"]);
  assert.ok(!(await manager.diffText(id) ?? "").includes("SECRET-VALUE"));
});

test("git commands for the diff never see API keys", { skip: !linux }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.AGENT_MCP_TEST_API_KEY = "LEAK";
  t.after(() => { delete process.env.AGENT_MCP_TEST_API_KEY; });
  const out = join(root, "env.patch");
  assert.equal(await captureDiff(["sh", "-c", "printenv AGENT_MCP_TEST_API_KEY; echo done"], out), true);
  assert.equal(await readFile(out, "utf8"), "done\n");
});

test("review_by is refused before anything starts, and an unknown value is never recorded", async (t) => {
  const capture = await mkdtemp(join(tmpdir(), "agent-mcp-capture-"));
  t.after(() => rm(capture, { recursive: true, force: true }));
  const { manager, request, adapters } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--capture", capture] }));
  const marker = "REVIEW-BY-MARKER-7f3a";
  adapters.set("codex", fakeAdapter({ args: ["--replay", replay, "--capture", capture] }));
  adapters.set("off", fakeAdapter());
  manager.useConfig(configSchema.parse({ ...config, backends: { agy: { enabled: true }, off: { enabled: false } } }), adapters);
  const cases: [Partial<RunRequest>, string][] = [
    [{ kind: "ask", review_by: "codex" }, "review_unsupported"],
    [{ kind: "implement", review_by: "agy" }, "review_same_backend"],
    [{ kind: "implement", review_by: marker }, "review_backend_unavailable"],
    [{ kind: "implement", review_by: "off" }, "review_backend_unavailable"],
  ];
  for (const [input, reason] of cases) {
    const refused = await manager.start({ ...request, ...input }, deadline());
    assert.equal("reason" in refused && refused.reason, reason, JSON.stringify(input));
    assert.ok(!JSON.stringify(refused).includes(marker));
  }
  assert.equal(existsSync(join(capture, "spawns")), false, "no backend started");
  const runs = await manager.list(deadline());
  assert.equal(runs.length, 4);
  assert.ok(!JSON.stringify(runs).includes(marker), "runs_list never echoes an unknown review_by");
  assert.match(JSON.stringify(runs), /"review_by":"codex"/, "a known reviewer is recorded");
  for (const run of runs) assert.ok(!JSON.stringify(await manager.result(run.run_id, deadline())).includes(marker));
});

type Spec = Parameters<Adapter["start"]>[0];
/** Answers of a fake run replaced by a fixed text, so implementer and reviewer can be told apart. */
function answering(adapter: Adapter, text: string, before?: (spec: Spec) => Promise<void>) {
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await before?.(spec);
    const handle = await start(spec, sink);
    return { ...handle, done: handle.done.then((outcome) => ({ ...outcome, final_text: text })) };
  };
  return adapter;
}

/** An agy implementer in a linked worktree that writes a file, and a fake codex reviewer (#35). */
async function chained(t: TestContext, options: {
  reviewer?: string[]; policy?: Record<string, unknown>; write?: boolean; edit?: (cwd: string) => Promise<void>; writeMeta?: typeof atomicMeta;
  stopBudget?: typeof PATIENT_STOP;
} = {}) {
  const implementer = answering(fakeAdapter({ args: ["--replay", replay] }), "IMPLEMENTER-ANSWER", async (spec) => {
    if (options.edit) await options.edit(spec.cwd);
    else if (options.write !== false) await writeFile(join(spec.cwd, "changed.txt"), "CHANGE-LINE\n");
  });
  const context = await setup(t, implementer, {
    ...(options.writeMeta && { writeMeta: options.writeMeta }), stopBudget: options.stopBudget,
  });
  const { root, cwd, manager, adapters } = context;
  const specs: Spec[] = [];
  const reviewer = answering(fakeAdapter({ args: ["--replay", replay, ...(options.reviewer ?? [])] }), "REVIEW-FINDINGS",
    async (spec) => { specs.push(spec); });
  adapters.set("codex", reviewer);
  const policy = { ...config.policy, ...options.policy };
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } }, policy,
    roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
  }), adapters);
  const linked = join(root, "linked");
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
  const input: RunRequest = { ...context.request, kind: "implement", cwd: linked, review_by: "codex" };
  return { ...context, linked, lock, reviewer, specs, input, policy };
}

test("a change that cannot be listed or saved is never called no_diff (#222)", { skip: !linux }, async (t) => {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-git-"));
  const real = (await exec("sh", ["-c", "command -v git"])).stdout.trim();
  const path = process.env.PATH;
  t.after(async () => { process.env.PATH = path; await rm(bin, { recursive: true, force: true }); });
  const run = async (broken: string) => {
    const { manager, input, specs, stateDir } = await chained(t);
    await writeFile(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${broken} "*) exit 1;; esac\nexec '${real}' "$@"\n`, { mode: 0o700 });
    process.env.PATH = `${bin}:${path}`;
    const id = idOf(await manager.start(input, deadline()));
    const { state } = await until(async () => (await manager.get(id))!, ({ state }) => !["queued", "running", "reviewing"].includes(state));
    process.env.PATH = path;
    assert.equal(state, "succeeded");
    const result = (await manager.result(id, deadline())) as Record<string, any>;
    const events = await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8");
    return { result, events, reviews: specs.length };
  };
  const unlisted = await run("--name-status");
  assert.deepEqual(unlisted.result.changed_files, []);
  assert.match(unlisted.events, /"type":"warning","text":"changed_files_unavailable"/);
  assert.equal(unlisted.reviews, 1);
  assert.equal(unlisted.result.review.state, "succeeded");
  assert.match(unlisted.result.diff, /\/diff$/);
  const unsaved = await run("--no-textconv");
  assert.deepEqual(unsaved.result.changed_files, [{ status: "A", path: "changed.txt" }]);
  assert.match(unsaved.events, /"type":"warning","text":"diff_unavailable"/);
  assert.equal(unsaved.reviews, 0);
  assert.deepEqual(unsaved.result.review, { state: "skipped", reason: "diff_unavailable" });
  assert.equal(unsaved.result.diff, undefined);
});

test("a change list over 1 MiB is returned, saved and reviewed (#222)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const names = Array.from({ length: 4600 }, (_, i) => `${String(i).padStart(5, "0")}${"n".repeat(230)}`);
  const { manager, input, specs } = await chained(t, { edit: async (dir) => { for (const name of names) writeFileSync(join(dir, name), ""); } });
  const id = idOf(await manager.start(input, deadline()));
  await until(async () => (await manager.get(id))!.state, (state) => !["queued", "running", "reviewing"].includes(state));
  const result = (await manager.result(id, deadline())) as Record<string, any>;
  assert.deepEqual([result.verdict.status, result.review.state, specs.length], ["succeeded", "succeeded", 1]);
  assert.equal(result.changed_files.length, names.length);
  assert.match(result.diff, /\/diff$/);
});

test("the saved patch covers the whole repository whatever the git diff settings (#222)", { skip: !linux }, async (t) => {
  const inner = (dir: string) => join(dir, "..", "inner");
  const { manager, input, linked, cwd } = await chained(t, { edit: async (dir) => {
    await writeFile(join(dir, "..", "top.txt"), "TOP-LINE\n");
    await git(inner(dir), "commit", "--allow-empty", "-m", "two");
  } });
  await mkdir(join(linked, "sub"));
  await git(linked, "init", inner(join(linked, "sub")));
  await git(inner(join(linked, "sub")), "commit", "--allow-empty", "-m", "one");
  await git(linked, "add", ".");
  await git(linked, "commit", "-m", "a nested repository");
  await git(cwd, "config", "diff.relative", "true");
  await git(cwd, "config", "diff.ignoreSubmodules", "all");
  const id = idOf(await manager.start({ ...input, cwd: join(linked, "sub"), review_by: undefined }, deadline()));
  await statusIs(manager, id, "succeeded");
  const patch = await manager.diffText(id) ?? "";
  assert.match(patch, /TOP-LINE/);
  assert.match(patch, /\+Subproject commit [0-9a-f]{40}/);
});

test("a damaged event line is skipped and still counted by the cursor (#222)", async (t) => {
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "succeeded");
  const log = join(stateDir, "runs", id, "events.ndjson");
  const line = (text: string) => JSON.stringify({ t: 1, type: "warning", text }) + "\n";
  await writeFile(log, line("one") + "{torn\n".repeat(120) + "null\n" + line("two"));
  const page = await manager.events(id, 0, 200);
  assert.deepEqual(page?.events.map((event) => "text" in event && event.text), ["one", "two"]);
  assert.equal(page?.next, undefined);
  const damaged = await manager.events(id, 1, 100);
  assert.deepEqual([damaged?.events, damaged?.next], [[], 101]);
  const started = performance.now();
  const first = await manager.status(id, { ...deadline(), after_event: 1, wait_s: 3 });
  assert.deepEqual([first?.events, first?.after_event], [[], 101]);
  assert.ok(performance.now() - started < 2500, "a page of damaged lines does not wait");
  const second = await manager.status(id, { ...deadline(), after_event: 101 });
  assert.deepEqual([second?.events.length, second?.after_event], [1, 123]);
});

test("web access follows the role, also into a chained review, and agy's block refuses it (#204)", { skip: !linux }, async (t) => {
  const { manager, adapters, input, specs, policy } = await chained(t);
  const own: Spec[] = [];
  const codex = adapters.get("codex")!;
  adapters.set("claude", answering(fakeAdapter({ args: ["--replay", replay] }), "DONE", async (spec) => {
    own.push(spec);
    if (spec.kind === "implement") await writeFile(join(spec.cwd, "more.txt"), "x");
  }));
  const parse = (roles: Record<string, unknown>) => configSchema.safeParse({
    ...config, backends: { claude: { enabled: true }, codex: { enabled: true } }, policy, roles,
  });
  manager.useConfig(parse({
    worker: { claude: { model: "m", web: true } }, explorer: { claude: { model: "m" } },
    reviewer: { codex: { model: "m", web: false } },
  }).data!, new Map([["claude", adapters.get("claude")!], ["codex", codex]]));
  await statusIs(manager, idOf(await manager.start({ ...input, backend: "claude", role: "worker" }, deadline())), "succeeded");
  await statusIs(manager, idOf(await manager.start({ ...input, backend: "claude", role: "explorer", kind: "ask", review_by: undefined }, deadline())), "succeeded");
  assert.deepEqual(own.map((spec) => spec.web), [true, undefined]);
  assert.ok(!Object.hasOwn(own[1], "web"));
  assert.ok(!Object.hasOwn(own[1], "project_settings"));
  assert.deepEqual(specs.map((spec) => spec.web), [false]);
  assert.equal(parse({ worker: { agy: { model: "m", web: true } } }).success, false);
});

test("a chained review runs on the diff while the implement run is reviewing, then both are reported", { skip: !linux }, async (t) => {
  const { manager, input, specs, lock, linked } = await chained(t, { reviewer: ["--sleep", "600"] });
  const id = idOf(await manager.start(input, deadline()));
  const reviewing = await statusIs(manager, id, "reviewing");
  assert.ok(existsSync(lock), "the lock is held while the review reads the tree");
  assert.equal(await manager.result(id, deadline()), undefined, "no result before the review ends");
  await sleep(100);
  const later = await manager.status(id, { ...deadline(), wait_s: 0 });
  assert.ok(later!.elapsed_s > reviewing!.elapsed_s, "elapsed time keeps counting");
  await statusIs(manager, id, "succeeded");
  assert.equal(existsSync(lock), false);
  const result = await manager.result(id, deadline());
  assert.equal(result?.final_text, "IMPLEMENTER-ANSWER");
  assert.equal(result?.verdict?.status, "succeeded");
  const review = result?.review;
  assert.deepEqual([review?.backend, review?.state, review?.final_text], ["codex", "succeeded", "REVIEW-FINDINGS"]);
  const [spec] = specs;
  assert.equal(specs.length, 1);
  assert.deepEqual([spec!.kind, spec!.role, spec!.cwd], ["review", "reviewer", linked]);
  assert.match(spec!.prompt, /CHANGE-LINE/);
  assert.match(spec!.prompt, /run manager test/, "the reviewer sees the task");
  assert.ok(!spec!.prompt.includes("IMPLEMENTER-ANSWER"), "never the implementer's answer");
  const runs = await manager.list(deadline());
  const child = runs.find((run) => run.run_id === review?.run_id);
  assert.deepEqual([child?.review_of, runs.find((run) => run.run_id === id)?.review_run], [id, review?.run_id]);
  // The chained reviewer gets exactly what a direct review run on that backend gets.
  const direct = idOf(await manager.start({ ...input, backend: "codex", kind: "review", review_by: undefined }, deadline()));
  await statusIs(manager, direct, "succeeded");
  assert.deepEqual((await manager.get(review!.run_id!, deadline()))?.caps, (await manager.get(direct, deadline()))?.caps);
});

test("a chained review finishes with one concurrency slot", { skip: !linux }, async (t) => {
  const { manager, input } = await chained(t, { policy: { max_concurrent_runs: 1 } });
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.equal((await manager.result(id, deadline()))?.review?.state, "succeeded");
});

test("no review runs after a failed implement", { skip: !linux }, async (t) => {
  const { manager, input, specs } = await chained(t, { write: false });
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "failed");
  assert.deepEqual((await manager.result(id, deadline()))?.review, { state: "skipped", reason: "implement_not_succeeded" });
  assert.equal(specs.length, 0);
  assert.equal((await manager.list(deadline())).length, 1, "no review record");
});

test("a refused, failing or writing reviewer leaves the implement verdict alone", { skip: !linux }, async (t) => {
  const refused = await chained(t);
  refused.reviewer.version = async () => "9.9.9";
  const id = idOf(await refused.manager.start(refused.input, deadline()));
  await statusIs(refused.manager, id, "succeeded");
  const review = (await refused.manager.result(id, deadline()))?.review;
  assert.deepEqual([review?.state, review?.reason], ["failed", "backend_unverified"]);
  assert.ok(review?.run_id, "the refusal record is linked");
  assert.equal((await refused.manager.list(deadline())).find((run) => run.run_id === review?.run_id)?.review_of, id);

  // A reviewer whose binary is missing is refused as binary_not_found (#77).
  const missing = await chained(t);
  missing.reviewer.binary = () => { throw new Error("backend binary not found"); };
  const missingId = idOf(await missing.manager.start(missing.input, deadline()));
  await statusIs(missing.manager, missingId, "succeeded");
  const missingReview = (await missing.manager.result(missingId, deadline()))?.review;
  assert.deepEqual([missingReview?.state, missingReview?.reason], ["failed", "binary_not_found"]);
  assert.equal((await missing.manager.list(deadline())).find((run) => run.run_id === missingReview?.run_id)?.review_of,
    missingId);

  const failing = await chained(t, { reviewer: ["--exit", "3"] });
  const second = idOf(await failing.manager.start(failing.input, deadline()));
  await statusIs(failing.manager, second, "succeeded");
  assert.equal((await failing.manager.result(second, deadline()))?.review?.state, "failed");

  const writing = await chained(t);
  const start = writing.reviewer.start;
  writing.reviewer.start = async (spec, sink) => {
    await writeFile(join(spec.cwd, "reviewer.txt"), "x");
    return start(spec, sink);
  };
  const third = idOf(await writing.manager.start(writing.input, deadline()));
  await statusIs(writing.manager, third, "succeeded");
  assert.equal((await writing.manager.result(third, deadline()))?.review?.state, "failed");
});

test("a cancel while the review is being prepared keeps it from starting", { skip: !linux }, async (t) => {
  const { manager, input, reviewer, specs } = await chained(t);
  const gate = deferred<string>();
  reviewer.version = () => gate.promise;
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "reviewing");
  assert.equal((await manager.cancel(id, deadline(200)))?.state, "reviewing");
  gate.resolve("0.0.0");
  await statusIs(manager, id, "succeeded");
  assert.deepEqual((await manager.result(id, deadline()))?.review?.state, "cancelled");
  assert.equal(specs.length, 0);
  assert.equal((await manager.list(deadline())).length, 1, "the review was never queued");
});

test("a cancel while reviewing stops the review; run_send answers run_finished from any server", { skip: !linux }, async (t) => {
  const { manager, input, stateDir, adapters, lock } = await chained(t, { reviewer: ["--sleep", "60000"] });
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "reviewing");
  await until(() => manager.status(id, { ...deadline(), wait_s: 0 }), (status) => !!status?.review);
  const other = new RunManager({ config, adapters, stateDir, serverId: "second", reconcileOnStart: false });
  assert.equal((await other.send(id, "more", "follow_up", deadline()))?.error, "run_finished");
  assert.equal((await manager.send(id, "more", "follow_up", deadline()))?.error, "run_finished");
  await manager.cancel(id, deadline());
  await statusIs(manager, id, "succeeded");
  const review = (await manager.result(id, deadline()))?.review;
  assert.equal(review?.state, "cancelled");
  assert.equal((await manager.get(review!.run_id!, deadline()))?.state, "cancelled");
  assert.equal(existsSync(lock), false);
});

test("server exit ends a reviewing run with its own verdict after its review's process is gone", { skip: !linux }, async (t) => {
  const { manager, input, lock, stateDir } = await chained(t, { reviewer: ["--sleep", "60000", "--ignore-term"] });
  const id = idOf(await manager.start(input, deadline()));
  const status = await until(() => manager.status(id, { ...deadline(), wait_s: 0 }), (s) => !!s?.review);
  const child = status!.review!.run_id;
  const pgid = await until(async () => JSON.parse(await readFile(join(stateDir, "runs", child, "meta.json"), "utf8")).pgid as number | undefined,
    (value) => !!value);
  await manager.shutdown({ deadlineAt: Date.now() + 300 });
  assert.equal(live(pgid!), false, "the review's process is gone");
  assert.equal(existsSync(lock), false);
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.deepEqual([meta.state, meta.review.state], ["succeeded", "cancelled"]);
});

test("reconcile stops an orphaned review before ending its reviewing parent with its verdict", { skip: !linux }, async (t) => {
  const { runs, plant, manage } = await pruneStore(t);
  const sleeper = fork(fakeBackend, ["--sleep", "60000"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-sleeper.pid!, "SIGKILL"); } catch { /* gone */ } });
  await once(sleeper, "spawn");
  const start_time = await until(() => processIdentity(sleeper.pid!)?.start_time, Boolean);
  const gone = { pid: 2 ** 22 - 3, start_time: "1" };
  const verdict = { status: "succeeded", workspace_unverified: false };
  const lock = join(runs, "..", "agent-mcp.lock");
  await writeFile(lock, JSON.stringify({ ...gone, run_id: "parent" }));
  // The parent doesn't name its review yet: reconcile must find it by review_of.
  await plant("parent", {
    state: "reviewing", verdict, owner: gone, created_at: 1, worktree_lock: lock,
    request: { backend: "agy", kind: "implement", cwd: "/x", review_by: "codex" },
  });
  await plant("child", {
    state: "running", owner: gone, created_at: 2, review_of: "parent", pgid: sleeper.pid, pgid_start_time: start_time,
    request: { backend: "codex", kind: "review", cwd: "/x" },
  });
  await manage().reconcile(deadline(8000));
  assert.equal(live(sleeper.pid!), false);
  assert.equal(existsSync(lock), false);
  const read = async (id: string) => JSON.parse(await readFile(join(runs, id, "meta.json"), "utf8"));
  const [parent, child] = [await read("parent"), await read("child")];
  assert.deepEqual([parent.state, parent.review.state, parent.review.reason], ["succeeded", "failed", "server_exited"]);
  assert.deepEqual([child.state, child.reason], ["failed", "server_exited"]);
});

/** A shell that leads its own session, with a job in another process group of that session, both carrying a run id. */
async function taggedSession(t: TestContext, run_id: string) {
  const shell = spawn("bash", ["-c", "set -m; sleep 300 >/dev/null & echo $!; wait"], {
    env: { PATH: process.env.PATH, AGENT_MCP_RUN_ID: run_id }, detached: true, stdio: ["ignore", "pipe", "ignore"],
  });
  const [line] = await once(shell.stdout.setEncoding("utf8"), "data") as [string];
  const job = Number(line);
  t.after(() => {
    for (const group of [shell.pid!, job]) {
      try { process.kill(-group, "SIGKILL"); } catch { /* gone */ }
    }
  });
  return { shell: shell.pid!, job };
}

test("a record without owner.boot is recovered as before although a process with its id lives", { skip: !linux }, async (t) => {
  const { runs, plant, manage } = await pruneStore(t);
  const { shell, job } = await taggedSession(t, "old");
  const owner = { pid: 2 ** 22 - 3, start_time: "1" };
  const lock = join(runs, "..", "agent-mcp.lock");
  await writeFile(lock, JSON.stringify({ ...owner, run_id: "old" }));
  await plant("old", {
    state: "running", owner, created_at: 1, started_at: 1, worktree_lock: lock, request: { backend: "agy", kind: "implement", cwd: "/x" },
  });
  await manage().reconcile(deadline(8000));
  const meta = JSON.parse(await readFile(join(runs, "old", "meta.json"), "utf8"));
  assert.deepEqual([meta.state, meta.reason, existsSync(lock)], ["failed", "server_exited", false]);
  assert.deepEqual([live(shell), live(job)], [true, true]);
});

test("recovery leaves a group recorded in an earlier boot alone and still ends the run", { skip: !linux }, async (t) => {
  const { runs, plant, manage } = await pruneStore(t);
  const { shell } = await taggedSession(t, "rebooted");
  const owner = { ...selfOwner(), pid: 2 ** 22 - 3, start_time: "1", boot: randomUUID() };
  await plant("rebooted", {
    state: "running", owner, created_at: 1, started_at: 1, pgid: shell, pgid_start_time: processIdentity(shell)!.start_time,
    request: { backend: "agy", kind: "ask", cwd: "/x" },
  });
  await manage().reconcile(deadline(8000));
  const meta = JSON.parse(await readFile(join(runs, "rebooted", "meta.json"), "utf8"));
  assert.deepEqual([meta.state, meta.reason, live(shell)], ["failed", "server_exited", true]);
});

test("recovery signals nothing for a run whose record became final after it was listed", { skip: !linux }, async (t) => {
  const { runs, plant, manage } = await pruneStore(t);
  // Its on_finish command carries the run id too.
  const { shell, job } = await taggedSession(t, "finished");
  const listed = {
    run_id: "finished", state: "running", owner: { ...selfOwner(), pid: 2 ** 22 - 3, start_time: "1" }, created_at: 1, started_at: 1,
    request: { backend: "agy", kind: "ask", cwd: "/x" },
  };
  await plant("finished", { ...listed, state: "succeeded", finished_at: 2 });
  await (manage() as unknown as { reapOne(meta: object, scope: string): Promise<void> }).reapOne(listed, "full");
  assert.deepEqual([live(shell), live(job)], [true, true]);
  assert.equal(JSON.parse(await readFile(join(runs, "finished", "meta.json"), "utf8")).state, "succeeded");
});

for (const reviewing of [false, true]) {
  test(`a dead server's ${reviewing ? "review" : "run"} whose process cannot be stopped keeps its record and the worktree`, { skip: !linux }, async (t) => {
    const { root, stateDir, cwd, manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
    const linked = await linkedWorktree(root, cwd);
    const implement = { ...request, kind: "implement", cwd: linked } satisfies RunRequest;
    const { job } = await taggedSession(t, reviewing ? "child" : "parent");
    const owner = { ...selfOwner(), pid: 2 ** 22 - 3, start_time: "1" };
    const lock = join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
    await writeFile(lock, JSON.stringify({ ...owner, run_id: "parent" }));
    const plant = async (id: string, meta: Record<string, unknown>) => {
      await mkdir(join(stateDir, "runs", id), { mode: 0o700 });
      await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({ run_id: id, owner, created_at: 1, started_at: 1, ...meta }));
      await mkdir(join(stateDir, "active"), { recursive: true, mode: 0o700 });
      await writeFile(join(stateDir, "active", id), "");
    };
    await plant("parent", {
      state: reviewing ? "reviewing" : "running", worktree_lock: lock, request: { ...implement, ...(reviewing && { review_by: "agy" }) },
      ...(reviewing && { verdict: { status: "succeeded", workspace_unverified: false } }),
    });
    if (reviewing) await plant("child", { state: "running", review_of: "parent", request: { ...request, kind: "review", cwd: linked } });
    const states = () => Promise.all((reviewing ? ["parent", "child"] : ["parent"]).map(async (id) => (await metaOf(stateDir, id)).state));

    const refused = await manager.start(implement, deadline(8000));
    assert.equal("reason" in refused && refused.reason, "worktree_locked");
    assert.deepEqual([await states(), existsSync(lock), live(job)], [reviewing ? ["reviewing", "running"] : ["running"], true, true]);
    process.kill(job, "SIGKILL");
    await until(() => live(job), (alive) => !alive);
    idOf(await manager.start(implement, deadline(8000)));
    assert.deepEqual(await states(), reviewing ? ["succeeded", "failed"] : ["failed"]);
  });
}

test("a dead server's run whose recorded group cannot be signalled holds only its own worktree", { skip: !linux }, async (t) => {
  const { root, stateDir, cwd, manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const linked = await linkedWorktree(root, cwd);
  const free = join(root, "free");
  await git(cwd, "worktree", "add", "-b", "free", free);
  const sleeper = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  await once(sleeper, "spawn");
  const kill = process.kill.bind(process);
  t.after(() => { try { kill(-sleeper.pid!, "SIGKILL"); } catch { /* gone */ } });
  const owner = { ...selfOwner(), pid: 2 ** 22 - 3, start_time: "1" };
  const lock = join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  await writeFile(lock, JSON.stringify({ ...owner, run_id: "orphan" }));
  await mkdir(join(stateDir, "runs", "orphan"), { mode: 0o700 });
  await writeFile(join(stateDir, "runs", "orphan", "meta.json"), JSON.stringify({
    run_id: "orphan", owner, created_at: 1, started_at: 1, state: "running", worktree_lock: lock,
    pgid: sleeper.pid, pgid_start_time: processIdentity(sleeper.pid!)!.start_time, request: { ...request, kind: "implement", cwd: linked },
  }));
  await mkdir(join(stateDir, "active"), { recursive: true, mode: 0o700 });
  await writeFile(join(stateDir, "active", "orphan"), "");
  const denied = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid === -sleeper.pid!) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  });

  idOf(await manager.start({ ...request, kind: "implement", cwd: free }, deadline(8000)));
  const refused = await manager.start({ ...request, kind: "implement", cwd: linked }, deadline(8000));
  assert.equal("reason" in refused && refused.reason, "worktree_locked");
  assert.deepEqual([(await metaOf(stateDir, "orphan")).state, existsSync(lock), live(sleeper.pid!)], ["running", true, true]);
  denied.mock.restore();
  idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline(8000)));
  assert.deepEqual([(await metaOf(stateDir, "orphan")).state, live(sleeper.pid!)], ["failed", false]);
});

test("long answers are capped separately for the implementer and its review", { skip: !linux }, async (t) => {
  const { manager, input } = await chained(t, { policy: { max_result_chars: 5 } });
  const started = await manager.start({ ...input, wait_s: 5 }, deadline(8000));
  const id = idOf(started);
  await statusIs(manager, id, "succeeded");
  const result = await manager.result(id, deadline());
  const wire = (value: unknown) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(wire("result" in started && started.result), wire(result), "run_start's inline result matches run_result");
  assert.deepEqual([result?.final_text, result?.truncated], ["IMPLE", true]);
  const review = result?.review;
  assert.deepEqual([review?.final_text, review?.truncated, review?.final], ["REVIE", true, `agent-mcp://runs/${review?.run_id}/final`]);
  assert.deepEqual(await manager.result(id, deadline()), result);
});

test("a chained reviewer that times out leaves the implement verdict alone", { skip: !linux }, async (t) => {
  const { manager, input } = await chained(t, { reviewer: ["--sleep", "60000"], policy: { default_timeout_s: 1 } });
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "succeeded", 6_000);
  assert.equal((await manager.result(id, deadline()))?.review?.state, "timed_out");
});

test("an unknown backend that is also its review_by is refused as unavailable and never recorded", async (t) => {
  const { manager, request } = await chained(t);
  const marker = "SAME-UNKNOWN-9c1e";
  const refused = await manager.start({ ...request, kind: "implement", backend: marker, review_by: marker }, deadline());
  assert.equal("reason" in refused && refused.reason, "backend_unavailable");
});

test("a chained review keeps a created worktree's copied secret out of the object store", { skip: !linux }, async (t) => {
  const implementer = answering(fakeAdapter({ args: ["--replay", replay] }), "IMPLEMENTER-ANSWER", async (spec) => {
    await writeFile(join(spec.cwd, ".gitignore"), "");
    await writeFile(join(spec.cwd, "changed.txt"), "work\n");
  });
  const { cwd, manager, request, adapters, trees } = await mainCheckout(t, implementer, {}, { copy: [".env"] });
  adapters.set("codex", answering(fakeAdapter({ args: ["--replay", replay] }), "REVIEW-FINDINGS"));
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } }, worktrees: { root: trees, copy: [".env"] },
    roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
  }), adapters);
  await writeFile(join(cwd, ".gitignore"), ".env\n");
  await git(cwd, "add", ".gitignore");
  await git(cwd, "commit", "-m", "ignore");
  await writeFile(join(cwd, ".env"), "SECRET-VALUE-35\n");
  const id = idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD", review_by: "codex" }, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.equal((await manager.result(id, deadline()))?.review?.state, "succeeded");
  const blob = (await exec("sh", ["-c", "printf 'SECRET-VALUE-35\\n' | git hash-object --stdin"], { cwd })).stdout.trim();
  await assert.rejects(exec("git", ["-C", cwd, "cat-file", "-e", blob]), "the secret's blob was never written");
});

const indexed = (stateDir: string, id: string) => existsSync(join(stateDir, "active", id));

test("an accepted run is in the active index until it ends; a refusal never is", async (t) => {
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "400"] }));
  const id = idOf(await manager.start(request, deadline()));
  assert.ok(indexed(stateDir, id), "listed while it runs");
  assert.equal((await stat(join(stateDir, "active", id))).mode & 0o777, 0o600);
  assert.equal((await stat(join(stateDir, "active"))).mode & 0o777, 0o700);
  await statusIs(manager, id, "succeeded");
  await until(() => indexed(stateDir, id), (listed) => !listed);

  const refused = await manager.start({ ...request, review_by: "agy" }, deadline());
  assert.ok("refused" in refused && refused.refused);
  assert.deepEqual(await readdir(join(stateDir, "active")), []);
});

test("cancel and server exit take a run out of the active index", async (t) => {
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "60000"] }));
  const cancelled = idOf(await manager.start(request, deadline()));
  await statusIs(manager, cancelled, "running");
  await manager.cancel(cancelled, deadline());
  await until(() => indexed(stateDir, cancelled), (listed) => !listed);
  const exiting = idOf(await manager.start(request, deadline()));
  await statusIs(manager, exiting, "running");
  await manager.shutdown({ deadlineAt: Date.now() + 300 });
  assert.equal(indexed(stateDir, exiting), false);
});

test("a chained review and its implement run are both indexed until they end", { skip: !linux }, async (t) => {
  const { manager, input, stateDir } = await chained(t, { reviewer: ["--sleep", "600"] });
  const id = idOf(await manager.start(input, deadline()));
  const status = await until(() => manager.status(id, { ...deadline(), wait_s: 0 }), (s) => !!s?.review);
  const child = status!.review!.run_id;
  assert.ok(indexed(stateDir, id) && indexed(stateDir, child));
  await statusIs(manager, id, "succeeded");
  await until(() => readdir(join(stateDir, "active")), (names) => names.length === 0);
});

test("a run whose index entry can't be written is not accepted and leaves nothing behind", async (t) => {
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "active"), "not a directory");
  const started = await manager.start(request, deadline());
  assert.deepEqual(started, { state: "failed", reason: "preflight_failed" });
  assert.deepEqual(await manager.list(deadline()), []);
  assert.deepEqual(await readdir(join(stateDir, "runs")), []);
});

test("reconcile sweeps index entries of final, missing, and pruned runs and keeps live ones", async (t) => {
  const { runs, at, plant, manage } = await pruneStore(t);
  const active = join(runs, "..", "active");
  await mkdir(active, { mode: 0o700 });
  const live = { pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? "0" };
  await plant("finished", { state: "succeeded", created_at: at(2), finished_at: at(1), owner: live });
  await plant("running", { state: "running", created_at: at(1), owner: live });
  await plant("old", { state: "failed", created_at: at(60), finished_at: at(40), owner: live });
  await plant("odd", { state: "something-new", created_at: at(1), owner: live });
  for (const id of ["finished", "running", "missing", "odd"]) await writeFile(join(active, id), "");
  await manage().reconcile(deadline());
  // Kept: a live run, and an unknown state, which is no proof the run ended.
  assert.deepEqual((await readdir(active)).sort(), linux ? ["odd", "running"] : ["finished", "missing", "odd", "running"]);

  await writeFile(join(active, "old"), "");
  assert.equal((await manage().prune({ dryRun: true })).runs, 1);
  assert.ok(existsSync(join(active, "old")), "a dry run keeps the entry");
  assert.equal((await manage().prune()).runs, 1);
  assert.equal(existsSync(join(active, "old")), true);
  await manage().reconcile(deadline());
  assert.equal(existsSync(join(active, "old")), !linux);
});

test("busy() covers a run still being prepared, before it is accepted (#28)", async (t) => {
  const { manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay], versionDelayMs: 300 }));
  assert.equal(manager.busy(), false);
  const started = manager.start(request, deadline());
  await sleep(50);
  assert.deepEqual([manager.busy(), (await manager.list(deadline())).length], [true, 0], "busy while preparing, nothing accepted yet");
  assert.deepEqual(manager.load(), { runs: 0, preparing: 1 }, "load() counts the run being prepared (#63)");
  await statusIs(manager, idOf(await started), "succeeded");
  await until(() => manager.busy(), (busy) => !busy);
});

test("a run without a backend uses the role default, then the kind default, else is refused (#38)", async (t) => {
  const capture = await mkdtemp(join(tmpdir(), "agent-mcp-capture-"));
  t.after(() => rm(capture, { recursive: true, force: true }));
  const { manager, request, adapters } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--capture", capture] }));
  adapters.set("codex", fakeAdapter({ args: ["--replay", replay] }));
  const use = (defaults: object) => manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } },
    roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } }, defaults,
  }), adapters);
  const { backend: _given, ...bare } = request;
  // Read through the list clients see, not the record alone.
  const listed = async (id: string) => (await manager.list(deadline())).find((run) => run.run_id === id);
  const backendOf = async (input: RunRequest) => {
    const id = idOf(await manager.start(input, deadline()));
    await until(() => listed(id), (run) => !!run && !["queued", "running"].includes(run.state));
    return (await listed(id))?.request.backend;
  };
  use({ kinds: { ask: "codex" }, roles: { explorer: "agy" } });
  assert.equal(await backendOf({ ...bare, backend: "codex" }), "codex", "the request wins");
  assert.equal(await backendOf(bare), "agy", "then the role");
  use({ kinds: { ask: "codex" } });
  assert.equal(await backendOf(bare), "codex", "then the kind");
  use({});
  const spawned = (await readFile(join(capture, "spawns"), "utf8")).split("\n").filter(Boolean).length;
  const refused = await manager.start(bare, deadline());
  assert.ok("refused" in refused && refused.refused);
  assert.equal(refused.reason, "backend_required");
  const record = await listed(refused.run_id);
  assert.deepEqual([record?.request.backend, record?.reason, record?.refused], ["", "backend_required", true], "names no backend");
  assert.equal((await readFile(join(capture, "spawns"), "utf8")).split("\n").filter(Boolean).length, spawned, "nothing started");
});

test("wait_s defaults to config.defaults.wait_s (#38)", async (t) => {
  const { manager, request, adapters } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "300"] }));
  // A zero default returns at once; the old hard-coded 20 s would have waited for the 300 ms run.
  manager.useConfig(configSchema.parse({ ...config, defaults: { wait_s: 0 } }), adapters);
  const { wait_s: _w, ...input } = request;
  const started = await manager.start(input, deadline(8000));
  assert.ok(!("dry_run" in started) && "state" in started && ["queued", "running"].includes(started.state), JSON.stringify(started));
  await statusIs(manager, idOf(started), "succeeded");
});

test("a run at its backend's or role's cap waits without blocking runs behind it (#38)", async (t) => {
  const { manager, request, adapters } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "600"] }));
  adapters.set("codex", fakeAdapter({ args: ["--replay", replay, "--sleep", "600"] }));
  const use = (policy: object) => manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } },
    roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } },
    policy: { ...config.policy, ...policy },
  }), adapters);
  const state = async (id: string) => (await manager.get(id, deadline()))?.state;

  use({ max_concurrent_per_backend: { codex: 1 } });
  const first = idOf(await manager.start({ ...request, backend: "codex" }, deadline()));
  const second = idOf(await manager.start({ ...request, backend: "codex" }, deadline()));
  const other = idOf(await manager.start(request, deadline()));
  await statusIs(manager, other, "running");
  assert.equal(await state(second), "queued", "the second Codex run waits");
  assert.equal(await state(first), "running");
  await statusIs(manager, first, "succeeded");
  await statusIs(manager, second, "succeeded");

  use({ max_concurrent_per_role: { explorer: 1 } });
  const a = idOf(await manager.start(request, deadline()));
  const b = idOf(await manager.start({ ...request, backend: "codex" }, deadline()));
  await statusIs(manager, a, "running");
  assert.equal(await state(b), "queued", "same role, other backend: still capped");
  await statusIs(manager, b, "succeeded");

  use({ max_concurrent_runs: 1, max_concurrent_per_backend: { codex: 5 } });
  const c = idOf(await manager.start(request, deadline()));
  const d = idOf(await manager.start({ ...request, backend: "codex" }, deadline()));
  await statusIs(manager, c, "running");
  assert.equal(await state(d), "queued", "the global cap still wins");
  await statusIs(manager, d, "succeeded");
});

test("a chained review obeys its backend's cap (#38)", { skip: !linux }, async (t) => {
  const { manager, input, cwd, reviewer } = await chained(t, { policy: { max_concurrent_per_backend: { codex: 1 } } });
  // The blocker holds its Codex slot until released, so the review is still queued when it is checked.
  const release = deferred<void>();
  const start = reviewer.start;
  let first = true;
  reviewer.start = async (spec, sink) => {
    const handle = await start(spec, sink);
    if (!first) return handle;
    first = false;
    return { ...handle, done: release.promise.then(() => handle.done) };
  };
  // In the main checkout: a review in the worktree the implementer writes to would fail on its changes.
  const blocker = idOf(await manager.start({ ...input, backend: "codex", kind: "review", role: "reviewer", review_by: undefined, cwd }, deadline()));
  await statusIs(manager, blocker, "running");
  const id = idOf(await manager.start(input, deadline()));
  const status = await until(() => manager.status(id, { ...deadline(), wait_s: 0 }), (s) => !!s?.review);
  assert.equal((await manager.get(status!.review!.run_id, deadline()))?.state, "queued");
  release.resolve();
  await statusIs(manager, blocker, "succeeded");
  await statusIs(manager, id, "succeeded");
  assert.equal((await manager.result(id, deadline()))?.review?.state, "succeeded");
});

/** A manager that records what it announces (#40). */
async function announcing(t: TestContext, adapter: Adapter, extra: Record<string, unknown> = {}) {
  const context = await setup(t, adapter);
  const heard: { run_id: string; state: string; backend: string; kind: string }[] = [];
  const manager = new RunManager({
    config: configSchema.parse({ ...config, ...extra }), adapters: context.adapters, stateDir: context.stateDir,
    killAfterMs: 250, onFinished: (fields) => heard.push(fields),
  });
  t.after(() => manager.shutdown({ deadlineAt: Date.now() + 500 }));
  const once = async (id: string, state: string) => {
    await until(() => heard.filter((f) => f.run_id === id).length, (n) => n > 0);
    await sleep(100);
    assert.deepEqual(heard.filter((f) => f.run_id === id).map((f) => f.state), [state], id);
  };
  return { ...context, manager, heard, once };
}

test("every finished run is announced once: success, failure, cancel and the run_store_failed fallback (#40)", async (t) => {
  const ok = await announcing(t, fakeAdapter({ args: ["--replay", replay] }));
  const done = idOf(await ok.manager.start(ok.request, deadline()));
  await ok.once(done, "succeeded");
  assert.deepEqual(ok.heard[0], { run_id: done, backend: "agy", kind: "ask", state: "succeeded" });

  const bad = await announcing(t, fakeAdapter({ args: ["--replay", replay, "--exit", "3"] }));
  await bad.once(idOf(await bad.manager.start(bad.request, deadline())), "failed");

  const slow = await announcing(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "60000"] }));
  const cancelled = idOf(await slow.manager.start(slow.request, deadline()));
  await statusIs(slow.manager, cancelled, "running");
  await slow.manager.cancel(cancelled, deadline());
  await slow.once(cancelled, "cancelled");

  // final.md can't be written: finish() throws and dispose() writes the run_store_failed fallback.
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await mkdir(join(spec.runDir, "final.md"));
    return start(spec, sink);
  };
  const broken = await announcing(t, adapter);
  const failed = idOf(await broken.manager.start(broken.request, deadline()));
  await broken.once(failed, "failed");
  assert.equal((await broken.manager.get(failed, deadline()))?.reason, "run_store_failed");
});

test("a refusal is never announced (#40)", async (t) => {
  const { manager, request, heard } = await announcing(t, fakeAdapter({ args: ["--replay", replay] }));
  const refused = await manager.start({ ...request, review_by: "agy" }, deadline());
  assert.ok("refused" in refused && refused.refused);
  await sleep(100);
  assert.deepEqual(heard, []);
});

test("server exit announces a run it had to abandon, once (#40)", { skip: !linux }, async (t) => {
  const { manager, request, once } = await announcing(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "60000", "--ignore-term"] }));
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "running");
  await manager.shutdown({ deadlineAt: Date.now() + 100 });
  await once(id, "cancelled");
});

test("a chained review is announced with its implement run only (#40)", { skip: !linux }, async (t) => {
  const context = await chained(t);
  const heard: string[] = [];
  const manager = new RunManager({
    config: configSchema.parse({
      ...config, backends: { agy: { enabled: true }, codex: { enabled: true } },
      roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
    }),
    adapters: context.adapters, stateDir: context.stateDir, onFinished: (f) => heard.push(f.run_id),
  });
  t.after(() => manager.shutdown({ deadlineAt: Date.now() + 500 }));
  const id = idOf(await manager.start(context.input, deadline()));
  await statusIs(manager, id, "succeeded");
  await sleep(100);
  assert.deepEqual(heard, [id]);
});

test("on_finish runs the owner's command for a finished run (#40)", { skip: !linux }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-on-finish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "seen");
  const command = join(root, "command");
  await writeFile(command, `#!/bin/sh\necho "$1 $AGENT_MCP_STATE" > ${out}\n`, { mode: 0o700 });
  const { manager, request } = await announcing(t, fakeAdapter({ args: ["--replay", replay] }),
    { notifications: { on_finish: [command, "{backend}"] } });
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "succeeded");
  await until(() => written(out), Boolean);
  assert.equal((await readFile(out, "utf8")).trim(), "agy succeeded");
});

test("a run whose final record can't be written is not announced (#40)", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  let runDir = "";
  adapter.start = async (spec, sink) => {
    runDir = spec.runDir;
    const handle = await start(spec, sink);
    // The run directory turns read-only before the run ends: neither the record nor its fallback can be written.
    return { ...handle, done: handle.done.then(async (outcome) => { await chmod(runDir, 0o500); return outcome; }) };
  };
  const { manager, request, heard } = await announcing(t, adapter);
  const id = idOf(await manager.start(request, deadline()));
  await until(() => manager.busy(), (busy) => !busy);
  await sleep(200);
  await chmod(runDir, 0o700);
  assert.deepEqual(heard.filter((f) => f.run_id === id), []);
});

test("server exit announces a reviewing parent alone (#40)", { skip: !linux }, async (t) => {
  const context = await chained(t, { reviewer: ["--sleep", "60000"] });
  const heard: string[] = [];
  const manager = new RunManager({
    config: configSchema.parse({
      ...config, backends: { agy: { enabled: true }, codex: { enabled: true } },
      roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
    }),
    adapters: context.adapters, stateDir: context.stateDir, killAfterMs: 250, onFinished: (f) => heard.push(f.run_id),
  });
  const id = idOf(await manager.start(context.input, deadline()));
  await until(() => manager.status(id, { ...deadline(), wait_s: 0 }), (s) => !!s?.review);
  await manager.shutdown({ deadlineAt: Date.now() + 300 });
  await sleep(200);
  assert.deepEqual(heard, [id]);
});

test("batch_cancel ends a batch's running members and keeps finished results; another server's member keeps running", async t => {
  const { manager, cwd, adapters, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  adapters.set("codex", fakeAdapter({ args: ["--sleep", "60000"] }));
  const roles = { explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } };
  manager.useConfig(configSchema.parse({ ...config, backends: { agy: { enabled: true }, codex: { enabled: true } }, roles }), adapters);
  const started = await manager.startBatch({ kind: "ask", prompt: "batch", cwd, backends: ["agy", "codex"], wait_s: 0 }, deadline());
  assert.ok("batch_id" in started);
  const [quick, slow] = started.members.map((m) => m.run_id!);
  await statusIs(manager, quick!, "succeeded");
  await statusIs(manager, slow!, "running");

  const other = new RunManager({ config, adapters, stateDir, serverId: "second" });
  const theirs = await other.cancelBatch(started.batch_id, deadline());
  assert.ok("members" in theirs);
  assert.equal(theirs.state, "running");
  assert.deepEqual(theirs.members.map((m) => [m.state, m.reason]), [["succeeded", undefined], ["running", "run_not_owned"]]);

  const mine = await manager.cancelBatch(started.batch_id, deadline());
  assert.ok("members" in mine);
  assert.equal(mine.state, "done");
  assert.deepEqual(mine.members.map((m) => m.state), ["succeeded", "cancelled"]);
  assert.ok(mine.members[0]!.result?.final_text);
  assert.deepEqual(await manager.cancelBatch("missing", deadline()), { state: "failed", reason: "not_found" });
});

test("batch_cancel still answers with its members when a stop outlasts the deadline", async t => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const start = adapter.start;
  const gate = deferred<void>();
  const reached = deferred<void>();
  adapter.start = async (...args) => { reached.resolve(); await gate.promise; return start(...args); };
  t.after(() => gate.resolve());
  const { manager, cwd } = await setup(t, adapter);
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const started = await manager.startBatch({ kind: "ask", prompt: "batch", cwd, backends: ["agy", "unknown"], wait_s: 0 }, deadline());
  assert.ok("batch_id" in started);
  // A stop before the launch ends at once; this one has to wait for the launch.
  await reached.promise;
  const answer = await manager.cancelBatch(started.batch_id, deadline(2000));
  assert.ok("members" in answer);
  assert.equal(answer.state, "running");
  gate.resolve();
  await statusIs(manager, started.members[0]!.run_id!, "cancelled");
});

test("batch members use ordinary slots and results, in order, across managers", async t => {
  const args: string[] = [];
  const adapter = fakeAdapter({ args, startDelayMs: 250 });
  const { root, manager, adapters, stateDir, cwd } = await setup(t, adapter);
  // findings: true sends FINDINGS_SCHEMA, so each member must answer matching findings (#64).
  const fixture = join(root, "findings.ndjson");
  await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok\n", structured_output: { findings: [], not_checked: null } } }));
  args.push("--replay", fixture);
  const backends = ["codex", "claude", "agy"];
  const schemas: unknown[] = [];
  const start = adapter.start;
  adapter.start = (spec, sink) => { schemas.push(spec.output_schema); return start(spec, sink); };
  for (const id of backends) adapters.set(id, adapter);
  const config = configSchema.parse({
    roles: { reviewer: Object.fromEntries(backends.map(id => [id, { model: "test" }])) }, policy: { max_concurrent_runs: 1 },
  });
  manager.useConfig(config, adapters);
  const other = new RunManager({ config, adapters, stateDir });
  const input = { kind: "review", prompt: "review test", cwd, backends, findings: true, wait_s: 0 };
  const started = await manager.startBatch(input, deadline());
  assert.ok("batch_id" in started);
  assert.equal(started.state, "running");
  assert.equal(started.members[2].state, "queued");
  const dir = join(stateDir, "batches");
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const path = join(dir, started.batch_id + ".json");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const done = await other.batchStatus(started.batch_id, 4, deadline());
  assert.ok("members" in done);
  assert.equal(done.state, "done");
  assert.deepEqual(done.members.map(m => [m.backend, m.state, m.result?.final_text]), backends.map(id => [id, "succeeded", "ok\n"]));
  assert.deepEqual(schemas, backends.map(() => FINDINGS_SCHEMA));
  const partial = await manager.startBatch({ ...input, backends: ["agy", "unknown-SENTINEL", "codex"], wait_s: 3 }, deadline());
  assert.ok("batch_id" in partial);
  assert.deepEqual(partial.members.map(m => m.state), ["succeeded", "failed", "succeeded"]);
  assert.deepEqual(partial.members[1], { backend: "?", state: "failed", reason: "backend_unavailable" });
  assert.ok(!JSON.stringify(await other.batchStatus(partial.batch_id, 0, deadline())).includes("SENTINEL"));
  assert.ok(!(await readFile(join(dir, partial.batch_id + ".json"), "utf8")).includes("SENTINEL"));
  assert.equal((await manager.list(deadline())).length, 5);
});

test("a batch member with off-schema findings fails as schema_mismatch (#64)", async t => {
  const { root, manager, adapters, cwd } = await setup(t, fakeAdapter());
  const replayOf = async (name: string, result: Record<string, unknown>) => {
    const fixture = join(root, name + ".ndjson");
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", ...result } }));
    return fakeAdapter({ args: ["--replay", fixture] });
  };
  adapters.set("codex", await replayOf("matching", { response: "ok", structured_output: { findings: [], not_checked: null } }));
  adapters.set("agy", await replayOf("prose", { response: "looks fine to me" }));
  const backends = ["codex", "agy"];
  manager.useConfig(configSchema.parse({ roles: { reviewer: Object.fromEntries(backends.map(id => [id, { model: "test" }])) } }), adapters);
  const started = await manager.startBatch({ kind: "review", prompt: "review test", cwd, backends, findings: true, wait_s: 4 }, deadline());
  assert.ok("members" in started);
  assert.deepEqual(started.members.map(m => [m.state, m.reason]), [["succeeded", undefined], ["failed", "schema_mismatch"]]);
});

for (const [failing, reasons] of [["agy", [undefined, "deadline_exceeded"]], ["codex", [undefined, undefined]]] as const) {
  test(`a batch whose record write fails still names its runs (at ${failing})`, { skip: !linux || process.getuid?.() === 0 }, async (t) => {
    const { manager, adapters, stateDir, cwd } = await setup(t, fakeAdapter({ args: ["--replay", replay] }), {
      config: configSchema.parse({ roles: { explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } } }),
    });
    adapters.set("codex", fakeAdapter({ args: ["--replay", replay] }));
    const batches = join(stateDir, "batches");
    const adapter = adapters.get(failing)!;
    const version = adapter.version;
    let broken = false;
    // The member's lookup runs after the record's first write and before the write that names its run.
    adapter.version = async (...args) => {
      if (!broken) await chmod(batches, 0o500);
      broken = true;
      return version(...args);
    };
    try {
      const batch = await manager.startBatch(
        { kind: "ask", prompt: "inspect", cwd, backends: ["agy", "codex"], wait_s: 10 }, deadline(20_000));
      assert.ok(broken);
      assert.ok("members" in batch, JSON.stringify(batch));
      assert.deepEqual(batch.members.map((member) => member.reason), reasons);
      const admitted = batch.members.filter((member) => !member.reason);
      assert.deepEqual(admitted.map((member) => member.state), admitted.map(() => "succeeded"));
      assert.deepEqual(admitted.map((member) => member.run_id).sort(),
        (await manager.list(deadline())).map((run) => run.run_id).sort());
      const named = (answer: Awaited<ReturnType<RunManager["batchStatus"]>>) => {
        assert.ok("members" in answer, JSON.stringify(answer));
        return answer.members.map(({ run_id, state, reason }) => ({ run_id, state, reason }));
      };
      assert.deepEqual(named(await manager.batchStatus(batch.batch_id, 0, deadline())), named(batch));
      await chmod(batches, 0o700);
      await manager.reconcile(deadline());
      const other = new RunManager({ config, adapters, stateDir, serverId: "second" });
      assert.deepEqual(named(await other.batchStatus(batch.batch_id, 0, deadline())), named(batch), "written by the next pass");
    } finally {
      await chmod(batches, 0o700);
    }
  });
}

test("batch validates the whole request before admission", async t => {
  const { manager, cwd } = await setup(t, fakeAdapter());
  const input = { kind: "ask", prompt: "inspect", cwd, backends: ["codex", "agy"] };
  for (const backends of [["agy"], ["agy", "agy"], ["", "agy"], ["a", "b", "c", "d", "e", "f"]]) {
    assert.deepEqual(await manager.startBatch({ ...input, backends }, deadline()), { state: "failed", reason: "batch_backends_invalid" });
  }
  for (const [extra, reason] of [[{ kind: "implement" }, "batch_kind_unsupported"],
    [{ review_target: null }, "review_target_unsupported"], [{ extra: true }, "invalid_request"]] as const) {
    assert.deepEqual(await manager.startBatch({ ...input, ...extra }, deadline()), { state: "failed", reason });
  }
  assert.deepEqual(await manager.startBatch(input, deadline(0)), { state: "failed", reason: "deadline_exceeded" });
  assert.deepEqual(await manager.list(deadline()), []);
});

test("batch publishes admissions before a hung lookup and skips remaining members on deadline", async t => {
  const { manager, adapters, stateDir, cwd } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const entered = deferred<void>();
  const hung = fakeAdapter();
  hung.version = () => { entered.resolve(); return new Promise(() => {}); };
  adapters.set("codex", hung);
  let thirdLookups = 0;
  adapters.set("claude", { ...fakeAdapter(), version: async () => { thirdLookups++; return "0.0.0"; } });
  const expires = deadline(500);
  const keepAlive = sleep(650);
  const pending = manager.startBatch({ kind: "ask", prompt: "inspect", cwd, backends: ["agy", "codex", "claude"] }, expires);
  await entered.promise;
  const [filename] = await readdir(join(stateDir, "batches"));
  const other = new RunManager({ config, adapters, stateDir });
  const during = await other.batchStatus(filename.replace(/\.json$/, ""), 0, deadline());
  assert.ok("members" in during && during.members[0].run_id);
  assert.equal(during.members[2].state, "pending");
  const batch = await pending;
  assert.ok(Date.now() < expires.deadlineAt + 2_000);
  assert.ok("members" in batch);
  assert.equal(batch.members[0].run_id, during.members[0].run_id);
  assert.deepEqual(batch.members.slice(1).map(m => m.reason), ["deadline_exceeded", "deadline_exceeded"]);
  const final = await other.batchStatus(batch.batch_id, 0, deadline());
  assert.ok("members" in final);
  assert.deepEqual(final.members.slice(1).map(m => m.reason), ["deadline_exceeded", "deadline_exceeded"]);
  assert.equal(thirdLookups, 0);
  assert.equal((await manager.list(deadline())).length, 1);
  await keepAlive;
});


test("batch status bounds final result reads by the supplied deadline", { skip: !linux }, async t => {
  const { manager, cwd, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const batch = await manager.startBatch({ kind: "ask", prompt: "inspect", cwd, backends: ["agy", "unknown"] }, deadline());
  assert.ok("members" in batch && batch.members[0].run_id);
  const final = join(stateDir, "runs", batch.members[0].run_id, "final.md");
  await rm(final);
  await exec("mkfifo", [final]);
  const expires = deadline(150);
  const keepAlive = sleep(250);
  try {
    assert.deepEqual(await manager.batchStatus(batch.batch_id, 50, expires), { state: "failed", reason: "deadline_exceeded" });
    assert.ok(Date.now() < expires.deadlineAt + 2_000);
  } finally {
    await writeFile(final, "");
    await keepAlive;
  }
});

/** A git repository at the test's cwd with an optional .agent-mcp.json (#38). */
async function project(t: TestContext, policy?: unknown, adapter: Adapter = fakeAdapter({ args: ["--replay", replay] })) {
  const context = await setup(t, adapter);
  await git(context.cwd, "init", "-b", "work");
  await git(context.cwd, "commit", "--allow-empty", "-m", "base");
  const file = join(context.cwd, ".agent-mcp.json");
  const write = (value: unknown) => writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  if (policy !== undefined) await write(policy);
  return { ...context, file, write };
}

test("a valid project file tightens the run and is marked applied (#38)", async (t) => {
  const { manager, request, write, cwd } = await project(t, { max_timeout_s: 30 });
  const ok = await manager.start({ ...request, wait_s: 5 }, deadline(8000));
  const id = idOf(ok);
  assert.equal("project_policy" in ok && ok.project_policy, "applied");
  const listed = (await manager.list(deadline())).find((run) => run.run_id === id);
  assert.equal(listed?.project_policy, "applied");
  assert.equal(listed?.request.timeout_s, 30, "the owner's default is clamped to the project's maximum");
  assert.equal((await manager.result(id, deadline()))?.project_policy, "applied");

  const over = await manager.start({ ...request, timeout_s: 31 }, deadline());
  assert.deepEqual(["reason" in over && over.reason, "project_policy" in over && over.project_policy], ["invalid_timeout", "applied"]);

  await write({ max_depth: 0 });
  assert.equal(((await manager.start(request, deadline())) as { reason?: string }).reason, "max_depth", "read fresh per run");

  await write({ backends: { agy: { enabled: false } } });
  const disabled = await manager.start({ ...request, backend: undefined }, deadline());
  assert.equal((disabled as { reason?: string }).reason, "backend_required", "no default configured here");
  assert.equal(((await manager.start(request, deadline())) as { reason?: string }).reason, "backend_unavailable");

  await mkdir(join(cwd, "secret"));
  await write({ protected_paths: ["secret"] });
  const inside = await manager.start({ ...request, cwd: join(cwd, "secret") }, deadline());
  assert.equal((inside as { reason?: string }).reason, "protected_path", "a relative path resolves against the top level");
  await write({ protected_paths: ["missing"] });
  assert.equal(((await manager.start(request, deadline())) as { reason?: string }).reason, "protected_path_unresolved");
});

test("a disabled default backend is refused, never replaced by another default (#38)", async (t) => {
  const { manager, request, adapters } = await project(t, { backends: { agy: { enabled: false } } });
  adapters.set("codex", fakeAdapter({ args: ["--replay", replay] }));
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } },
    roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } },
    defaults: { roles: { explorer: "agy" }, kinds: { ask: "codex" } },
  }), adapters);
  const refused = await manager.start({ ...request, backend: undefined }, deadline());
  assert.equal((refused as { reason?: string }).reason, "backend_unavailable");
});

test("an added protected branch refuses an implement run (#38)", { skip: !linux }, async (t) => {
  const { manager, request, root, cwd } = await project(t);
  const linked = join(root, "linked");
  await git(cwd, "worktree", "add", "-b", "feature", linked);
  await writeFile(join(linked, ".agent-mcp.json"), JSON.stringify({ protected_branches: ["feature"] }));
  const refused = await manager.start({ ...request, kind: "implement", cwd: linked }, deadline());
  assert.deepEqual([(refused as { reason?: string }).reason, (refused as { project_policy?: string }).project_policy],
    ["protected_branch", "applied"]);
  // The owner's own list is untouched for a later run elsewhere.
  assert.deepEqual(config.policy.protected_branches, ["main", "master"]);
});

test("an invalid project file refuses every run without quoting it (#38)", async (t) => {
  const marker = "MARKER-7f3a91";
  const { manager, request, write, stateDir } = await project(t, `{"${marker}": 1}`);
  for (const content of [`{"${marker}": 1}`, `{ not json ${marker}`]) {
    await write(content);
    const refused = await manager.start(request, deadline());
    assert.deepEqual([(refused as { reason?: string }).reason, (refused as { project_policy?: string }).project_policy],
      ["project_policy_invalid", "invalid"]);
    const id = idOf(refused);
    assert.equal((await manager.list(deadline())).find((run) => run.run_id === id)?.project_policy, "invalid");
    const record = await readFile(join(stateDir, "runs", id, "meta.json"), "utf8");
    for (const text of [JSON.stringify(refused), record, JSON.stringify(await manager.result(id, deadline()))]) {
      assert.ok(!text.includes(marker), "the file never leaks");
    }
  }
});

test("no project file, or no git work tree, leaves the owner's policy and no marker (#38)", async (t) => {
  const inRepo = await project(t);
  const id = idOf(await inRepo.manager.start({ ...inRepo.request, wait_s: 5 }, deadline(8000)));
  assert.equal((await inRepo.manager.list(deadline())).find((run) => run.run_id === id)?.project_policy, undefined);
  const plain = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const other = idOf(await plain.manager.start({ ...plain.request, wait_s: 5 }, deadline(8000)));
  assert.equal((await plain.manager.list(deadline())).find((run) => run.run_id === other)?.request.timeout_s,
    config.policy.default_timeout_s);
});

test("a project's run cap counts every linked worktree of one repository (#59)", async (t) => {
  const release = deferred<void>();
  const held = fakeAdapter({ args: ["--replay", replay] });
  const start = held.start;
  held.start = async (spec, sink) => {
    const handle = await start(spec, sink);
    return { ...handle, done: release.promise.then(() => handle.done) };
  };
  const a = await project(t, { max_concurrent_runs: 1 }, held);
  a.manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 4 } }, a.adapters);
  await git(a.cwd, "add", ".agent-mcp.json");
  await git(a.cwd, "commit", "-m", "policy");
  const linked = join(a.root, "linked");
  await git(a.cwd, "worktree", "add", "-b", "feature", linked);
  const state = async (id: string) => (await a.manager.get(id, deadline()))?.state;
  const first = idOf(await a.manager.start(a.request, deadline()));
  await statusIs(a.manager, first, "running");
  const second = idOf(await a.manager.start({ ...a.request, cwd: linked }, deadline()));
  const b = join(a.root, "b");
  await mkdir(b);
  await git(b, "init", "-b", "work");
  const other = idOf(await a.manager.start({ ...a.request, cwd: b }, deadline()));
  await statusIs(a.manager, other, "running");
  assert.equal(await state(second), "queued", "a linked worktree shares its repository's cap");
  release.resolve();
  await statusIs(a.manager, first, "succeeded");
  await statusIs(a.manager, second, "succeeded");
});

test("a project's run cap holds its runs and lets other projects through, even when added mid-run (#38)", async (t) => {
  // Every run holds its slot until released, so the queued state is asserted while the first still runs.
  const release = deferred<void>();
  const held = fakeAdapter({ args: ["--replay", replay] });
  const start = held.start;
  held.start = async (spec, sink) => {
    const handle = await start(spec, sink);
    return { ...handle, done: release.promise.then(() => handle.done) };
  };
  const a = await project(t, undefined, held);
  const state = async (id: string) => (await a.manager.get(id, deadline()))?.state;
  // A first A run starts with no file at all; the cap appears while it runs.
  const first = idOf(await a.manager.start(a.request, deadline()));
  await statusIs(a.manager, first, "running");
  await a.write({ max_concurrent_runs: 1 });
  const second = idOf(await a.manager.start(a.request, deadline()));
  const b = join(a.root, "b");
  await mkdir(b);
  await git(b, "init", "-b", "work");
  const other = idOf(await a.manager.start({ ...a.request, cwd: b }, deadline()));
  await statusIs(a.manager, other, "running");
  assert.equal(await state(second), "queued", "the first A run counts although it had no cap");
  release.resolve();
  // Writing the file changed the first run's workspace, so it may end failed; only its slot matters here.
  await until(() => state(first), (s) => !!s && !["queued", "running", "cancelling"].includes(s));
  await statusIs(a.manager, second, "succeeded");
  await statusIs(a.manager, other, "succeeded");
  const counts = (a.manager as unknown as { runningBy: Map<string, number> }).runningBy;
  assert.deepEqual([...counts.keys()].filter((key) => key.startsWith("project:")), [], "emptied keys are dropped");
});

test("a chained review inherits its implementer's project policy (#38)", { skip: !linux }, async (t) => {
  const { manager, input, linked, adapters } = await chained(t, { policy: { max_concurrent_runs: 1 } });
  await writeFile(join(linked, ".agent-mcp.json"), JSON.stringify({ max_timeout_s: 30, max_concurrent_runs: 1 }));
  const implementer = adapters.get("agy")!;
  const start = implementer.start;
  implementer.start = async (spec, sink) => {
    await rm(join(spec.cwd, ".agent-mcp.json"));
    return start(spec, sink);
  };
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "succeeded");
  const review = (await manager.result(id, deadline()))?.review;
  assert.equal(review?.state, "succeeded");
  const record = (await manager.list(deadline())).find((run) => run.run_id === review?.run_id);
  assert.deepEqual([record?.request.timeout_s, record?.project_policy], [30, "applied"]);
});

test("a review_by backend the project disables is refused at admission (#38)", { skip: !linux }, async (t) => {
  const { manager, input, linked } = await chained(t);
  await writeFile(join(linked, ".agent-mcp.json"), JSON.stringify({ backends: { codex: { enabled: false } } }));
  const refused = await manager.start(input, deadline());
  assert.equal((refused as { reason?: string }).reason, "review_backend_unavailable");
});

test("an empty project file applies, and batch members carry project_policy (#38)", async (t) => {
  const { manager, request, adapters } = await project(t, {});
  const id = idOf(await manager.start({ ...request, wait_s: 5 }, deadline(8000)));
  assert.equal((await manager.list(deadline())).find((run) => run.run_id === id)?.project_policy, "applied");
  adapters.set("codex", fakeAdapter({ args: ["--replay", replay] }));
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } },
    roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } },
  }), adapters);
  const batch = await manager.startBatch({ kind: "ask", prompt: "batch", cwd: request.cwd, backends: ["agy", "codex"], wait_s: 0 }, deadline());
  assert.ok("members" in batch);
  assert.equal(batch.members[0]?.project_policy, "applied");
});

test("a chained review obeys a backend the owner disabled after its parent started (#38)", { skip: !linux }, async (t) => {
  const { manager, input, adapters, linked, policy } = await chained(t);
  await writeFile(join(linked, ".agent-mcp.json"), JSON.stringify({ max_timeout_s: 30 }));
  const implementer = adapters.get("agy")!;
  const start = implementer.start;
  implementer.start = async (spec, sink) => {
    manager.useConfig(configSchema.parse({
      ...config, backends: { agy: { enabled: true }, codex: { enabled: false } }, policy,
      roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
    }), adapters);
    return start(spec, sink);
  };
  const id = idOf(await manager.start(input, deadline()));
  await statusIs(manager, id, "succeeded");
  const review = (await manager.result(id, deadline()))?.review;
  assert.deepEqual([review?.state, review?.reason], ["failed", "backend_unavailable"]);
});

/** A linked worktree of `cwd` on a branch from its first commit, for implement runs. */
async function linkedWorktree(root: string, cwd: string): Promise<string> {
  await git(cwd, "init", "-b", "base");
  await git(cwd, "add", ".");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  const linked = join(root, "linked");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  return linked;
}

test("the caller's prompt is redacted from structured output only at 32 code points or more (#59, #176)", async (t) => {
  const args: string[] = [];
  const adapter = fakeAdapter({ args });
  const start = t.mock.method(adapter, "start");
  const { root, manager, request } = await setup(t, adapter, { repoNote: async () => "repository note" });
  const fixture = join(root, "structured.ndjson");
  args.push("--replay", fixture);
  // One astral character: 31 code points are 32 UTF-16 units, so a .length check would redact the first.
  for (const [prompt, redacted] of [[`😀${"s".repeat(30)}`, false], [`😀${"s".repeat(31)}`, true]] as const) {
    await writeFile(fixture, JSON.stringify({ event: "result", result: {
      status: "SUCCESS", response: "ok", structured_output: { [prompt]: { nested: [prompt, `x ${prompt} y`] } },
    } }));
    const shown = redacted ? "[redacted]" : prompt;
    for (const resume_session of [undefined, "session-1"]) {
      const started = await manager.start({ ...request, prompt, resume_session, wait_s: 3 }, deadline());
      assert.ok("result" in started && started.result, JSON.stringify(started));
      assert.deepEqual(started.result.structured_output, { [shown]: { nested: [shown, `x ${shown} y`] } });
      assert.equal(start.mock.calls.at(-1)?.arguments[0].prompt, resume_session ? `repository note\n\n${prompt}` : prompt);
    }
  }
});

test("a long prompt in a changed path, a rename source or the session id is kept (#59)", { skip: !linux }, async (t) => {
  const prompt = `PROMPT_IN_PATH_${"p".repeat(25)}`;
  const args: string[] = [];
  const adapter = fakeAdapter({ args });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await rename(join(spec.cwd, `${prompt}.txt`), join(spec.cwd, `moved-${prompt}.txt`));
    await writeFile(join(spec.cwd, `new-${prompt}.txt`), "new\n");
    return start(spec, sink);
  };
  const { root, cwd, manager, request } = await setup(t, adapter);
  const fixture = join(root, "session.ndjson");
  await writeFile(fixture, [
    { event: "init", conversation_id: `session-${prompt}` }, { event: "result", result: { status: "SUCCESS", response: "done" } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  args.push("--replay", fixture);
  await writeFile(join(cwd, `${prompt}.txt`), "the same content, so git sees a rename\n");
  const linked = await linkedWorktree(root, cwd);
  const started = await manager.start({ ...request, prompt, kind: "implement", cwd: linked, wait_s: 3 }, deadline());
  assert.ok("result" in started && started.result, JSON.stringify(started));
  assert.equal(started.result.session_id, `session-${prompt}`);
  assert.deepEqual([...started.result.changed_files].sort((a, b) => a.path < b.path ? -1 : 1), [
    { status: "R100", from: `${prompt}.txt`, path: `moved-${prompt}.txt` },
    { status: "A", path: `new-${prompt}.txt` },
  ]);
});

test("after a normal exit the run's leftover processes are stopped before the final snapshot (#59)", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter();
  const { root, cwd, manager, request } = await setup(t, adapter);
  const pidFile = join(root, "leftover.pid");
  adapter.start = async (spec) => {
    // The leader writes a file, leaves a process in its group and exits; the leftover writes a file later.
    const leftover = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`
      + ` setTimeout(() => fs.writeFileSync("late.txt", "late\\n"), 1000); setInterval(() => {}, 1000);`;
    const leader = `require("node:fs").writeFileSync("early.txt", "early\\n");`
      + ` require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(leftover)}], { stdio: "ignore" }).unref();`
      + " setTimeout(() => {}, 500);";
    const child = spawn(process.execPath, ["-e", leader], { cwd: spec.cwd, env: spec.env, detached: true, stdio: "ignore" });
    await once(child, "spawn");
    const done = once(child, "exit").then(([code, signal]) => ({
      status: "succeeded" as const, exit_code: code as number | null, signal: signal as string | null,
      final_text: "done", denied_actions: [],
    }));
    return { pid: child.pid, sessionId: () => undefined, done, send: async () => {}, cancel: async () => { child.kill(); await done; } };
  };
  const linked = await linkedWorktree(root, cwd);
  const started = await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 6 }, deadline(8000));
  const pid = Number(await readFile(pidFile, "utf8"));
  t.after(() => { if (live(pid)) process.kill(pid, "SIGKILL"); });
  assert.equal(started.state, "succeeded", JSON.stringify(started));
  assert.equal(live(pid), false, "the leftover process is gone when the run ends");
  assert.ok("result" in started && started.result);
  assert.deepEqual(started.result.changed_files, [{ status: "A", path: "early.txt" }]);
  await sleep(1200);
  assert.equal(existsSync(join(linked, "late.txt")), false);
});

test("a run whose backend leaves stdout held open ends with its verdict, and the leftover is stopped (#63)", { skip: !linux, timeout: 20_000 }, async (t) => {
  const adapter = fakeAdapter();
  const { root, manager, request } = await setup(t, adapter);
  const pidFile = join(root, "held.pid");
  const script = join(root, "held.sh");
  await writeFile(script, HELD_STDOUT);
  adapter.start = async (spec, sink) => {
    const child = await launch<unknown>("/bin/sh", [script], { cwd: spec.cwd, env: { ...spec.env, PIDFILE: pidFile } }, sink, () => {});
    const done = child.closed.then(({ exit_code, signal }) => ({
      status: "succeeded" as const, exit_code, signal, final_text: "done", denied_actions: [],
    }));
    return { pid: child.pid, sessionId: () => undefined, done, send: async () => {}, cancel: async () => { child.terminate(); await done; } };
  };
  const started = await manager.start({ ...request, timeout_s: 20, wait_s: 8 }, deadline(10_000));
  const pid = Number(await readFile(pidFile, "utf8"));
  t.after(() => { if (live(pid)) process.kill(pid, "SIGKILL"); });
  assert.equal(started.state, "succeeded", JSON.stringify(started));
  assert.equal(live(pid), false, "the leftover is gone when the run ends");
  const events: Record<string, unknown>[] = (await manager.events(idOf(started), 0, 100))!.events;
  assert.ok(events.some((event) => event.type === "warning" && event.text === "output_held_open"));
  assert.ok(!events.some((event) => event.text === "cleanup_unverified"));
});

/** A run whose leftover acknowledges the cleanup's SIGTERM and ignores it, holding the cleanup until its SIGKILL. */
async function heldCleanup(t: TestContext) {
  const adapter = fakeAdapter();
  const { root, stateDir, manager, request } = await setup(t, adapter);
  const pidFile = join(root, "leftover.pid");
  const ackFile = join(root, "term.ack");
  adapter.start = async (spec) => {
    // The leftover writes its pid only once its handler is installed; the leader exits only after that.
    const leftover = `const fs = require("node:fs"); process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(ackFile)}, "1"));`
      + ` fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const leader = `const fs = require("node:fs");`
      + ` require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(leftover)}], { stdio: "ignore" }).unref();`
      + ` const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)})) clearInterval(wait); }, 20);`;
    const child = spawn(process.execPath, ["-e", leader], { cwd: spec.cwd, env: spec.env, detached: true, stdio: "ignore" });
    await once(child, "spawn");
    const done = once(child, "exit").then(([code, signal]) => ({
      status: "succeeded" as const, exit_code: code as number | null, signal: signal as string | null,
      final_text: "done", denied_actions: [],
    }));
    return { pid: child.pid, sessionId: () => undefined, done, send: async () => {}, cancel: async () => { child.kill(); await done; } };
  };
  const id = idOf(await manager.start({ ...request, wait_s: 0 }, deadline()));
  for (let i = 0; i < 200 && !existsSync(ackFile); i++) await sleep(50);
  assert.ok(existsSync(ackFile), "the cleanup reached the leftover");
  const pid = Number(await readFile(pidFile, "utf8"));
  t.after(() => { if (live(pid)) process.kill(pid, "SIGKILL"); });
  return { manager, stateDir, id, pid };
}

test("a cancel during the cleanup after a normal exit answers run_finished and keeps the outcome (#63)", { skip: !linux, timeout: 20_000 }, async (t) => {
  const { manager, stateDir, id, pid } = await heldCleanup(t);
  assert.deepEqual(await manager.cancel(id, deadline(500)), { run_id: id, state: "running", reason: "run_finished" });
  assert.equal(JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")).state, "running");
  assert.deepEqual(await manager.cancel(id, deadline(5_000)), { run_id: id, state: "succeeded", reason: "run_finished" });
  assert.equal((await manager.get(id))?.state, "succeeded");
  assert.equal(live(pid), false);
});

test("stopping every run during that cleanup keeps the run's outcome (#63)", { skip: !linux, timeout: 20_000 }, async (t) => {
  const { manager, id } = await heldCleanup(t);
  await manager.shutdown(deadline(5_000));
  assert.equal((await manager.get(id))?.state, "succeeded");
});

test("a failed event write is ignored, but a failed meta write still ends the run as run_store_failed (#59)",
  { skip: !linux || process.getuid?.() === 0 }, async (t) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const start = adapter.start;
    let breakMeta = false;
    let runDir = "";
    adapter.start = async (spec, sink) => {
      runDir = spec.runDir;
      if (!breakMeta) {
        // Every append fails: the event log is a directory.
        await rm(join(spec.runDir, "events.ndjson"));
        await mkdir(join(spec.runDir, "events.ndjson"));
        return start(spec, sink);
      }
      const handle = await start(spec, sink);
      // The pgid record can't be written; the error event recorded after it must not hide that.
      await chmod(spec.runDir, 0o500);
      return handle;
    };
    const { manager, request } = await setup(t, adapter);
    const ok = await manager.start({ ...request, wait_s: 3 }, deadline());
    assert.equal(ok.state, "succeeded", JSON.stringify(ok));
    assert.equal("result" in ok && ok.result?.final_text, "ok\n");

    breakMeta = true;
    const broken = await manager.start({ ...request, wait_s: 3 }, deadline());
    await chmod(runDir, 0o700);
    assert.deepEqual([broken.state, broken.reason], ["failed", "run_store_failed"]);
  });

test("a burst of 200 events lands in order with fewer than 10 appends", async (t) => {
  const events = Array.from({ length: 200 }, (_, t) => ({ t, type: "message" as const, text: String(t) }));
  const firstAppend = deferred<void>();
  const release = deferred<void>();
  const adapter = fakeAdapter();
  adapter.start = async (_spec, sink) => {
    sink(events[0]);
    await firstAppend.promise;
    for (const event of events.slice(1)) sink(event);
    release.resolve();
    return {
      pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {},
      done: Promise.resolve({ status: "succeeded", exit_code: 0, signal: null, final_text: "ok", denied_actions: [] }),
    };
  };
  let calls = 0;
  const { manager, request, stateDir } = await setup(t, adapter, {
    async appendEvents(path, text) {
      if (++calls === 1) {
        firstAppend.resolve();
        await release.promise;
      }
      await appendFile(path, text);
    },
  });
  const result = await manager.start({ ...request, wait_s: 3 }, deadline());
  assert.equal(result.state, "succeeded", JSON.stringify(result));
  const log = await readFile(join(stateDir, "runs", idOf(result), "events.ndjson"), "utf8");
  assert.equal(log, events.map(event => JSON.stringify(event) + "\n").join(""));
  assert.ok(calls < 10, `expected fewer than 10 appends, got ${calls}`);
});

for (const storeFailure of [false, true]) {
  test(`${storeFailure ? "dispose" : "finish"} waits for the last event append before publishing terminal meta`, async (t) => {
    const entered = deferred<EventSink>();
    const done = deferred<BackendOutcome>();
    const finishing = deferred<void>();
    const adapter = fakeAdapter();
    adapter.start = async (_spec, sink) => {
      // Let execute queue the handle metadata before emitting events.
      setImmediate(() => entered.resolve(sink));
      return {
        pid: undefined, send: async () => {}, cancel: async () => {}, done: done.promise,
        sessionId() {
          finishing.resolve();
          // Force the fallback before finish reaches its write barrier.
          if (storeFailure) throw new Error("injected finish failure");
          return undefined;
        },
      };
    };
    const first = deferred<void>();
    const releaseFirst = deferred<void>();
    const last = deferred<void>();
    const releaseLast = deferred<void>();
    const events = [1, 2, 3].map(t => ({ t, type: "message" as const, text: String(t) }));
    const { manager, request, stateDir } = await setup(t, adapter, {
      async appendEvents(path, text) {
        if (text.includes(JSON.stringify(events[0]))) {
          first.resolve();
          await releaseFirst.promise;
        }
        if (text.includes(JSON.stringify(events[2]))) {
          last.resolve();
          await releaseLast.promise;
        }
        await appendFile(path, text);
      },
    });
    const id = idOf(await manager.start(request, deadline()));
    const dir = join(stateDir, "runs", id);
    const emit = await entered.promise;
    emit(events[0]);
    await first.promise;
    emit(events[1]);
    emit(events[2]);
    done.resolve({ status: "succeeded", exit_code: 0, signal: null, final_text: "ok", denied_actions: [] });
    releaseFirst.resolve();
    try {
      await Promise.all([last.promise, finishing.promise]);
      await sleep(100);
      assert.equal(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).state, "running");
    } finally {
      releaseLast.resolve();
    }
    const terminal = await statusIs(manager, id, storeFailure ? "failed" : "succeeded");
    if (storeFailure) assert.equal(terminal?.reason, "run_store_failed");
    assert.equal(await readFile(join(dir, "events.ndjson"), "utf8"), events.map(event => JSON.stringify(event) + "\n").join(""));
  });
}

test("a result counts the run's tool calls, including none (#59)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  let calls = 0;
  adapter.start = async (spec, sink) => {
    for (let i = 0; i < calls; i++) {
      sink({ t: Date.now(), type: "tool_call", name: "commandExecution" });
      sink({ t: Date.now(), type: "tool_result", name: "commandExecution", ok: true });
    }
    return start(spec, sink);
  };
  const { manager, request } = await setup(t, adapter);
  for (const count of [0, 2]) {
    calls = count;
    const started = await manager.start({ ...request, wait_s: 3 }, deadline());
    assert.ok("result" in started && started.result, JSON.stringify(started));
    assert.equal(started.result.tool_calls, count);
    assert.equal((await manager.result(idOf(started), deadline()))?.tool_calls, count);
  }
});

test("timeout_s above 2 147 483 s is refused in single and batch input (#59)", async (t) => {
  const { manager, adapters, request, cwd } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  adapters.set("codex", adapters.get("agy")!);
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } }, policy: { ...config.policy, max_timeout_s: 2_147_483 },
    roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } },
  }), adapters);
  assert.deepEqual(await manager.start({ ...request, timeout_s: 2_147_484 }, deadline()), { state: "failed", reason: "invalid_request", field: "timeout_s" });
  assert.equal((await manager.start({ ...request, timeout_s: 2_147_483, wait_s: 3 }, deadline())).state, "succeeded");
  const batch = { kind: "ask", prompt: "batch timeout", cwd, backends: ["agy", "codex"], wait_s: 3 };
  assert.deepEqual(await manager.startBatch({ ...batch, timeout_s: 2_147_484 }, deadline()), { state: "failed", reason: "invalid_request" });
  const accepted = await manager.startBatch({ ...batch, timeout_s: 2_147_483 }, deadline());
  assert.ok("members" in accepted, JSON.stringify(accepted));
  assert.deepEqual(accepted.members.map((m) => m.state), ["succeeded", "succeeded"]);
});

test("the run's git diff commands disable hooks and fsmonitor (#59)", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await writeFile(join(spec.cwd, "changed.txt"), "change\n");
    return start(spec, sink);
  };
  const { root, cwd, manager, request } = await setup(t, adapter);
  const linked = await linkedWorktree(root, cwd);
  const real = (await exec("sh", ["-c", "command -v git"])).stdout.trim();
  const bin = join(root, "bin");
  const log = join(root, "git.log");
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const started = await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 3 }, deadline());
  assert.equal(started.state, "succeeded", JSON.stringify(started));
  const lines = (await readFile(log, "utf8")).split("\n");
  const safe = /^-C \S+ -c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false -c safe\.bareRepository=explicit diff /;
  for (const command of ["diff --name-status", "diff --no-ext-diff --no-textconv"]) {
    const found = lines.filter((line) => line.includes(command));
    assert.equal(found.length, 1, command);
    assert.match(found[0]!, safe);
  }
});

test("prune removes old finished batches and expired previews and keeps the rest; previews expire at retain_days 0 (#59)", async (t) => {
  const { root, at, plant, manage } = await pruneStore(t);
  const batches = join(root, "state", "batches");
  const previews = join(root, "state", "config-previews");
  await mkdir(batches);
  await mkdir(previews);
  await plant("member-done", { state: "succeeded", created_at: at(60), finished_at: at(40) });
  await plant("member-running", { state: "running", created_at: at(60) });
  const batch = (id: string, created_at: number, members: object[]) => writeFile(join(batches, `${id}.json`),
    JSON.stringify({ batch_id: id, created_at, admission_deadline: created_at, kind: "ask", members }));
  await batch("old-done", at(40), [
    { backend: "agy", run_id: "member-done", state: "succeeded" }, { backend: "codex", run_id: "member-gone", state: "succeeded" },
    { backend: "?", state: "failed", reason: "backend_unavailable" },
  ]);
  await batch("old-active", at(40), [{ backend: "agy", run_id: "member-running", state: "running" }]);
  await batch("recent", at(5), [{ backend: "agy", run_id: "member-gone", state: "succeeded" }]);
  const preview = (id: string, minutes: number) => writeFile(join(previews, `${id}.json`), JSON.stringify({
    patch: {}, sha256_of_base_bytes: "0".repeat(64), loosening: [], created_at: new Date(at(0) - minutes * 60_000).toISOString(),
  }));
  await preview("expired", 61);
  await preview("fresh", 30);
  const left = async () => [(await readdir(batches)).sort(), (await readdir(previews)).sort()];
  const all = await left();
  assert.deepEqual(await manage().prune({ dryRun: true }), { runs: 1, batches: 1, previews: 1 });
  assert.deepEqual(await left(), all);
  assert.deepEqual(await manage().prune(), { runs: 1, batches: 1, previews: 1 });
  assert.deepEqual(await left(), [["old-active.json", "recent.json"], ["fresh.json"]]);

  await preview("expired-again", 61);
  await batch("old-gone", at(40), [{ backend: "agy", run_id: "member-gone", state: "succeeded" }]);
  assert.deepEqual(await manage(0).prune(), { runs: 0, batches: 0, previews: 1 });
  assert.deepEqual(await left(), [["old-active.json", "old-gone.json", "recent.json"], ["fresh.json"]]);
});

test("a file in place of a run folder reads as an unknown run, and prune keeps a batch that names it", async (t) => {
  const { stateDir, runs, at, manage, left } = await pruneStore(t);
  const id = "filed";
  await writeFile(join(runs, id), "not a folder");
  const manager = manage();
  const reads = {
    get: () => manager.get(id), result: () => manager.result(id, deadline()), status: () => manager.status(id, deadline()),
    events: () => manager.events(id, 0, 10), cancel: () => manager.cancel(id, deadline()),
    finalText: () => manager.finalText(id), diffText: () => manager.diffText(id),
  };
  const answers = await Promise.all(Object.entries(reads).map(async ([name, read]) =>
    [name, await read().catch((error: NodeJS.ErrnoException) => error.code)]));
  assert.deepEqual(answers, Object.keys(reads).map((name) => [name, undefined]));
  assert.deepEqual(await manager.list(deadline()), []);

  // A final record held in memory only: its answer is empty when the folder is gone or replaced.
  (manager as unknown as { unsaved: Map<string, unknown> }).unsaved
    .set(id, { run_id: id, state: "succeeded", created_at: at(40), finished_at: at(40), request: {} });
  assert.equal((await manager.result(id, deadline()))?.final_text, "");

  const batches = join(stateDir, "batches");
  await mkdir(batches);
  await writeFile(join(batches, "old.json"), JSON.stringify({
    batch_id: "old", created_at: at(40), admission_deadline: at(40), kind: "ask", members: [{ backend: "agy", run_id: id, state: "succeeded" }],
  }));
  assert.deepEqual(await manage().prune({ dryRun: true }), { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual(await manage().prune(), { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual(await readdir(batches), ["old.json"]);
  assert.deepEqual(await left(), [id]);
});

test("the findings schema meets strict structured output: every object closed, every property required (#59)", () => {
  const check = (node: unknown, path: string): void => {
    if (!node || typeof node !== "object") return;
    const schema = node as { type?: unknown; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown; items?: unknown };
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false, `${path}: additionalProperties`);
      assert.deepEqual([...schema.required ?? []].sort(), Object.keys(schema.properties ?? {}).sort(), `${path}: required`);
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) check(child, `${path}/${key}`);
    check(schema.items, `${path}/items`);
  };
  check(FINDINGS_SCHEMA, "");
});

test("a binary replaced at the same path after admission is refused at launch, read-only runs included (#59)", { skip: !linux }, async (t) => {
  const release = deferred<void>();
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  let launches = 0;
  adapter.start = async (spec, sink) => {
    launches++;
    const handle = await start(spec, sink);
    return launches === 1 ? { ...handle, done: release.promise.then(() => handle.done) } : handle;
  };
  const { root, manager, request } = await setup(t, adapter);
  const file = join(root, "backend");
  await writeFile(file, "#!/bin/sh\necho 0.0.0\n", { mode: 0o755 });
  adapter.binary = () => file;
  adapter.version = async () => "0.0.0";
  manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 1 } }, new Map([["agy", adapter]]));
  const first = idOf(await manager.start(request, deadline()));
  await statusIs(manager, first, "running");
  const queued = idOf(await manager.start(request, deadline()));
  // An in-place update: same path, another file.
  await writeFile(file, "#!/bin/sh\necho 0.0.0 # a different build\n", { mode: 0o755 });
  release.resolve();
  await statusIs(manager, first, "succeeded");
  const result = await until(() => manager.get(queued, deadline()), (run) => !!run && !["queued", "running"].includes(run.state));
  assert.deepEqual([result?.state, result?.reason], ["failed", "backend_unverified"]);
  assert.equal(launches, 1, "the replaced binary never ran");
});

test("prune deletes only agent-mcp previews, and never through a symlinked directory (#59)", async (t) => {
  const { root, at, manage } = await pruneStore(t);
  const old = new Date(at(0) - 61 * 60_000).toISOString();
  const preview = JSON.stringify({ patch: {}, sha256_of_base_bytes: "0".repeat(64), loosening: [], created_at: old });
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "victim.json"), preview);
  await symlink(outside, join(root, "state", "config-previews"));
  assert.deepEqual(await manage(0).prune(), { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual(await readdir(outside), ["victim.json"], "a symlinked directory is not followed");

  await rm(join(root, "state", "config-previews"));
  const previews = join(root, "state", "config-previews");
  await mkdir(previews);
  await writeFile(join(previews, "other.json"), JSON.stringify({ created_at: old, note: "not a preview" }));
  assert.deepEqual(await manage(0).prune(), { runs: 0, batches: 0, previews: 0 });
  assert.deepEqual(await readdir(previews), ["other.json"], "a file that is not a preview is kept");
});

test("a corrupt probes file blocks no tested version and leaves untested ones unverified, not preflight_failed (#62)", async (t) => {
  const corrupt = async (version: string) => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    adapter.version = async () => version;
    const context = await setup(t, adapter);
    await mkdir(context.stateDir, { recursive: true });
    await writeFile(join(context.stateDir, "probes.json"), "{ not json");
    return context;
  };
  const tested = await corrupt("0.0.0");
  assert.equal((await tested.manager.start({ ...tested.request, wait_s: 3 }, deadline())).state, "succeeded");
  const untested = await corrupt("9.9.9");
  const refused = await untested.manager.start(untested.request, deadline());
  assert.deepEqual([refused.state, refused.reason], ["failed", "backend_unverified"]);
});

// ---- Dry runs (#65) ----

/** The wire form: undefined fields dropped, as the MCP reply and meta.json have them. */
const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
const dryStart = async (manager: RunManager, input: Record<string, unknown>, options = deadline()) =>
  wire(await manager.start({ ...input, dry_run: true }, options));

/** The dry run first, then the real one: the same fixed reason, and the dry run leaves no record. */
async function sameRefusal(manager: RunManager, input: Record<string, unknown>, reason: string) {
  const before = (await manager.list(deadline())).length;
  const dry = await dryStart(manager, input);
  assert.equal((await manager.list(deadline())).length, before, `${reason}: the dry run left a record`);
  const real = wire(await manager.start(input, deadline()));
  // The real run is refused, recorded, with that reason: not merely failed later.
  assert.deepEqual([real.state, real.reason, real.refused, typeof real.run_id], ["failed", reason, true, "string"], JSON.stringify(real));
  assert.deepEqual(dry, { dry_run: true, admitted: false, reason, ...(real.gate !== undefined && { gate: real.gate }) }, reason);
}

/** A main checkout on `base` with a linked worktree on `branch`. */
async function lockedTree(cwd: string, root: string, branch = "worker") {
  await git(cwd, "init", "-b", "base");
  await git(cwd, "commit", "--allow-empty", "-m", "base");
  const linked = join(root, "linked");
  await git(cwd, "worktree", "add", "-b", branch, linked);
  return { linked, lock: join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock") };
}

test("a dry run gives the same refusal as a real run (#65)", { skip: !linux }, async (t) => {
  const { root, cwd, manager, adapters, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const { backend: _backend, ...bare } = request;
  await sameRefusal(manager, bare, "backend_required");
  await sameRefusal(manager, { ...request, timeout_s: config.policy.max_timeout_s + 1 }, "invalid_timeout");
  await sameRefusal(manager, { ...request, backend: "nope" }, "backend_unavailable");
  await sameRefusal(manager, { ...request, review_by: "codex" }, "review_unsupported");
  await sameRefusal(manager, { ...request, worktree: "HEAD" }, "worktree_unsupported");
  await sameRefusal(manager, { ...request, kind: "implement" }, "linked_worktree_required");
  const { linked } = await lockedTree(cwd, root, "main");
  await sameRefusal(manager, { ...request, kind: "implement", cwd: linked }, "protected_branch");
  await git(linked, "switch", "-c", "worker");
  await writeFile(join(linked, "staged.txt"), "staged\n");
  await git(linked, "add", "staged.txt");
  await sameRefusal(manager, { ...request, kind: "implement", cwd: linked }, "staged_changes");
  await git(linked, "reset", "-q");
  await sameRefusal(manager, { ...request, kind: "implement", cwd, worktree: "nope^^" }, "invalid_base");
  manager.useConfig(configSchema.parse({
    ...config, roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, allowed_models: ["fake-model"] } },
  }), adapters);
  await sameRefusal(manager, { ...request, model: "other-model" }, "model_not_allowed");
  manager.useConfig(config, new Map([["agy", fakeAdapter({ capabilities: { mcp_allowlist: "unenforced" } })]]));
  await sameRefusal(manager, request, "mcp_allowlist_unenforced");
});

test("a dry run gives the same version-gate and missing-binary refusals as a real run (#65)", async (t) => {
  const unverified = fakeAdapter({ args: ["--replay", replay] });
  unverified.version = async () => "9.9.9";
  const first = await setup(t, unverified);
  await sameRefusal(first.manager, first.request, "backend_unverified");
  const { adapter, control } = missingBinary();
  const second = await setup(t, adapter);
  await sameRefusal(second.manager, second.request, "binary_not_found");
  assert.equal(control.starts, 0);
});

/** An entry's type, time and content, or null when it is absent. */
async function entry(path: string) {
  const info = await lstat(path).catch(() => null);
  if (!info) return null;
  const content = info.isSymbolicLink() ? await readlink(path)
    : info.isDirectory() ? (await readdir(path)).join(",") : await readFile(path, "utf8");
  return { link: info.isSymbolicLink(), dir: info.isDirectory(), mtime: info.mtimeMs, content };
}

test("dry and real runs agree on the worktree lock (#65)", { skip: !linux }, async (t) => {
  const { root, cwd, manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const { linked, lock } = await lockedTree(cwd, root);
  const reap = `${lock}.reap`;
  const input = { ...request, kind: "implement", cwd: linked, wait_s: 3 };
  const live = { pid: process.pid, start_time: processIdentity(process.pid)!.start_time, run_id: "other" };
  const stale = { pid: process.pid, start_time: "0", run_id: "old" };
  const old = (Date.now() - 120_000) / 1000;
  const cases: [string, () => Promise<void>, string | undefined][] = [
    ["a live owner", () => writeFile(lock, JSON.stringify(live)), "worktree_locked"],
    ["a dangling symlink", () => symlink(join(root, "nowhere"), lock), "worktree_locked"],
    ["a stale owner during a fresh recovery", async () => { await writeFile(lock, JSON.stringify(stale)); await mkdir(reap); }, "worktree_locked"],
    ["a stale owner with an old non-empty .reap", async () => {
      await writeFile(lock, JSON.stringify(stale)); await mkdir(reap); await writeFile(join(reap, "x"), ""); await utimes(reap, old, old);
    }, "worktree_locked"],
    ["a stale owner with a .reap file", async () => { await writeFile(lock, JSON.stringify(stale)); await writeFile(reap, ""); }, "worktree_locked"],
    ["a stale owner with an old empty .reap", async () => {
      await writeFile(lock, JSON.stringify(stale)); await mkdir(reap); await utimes(reap, old, old);
    }, "worktree_locked"],
    ["a stale owner alone", () => writeFile(lock, JSON.stringify(stale)), undefined],
  ];
  for (const [name, arrange, reason] of cases) {
    await rm(lock, { force: true });
    await rm(reap, { recursive: true, force: true });
    await arrange();
    const before = [await entry(lock), await entry(reap)];
    const dry = await dryStart(manager, input);
    assert.deepEqual([await entry(lock), await entry(reap)], before, `${name}: the dry run touched the lock`);
    const real = await manager.start(input, deadline());
    if (reason) {
      assert.deepEqual(dry, { dry_run: true, admitted: false, reason }, name);
      assert.equal((real as { reason?: string }).reason, reason, name);
    } else {
      assert.equal(dry.admitted, true, `${name}: ${JSON.stringify(dry)}`);
      // Admitted for real: not a refusal, and it took the lock (the reap worked).
      assert.ok(!("refused" in real) && ["queued", "running", "succeeded", "failed"].includes(String(real.state)), `${name}: ${JSON.stringify(real)}`);
      const id = idOf(real);
      await until(() => manager.status(id, deadline()), (status) => !!status && !["queued", "running", "cancelling"].includes(status.state));
      const record = await manager.get(id, deadline());
      assert.ok(record && !record.refused && record.reason !== "worktree_locked", `${name}: ${JSON.stringify(record)}`);
    }
  }
  await rm(lock, { force: true });
  await rm(reap, { recursive: true, force: true });
});

test("dry and real runs agree on a symlink under the worktree root (#65)", { skip: !linux }, async (t) => {
  const { root, manager, request, trees } = await mainCheckout(t, fakeAdapter({ args: ["--replay", replay] }));
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(trees, { recursive: true });
  await symlink(elsewhere, join(trees, "workspace"));
  await sameRefusal(manager, { ...request, kind: "implement", worktree: "HEAD" }, "worktree_create_failed");
  assert.deepEqual(await readdir(elsewhere), []);
});

test("a dry run does not predict worktree copy failures (#65)", { skip: !linux }, async (t) => {
  const { cwd, manager, request } = await mainCheckout(t, fakeAdapter({ args: ["--replay", replay] }), {}, { copy: ["plain.txt"] });
  // An unignored copy is refused only once the worktree exists: the documented gap.
  await writeFile(join(cwd, "plain.txt"), "not ignored");
  const input = { ...request, kind: "implement", worktree: "HEAD" };
  assert.equal((await dryStart(manager, input)).admitted, true);
  assert.equal((wire(await manager.start(input, deadline()))).reason, "worktree_create_failed");
});

test("a dry run leaves nothing behind (#65)", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  let starts = 0;
  const start = adapter.start.bind(adapter);
  adapter.start = (spec, sink) => { starts++; return start(spec, sink); };
  const { root, cwd, stateDir, manager, request } = await mainCheckout(t, adapter);
  const linked = join(root, "linked");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  const look = async () => [
    (await readdir(stateDir, { recursive: true })).sort(), (await manager.list(deadline())).length,
    await git(cwd, "worktree", "list", "--porcelain"), await git(cwd, "branch", "--list", "agent/*"), existsSync(lock),
  ];
  const before = await look();
  const admitted = await dryStart(manager, { ...request, kind: "implement", cwd: linked });
  const roleSettings = config.roles.worker!.agy!;
  assert.deepEqual(admitted, {
    dry_run: true, admitted: true, backend: "agy", kind: "implement", role: "worker",
    ...wire(resolveModel(config, "worker", "agy", {})), timeout_s: config.policy.default_timeout_s,
    caps: wire(capFor("implement", "agy", roleSettings, {})), would_queue: false, child_mcp: [],
  });
  assert.equal((await dryStart(manager, { ...request, kind: "implement", worktree: "HEAD" })).admitted, true);
  await writeFile(join(linked, "staged.txt"), "staged\n");
  await git(linked, "add", "staged.txt");
  assert.equal((await dryStart(manager, { ...request, kind: "implement", cwd: linked })).reason, "staged_changes");
  assert.deepEqual(await look(), before);
  assert.equal(starts, 0);
  // The settings a real run records for the same request.
  await git(linked, "reset", "-q");
  const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 3 }, deadline()));
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  const { dry_run: _dry, admitted: _admitted, would_queue: _queue, kind: _kind, child_mcp: _mcp, caps, timeout_s, backend, role, ...model } = admitted;
  assert.deepEqual({ backend, role, timeout_s, caps, ...model },
    { backend: meta.request.backend, role: meta.request.role, timeout_s: meta.request.timeout_s, caps: meta.caps,
      model: meta.model, ...(meta.effort !== undefined && { effort: meta.effort }) });
});

test("would_queue reflects this server's caps (#65)", async (t) => {
  const { manager, adapters, request } = await setup(t, fakeAdapter({ args: ["--replay", replay, "--sleep", "60000"] }));
  manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 1 } }, adapters);
  assert.equal((await dryStart(manager, request)).would_queue, false);
  const id = idOf(await manager.start(request, deadline()));
  await statusIs(manager, id, "running");
  assert.equal((await dryStart(manager, request)).would_queue, true);
});

test("a dry run with a past deadline is not admitted (#65)", async (t) => {
  const { manager, request } = await setup(t, fakeAdapter());
  const { prompt: _prompt, ...noPrompt } = request;
  assert.deepEqual(await dryStart(manager, noPrompt, { deadlineAt: Date.now() - 1 }), { state: "failed", reason: "deadline_exceeded" });
});

test("a dry run during exit is not admitted (#65)", async (t) => {
  const { manager, request } = await setup(t, fakeAdapter());
  const { prompt: _prompt, ...noPrompt } = request;
  await manager.shutdown(deadline());
  assert.deepEqual(await dryStart(manager, noPrompt), { state: "failed", reason: "server_exiting" });
});

test("the late rechecks stop a dry admission (#65)", { skip: !linux }, async (t) => {
  // Exit while the version is asked.
  {
    const adapter = fakeAdapter();
    const entered = deferred<void>();
    const release = deferred<string>();
    adapter.version = () => { entered.resolve(); return release.promise; };
    const { root, cwd, stateDir, manager, request } = await setup(t, adapter);
    const { linked, lock } = await lockedTree(cwd, root);
    const { prompt: _prompt, ...noPrompt } = request;
    const pending = manager.start({ ...noPrompt, kind: "implement", cwd: linked, dry_run: true }, deadline());
    const first = await Promise.race([entered.promise.then(() => "version"), pending.then(() => "returned")]);
    assert.equal(first, "version", JSON.stringify(await Promise.race([pending, Promise.resolve("pending")])));
    const stopping = manager.shutdown(deadline());
    release.resolve("0.0.0");
    assert.deepEqual(wire(await pending), { state: "failed", reason: "server_exiting" });
    await stopping;
    assert.equal(existsSync(lock), false);
    assert.deepEqual(await readdir(join(stateDir, "runs")), []);
  }
  // The deadline passes after the last await, before the answer.
  {
    const adapter = fakeAdapter();
    const { adapters, stateDir, request } = await setup(t, adapter);
    let now = Date.now();
    const at = now + 4000;
    const capabilities = adapter.capabilities.bind(adapter);
    adapter.capabilities = (spec) => { now = at; return capabilities(spec); };
    const manager = new RunManager({ config, adapters, stateDir, now: () => now });
    const { prompt: _prompt, ...noPrompt } = request;
    assert.deepEqual(wire(await manager.start({ ...noPrompt, dry_run: true }, { deadlineAt: at })),
      { state: "failed", reason: "deadline_exceeded" });
  }
});

test("a prompt is required unless dry_run (#65)", async (t) => {
  const { manager, request } = await setup(t, fakeAdapter());
  const { prompt: _prompt, ...noPrompt } = request;
  assert.deepEqual(await manager.start(noPrompt, deadline()), { state: "failed", reason: "invalid_request", field: "prompt" });
  assert.deepEqual(await manager.start({ ...noPrompt, dry_run: false }, deadline()), { state: "failed", reason: "invalid_request", field: "prompt" });
  const { backend: _backend, ...shared } = noPrompt;
  assert.deepEqual(await manager.startBatch({ ...shared, backends: ["agy", "codex"] }, deadline()), { state: "failed", reason: "invalid_request" });
});

// #66: what a queued or running run is doing.
type Wire = Record<string, unknown>;
const metaOf = async (stateDir: string, id: string) =>
  JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")) as Wire;

const loggedEvents = async (stateDir: string, id: string) =>
  (await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8")).trimEnd().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Wire);

/** A first run holding its slot and a second one queued behind it under `policy`. */
async function queuedBehind(t: TestContext, policy: object, inProject = false) {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const context = inProject ? await project(t, { max_concurrent_runs: 1 }, adapter) : await setup(t, adapter);
  context.manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 4, ...policy } }, context.adapters);
  const first = idOf(await context.manager.start(context.request, deadline()));
  await statusIs(context.manager, first, "running");
  const second = idOf(await context.manager.start(context.request, deadline()));
  return { ...context, first, second };
}

async function waitsOn(context: Awaited<ReturnType<typeof queuedBehind>>, id: string, expected: string) {
  const { manager, stateDir } = context;
  await until(async () => wire(await manager.status(id, deadline())).waiting_on, (value) => value === expected);
  assert.equal(wire((await manager.list(deadline())).find((run) => run.run_id === id) ?? {}).waiting_on, expected);
  assert.equal((await metaOf(stateDir, id)).waiting_on, expected);
}

test("waiting_on names the blocking limit (#66)", async (t) => {
  const cases: [object, string, boolean?][] = [
    [{ max_concurrent_runs: 1 }, "global"],
    [{ max_concurrent_per_backend: { agy: 1 } }, "backend"],
    [{ max_concurrent_per_role: { explorer: 1 } }, "role"],
    [{}, "project", true],
    [{ max_concurrent_runs: 1, max_concurrent_per_backend: { agy: 1 } }, "global"],
  ];
  for (const [policy, expected, inProject] of cases) {
    const context = await queuedBehind(t, policy, inProject);
    await waitsOn(context, context.second, expected);
  }
});

test("waiting_on clears when the run leaves the queue and follows a config change (#66)", async (t) => {
  const context = await queuedBehind(t, { max_concurrent_runs: 1 });
  const { manager, adapters, stateDir, second, request } = context;
  const use = (policy: object) => manager.useConfig({ ...config, policy: { ...config.policy, ...policy } }, adapters);
  await waitsOn(context, second, "global");
  use({ max_concurrent_runs: 2, max_concurrent_per_backend: { agy: 1 } });
  await waitsOn(context, second, "backend");
  assert.equal((await manager.status(second, deadline()))?.state, "queued");
  use({ max_concurrent_runs: 2, max_concurrent_per_backend: { agy: 2 } });
  await statusIs(manager, second, "running");
  assert.equal(wire(await manager.status(second, deadline())).waiting_on, undefined);
  assert.ok(!("waiting_on" in await metaOf(stateDir, second)));

  const third = idOf(await manager.start(request, deadline()));
  await waitsOn(context, third, "global");
  await manager.cancel(third, deadline());
  await statusIs(manager, third, "cancelled");
  const final = await until(() => metaOf(stateDir, third), (meta) => meta.state === "cancelled");
  assert.ok(!("waiting_on" in final), JSON.stringify(final));
});

test("waiting_on writes the record only when it changes (#66)", async (t) => {
  const { manager, adapters, stateDir, second } = await queuedBehind(t, { max_concurrent_runs: 1 });
  const path = join(stateDir, "runs", second, "meta.json");
  await until(() => metaOf(stateDir, second), (meta) => meta.waiting_on === "global");
  const identity = async () => { const { ino, mtimeMs } = await stat(path); return `${ino}:${mtimeMs}`; };
  let last = await identity();
  let since = Date.now();
  await until(async () => {
    const now = await identity();
    if (now !== last) [last, since] = [now, Date.now()];
    return Date.now() - since;
  }, (quiet) => quiet >= 300);
  const same = { ...config, policy: { ...config.policy, max_concurrent_runs: 1 } };
  for (let i = 0; i < 3; i++) manager.useConfig(same, adapters);
  await sleep(300);
  assert.equal(await identity(), last, "an unchanged reason writes nothing");
});

test("progress summarises a running run from its log (#66)", async (t) => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const start = adapter.start;
  let script: RunEvent[] = [];
  adapter.start = (spec, sink) => {
    for (const event of script) sink(event);
    return start(spec, sink);
  };
  const { manager, request, stateDir } = await setup(t, adapter);
  const t0 = Date.now();
  script = [
    { t: t0, type: "tool_call", name: "Bash" },
    { t: t0 + 1, type: "tool_result", name: "Bash", ok: true },
    { t: t0 + 2, type: "subagent", name: "x", status: "tool_call" },
    { t: t0 + 3, type: "message_delta", text: "SENTINEL-TEXT" },
    { t: t0 + 4, type: "tool_call", name: "bad name!" },
    { t: t0 + 4, type: "diff", files: 0 },
    { t: t0 + 4, type: "diff", files: 2 },
    { t: t0 + 5, type: "status", status: "busy" },
  ];
  const logOf = (id: string) => readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8").catch(() => "");
  const id = idOf(await manager.start(request, deadline()));
  const lines = await until(async () => (await logOf(id)).split("\n").filter(Boolean), (found) => found.length === script.length);
  const parsed = lines.map((line) => JSON.parse(line) as Wire);
  const named = parsed.filter((event) => ["tool_call", "tool_result"].includes(String(event.type))
    && /^[\w.:@/-]{1,64}$/.test(String(event.name)));
  const full = {
    tool_calls: parsed.filter((event) => event.type === "tool_call").length,
    last_event: parsed.at(-1)!.type, last_event_at: parsed.at(-1)!.t, last_tool: named.at(-1)?.name,
  };
  assert.deepEqual(full, { tool_calls: 2, last_event: "status", last_event_at: t0 + 5, last_tool: "unknown" });
  const status = wire(await manager.status(id, { ...deadline(), after_event: lines.length }));
  assert.equal(status.state, "running");
  assert.deepEqual(status.progress, { ...full, files_changed: 2 });
  assert.equal(await manager.describe(id), "running, 2 tool calls, last unknown, 2 files changed");
  const text = JSON.stringify(status);
  assert.ok(!text.includes("SENTINEL") && !text.includes("bad name"), text);

  script = [{ t: t0, type: "tool_call", name: "bad name!" }];
  const other = idOf(await manager.start(request, deadline()));
  await until(() => logOf(other), (log) => log.endsWith("\n"));
  assert.deepEqual(wire(await manager.status(other, { ...deadline(), after_event: 1 })).progress,
    { tool_calls: 1, last_event: "tool_call", last_event_at: t0, last_tool: "unknown" });
});

test("a stored unknown waiting_on is never shown (#66)", async (t) => {
  const { plant, manage, at, runs } = await pruneStore(t);
  await plant("planted", {
    state: "queued", waiting_on: "SENTINEL", created_at: at(0), model: "fake-model",
    request: { backend: "agy", kind: "ask", cwd: "/" },
  });
  const manager = manage();
  const describe = (manager as unknown as { describe?: (id: string) => Promise<string | undefined> }).describe;
  assert.equal(typeof describe, "function", "describe exists");
  const said = await describe!.call(manager, "planted");
  assert.equal(said, "queued");
  for (const text of [JSON.stringify(await manager.status("planted", deadline())), JSON.stringify(await manager.list(deadline()))]) {
    assert.ok(!text.includes("SENTINEL"), text);
  }
  // An unknown state is never described, though it is a plain word.
  await plant("odd", { state: "sample_state", created_at: at(0), model: "fake-model", request: { backend: "agy", kind: "ask", cwd: "/" } });
  assert.equal(await describe!.call(manager, "odd"), undefined);
  // An escaped type still counts, and a type that isn't a plain word is never shown, in the page or the summary.
  await plant("busy", { state: "running", created_at: at(0), model: "fake-model", request: { backend: "agy", kind: "ask", cwd: "/" } });
  await writeFile(join(runs, "busy", "events.ndjson"),
    '{"t":1,"type":"tool\\u005fcall","name":"Bash"}\n{"t":2,"type":"free SENTINEL"}\n');
  const status = wire(await manager.status("busy", deadline()));
  assert.deepEqual(status.progress, { tool_calls: 1, last_event: "?", last_event_at: 2, last_tool: "Bash" });
  assert.ok(!JSON.stringify(status).includes("SENTINEL"), JSON.stringify(status));
  assert.equal(await describe!.call(manager, "busy"), "running, 1 tool calls, last Bash");
});

test("a classified sign-in or quota failure is not retried and returns a fixed hint and no answer (#89)", async (t) => {
  for (const [failure, hint] of [["auth_required", "log in to agy again: sign in again"],
    ["quota_exhausted", "the agy subscription is out of quota; try later or use another backend"]] as const) {
    const args: string[] = [];
    const adapter = fakeAdapter({ args });
    const start = adapter.start;
    adapter.start = async (spec, sink) => {
      const handle = await start(spec, sink);
      return { ...handle, done: handle.done.then((outcome) => ({ ...outcome, failure, structured_output: { leak: "SENTINEL_ACCOUNT" } })) };
    };
    const { root, manager, request, stateDir } = await setup(t, adapter);
    const fixture = join(root, "failed.ndjson");
    // The message matches the transient pattern and names the account: neither may reach the result.
    await writeFile(fixture, JSON.stringify({ event: "result",
      result: { status: "FAILED", response: "SENTINEL_ACCOUNT", error: "connecting to sandbox server SENTINEL_ACCOUNT" } }));
    args.push("--capture", root, "--replay", fixture);
    const response = await manager.start({ ...request, wait_s: 3 }, deadline());
    const id = idOf(response);
    assert.equal(response.state, "failed");
    assert.equal((await readFile(join(root, "spawns"), "utf8")).trim().split("\n").length, 1, `${failure} was retried`);
    const result = await manager.result(id, deadline());
    assert.equal(result?.error, failure);
    assert.equal(result?.hint, hint);
    assert.equal(result?.final_text, "");
    assert.ok(!JSON.stringify(result).includes("SENTINEL_ACCOUNT"));
    assert.equal(await manager.finalText(id), undefined);
    assert.ok(!existsSync(join(stateDir, "runs", id, "final.md")));
  }
});

test("an error message that reads like a class stays backend_error with no hint (#89)", async (t) => {
  const args: string[] = [];
  const { root, manager, request } = await setup(t, fakeAdapter({ args }));
  const fixture = join(root, "error.ndjson");
  args.push("--replay", fixture);
  for (const error of ["auth_required", "quota_exhausted"]) {
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "FAILED", error } }));
    const response = await manager.start({ ...request, wait_s: 3 }, deadline());
    const result = "result" in response ? response.result : undefined;
    assert.equal(result?.error, "backend_error", error);
    assert.equal(result?.hint, undefined);
  }
});

test("a transient pattern never yields a classified code, and each backend gets its own fixed hint (#89)", async (t) => {
  const args: string[] = [];
  const { root, manager, adapters, request } = await setup(t, fakeAdapter({ args }));
  manager.useConfig({ ...config, policy: { ...config.policy, transient_errors: ["auth_required", "quota_exhausted"] } }, adapters);
  const fixture = join(root, "error.ndjson");
  args.push("--replay", fixture);
  for (const error of ["backend reported auth_required", "backend reported quota_exhausted"]) {
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "FAILED", error } }));
    const response = await manager.start({ ...request, wait_s: 3 }, deadline());
    const result = "result" in response ? response.result : undefined;
    assert.equal(result?.error, "backend_error", error);
    assert.equal(result?.hint, undefined);
  }
  assert.equal(failureHint("auth_required", "codex"), "log in to codex again: run `codex login`");
  assert.equal(failureHint("auth_required", "claude"), "log in to claude again: run /login in claude");
  assert.equal(failureHint("quota_exhausted", "codex"), "the codex subscription is out of quota; try later or use another backend");
  assert.equal(failureHint("quota_exhausted", "claude"), "the claude subscription is out of quota; try later or use another backend");
});

// #67: every dropped exception reaches the owner's debug log, with a fixed site, the run id, once.
const debugEntries = async (stateDir: string, site?: string) =>
  (await readDebugLog(stateDir)).filter((entry) => site === undefined || entry.site === site);
const debugText = (stateDir: string) => readFile(join(stateDir, "debug.log"), "utf8").catch(() => "");

test("an admission exception is logged as admission and the reply keeps preflight_failed (#67)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  adapter.capabilities = () => { throw new Error("SENTINEL-ADMISSION"); };
  const { manager, request, stateDir } = await setup(t, adapter);
  const started = await manager.start({ ...request, prompt: "SENTINEL-PROMPT" }, deadline());
  assert.deepEqual(started, { state: "failed", reason: "preflight_failed" });
  const [entry, ...rest] = await debugEntries(stateDir);
  assert.deepEqual(rest, []);
  assert.deepEqual([entry?.site, entry?.error], ["admission", "Error: SENTINEL-ADMISSION"]);
  assert.match(entry?.run_id ?? "", /^[0-9a-f-]{36}$/);
  assert.ok(!(await debugText(stateDir)).includes("SENTINEL-PROMPT"));
});

test("a refusal record that can't be written is logged as refusal_record (#67)", async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  adapter.binary = () => { throw new Error("no binary"); };
  const { manager, request, stateDir } = await setup(t, adapter);
  await manager.list(deadline());
  await rm(join(stateDir, "runs"), { recursive: true });
  await writeFile(join(stateDir, "runs"), "not a directory");
  const started = await manager.start({ ...request, prompt: "SENTINEL-PROMPT" }, deadline());
  assert.deepEqual(started, { state: "failed", reason: "preflight_failed" });
  await rm(join(stateDir, "runs"));
  await mkdir(join(stateDir, "runs"));
  const entries = await debugEntries(stateDir, "refusal_record");
  assert.equal(entries.length, 1);
  assert.match(entries[0]!.error, /^Error: /);
  assert.match(entries[0]!.run_id ?? "", /^[0-9a-f-]{36}$/);
  assert.ok(!(await debugText(stateDir)).includes("SENTINEL-PROMPT"));
});

test("the caller's long prompt inside an exception is redacted from the debug log (#67, #176)", async (t) => {
  const adapter = fakeAdapter();
  const { manager, request, stateDir } = await setup(t, adapter, { repoNote: async () => "repository note" });
  for (const [prompt, resume_session, shown] of [
    ["SENTINEL-PROMPT-" + "x".repeat(40), undefined, "[redacted]"],
    ["SENTINEL-PROMPT-" + "x".repeat(40), "session-1", "[redacted]"],
    ["short prompt", "session-1", "short prompt"],
  ] as const) {
    let sentPrompt: string | undefined;
    adapter.start = async (spec) => {
      sentPrompt = spec.prompt;
      throw new Error(`could not send: ${prompt}`);
    };
    const id = idOf(await manager.start({ ...request, prompt, resume_session }, deadline()));
    await statusIs(manager, id, "failed");
    const entry = (await debugEntries(stateDir, "adapter")).find((line) => line.run_id === id);
    assert.equal(entry?.error, `Error: could not send: ${shown}`);
    assert.equal(sentPrompt, resume_session ? `repository note\n\n${prompt}` : prompt);
  }
  assert.ok(!(await debugText(stateDir)).includes("SENTINEL-PROMPT"));
});

test("an adapter that throws is logged as adapter and keeps its error event (#67)", async (t) => {
  const adapter = fakeAdapter();
  adapter.start = async () => { throw new Error("SENTINEL-ADAPTER"); };
  const { manager, request, stateDir } = await setup(t, adapter);
  const id = idOf(await manager.start({ ...request, prompt: "SENTINEL-PROMPT" }, deadline()));
  await statusIs(manager, id, "failed");
  assert.deepEqual((await debugEntries(stateDir)).map(({ site, run_id, error }) => [site, run_id, error]),
    [["adapter", id, "Error: SENTINEL-ADAPTER"]]);
  assert.match(JSON.stringify((await manager.events(id, 0, 10))?.events), /SENTINEL-ADAPTER/);
  assert.ok(!(await debugText(stateDir)).includes("SENTINEL-PROMPT"));
});

test("a review diff failure returns a fixed code and keeps the git step and status in the debug log (#139)", async (t) => {
  const adapter = fakeAdapter();
  adapter.start = async () => { throw new Error("review_diff_failed: rev-parse 128"); };
  const { manager, request, stateDir } = await setup(t, adapter);
  const id = idOf(await manager.start({ ...request, kind: "review", role: "worker" }, deadline()));
  await statusIs(manager, id, "failed");
  assert.equal((await manager.result(id, deadline()))?.error, "review_diff_failed");
  const [entry] = await debugEntries(stateDir, "adapter");
  assert.equal(entry?.error, "Error: review_diff_failed: rev-parse 128");
});

test("lost event lines are logged once per run as event_append (#67)", { skip: !linux }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await rm(join(spec.runDir, "events.ndjson"));
    await mkdir(join(spec.runDir, "events.ndjson"));
    return start(spec, sink);
  };
  const { manager, request, stateDir } = await setup(t, adapter);
  // Status reads the event log, which is now a directory: wait through run_start instead.
  const ok = await manager.start({ ...request, prompt: "SENTINEL-PROMPT-" + "y".repeat(40), wait_s: 3 }, deadline());
  assert.equal(ok.state, "succeeded", JSON.stringify(ok));
  const id = idOf(ok);
  const entries = await debugEntries(stateDir, "event_append");
  assert.deepEqual(entries.map(({ run_id }) => run_id), [id]);
  assert.ok(!(await debugText(stateDir)).includes("SENTINEL-PROMPT"));
});

test("a debug log that can't be written leaves the run's outcome unchanged (#67)", async (t) => {
  const outcome = async (broken: boolean) => {
    const adapter = fakeAdapter();
    adapter.start = async () => { throw new Error("SENTINEL-ADAPTER"); };
    const { manager, request, stateDir } = await setup(t, adapter);
    if (broken) await mkdir(join(stateDir, "debug.log"), { recursive: true });
    const id = idOf(await manager.start(request, deadline()));
    const done = await statusIs(manager, id, "failed");
    return [done?.state, done?.reason, (await manager.result(id, deadline()))?.error];
  };
  assert.deepEqual(await outcome(true), await outcome(false));
});

test("a queued run whose record can't be written logs meta_write, then run_execution when it can't start (#67)",
  { skip: !linux || process.getuid?.() === 0 }, async (t) => {
    const context = await queuedBehind(t, { max_concurrent_runs: 1 });
    const { manager, adapters, stateDir, first, second, request } = context;
    await waitsOn(context, second, "global");
    const runDir = join(stateDir, "runs", second);
    await chmod(runDir, 0o500);
    try {
      // A new limit changes waiting_on, whose record write now fails.
      manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 4, max_concurrent_per_backend: { agy: 1 } } },
        adapters);
      await until(() => debugEntries(stateDir, "meta_write"), (entries) => entries.length > 0);
      // When the first run ends, the second can't record that it is running.
      await manager.cancel(first, deadline());
      const entries = await until(() => debugEntries(stateDir, "run_execution"), (found) => found.length > 0);
      assert.deepEqual(entries.map(({ run_id }) => run_id), [second]);
      // Each waiting_on change is one failed write, so several entries are possible; all name the queued run.
      assert.ok((await debugEntries(stateDir, "meta_write")).every(({ run_id }) => run_id === second));
      assert.ok(!(await debugText(stateDir)).includes(request.prompt));
    } finally {
      await chmod(runDir, 0o700);
    }
  });

test("a failing chained review logs review_chain, and a lost final record logs follow_review (#67)", { skip: !linux || process.getuid?.() === 0 },
  async (t) => {
    const { manager, input, reviewer, stateDir } = await chained(t);
    let parentDir = "";
    const start = reviewer.start;
    reviewer.start = async (spec, sink) => {
      // The parent's last record write, after the review, fails.
      await chmod(parentDir, 0o500);
      return start(spec, sink);
    };
    const result = manager.result.bind(manager);
    // Reading the reviewer's result throws inside the chain.
    manager.result = async (id, options) => {
      if (id !== parentId) throw new Error("SENTINEL-REVIEW");
      return result(id, options);
    };
    const parentId = idOf(await manager.start(input, deadline()));
    parentDir = join(stateDir, "runs", parentId);
    try {
      await until(() => debugEntries(stateDir, "follow_review"), (found) => found.length > 0);
      const chain = await debugEntries(stateDir, "review_chain");
      assert.deepEqual(chain.map(({ run_id, error }) => [run_id, error]), [[parentId, "Error: SENTINEL-REVIEW"]]);
      assert.deepEqual((await debugEntries(stateDir, "follow_review")).map(({ run_id }) => run_id), [parentId]);
      assert.ok(!(await debugText(stateDir)).includes(input.prompt!));
    } finally {
      manager.result = result;
      await chmod(parentDir, 0o700).catch(() => {});
    }
  });

test("implement admission does not read unrelated finished runs", { skip: !linux }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-index-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const runs = join(stateDir, "runs");
  const cwd = join(root, "workspace");
  await mkdir(runs, { recursive: true, mode: 0o700 });
  await mkdir(cwd);
  await git(cwd, "init", "-b", "work");
  await writeFile(join(cwd, "tracked.txt"), "tracked\n");
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-m", "base");
  for (let i = 0; i < 50; i++) {
    const id = `finished-${String(i).padStart(2, "0")}`;
    await mkdir(join(runs, id), { mode: 0o700 });
    await writeFile(join(runs, id, "meta.json"), JSON.stringify({
      run_id: id, state: "succeeded", created_at: 1, finished_at: 2, model: "fake-model",
      request: { backend: "agy", kind: "ask", cwd },
    }));
  }
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    await writeFile(join(spec.cwd, "changed.txt"), "work\n");
    return start(spec, sink);
  };
  const reads: string[] = [];
  const manager = new RunManager({
    config: configSchema.parse({ ...config, worktrees: { root: join(root, "trees") } }),
    adapters: new Map([["agy", adapter]]),
    stateDir, serverId: "first", killAfterMs: 250, reconcileOnStart: false,
    readMeta: (id) => {
      reads.push(id);
      return readJson<Meta>(join(runs, id, "meta.json"));
    },
  });
  const started = await manager.start({
    backend: "agy", kind: "implement", worktree: "HEAD", prompt: "run manager test", cwd, wait_s: 3,
  }, deadline());
  assert.equal(started.state, "succeeded", JSON.stringify(started));
  assert.equal(reads.length, 0, `expected no finished run reads, got ${reads.length}`);
});

test("records reads metas concurrently up to 16 in directory order", async (t) => {
  const { runs, plant } = await pruneStore(t);
  for (let i = 0; i < 24; i++) {
    await plant(`run-${String(i).padStart(2, "0")}`, {
      state: "running", created_at: 1000, model: "fake-model", request: { backend: "agy", kind: "ask", cwd: "/" },
    });
  }
  await plant("empty-dir");
  const expected = (await readdir(runs, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== "empty-dir")
    .map((entry) => entry.name);
  let inFlight = 0;
  let peak = 0;
  const held: ReturnType<typeof deferred<void>>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const gate of held.splice(0).reverse()) gate.resolve();
  };
  const manager = new RunManager({
    config, adapters: new Map(), stateDir: join(runs, ".."), reconcileOnStart: false,
    async readMeta(id) {
      inFlight++;
      if (inFlight > peak) peak = inFlight;
      const gate = deferred<void>();
      held.push(gate);
      clearTimeout(timer);
      timer = setTimeout(flush, 15);
      try {
        const meta = await readJson<Meta>(join(runs, id, "meta.json"));
        await gate.promise;
        return meta;
      } finally {
        inFlight--;
      }
    },
  });
  try {
    const { pending } = await manager.newsRecords(0);
    assert.ok(peak > 1 && peak <= 16, `expected 2..16 concurrent reads, got ${peak}`);
    assert.deepEqual(pending.map((meta) => meta.run_id), expected);
  } finally {
    clearTimeout(timer);
    flush();
  }
});

test("index reconcile reaps indexed orphans, skips mismatched run_ids and symlinks, and leaves unindexed orphans for full", { skip: !linux }, async (t) => {
  const { runs, plant } = await pruneStore(t);
  const stateDir = join(runs, "..");
  const active = join(stateDir, "active");
  await mkdir(active, { mode: 0o700 });
  const gone = { pid: 2 ** 22 - 3, start_time: "1" };
  await plant("indexed", { state: "running", owner: gone, created_at: 1, request: { backend: "agy", kind: "ask", cwd: "/" } });
  await plant("unindexed", { state: "queued", owner: gone, created_at: 2, request: { backend: "agy", kind: "ask", cwd: "/" } });
  await mkdir(join(runs, "mismatched"), { mode: 0o700 });
  await writeFile(join(runs, "mismatched", "meta.json"), JSON.stringify({
    run_id: "other", state: "running", owner: gone, created_at: 3, request: { backend: "agy", kind: "ask", cwd: "/" },
  }));
  await plant("linked-target", { state: "queued", owner: gone, created_at: 4, request: { backend: "agy", kind: "ask", cwd: "/" } });
  await symlink(join(runs, "linked-target"), join(runs, "linked"));
  for (const id of ["indexed", "mismatched", "linked"]) await writeFile(join(active, id), "");

  const manager = new RunManager({ config, adapters: new Map(), stateDir, reconcileOnStart: false });
  const stateOf = async (id: string) => (await readJson<Meta>(join(runs, id, "meta.json")))?.state;

  await manager.reconcile({ ...deadline(), scope: "index" });
  assert.equal(await stateOf("indexed"), "failed");
  assert.equal(existsSync(join(active, "indexed")), false);
  assert.equal(await stateOf("unindexed"), "queued");
  assert.equal(await stateOf("mismatched"), "running");
  assert.equal(await stateOf("linked-target"), "queued");

  await manager.reconcile(deadline());
  assert.equal(await stateOf("unindexed"), "failed");
  assert.equal(await stateOf("linked-target"), "failed");
  assert.equal(await stateOf("mismatched"), "running");
});

test("a reaped orphan keeps the last usage its log reported", { skip: !linux }, async (t) => {
  const { runs, plant } = await pruneStore(t);
  const stateDir = join(runs, "..");
  const orphan = {
    state: "running", owner: { pid: 2 ** 22 - 3, start_time: "1" }, created_at: 1,
    request: { backend: "agy", kind: "ask", cwd: "/" },
  };
  await plant("counted", orphan);
  await plant("uncounted", orphan);
  const used = (total_tokens: number) => `${JSON.stringify({ t: 0, type: "usage", usage: { total_tokens } })}\n`;
  await writeFile(join(runs, "counted", "events.ndjson"), `${used(400)}${used(900)}{"t":0,"type":"usa`);

  await new RunManager({ config, adapters: new Map(), stateDir, reconcileOnStart: false }).reconcile(deadline());
  const counted = await readJson<Meta>(join(runs, "counted", "meta.json"));
  const uncounted = await readJson<Meta>(join(runs, "uncounted", "meta.json"));
  assert.deepEqual([counted?.reason, counted?.result?.usage], ["server_exited", { total_tokens: 900 }]);
  assert.deepEqual([uncounted?.reason, uncounted?.result], ["server_exited", undefined]);
});

test("a failed review rescan leaves the reviewing parent's lock in place", { skip: !linux }, async (t) => {
  const { runs, plant } = await pruneStore(t);
  const stateDir = join(runs, "..");
  const active = join(stateDir, "active");
  await mkdir(active, { mode: 0o700 });
  const gone = { pid: 2 ** 22 - 3, start_time: "1" };
  const lock = join(stateDir, "agent-mcp.lock");
  await writeFile(lock, JSON.stringify({ ...gone, run_id: "parent" }));
  await plant("parent", {
    state: "reviewing", verdict: { status: "succeeded", workspace_unverified: false },
    owner: gone, created_at: 1, worktree_lock: lock,
    request: { backend: "agy", kind: "implement", cwd: "/x", review_by: "codex" },
  });
  await writeFile(join(active, "parent"), "");
  await plant("orphan", { state: "running", owner: gone, created_at: 2, request: { backend: "agy", kind: "ask", cwd: "/x" } });
  await writeFile(join(active, "orphan"), "");

  let parentReads = 0;
  const manager = new RunManager({
    config, adapters: new Map(), stateDir, reconcileOnStart: false,
    async readMeta(id) {
      if (id === "parent" && ++parentReads === 3) throw new Error("EIO: review rescan failed");
      return readJson<Meta>(join(runs, id, "meta.json"));
    },
  });
  await manager.reconcile({ ...deadline(), scope: "index" });
  assert.equal((await readJson<Meta>(join(runs, "orphan", "meta.json")))?.state, "failed", "the other orphan is recovered");
  assert.equal(existsSync(lock), true, "the parent's lock stays in place");
  assert.equal((await readJson<Meta>(join(runs, "parent", "meta.json")))?.state, "reviewing");
  assert.equal(existsSync(join(active, "parent")), true, "the active entry stays on read error");
});

for (const [first, second] of [["index", "full"], ["full", "index"]] as const) {
  test(`reconcile ${first}-then-${second} while held serializes and reaps each orphan once`, { skip: !linux }, async (t) => {
    const { runs, plant } = await pruneStore(t);
    const stateDir = join(runs, "..");
    const active = join(stateDir, "active");
    await mkdir(active, { mode: 0o700 });
    const gone = { pid: 2 ** 22 - 3, start_time: "1" };
    await plant("indexed", { state: "running", owner: gone, created_at: 1, request: { backend: "agy", kind: "ask", cwd: "/" } });
    await plant("unindexed", { state: "queued", owner: gone, created_at: 2, request: { backend: "agy", kind: "ask", cwd: "/" } });
    await writeFile(join(active, "indexed"), "");

    const entered = deferred<void>();
    const release = deferred<void>();
    let heldOnce = false;
    let tick = 100;
    const liveReads = new Map<string, number>();
    const manager = new RunManager({
      config, adapters: new Map(), stateDir, reconcileOnStart: false, now: () => ++tick,
      async readMeta(id) {
        if (id === "indexed" && !heldOnce) {
          heldOnce = true;
          entered.resolve();
          await release.promise;
        }
        const meta = await readJson<Meta>(join(runs, id, "meta.json"));
        if (meta && !["succeeded", "failed", "cancelled", "timed_out"].includes(meta.state)) {
          liveReads.set(id, (liveReads.get(id) ?? 0) + 1);
        }
        return meta;
      },
    });

    const firstPass = manager.reconcile({ ...deadline(), scope: first });
    await entered.promise;
    let secondSettled = false;
    const secondPass = manager.reconcile({ ...deadline(), scope: second }).then(() => { secondSettled = true; });
    await sleep(30);
    assert.equal(secondSettled, false, "second pass waits for the held pass");
    if (first === "index") assert.equal(liveReads.get("unindexed") ?? 0, 0, "full pass has not started yet");

    release.resolve();
    await Promise.all([firstPass, secondPass]);
    const indexedMeta = await readJson<Meta>(join(runs, "indexed", "meta.json"));
    const unindexedMeta = await readJson<Meta>(join(runs, "unindexed", "meta.json"));
    assert.equal(indexedMeta?.state, "failed");
    assert.equal(unindexedMeta?.state, "failed");
    // Each orphan is read non-terminal three times: by the scan, and by reapOne before and after it stops the processes.
    assert.equal(liveReads.get("indexed"), 3);
    assert.equal(liveReads.get("unindexed"), 3);
    if (first === "index") assert.ok((indexedMeta?.finished_at ?? 0) < (unindexedMeta?.finished_at ?? 0));
  });
}

test("reconcile coalesces compatible queued passes and keeps tracking after a caller deadline", { skip: !linux }, async (t) => {
  const { runs, plant } = await pruneStore(t);
  const stateDir = join(runs, "..");
  const active = join(stateDir, "active");
  await mkdir(active, { mode: 0o700 });
  const gone = { pid: 2 ** 22 - 3, start_time: "1" };
  await plant("indexed", { state: "running", owner: gone, created_at: 1, request: { backend: "agy", kind: "ask", cwd: "/" } });
  await plant("unindexed", { state: "queued", owner: gone, created_at: 2, request: { backend: "agy", kind: "ask", cwd: "/" } });
  await writeFile(join(active, "indexed"), "");
  // A live indexed run every pass reads (listing and sweep), so an extra index pass shows in its count (#60 review).
  const self = { pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? null };
  await plant("sentinel", { state: "running", owner: self, created_at: 3, request: { backend: "agy", kind: "ask", cwd: "/" } });
  await writeFile(join(active, "sentinel"), "");

  const entered = deferred<void>();
  const release = deferred<void>();
  let heldOnce = false;
  let unindexedReads = 0;
  let sentinelReads = 0;
  const manager = new RunManager({
    config, adapters: new Map(), stateDir, reconcileOnStart: false,
    async readMeta(id) {
      if (id === "indexed" && !heldOnce) {
        heldOnce = true;
        entered.resolve();
        await release.promise;
      }
      if (id === "unindexed") unindexedReads++;
      if (id === "sentinel") sentinelReads++;
      return readJson<Meta>(join(runs, id, "meta.json"));
    },
  });

  const first = manager.reconcile({ ...deadline(), scope: "index" });
  await entered.promise;
  // Queues a full pass; the index callers join it instead of chaining a third pass.
  const second = manager.reconcile({ ...deadline(), scope: "full" });
  const joined = manager.reconcile({ ...deadline(), scope: "index" });
  // This caller times out before first finishes, without breaking the chain.
  await manager.reconcile({ deadlineAt: Date.now() + 20, scope: "index" });
  assert.equal(unindexedReads, 0, "the queued full pass has not started while the first pass is held");

  release.resolve();
  await Promise.all([first, second, joined]);
  assert.equal((await readJson<Meta>(join(runs, "indexed", "meta.json")))?.state, "failed");
  assert.equal((await readJson<Meta>(join(runs, "unindexed", "meta.json")))?.state, "failed");
  // Exactly one full pass ran: one listing read + one reapOne read.
  assert.equal(unindexedReads, 3);
  // One index pass and one full pass, each a listing read and a sweep read: a third pass would add two.
  assert.equal(sentinelReads, 4);
});

test("a failing reap waits for its sibling reaps before the pass fails (#60 review)", { skip: !linux }, async (t) => {
  const { runs, plant } = await pruneStore(t);
  const stateDir = join(runs, "..");
  const active = join(stateDir, "active");
  await mkdir(active, { mode: 0o700 });
  const gone = { pid: 2 ** 22 - 3, start_time: "1" };
  for (const id of ["failing", "slow"]) {
    await plant(id, { state: "running", owner: gone, created_at: 1, request: { backend: "agy", kind: "ask", cwd: "/" } });
    await writeFile(join(active, id), "");
  }
  const release = deferred<void>();
  const reads = new Map<string, number>();
  const manager = new RunManager({
    config, adapters: new Map(), stateDir, reconcileOnStart: false,
    async readMeta(id) {
      const n = (reads.get(id) ?? 0) + 1;
      reads.set(id, n);
      // The second read is reapOne's: one fails at once, the other is held.
      if (n === 2 && id === "failing") throw new Error("read failed");
      if (n === 2 && id === "slow") await release.promise;
      return readJson<Meta>(join(runs, id, "meta.json"));
    },
  });
  let settled = false;
  const pass = manager.reconcile({ ...deadline(), scope: "index" }).then(() => { settled = true; }, (error: Error) => { settled = true; return error; });
  await sleep(200);
  assert.equal(settled, false, "the pass must not fail while a sibling reap still runs");
  release.resolve();
  const error = await pass;
  assert.equal((error as Error | undefined)?.message, "read failed");
  assert.equal((await readJson<Meta>(join(runs, "slow", "meta.json")))?.state, "failed");
});

test("the index sweep keeps entries whose run it cannot vouch for, and clears missing ones (#60 review)", { skip: !linux }, async (t) => {
  const { runs, plant } = await pruneStore(t);
  const stateDir = join(runs, "..");
  const active = join(stateDir, "active");
  await mkdir(active, { mode: 0o700 });
  const owner = { pid: 2 ** 22 - 3, start_time: "1" };
  const done = { state: "succeeded", owner, created_at: 1, request: { backend: "agy", kind: "ask", cwd: "/" } };
  await plant("elsewhere", done);
  // An entry whose meta names another run, though final.
  await plant("mismatched", done);
  const mismatched = join(runs, "mismatched", "meta.json");
  await writeFile(mismatched, JSON.stringify({ ...(await readJson<Meta>(mismatched)), run_id: "elsewhere" }));
  // An entry whose run directory is a symlink to a final run.
  await symlink(join(runs, "elsewhere"), join(runs, "linked"));
  for (const id of ["mismatched", "linked", "vanished"]) await writeFile(join(active, id), "");
  const manager = new RunManager({ config, adapters: new Map(), stateDir, reconcileOnStart: false });
  await manager.reconcile({ ...deadline(), scope: "index" });
  assert.deepEqual((await readdir(active)).sort(), ["linked", "mismatched"]);
});

test("a Claude run gets its role's lean config, on resume too, and keeps its kind (#106)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-runs-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const lean = { tools: ["Read", "Edit"] };
  const claudeConfig = configSchema.parse({
    backends: { claude: { enabled: true } },
    roles: { worker: { allow_delegate: true, claude: { model: "fake-model", lean, project_settings: true } } },
  });
  const adapter = fakeAdapter({ id: "claude", args: ["--replay", replay] });
  const start = adapter.start;
  const specs: RunSpec[] = [];
  adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
  const manager = new RunManager({
    config: claudeConfig, adapters: new Map([["claude", adapter]]), stateDir: join(root, "state"), serverId: "first", killAfterMs: 250,
  });
  t.after(async () => {
    for (const run of await manager.list(deadline())) await manager.cancel(run.run_id, deadline());
    await rm(root, { recursive: true, force: true });
  });
  const request = { backend: "claude", kind: "review", role: "worker", prompt: "lean", cwd, wait_s: 0 } satisfies RunRequest;
  idOf(await manager.start(request, deadline()));
  await until(() => specs.length, (n) => n === 1);
  idOf(await manager.start({ ...request, resume_session: "session-1" }, deadline()));
  await until(() => specs.length, (n) => n === 2);
  for (const spec of specs) {
    assert.equal(spec.kind, "review");
    assert.deepEqual(spec.lean, lean);
    assert.equal(spec.project_settings, true);
    assert.equal(spec.allow_delegate, true);
  }
  assert.equal(specs[1]!.resume_session, "session-1");
});

test("every backend gets its role's allow_delegate from config (#145)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-runs-"));
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const codexConfig = configSchema.parse({
    backends: { codex: { enabled: true } },
    roles: { worker: { allow_delegate: true, codex: { model: "fake-model" } }, reviewer: { codex: { model: "fake-model" } } },
  });
  const adapter = fakeAdapter({ id: "codex", args: ["--replay", replay] });
  const start = adapter.start;
  const specs: RunSpec[] = [];
  adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
  const manager = new RunManager({
    config: codexConfig, adapters: new Map([["codex", adapter]]), stateDir: join(root, "state"), serverId: "first", killAfterMs: 250,
  });
  t.after(async () => {
    for (const run of await manager.list(deadline())) await manager.cancel(run.run_id, deadline());
    await rm(root, { recursive: true, force: true });
  });
  const request = { backend: "codex", kind: "ask", prompt: "delegate", cwd, wait_s: 0 } satisfies RunRequest;
  idOf(await manager.start({ ...request, role: "reviewer" }, deadline()));
  await until(() => specs.length, (n) => n === 1);
  idOf(await manager.start({ ...request, role: "worker" }, deadline()));
  await until(() => specs.length, (n) => n === 2);
  assert.equal(specs[0]!.allow_delegate, false);
  assert.equal(specs[1]!.allow_delegate, true);
  assert.equal(specs[0]!.lean, undefined);
});

test("assigned skills reach the run's instructions and record, and nothing changes without them (#110)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-runs-"));
  const cwd = join(root, "workspace");
  const folder = join(root, "skills");
  await mkdir(cwd);
  await mkdir(join(folder, "probe"), { recursive: true });
  await writeFile(join(folder, "probe", "SKILL.md"), "Say the word kumquat.");
  const config = configSchema.parse({
    backends: { claude: { enabled: true } }, policy: { max_depth: 3 }, skills: { folders: [folder] },
    roles: { reviewer: { skills: ["probe"], claude: { model: "fake-model" } }, explorer: { claude: { model: "fake-model" } } },
  });
  const adapter = fakeAdapter({ id: "claude", args: ["--replay", replay] });
  const start = adapter.start;
  const specs: RunSpec[] = [];
  adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
  const manager = new RunManager({
    config, adapters: new Map([["claude", adapter]]), stateDir: join(root, "state"), serverId: "first", killAfterMs: 250,
  });
  const depth = process.env.AGENT_MCP_DEPTH;
  t.after(async () => {
    if (depth === undefined) delete process.env.AGENT_MCP_DEPTH; else process.env.AGENT_MCP_DEPTH = depth;
    for (const run of await manager.list(deadline())) await manager.cancel(run.run_id, deadline());
    await rm(root, { recursive: true, force: true });
  });
  const request = { backend: "claude", kind: "review", role: "reviewer", prompt: "skills", cwd, wait_s: 0 } satisfies RunRequest;
  const contract = roleContract("reviewer", "review");

  const id = idOf(await manager.start({ ...request, skills: ["probe"] }, deadline()));
  await until(() => specs.length, (n) => n === 1);
  assert.ok(specs[0]!.instructions!.startsWith(`${contract}\n\n## Assigned skills\n\n`));
  assert.ok(specs[0]!.instructions!.endsWith(`### Skill: probe\nFolder: ${join(folder, "probe")}. Read any other file this skill names from there.\n\nSay the word kumquat.`));
  assert.deepEqual(specs[0]!.skill_dirs, [join(folder, "probe")]);
  const status = await until(() => manager.status(id, deadline()), (s) => s?.state === "succeeded");
  assert.ok(status);
  const result = await manager.result(id);
  assert.deepEqual(result?.skills?.map(({ name, path, bytes }) => ({ name, path, bytes })),
    [{ name: "probe", path: join(folder, "probe", "SKILL.md"), bytes: 21 }]);
  const meta = await readFile(join(root, "state", "runs", id, "meta.json"), "utf8");
  assert.match(meta, /"sha256":"[0-9a-f]{64}"/);
  assert.doesNotMatch(meta, /kumquat/);

  // No skills: exactly the role contract, no read rules; a resume carries no skills over.
  idOf(await manager.start({ ...request, resume_session: "session-1" }, deadline()));
  await until(() => specs.length, (n) => n === 2);
  assert.equal(specs[1]!.instructions, contract);
  assert.equal(specs[1]!.skill_dirs, undefined);

  // A delegated child's server (depth 1) admits the same way.
  process.env.AGENT_MCP_DEPTH = "1";
  idOf(await manager.start({ ...request, skills: ["probe"] }, deadline()));
  await until(() => specs.length, (n) => n === 3);
  assert.match(specs[2]!.instructions!, /Say the word kumquat\.$/);
  delete process.env.AGENT_MCP_DEPTH;

  const refused = await manager.start({ ...request, role: "explorer", kind: "ask", skills: ["probe"], dry_run: true }, deadline());
  assert.equal((refused as { reason?: string }).reason, "skill_not_allowed");
  const unknown = await manager.start({ ...request, skills: ["../probe"] }, deadline());
  assert.equal((unknown as { reason?: string }).reason, "invalid_request");
  assert.equal(specs.length, 3);
});

/** A config whose explorer has child MCP tool rules (#114). */
function ruled(explorer: Record<string, unknown>, backends: Record<string, unknown> = {}) {
  return configSchema.parse({ backends: { agy: { enabled: true, ...backends } }, roles: { explorer: { agy: { model: "fake-model" }, ...explorer } } });
}
const listed = { child_mcp: ["llm-index"], child_mcp_tools: { "llm-index": { allow: ["status"] } } };

test("tool rules: dry run and meta carry the effective rules; no rules adds only child_mcp (#114)", async (t) => {
  const plain = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const dryPlain = await plain.manager.start({ ...plain.request, role: "explorer", dry_run: true }, deadline());
  assert.deepEqual((dryPlain as { child_mcp?: unknown }).child_mcp, []);
  assert.equal("child_mcp_tools" in dryPlain, false);

  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }), { config: ruled(listed) });
  const dry = await manager.start({ ...request, role: "explorer", dry_run: true }, deadline()) as Record<string, unknown>;
  assert.deepEqual([dry.admitted, dry.child_mcp, dry.child_mcp_tools], [true, ["llm-index"], listed.child_mcp_tools]);
  const id = idOf(await manager.start({ ...request, role: "explorer" }, deadline()));
  await statusIs(manager, id, "succeeded");
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.deepEqual(meta.child_mcp_tools, listed.child_mcp_tools);
});

test("tool rules: refused when the backend cannot enforce them, under a list or inherit; dropped rules don't count (#114)", async (t) => {
  // Like agy print: unenforced only for a spec that carries rules.
  const printLike = () => {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    const base = adapter.capabilities;
    adapter.capabilities = (spec) => ({ ...base(spec), mcp_allowlist: spec?.child_mcp_tools ? "unenforced" : "enforced" });
    return adapter;
  };
  const inherit = { child_mcp: "inherit", allow_delegate: true, child_mcp_tools: { x: { block: ["y"] } } };
  for (const explorer of [listed, inherit]) {
    const { manager, request } = await setup(t, printLike(), { config: ruled(explorer) });
    const started = await manager.start({ ...request, role: "explorer" }, deadline());
    assert.equal(started.reason, "tool_rules_unenforced", JSON.stringify(explorer));
  }
  // agent-mcp without allow_delegate is filtered out, and so is its rule: the run is admitted.
  const dropped = { child_mcp: ["agent-mcp"], child_mcp_tools: { "agent-mcp": { allow: ["run_status"] } } };
  const { manager, request } = await setup(t, printLike(), { config: ruled(dropped) });
  const dry = await manager.start({ ...request, role: "explorer", dry_run: true }, deadline()) as Record<string, unknown>;
  assert.deepEqual([dry.admitted, dry.child_mcp, "child_mcp_tools" in dry], [true, [], false]);
});

test("tool rules need a verified version and the adapter's floor; allow_unverified doesn't cover them (#114)", async (t) => {
  for (const allow_unverified of [false, true]) {
    const adapter = fakeAdapter({ args: ["--replay", replay] });
    adapter.version = async () => "9.9.9";
    const { manager, request } = await setup(t, adapter, { config: ruled(listed, { allow_unverified }) });
    const started = await manager.start({ ...request, role: "explorer" }, deadline());
    assert.equal(started.reason, "tool_rules_unverified", `allow_unverified ${allow_unverified}`);
    assert.deepEqual((started as { gate?: unknown }).gate, { state: "unverified", installed_version: "9.9.9", tested_version: "0.0.0" });
  }
  // The tested version, but below the floor.
  const floored = fakeAdapter({ args: ["--replay", replay] });
  Object.assign(floored, { toolRulesMinVersion: "0.0.1" });
  const below = await setup(t, floored, { config: ruled(listed) });
  assert.equal((await below.manager.start({ ...below.request, role: "explorer" }, deadline())).reason, "tool_rules_unverified");
  // Claude's floor: 2.1.294 is refused even when it is the tested version.
  const claudeLike = fakeAdapter({ args: ["--replay", replay] });
  Object.assign(claudeLike, { testedVersion: "2.1.294", toolRulesMinVersion: "2.1.295", version: async () => "2.1.294" });
  const old = await setup(t, claudeLike, { config: ruled(listed) });
  assert.equal((await old.manager.start({ ...old.request, role: "explorer" }, deadline())).reason, "tool_rules_unverified");
  // Without rules the floor doesn't apply.
  const plain = await setup(t, floored);
  assert.equal((await plain.manager.start({ ...plain.request, role: "explorer", dry_run: true }, deadline()) as { admitted?: boolean }).admitted, true);
  // A failed handshake stays backend_unverified.
  const shaken = fakeAdapter({ args: ["--replay", replay] });
  Object.assign(shaken, { testedHandshake: "acp-1", handshake: async () => "acp-2" });
  const hs = await setup(t, shaken, { config: ruled(listed) });
  assert.equal((await hs.manager.start({ ...hs.request, role: "explorer" }, deadline())).reason, "backend_unverified");
});

test("tool rules: an adapter's tool_rules_unenforced start failure is the public error; run_status names the new events (#114)", async (t) => {
  const failing = fakeAdapter();
  failing.start = async () => { throw new Error("tool_rules_unenforced: Codex tool discovery failed"); };
  const one = await setup(t, failing, { config: ruled(listed) });
  const id = idOf(await one.manager.start({ ...one.request, role: "explorer" }, deadline()));
  await statusIs(one.manager, id, "failed");
  assert.equal((await one.manager.result(id, deadline()))?.error, "tool_rules_unenforced");

  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    sink({ t: Date.now(), type: "tool_rules", name: "llm-index", tools: ["status"] });
    sink({ t: Date.now(), type: "tool_denied", name: "llm-index/search" });
    sink({ t: Date.now(), type: "tool_denied", name: `s/${"x".repeat(63)}` });
    return start(spec, sink);
  };
  const two = await setup(t, adapter, { config: ruled(listed) });
  const run = idOf(await two.manager.start({ ...two.request, role: "explorer" }, deadline()));
  await statusIs(two.manager, run, "succeeded");
  const events = (await two.manager.status(run, { ...deadline(), after_event: 0 }))?.events ?? [];
  const named = events.filter((event) => event.type === "tool_rules" || event.type === "tool_denied");
  assert.deepEqual(named, [
    { t: named[0]!.t, type: "tool_rules", name: "llm-index" },
    { t: named[1]!.t, type: "tool_denied", name: "llm-index/search" },
    { t: named[2]!.t, type: "tool_denied", name: "unknown" },
  ]);
});

test("mcp inventory: mcp_inventory_unexpected stays the public error and diagnostic reaches debug.log only (#146)", async (t) => {
  const adapter = fakeAdapter();
  let starts = 0;
  adapter.start = async () => ({
    ...(starts++, {}),
    pid: undefined,
    sessionId: () => undefined,
    async send() {},
    async cancel() {},
    done: Promise.resolve({
      status: "failed", exit_code: 0, signal: null, final_text: "", denied_actions: [],
      error: "mcp_inventory_unexpected", diagnostic: "mcp_inventory_unexpected: srv-safe",
    }),
  });
  // A matching transient pattern must not retry an inventory refusal.
  const restricted = ruled({ child_mcp: ["llm-index"] });
  const { manager, request, stateDir } = await setup(t, adapter,
    { config: { ...restricted, policy: { ...restricted.policy, transient_errors: ["mcp_inventory"] } } });
  const id = idOf(await manager.start({ ...request, role: "explorer" }, deadline()));
  const status = await statusIs(manager, id, "failed");
  assert.ok(status);
  const result = await manager.result(id, deadline());
  assert.ok(result);
  assert.equal(result.error, "mcp_inventory_unexpected");
  assert.equal(starts, 1);
  const serialized = JSON.stringify(resultWire(status, id, result));
  assert.ok(!serialized.includes("srv-safe"));
  const metaText = await readFile(join(stateDir, "runs", id, "meta.json"), "utf8");
  assert.ok(!metaText.includes("srv-safe"));
  const events = (await manager.events(id, 0, 50))?.events ?? [];
  assert.ok(!JSON.stringify(events).includes("srv-safe"));
  const entries = await debugEntries(stateDir, "adapter_diagnostic");
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.run_id, id);
  assert.ok(entries[0]?.error.includes("srv-safe"));
});

// ---- Cheapest-first routing (#118) ----

/** agy pairs carry no effort. */
const routingConfig = (routing: Record<string, unknown> = {}, roles: Record<string, unknown> = {}) => configSchema.parse({
  ...config,
  backends: { agy: { enabled: true }, codex: { enabled: true } },
  roles: {
    explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } },
    worker: { agy: { model: "fake-model" } },
    reviewer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } },
    ...roles,
  },
  routing: {
    ladder: [
      { id: "r0", agy: { model: "cheap" }, codex: { model: "cheap" } },
      { id: "r1", agy: { model: "mid" }, codex: { model: "mid" } },
      { id: "r2", agy: { model: "fake-model" }, codex: { model: "fake-model" } },
      { id: "r3", agy: { model: "big" }, codex: { model: "big" } },
    ],
    start: { light: "r0", standard: "r1", heavy: "r2" },
    ...routing,
  },
});

/** A routed setup whose adapter counts the runs it starts. */
async function routed(t: TestContext, routing: Record<string, unknown> = {}, roles: Record<string, unknown> = {}) {
  let starts = 0;
  const base = fakeAdapter({ args: ["--replay", replay] });
  const adapter: Adapter = { ...base, start: (spec, sink) => { starts++; return base.start(spec, sink); } };
  const context = await setup(t, adapter, { config: routingConfig(routing, roles) });
  context.adapters.set("codex", fakeAdapter({ args: ["--replay", replay] }));
  return { ...context, starts: () => starts };
}

test("Codex service tier follows request, role and omission through automatic routing", async (t) => {
  const roles = { explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model", service_tier: "priority" } } };
  const { manager, adapters, request, stateDir } = await routed(t, {}, roles);
  const base = adapters.get("codex")!;
  const specs: RunSpec[] = [];
  adapters.set("codex", { ...base, start: (spec, sink) => { specs.push(spec); return base.start(spec, sink); } });
  const input = { ...request, backend: "codex", route: "ask", tier: "light" } as const;
  for (const [extra, expected] of [
    [{ service_tier: "default" }, "default"],
    [{}, "priority"],
    [{ role: "reviewer" }, undefined],
  ] as const) {
    const dry = await dryStart(manager, { ...input, ...extra });
    assert.deepEqual([dry.admitted, dry.model, dry.service_tier], [true, "cheap", expected]);

    const id = idOf(await manager.start({ ...input, ...extra }, deadline()));
    assert.equal((await statusIs(manager, id, "succeeded"))?.service_tier, expected);
    const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")) as Meta;
    const spec = specs.at(-1)!;
    assert.equal(spec.model, "cheap");
    assert.equal(meta.service_tier, expected);
    assert.equal(spec.service_tier, expected);
    assert.equal(Object.hasOwn(meta, "service_tier"), expected !== undefined);
    assert.equal(Object.hasOwn(spec, "service_tier"), expected !== undefined);
  }
});

test("a requested service tier refuses another backend before starting it", async (t) => {
  const { manager, request, starts } = await routed(t);
  await sameRefusal(manager, { ...request, service_tier: "priority" }, "service_tier_unsupported");
  assert.equal(starts(), 0);
});

/** A route-memory line, as runs label writes it. */
async function remember(stateDir: string, run_id: string, fields: Record<string, unknown>) {
  await appendFile(join(stateDir, "route-memory.ndjson"), `\n${JSON.stringify({
    date: new Date().toISOString(), run_id, root: run_id, attempt_at: new Date().toISOString(), backend: "agy", rung: "r0",
    work_class: "ask", outcome: "pass", ...fields,
  })}\n`, { mode: 0o600 });
}

test("routing dry runs report models skipped for the role", async (t) => {
  for (const allowed_models of [["big"], []]) {
    const { manager, request } = await routed(t, {}, { explorer: { agy: { model: "big" }, allowed_models } });
    const result = await dryStart(manager, { ...request, route: "ask" });
    assert.equal(result.admitted, !!allowed_models.length);
    assert.equal(result.admitted ? result.rung : result.reason, result.admitted ? "r3" : "no_rung");
    assert.match(JSON.stringify(result.reasons), /skipped r1/);
  }
});

test("routing: an explicit pair below the floor or off the ladder is refused with the floor, and never starts", async (t) => {
  const { manager, request, starts } = await routed(t, { floors: { roles: { explorer: "r2" } } });
  const floor = { rung: "r2", reasons: ["role:explorer requires r2"] };
  assert.deepEqual(await dryStart(manager, { ...request, model: "cheap" }), { dry_run: true, admitted: false, reason: "below_floor", floor });
  assert.deepEqual(await dryStart(manager, { ...request, model: "unknown" }), { dry_run: true, admitted: false, reason: "off_ladder", floor });
  const real = wire(await manager.start({ ...request, model: "cheap" }, deadline()));
  assert.deepEqual([real.state, real.reason, real.refused, real.floor], ["failed", "below_floor", true, floor]);
  assert.deepEqual((await manager.result(real.run_id as string, deadline()))?.floor, floor);
  assert.equal(starts(), 0, "a refused run never starts its adapter");
  // A pair at the floor is admitted and records its rung.
  const admitted = await dryStart(manager, { ...request, model: "big" });
  assert.deepEqual([admitted.admitted, admitted.rung, admitted.floor], [true, "r3", floor]);
});

test("routing: with a floor, an effort must match a rung exactly; without one it runs off the ladder", async (t) => {
  const ladder = [
    { id: "r1", codex: { model: "cheap", effort: "low" } }, { id: "r2", codex: { model: "mid", effort: "high" } }, { id: "r3", codex: { model: "big" } },
  ];
  for (const floors of [{ roles: { explorer: "r2" } }, undefined]) {
    const { manager, request } = await routed(t, { ladder, start: { light: "r1", standard: "r2", heavy: "r3" }, ...(floors && { floors }) });
    for (const [pair, rung] of [
      [{ model: "mid", effort: "high" }, "r2"], [{ model: "big" }, "r3"],
      [{ model: "mid" }, undefined], [{ model: "mid", effort: "low" }, undefined], [{ model: "big", effort: "high" }, undefined],
    ] as const) {
      const dry = await dryStart(manager, { ...request, backend: "codex", ...pair });
      const admitted = !!rung || !floors;
      assert.deepEqual([dry.admitted, dry.rung, dry.reason], [admitted, rung, admitted ? undefined : "off_ladder"], JSON.stringify(pair));
    }
  }
});

test("routing: review kind takes the reviewer floor whatever the role, and a resumed run is checked too", async (t) => {
  const { manager, request } = await routed(t, { floors: { roles: { reviewer: "r3" } } });
  const review = await dryStart(manager, { ...request, kind: "review", role: "worker", model: "fake-model" });
  assert.deepEqual([review.reason, review.floor], ["below_floor", { rung: "r3", reasons: ["kind:review requires r3"] }]);
  const resumed = await dryStart(manager, { ...request, kind: "review", model: "fake-model", resume_session: "s1" });
  assert.equal(resumed.reason, "below_floor");
  // An automatic review on cold history is admitted at the reviewer floor, not refused.
  const auto = await dryStart(manager, { ...request, kind: "review", route: "review" });
  assert.deepEqual([auto.admitted, auto.model, auto.rung, auto.effort], [true, "big", "r3", undefined]);
  assert.match((auto.reasons as string[]).join(), /cold start at r1,raised to floor r3/);
});

test("routing: an automatic pick starts per tier, clamps to the floor, and needs a routing block", async (t) => {
  const { manager, request, stateDir } = await routed(t, { floors: { domains: { security: "r2" } } });
  assert.deepEqual([(await dryStart(manager, { ...request, route: "ask", tier: "light" })).model], ["cheap"]);
  assert.deepEqual([(await dryStart(manager, { ...request, route: "ask" })).model], ["mid"]);
  const clamped = await dryStart(manager, { ...request, route: "ask/security", tier: "light" });
  assert.deepEqual([clamped.model, clamped.floor], ["fake-model", { rung: "r2", reasons: ["domain:security requires r2"] }]);
  // A run that merely succeeded, unlabelled, teaches nothing; two labelled passes without usage do.
  const done = wire(await manager.start({ ...request, route: "ask", tier: "light" }, deadline()));
  await statusIs(manager, done.run_id as string, "succeeded");
  assert.equal((await dryStart(manager, { ...request, route: "ask" })).model, "mid");
  await remember(stateDir, "p1", { rung: "r0" });
  await remember(stateDir, "p2", { rung: "r0" });
  assert.equal((await dryStart(manager, { ...request, route: "ask" })).model, "cheap");
  manager.useConfig(configSchema.parse({ ...config }), new Map([["agy", fakeAdapter({ args: ["--replay", replay] })]]));
  assert.equal((await dryStart(manager, { ...request, route: "ask" })).reason, "routing_unconfigured");
});

test("routing: an automatic run records route, root, rung and picked, and runs label sets its label", async (t) => {
  const { manager, request } = await routed(t);
  const id = idOf(await manager.start({ ...request, route: "ask/docs", tier: "light" }, deadline()));
  await statusIs(manager, id, "succeeded");
  const before = await manager.result(id, deadline());
  assert.deepEqual([before?.work_class, before?.domain, before?.root, before?.rung, before?.picked], ["ask", "docs", id, "r0", "r0"]);
  assert.equal((await manager.label(id, "pass")).outcome, "pass");
  assert.equal((await manager.result(id, deadline()))?.label?.outcome, "pass");
  const [listed] = await manager.list(deadline());
  assert.deepEqual([listed.rung, listed.label?.outcome], ["r0", "pass"]);
});

test("routing: a run that ended for quota or sign-in refuses model-fail and takes the other labels", async (t) => {
  const { manager, request, adapters, stateDir } = await routed(t);
  const base = adapters.get("agy")!;
  for (const failure of ["quota_exhausted", "auth_required"] as const) {
    adapters.set("agy", { ...base, start: async (spec, sink) => {
      const handle = await base.start(spec, sink);
      return { ...handle, done: handle.done.then((outcome) => ({ ...outcome, status: "failed" as const, failure })) };
    } });
    const id = idOf(await manager.start({ ...request, route: "ask", tier: "light" }, deadline()));
    await statusIs(manager, id, "failed");
    assert.equal((await manager.result(id, deadline()))?.error, failure);
    const before = await readAll(stateDir);
    await assert.rejects(manager.label(id, "model-fail"), { reason: "label_conflicts_with_failure" }, failure);
    assert.deepEqual(await readAll(stateDir), before, failure);
    assert.equal((await manager.label(id, "env-fail")).outcome, "env-fail");
    assert.equal((await manager.label(id, "pass")).outcome, "pass");
  }
});

test("routing: a refused run is no attempt: a routed retry cannot name it and runs next refuses it", async (t) => {
  const { manager, request, starts } = await routed(t, { floors: { roles: { explorer: "r2" } } });
  const first = idOf(await manager.start({ ...request, route: "ask" }, deadline()));
  await statusIs(manager, first, "succeeded");
  await manager.label(first, "brief-fail");
  const refused = wire(await manager.start({ ...request, route: "ask", model: "cheap", escalated_from: first }, deadline()));
  assert.equal(refused.reason, "below_floor");
  const retry = { ...request, route: "ask", escalated_from: refused.run_id as string };
  for (const pair of [{}, { model: "big" }]) {
    assert.equal((await dryStart(manager, { ...retry, ...pair })).reason, "escalated_from_refused");
    const real = wire(await manager.start({ ...retry, ...pair }, deadline()));
    assert.deepEqual([real.reason, real.refused], ["escalated_from_refused", true]);
  }
  assert.equal(starts(), 1, "no retry started");
  // Without a route a run is in no task, so its link stays a plain link.
  const unrouted = await dryStart(manager, { ...request, tier: "light", model: "big", escalated_from: refused.run_id as string });
  assert.equal(unrouted.admitted, true);
  await assert.rejects(manager.routeNext(refused.run_id as string), { reason: "run_refused" });
  assert.equal((await dryStart(manager, { ...request, route: "ask", escalated_from: first })).admitted, true);
});

test("routing: retries follow the chain by root, rise to a raised floor and stop after model failures", async (t) => {
  const { manager, request, stateDir } = await routed(t, { floors: { tiers: { heavy: "r3" } } });
  const plant = async (id: string, meta: Partial<Meta>) => {
    await mkdir(join(stateDir, "runs", id), { recursive: true, mode: 0o700 });
    await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({
      run_id: id, request: { backend: "agy", kind: "ask", cwd: request.cwd, timeout_s: 60 }, model: "cheap", state: "succeeded",
      created_at: 1_000, started_at: 1_000, owner: { pid: 1, start_time: 1, boot_id: "b" }, server_id: "old", work_class: "ask", rung: "r0", ...meta,
    }));
  };
  // Directory names sort opposite to attempt order: z-a first, then m-b, then a-c.
  await plant("z-a", { created_at: 1_000 });
  await plant("m-b", { created_at: 2_000, root: "z-a", escalated_from: "z-a" });
  await plant("a-c", { created_at: 3_000, root: "z-a", escalated_from: "m-b" });
  await remember(stateDir, "z-a", { outcome: "brief-fail", attempt_at: new Date(1_000).toISOString() });
  await remember(stateDir, "m-b", { root: "z-a", outcome: "brief-fail", attempt_at: new Date(2_000).toISOString() });
  // The newest attempt is unlabelled.
  assert.equal((await dryStart(manager, { ...request, route: "ask", escalated_from: "a-c" })).reason, "label_missing");
  // A brief failure stays on its rung, unless the retry's floor is higher.
  await remember(stateDir, "a-c", { root: "z-a", outcome: "brief-fail", rung: "r0", attempt_at: new Date(3_000).toISOString() });
  assert.equal((await dryStart(manager, { ...request, route: "ask", escalated_from: "a-c" })).reason, "routing_blocked");
  // Pruned attempts: only their log lines remain, and they still count.
  await remember(stateDir, "gone-a", { root: "gone-a", outcome: "model-fail" });
  await remember(stateDir, "gone-b", { root: "gone-a", outcome: "brief-fail", rung: "r1" });
  const raised = await dryStart(manager, { ...request, route: "ask", escalated_from: "gone-b", tier: "heavy" });
  assert.deepEqual([raised.model, raised.rung], ["big", "r3"]);
  await remember(stateDir, "gone-c", { root: "gone-a", outcome: "model-fail", rung: "r1" });
  assert.equal((await dryStart(manager, { ...request, route: "ask", escalated_from: "gone-c" })).reason, "routing_blocked");
});

test("routing: one automatic retry of a task is admitted at a time", async (t) => {
  const { manager, adapters, request, stateDir, starts } = await routed(t);
  const adapter = adapters.get("agy")!;
  const reading = deferred<void>();
  const quota = deferred<[]>();
  let checked = 0;
  adapters.set("agy", {
    ...adapter,
    capabilities: (spec) => { checked++; return adapter.capabilities(spec); },
    quota: () => { reading.resolve(); return quota.promise; },
  });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await remember(stateDir, "gone-a", { outcome: "brief-fail" });
  await remember(stateDir, "gone-b", { outcome: "brief-fail" });
  const retry = { ...request, route: "ask", escalated_from: "gone-a" };
  const first = manager.start(retry, deadline(20_000));
  await reading.promise;
  // The quota read is still held, so this answer did not wait for the first retry.
  assert.equal(wire(await manager.start(retry, deadline(20_000))).reason, "retry_in_progress");
  assert.equal(wire(await manager.start(retry, deadline(20_000))).reason, "retry_in_progress", "a refused retry frees no claim");
  // Both wait on the same cached quota read, past the routing step.
  const dry = dryStart(manager, retry, deadline(20_000));
  const other = manager.start({ ...retry, escalated_from: "gone-b" }, deadline(20_000));
  await until(() => checked, (count) => count === 3);
  quota.resolve([]);
  await statusIs(manager, idOf(await first), "succeeded");
  assert.equal((await dry).admitted, true);
  await statusIs(manager, idOf(await other), "succeeded");
  assert.equal(wire(await manager.start(retry, deadline())).reason, "label_missing");
  assert.equal(starts(), 2);
});

test("routing: a retry refused after its claim leaves the task free for the next one", async (t) => {
  const { manager, adapters, request, stateDir } = await routed(t);
  adapters.set("agy", { ...adapters.get("agy")!, quota: async () => [{ name: "weekly", used_percent: 100 }] });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await remember(stateDir, "gone-a", { outcome: "brief-fail" });
  const retry = { ...request, route: "ask", escalated_from: "gone-a" };
  for (let i = 0; i < 2; i++) assert.equal(wire(await manager.start(retry, deadline())).reason, "quota_exhausted");
});

test("routing: batch members, routed or tier-only, meet the floor", async (t) => {
  const { manager, request } = await routed(t, { floors: { tiers: { heavy: "r3" }, domains: { data: "r3" } } });
  const base = { kind: "ask", prompt: "p", cwd: request.cwd, backends: ["agy", "codex"], wait_s: 0 };
  const refused = wire(await manager.startBatch({ ...base, tier: "heavy" }, deadline()));
  const members = refused.members as Record<string, any>[];
  assert.deepEqual(members.map((m) => m.reason), ["below_floor", "below_floor"]);
  assert.deepEqual(members[0].result.floor, { rung: "r3", reasons: ["tier:heavy requires r3"] });
  const clamped = wire(await manager.startBatch({ ...base, route: "ask/data" }, deadline()));
  for (const member of clamped.members as Record<string, any>[]) {
    assert.ok(member.run_id && !member.reason, JSON.stringify(member));
    const result = await until(() => manager.result(member.run_id, deadline()), Boolean);
    assert.deepEqual([result?.rung, result?.picked, result?.domain], ["r3", "r3", "data"]);
  }
});

test("routing: a chained review inherits the parent's tier and domain floors and keeps its reviewer pair", { skip: !linux }, async (t) => {
  for (const [parent, floors, reasons] of [
    [{ tier: "heavy" }, { tiers: { heavy: "r3" } }, ["tier:heavy requires r3"]],
    [{ route: "fix/data" }, { domains: { data: "r3" } }, ["domain:data requires r3"]],
  ] as const) {
    const { manager, input, adapters } = await chained(t);
    const routedConfig = routingConfig({ floors }, { worker: { agy: { model: "fake-model" } } });
    manager.useConfig(configSchema.parse({ ...routedConfig, roles: { ...routedConfig.roles, reviewer: { codex: { model: "fake-model" } } } }), adapters);
    const id = idOf(await manager.start({ ...input, ...parent, model: "big" }, deadline()));
    await statusIs(manager, id, "succeeded");
    const review = (await manager.result(id, deadline()))?.review;
    assert.deepEqual([review?.state, review?.reason], ["failed", "below_floor"], JSON.stringify(review));
    assert.ok(review?.run_id && !Object.hasOwn(review, "floor"), "the review object keeps today's fields");
    assert.deepEqual((await manager.result(review.run_id, deadline()))?.floor, { rung: "r3", reasons });
  }
});

/** An ACP-like fake: the handshake passes, so only the isolated probe record decides (#126). */
function acpLike(handshake = true) {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  adapter.version = async () => "9.9.9";
  if (handshake) Object.assign(adapter, { testedHandshake: "acp-1", handshake: async () => "acp-1" });
  return adapter;
}
const acpEvents = async (stateDir: string, id: string) =>
  (await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((event: { text?: string }) => event.text === "acp_unprobed").length;

test("a failed isolated ACP probe refuses every kind and dry runs, whatever allow_unverified says (#126)", { skip: !linux }, async (t) => {
  for (const allow_unverified of [false, true]) {
    const loose = configSchema.parse({ ...config, backends: { agy: { enabled: true, allow_unverified } } });
    const { root, stateDir, cwd, manager, request } = await setup(t, acpLike(), { config: loose });
    await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "9.9.9", { ok: false });
    const linked = join(root, "linked");
    await git(cwd, "init", "-b", "base");
    await git(cwd, "commit", "--allow-empty", "-m", "base");
    await git(cwd, "worktree", "add", "-b", "worker", linked);
    for (const input of [request, { ...request, kind: "review" as const }, { ...request, kind: "implement" as const, cwd: linked },
      { ...request, dry_run: true }]) {
      const refused = await manager.start(input, deadline());
      assert.deepEqual([refused.reason, (refused as { gate?: unknown }).gate], ["acp_probe_failed", { state: "failed", installed_version: "9.9.9" }],
        `${input.kind}${"dry_run" in input ? " dry" : ""} allow_unverified ${allow_unverified}`);
    }
  }
});

test("an isolated ACP pass admits with no warning; a missing or old-key record admits with one acp_unprobed warning (#126)",
  { skip: !linux }, async (t) => {
    for (const [seed, warnings] of [["pass", 0], ["missing", 1], ["old-fail", 1], ["old-pass", 1]] as const) {
      const { stateDir, manager, request } = await setup(t, acpLike());
      if (seed === "pass") await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "9.9.9", { ok: true });
      if (seed.startsWith("old")) await recordProbe(stateDir, "agy-acp", "9.9.9", { ok: seed === "old-pass" });
      const started = await manager.start({ ...request, wait_s: 3 }, deadline());
      assert.equal(started.state, "succeeded", seed);
      assert.equal(await acpEvents(stateDir, idOf(started)), warnings, seed);
    }
  });

test("a failed isolated ACP record leaves backends without a handshake alone, and doctor's probe manager may replace it (#126)",
  { skip: !linux }, async (t) => {
    // Codex, Claude and agy on print have no handshake.
    const plain = await setup(t, acpLike(false), { config: configSchema.parse({ ...config, backends: { agy: { enabled: true, allow_unverified: true } } }) });
    await recordProbe(plain.stateDir, ACP_PROBE_KEY("agy"), "9.9.9", { ok: false });
    assert.equal((await plain.manager.start({ ...plain.request, dry_run: true }, deadline()) as { admitted?: boolean }).admitted, true);
    // Only the acpProbe option, which doctor sets for its own probe run, passes a failed record.
    const { stateDir, manager, request } = await setup(t, acpLike());
    await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "9.9.9", { ok: false });
    assert.equal((await manager.start({ ...request, dry_run: true }, deadline())).reason, "acp_probe_failed");
    const probing = new RunManager({ config, adapters: new Map([["agy", acpLike()]]), stateDir, serverId: "doctor", acpProbe: true });
    assert.equal((await probing.start({ ...request, dry_run: true }, deadline()) as { admitted?: boolean }).admitted, true);
    await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "9.9.9", { ok: true });
    assert.equal((await manager.start({ ...request, dry_run: true }, deadline()) as { admitted?: boolean }).admitted, true);
  });

test("RunManager marks only the doctor's ACP probe spec (#136)", async (t) => {
  const adapter = acpLike();
  const specs: RunSpec[] = [];
  const start = adapter.start;
  adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
  const { manager, request } = await setup(t, adapter);
  assert.equal((await manager.start({ ...request, wait_s: 3 }, deadline())).state, "succeeded");
  assert.equal(specs.length, 1);
  assert.equal(Object.hasOwn(specs[0]!, "acp_probe"), false);
  const probing = await setup(t, adapter, { acpProbe: true });
  assert.equal((await probing.manager.start({ ...probing.request, wait_s: 3 }, deadline())).state, "succeeded");
  assert.equal(specs.length, 2);
  assert.equal(specs[1]!.acp_probe, true);
});

// #123: a denial reaches the result as fixed values, once its event is in events.ndjson.
const denial = (i: number, name = `tool${i}`): RunEvent =>
  ({ t: i, type: "permission_denied", name, kind: "command", program: "git" });

function denyingAdapter(attempts: { count: number; harmless?: boolean; error?: string; hang?: boolean; name?: string }[]): Adapter {
  const adapter = fakeAdapter();
  let call = 0;
  adapter.start = async (_spec, sink) => {
    const attempt = attempts[Math.min(call++, attempts.length - 1)];
    for (let i = 0; i < attempt.count; i++) sink(denial(i, attempt.name));
    const outcome: BackendOutcome = attempt.error
      ? { status: "failed", exit_code: 1, signal: null, final_text: "", denied_actions: [], error: attempt.error }
      : { status: "succeeded", exit_code: 0, signal: null, final_text: "done", denied_actions: attempt.harmless ? [] : Array(attempt.count).fill("x") };
    const done = deferred<BackendOutcome>();
    if (!attempt.hang) done.resolve(outcome);
    return { pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {}, done: done.promise };
  };
  return adapter;
}

test("#264 a refusal the backend calls harmless is listed in a succeeded result", async (t) => {
  const { manager, request } = await setup(t, denyingAdapter([{ count: 1, harmless: true }]));
  const response = await manager.start({ ...request, wait_s: 3 }, deadline());
  assert.equal(response.state, "succeeded");
  assert.deepEqual((await manager.result(idOf(response), deadline()))?.denials, [{ name: "tool0", kind: "command", program: "git" }]);
});

test("21 denials give 21 events and the first 20 in the result, in order (#123)", async (t) => {
  const { manager, request, stateDir } = await setup(t, denyingAdapter([{ count: 21 }]));
  const response = await manager.start({ ...request, wait_s: 3 }, deadline());
  const id = idOf(response);
  assert.equal(response.state, "failed");
  const log = (await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(log.filter((event) => event.type === "permission_denied").length, 21);
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.equal(meta.reason, "denied_actions");
  const expected = Array.from({ length: 20 }, (_, i) => ({ name: `tool${i}`, kind: "command", program: "git" }));
  assert.deepEqual(meta.result.denials, expected);
  assert.deepEqual((await manager.result(id, deadline()))?.denials, expected);
});

test("a run without a denial has no denials key (#123)", async (t) => {
  const { manager, request, stateDir } = await setup(t, denyingAdapter([{ count: 0 }]));
  const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.equal(meta.state, "succeeded");
  assert.ok(!Object.hasOwn(meta.result, "denials"));
  assert.ok(!Object.hasOwn((await manager.result(id, deadline())) ?? {}, "denials"));
});

test("a denial before a retry stays in the result (#123)", async (t) => {
  const { manager, request, stateDir } = await setup(t, denyingAdapter([{ count: 1, error: "connecting to sandbox server" }, { count: 0 }]));
  const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.equal(meta.retried, true);
  assert.deepEqual(meta.result.denials, [{ name: "tool0", kind: "command", program: "git" }]);
});

test("a denial before a cancel stays in the result (#123)", async (t) => {
  const { manager, request, stateDir } = await setup(t, denyingAdapter([{ count: 1, hang: true }]));
  const id = idOf(await manager.start(request, deadline()));
  await until(() => readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8").catch(() => ""), (log) => log.includes("permission_denied"));
  await manager.cancel(id, deadline());
  const meta = await until(async () => JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")), (m) => m.state === "cancelled");
  assert.deepEqual(meta.result.denials, [{ name: "tool0", kind: "command", program: "git" }]);
});

test("an abandoned run keeps its logged denials (#123)", { skip: !linux }, async (t) => {
  const { manager, request, stateDir } = await setup(t, denyingAdapter([{ count: 1, hang: true }]));
  const id = idOf(await manager.start(request, deadline()));
  await until(() => readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8").catch(() => ""), (log) => log.includes("permission_denied"));
  await manager.shutdown({ deadlineAt: Date.now() + 100 });
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.equal(meta.state, "cancelled");
  assert.deepEqual(meta.result.denials, [{ name: "tool0", kind: "command", program: "git" }]);
});

test("an abandoned run keeps its last reported usage", { skip: !linux }, async (t) => {
  for (const [attempts, total] of [
    [[{ event: 900, hang: true }], 900],
    // The attempt before a transient retry counts too.
    [[{ tokens: 1200, error: "connecting to sandbox server" }, { event: 300, hang: true }], 1500],
  ] as const) {
    const { adapter, calls } = usageAdapter([...attempts]);
    const start = adapter.start;
    // A backend that never answers the stop either: nothing is decided when shutdown gives up.
    adapter.start = async (spec, sink) => ({ ...await start(spec, sink), cancel: () => new Promise<void>(() => {}) });
    const { manager, request, stateDir } = await setup(t, adapter, { killAfterMs: 2000 });
    const id = idOf(await manager.start(request, deadline()));
    await until(async () => calls.count, (count) => count === attempts.length);
    await manager.shutdown({ deadlineAt: Date.now() + 100 });
    const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
    assert.equal(meta.state, "cancelled");
    assert.deepEqual(meta.result?.usage, { total_tokens: total });
  }
});

test("a denial whose event append fails is not listed (#123)", async (t) => {
  const { manager, request, stateDir } = await setup(t, denyingAdapter([{ count: 1 }]), {
    async appendEvents(path, text) {
      if (text.includes("permission_denied")) throw new Error("disk full");
      await appendFile(path, text);
    },
  });
  const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
  assert.equal(meta.reason, "denied_actions");
  assert.ok(!Object.hasOwn(meta.result, "denials"));
});

test("run_status shows a denial's name only, through the name filter (#123)", async (t) => {
  const { manager, request } = await setup(t, denyingAdapter([{ count: 1, name: "Bash" }]));
  const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
  const status = await manager.status(id, { ...deadline(), after_event: 0, until: "terminal", wait_s: 1 });
  assert.deepEqual(status?.events?.filter((event) => event.type === "permission_denied"), [{ t: 0, type: "permission_denied", name: "Bash" }]);
  const long = await setup(t, denyingAdapter([{ count: 1, name: "a".repeat(65) }]));
  const longId = idOf(await long.manager.start({ ...long.request, wait_s: 3 }, deadline()));
  const longStatus = await long.manager.status(longId, { ...deadline(), after_event: 0, until: "terminal", wait_s: 1 });
  assert.deepEqual(longStatus?.events?.filter((event) => event.type === "permission_denied"),
    [{ t: 0, type: "permission_denied", name: "unknown" }]);
  assert.equal((await long.manager.result(longId, deadline()))?.denials?.[0]?.name, "unknown");
});

test("no input sentinel reaches events.ndjson, meta.json or run_result (#123)", async (t) => {
  const inputs = [{ command: 'cat "/run/secrets/team SENT"' }, { url: "https://u:SENT@h/x?k=SENT" }, { password: "SENT" },
    { file_path: "/srv/SENT/key" }, { command: "FOO=SENT git" }, { notebook_path: "~/.ssh/SENT" }];
  const adapter = fakeAdapter();
  adapter.start = async (spec, sink) => {
    const ctx = { cwd: spec.cwd, credentialPaths: spec.credential_paths ?? [], home: "/home/u" };
    // A logged name is passed through by design (it is already in the run's tool_call event), so it is "Bash" here.
    inputs.forEach((input, i) => sink({ t: i, type: "permission_denied", ...claudeDenial("Bash", input, ctx) }));
    return { pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {},
      done: Promise.resolve({ status: "succeeded", exit_code: 0, signal: null, final_text: "done", denied_actions: inputs.map(() => "x") }) };
  };
  const { manager, request, stateDir } = await setup(t, adapter);
  const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
  const dir = join(stateDir, "runs", id);
  const result = await manager.result(id, deadline());
  assert.equal(result?.denials?.length, inputs.length);
  for (const text of [await readFile(join(dir, "events.ndjson"), "utf8"), await readFile(join(dir, "meta.json"), "utf8"), JSON.stringify(result)]) {
    assert.ok(!text.includes("SENT"), text);
  }
});

async function recordToolEvents(t: TestContext, events: RunEvent[], outcome: Partial<BackendOutcome> = {}) {
  const adapter = fakeAdapter();
  adapter.start = async (_spec, sink) => {
    events.forEach((event) => sink(event));
    return { pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {},
      done: Promise.resolve({ status: "succeeded", exit_code: 0, signal: null, final_text: "done", denied_actions: [], ...outcome })
    };
  };
  const { manager, request, stateDir } = await setup(t, adapter);
  const id = idOf(await manager.start({ ...request, wait_s: 3 }, deadline()));
  const dir = join(stateDir, "runs", id);
  const raw = await readFile(join(dir, "events.ndjson"), "utf8");
  return {
    dir, raw,
    log: raw.trimEnd().split("\n").map((line) => JSON.parse(line) as Wire),
    meta: await readJson<Meta>(join(dir, "meta.json")),
    result: await manager.result(id, deadline()),
    status: await manager.status(id, { ...deadline(), after_event: 0 }),
  };
}

test("bad tool names are filtered before storage (#133)", async (t) => {
  const events: RunEvent[] = [];
  for (const name of ["x".repeat(100), "a\nb", "a b"]) {
    const t = events.length;
    events.push(
      { t, type: "tool_call", name },
      { t, type: "tool_result", name, ok: true },
      { t, type: "tool_denied", name },
      { t, type: "permission_denied", name, kind: "other" },
      { t, type: "tool_rules", name, tools: ["ok_tool", name] },
    );
  }
  const original = structuredClone(events);
  const { log, meta, result, status } = await recordToolEvents(t, events);
  assert.deepEqual(events, original);
  await t.test("O1 stores only filtered names", () => {
    assert.deepEqual(log.map((e) => e.type), events.map((e) => e.type));
    assert.deepEqual(log.map((e) => e.name), events.map(() => "unknown"));
    for (const event of log.filter((e) => e.type === "tool_rules")) {
      assert.deepEqual(event.tools, ["ok_tool", "unknown"]);
    }
  });
  await t.test("O3 shows the logged names in denials and status", () => {
    const denials = log.filter((e) => e.type === "permission_denied").map((e) => e.name);
    assert.deepEqual(meta?.result?.denials?.map((d) => d.name), denials);
    assert.deepEqual(result?.denials?.map((d) => d.name), denials);
    assert.deepEqual(status?.events, events.map(({ t, type }) => ({ t, type, name: "unknown" })));
  });
});

test("ordinary tool names and the call count survive storage (#133)", async (t) => {
  const names = ["Read", "mcp__server__tool", "srv/tool", "run_command", "commandExecution"];
  const events: RunEvent[] = [];
  for (const name of names) {
    events.push({ t: events.length, type: "tool_call", name }, { t: events.length + 1, type: "tool_result", name,
      ok: true });
  }
  events.push({ t: events.length, type: "permission_denied", name: "Read", kind: "other" });
  const { log, meta, result, status } = await recordToolEvents(t, events);
  const expectedNames = [...names.flatMap((name) => [name, name]), "Read"];
  assert.deepEqual(log.map((e) => e.name), expectedNames);
  assert.deepEqual(status?.events.map((e) => e.name), expectedNames);
  assert.deepEqual(result?.denials?.map((d) => d.name), ["Read"]);
  assert.equal(meta?.result?.tool_calls, names.length);
});

test("run_status still filters tool names in older logs (#133)", async (t) => {
  const { plant, manage, at, runs } = await pruneStore(t);
  await plant("older", { state: "running", created_at: at(0), model: "fake-model",
    request: { backend: "agy", kind: "ask", cwd: "/" } });
  await writeFile(join(runs, "older", "events.ndjson"),
    '{"t":1,"type":"tool_call","name":"Bash"}\n{"t":2,"type":"tool_call","name":"bad name!"}\n');
  const status = await manage().status("older", { ...deadline(), after_event: 0 });
  assert.deepEqual(status?.events, [{ t: 1, type: "tool_call", name: "Bash" }, { t: 2, type: "tool_call" }]);
  assert.equal(status?.progress?.last_tool, "Bash");
});

test("event values and the result's denial path are masked (#174)", async (t) => {
  const github = "gh" + "p_" + "a".repeat(36);
  const openai = "sk-" + "b".repeat(20);
  const privateKey = ["-----BEGIN " + "PRIVATE KEY-----", "private body", "-----END " + "PRIVATE KEY-----"].join("\n");
  const { log, result } = await recordToolEvents(t, [
    { t: 1, type: "tool_result", name: "Read", ok: true, output: privateKey },
    { t: 2, type: "message", text: github },
    { t: 3, type: "tool_call", name: "Write", input: { values: [openai] } },
    { t: 4, type: "permission_denied", name: "Write", kind: "path", path: "files/" + github },
  ]);
  const denial = { name: "Write", kind: "path", path: "files/[redacted:github]" };
  assert.deepEqual(log, [
    { t: 1, type: "tool_result", name: "Read", ok: true, output: "[redacted:private_key]" },
    { t: 2, type: "message", text: "[redacted:github]" },
    { t: 3, type: "tool_call", name: "Write", input: { values: ["[redacted:openai]"] } },
    { t: 4, type: "permission_denied", ...denial },
  ]);
  assert.deepEqual(result?.denials, [denial]);
});

test("a secret split over streamed text is masked, whatever passes by between the pieces", async (t) => {
  const github = "gh" + "p_" + "a".repeat(36);
  const usage = { type: "usage" as const, usage: { total_tokens: 1 } };
  const { log, result } = await recordToolEvents(t, [
    { t: 1, type: "message_delta", text: "first line\nkey " + github.slice(0, 9) },
    { t: 2, ...usage },
    { t: 3, type: "warning", text: "slow" },
    { t: 4, type: "message_delta", text: github.slice(9) + " is" },
    { t: 5, type: "tool_call", name: "Read" },
    { t: 6, type: "message_delta", text: "DB_PASSWORD=\n" },
    { t: 7, type: "message_delta", text: "b".repeat(20) },
    { t: 8, type: "message", text: "whole" },
    { t: 9, type: "message_delta", text: "last words" },
  ]);
  assert.deepEqual(log, [
    { t: 1, type: "message_delta", text: "first line\n" },
    { t: 2, ...usage },
    { t: 3, type: "warning", text: "slow" },
    { t: 4, type: "message_delta", text: "key [redacted:github] is" },
    { t: 5, type: "tool_call", name: "Read" },
    { t: 7, type: "message_delta", text: "DB_PASSWORD=\n[redacted:assignment]" },
    { t: 8, type: "message", text: "whole" },
    { t: 9, type: "message_delta", text: "last words" },
  ]);
  assert.equal(result?.tool_calls, 1);
});

test("the first piece of an answer is masked apart from the answer before it", async (t) => {
  const github = "gh" + "p_" + "a".repeat(36);
  const usage = { type: "usage" as const, usage: { total_tokens: 1 } };
  const { log } = await recordToolEvents(t, [
    { t: 1, type: "message_delta", text: "done", first: true },
    { t: 2, ...usage },
    { t: 3, type: "message_delta", text: github.slice(0, 9), first: true },
    { t: 4, ...usage },
    { t: 5, type: "message_delta", text: github.slice(9) },
    // Two Codex messages in one turn: the whole message between them is a boundary already.
    { t: 6, type: "message", text: "done" },
    { t: 7, type: "message_delta", text: github },
  ]);
  assert.deepEqual(log, [
    { t: 2, ...usage },
    { t: 1, type: "message_delta", text: "done" },
    { t: 4, ...usage },
    { t: 5, type: "message_delta", text: "[redacted:github]" },
    { t: 6, type: "message", text: "done" },
    { t: 7, type: "message_delta", text: "[redacted:github]" },
  ]);
});

for (const broken of ["stop", "lock release"] as const) {
  test(`held text reaches the log when the ${broken} fails while a run is disposed of`, async (t) => {
    const adapter = fakeAdapter();
    const started = deferred<void>();
    adapter.start = async (_spec, sink) => {
      sink({ t: 1, type: "message_delta", text: "last words" });
      started.resolve();
      if (broken === "lock release") await new Promise(() => {});
      return { pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {}, done: new Promise<BackendOutcome>(() => {}) };
    };
    const { manager, request, stateDir } = await setup(t, adapter, {
      // Without a message there is no error event, which would release the text by itself.
      stopGroup: async () => { throw new Error(""); },
    });
    const id = idOf(await manager.start(request, deadline()));
    await started.promise;
    if (broken === "stop") await manager.cancel(id, deadline());
    else {
      type Internals = { active: Map<string, { release?: () => Promise<void> }>; dispose: (run: unknown) => Promise<void> };
      const internals = manager as unknown as Internals;
      const run = internals.active.get(id)!;
      run.release = async () => { throw new Error("injected lock failure"); };
      await internals.dispose(run);
      assert.deepEqual((await debugEntries(stateDir, "lock_release")).map((entry) => entry.error), ["Error: injected lock failure"]);
    }
    const log = (await loggedEvents(stateDir, id)).map(({ type, text }) => [type, text]);
    assert.deepEqual(log, [["message_delta", "last words"], ...(broken === "stop" ? [["error", "cleanup_unverified"]] : [])]);
  });
}

for (const end of ["cancelled", "timed_out", "retried"] as const) {
  test(`a run whose group stop fails still ends (${end})`, { skip: !linux }, async (t) => {
    const { adapter, attempts } = heldAdapter();
    const { root, cwd, manager, adapters, stateDir, request } = await setup(t, adapter, {
      stopGroup: async () => { throw new Error("stop failed"); },
    });
    manager.useConfig({ ...config, policy: { ...config.policy, transient_errors: ["busy"] } }, adapters);
    const implement: RunRequest = { ...request, kind: "implement", cwd: await linkedWorktree(root, cwd) };
    const id = idOf(await manager.start({ ...implement, ...(end === "timed_out" && { timeout_s: 3 }) }, deadline()));
    await until(() => attempts.length, (count) => count === 1);
    if (end === "cancelled") assert.equal((await manager.cancel(id, deadline()))?.state, end);
    if (end === "retried") attempts[0]!.end({ ...SUCCESS, status: "failed", error: "busy" });
    const state = end === "retried" ? "failed" : end;
    await statusIs(manager, id, state);
    assert.equal((await metaOf(stateDir, id)).state, state);
    const result = await manager.result(id, deadline());
    assert.deepEqual([result?.verdict?.status, result?.error], [state, end === "retried" ? "cleanup_failed" : undefined]);
    assert.equal((await loggedEvents(stateDir, id)).filter(({ text }) => text === "cleanup_unverified").length, 1);
    assert.deepEqual((await debugEntries(stateDir)).map((entry) => [entry.site, entry.run_id, entry.error]),
      [["group_stop", id, "Error: stop failed"]]);
    assert.equal(attempts.length, 1, "no second launch");
    // The worktree is free again.
    idOf(await manager.start(implement, deadline()));
    await until(() => attempts.length, (count) => count === 2);
  });
}

for (const end of ["finished", "refused", "shutdown"] as const) {
  test(`a failed lock release keeps the verdict (${end})`, { skip: !linux }, async (t) => {
    const { adapter, attempts } = heldAdapter();
    const stopped = deferred<boolean>();
    const { root, cwd, manager, stateDir, request } = await setup(t, adapter, {
      ...(end === "shutdown" && { stopGroup: () => stopped.promise }), stopBudget: PATIENT_STOP,
    });
    const linked = await linkedWorktree(root, cwd);
    const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
    // A folder cannot be unlinked.
    const spoil = () => { rmSync(lock); mkdirSync(lock); };
    const implement: RunRequest = { ...request, kind: "implement", cwd: linked };
    if (end === "refused") {
      const { capabilities } = adapter;
      adapter.capabilities = (spec) => {
        if (!existsSync(lock)) return capabilities(spec);
        spoil();
        throw new Error("admission failed");
      };
      assert.deepEqual(await manager.start(implement, deadline()), { state: "failed", reason: "preflight_failed" });
    } else {
      const id = idOf(await manager.start(implement, deadline()));
      await until(() => attempts.length, (count) => count === 1);
      spoil();
      await writeFile(join(linked, "own.txt"), "own\n");
      if (end === "finished") attempts[0]!.end(SUCCESS);
      else await manager.shutdown(deadline(50));
      const state = end === "finished" ? "succeeded" : "cancelled";
      await statusIs(manager, id, state);
      assert.deepEqual([(await metaOf(stateDir, id)).state, (await manager.result(id, deadline()))?.verdict?.status], [state, state]);
    }
    assert.equal((await debugEntries(stateDir, "lock_release")).length, 1);
    stopped.resolve(false);
  });
}

test("a run whose group stop fails while the server stops is still recorded", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  const start = adapter.start;
  adapter.start = async (spec, sink) => ({ ...await start(spec, sink), pid: child.pid });
  const stopped = deferred<boolean>();
  const { manager, stateDir, request } = await setup(t, adapter, { stopGroup: () => stopped.promise, stopBudget: PATIENT_STOP });
  const id = idOf(await manager.start(request, deadline()));
  await until(async () => (await metaOf(stateDir, id)).pgid, Boolean);
  assert.equal(attempts.length, 1);
  const kill = t.mock.method(process, "kill", () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); });
  t.after(() => { kill.mock.restore(); child.kill("SIGKILL"); });
  await manager.shutdown(deadline(50));
  assert.ok(kill.mock.callCount() > 0);
  assert.equal((await metaOf(stateDir, id)).state, "cancelled");
  stopped.resolve(false);
});

test("a stop with 12 stubborn runs saves 12 records and reads /proc once", { skip: !linux, timeout: 30_000 }, async (t) => {
  const adapter = fakeAdapter();
  const children: ReturnType<typeof spawn>[] = [];
  t.after(() => { for (const child of children) child.kill("SIGKILL"); });
  adapter.start = async () => {
    // An ignored signal stays ignored after exec.
    const child = spawn("sh", ["-c", "trap '' TERM; exec sleep 60"], { detached: true, stdio: "ignore" });
    children.push(child);
    const done = once(child, "exit").then(() => ({ ...SUCCESS, status: "cancelled" as const }));
    await until(() => readFileSync(`/proc/${child.pid}/comm`, "utf8"), (name) => name === "sleep\n");
    return { pid: child.pid, sessionId: () => undefined, done, send: async () => {}, cancel: async () => { await done; } };
  };
  const { manager, stateDir, request } = await setup(t, adapter, {
    config: configSchema.parse({ ...config, policy: { ...config.policy, max_concurrent_runs: 12 } }), killAfterMs: 10_000, stopBudget: PATIENT_STOP,
  });
  const ids = (await Promise.all(Array.from({ length: 12 }, () => manager.start(request, deadline(10_000))))).map(idOf);
  await until(async () => (await Promise.all(ids.map((id) => metaOf(stateDir, id)))).every(({ pgid }) => pgid), Boolean);
  const list = fsPromises.readdir;
  let walks = 0;
  t.after(() => { fsPromises.readdir = list; syncBuiltinESMExports(); });
  fsPromises.readdir = ((path: string, ...rest: []) => {
    if (path === "/proc") walks++;
    return list(path, ...rest);
  }) as typeof list;
  syncBuiltinESMExports();
  await manager.shutdown(deadline(100));
  assert.deepEqual(await Promise.all(ids.map(async (id) => (await metaOf(stateDir, id)).state)), ids.map(() => "cancelled"));
  assert.ok(children.every(({ pid }) => !live(pid!)));
  assert.equal(walks, 1);
});

test("Claude's text blocks are whole, so blocks of side-by-side subagents are masked apart", async (t) => {
  const github = "gh" + "p_" + "a".repeat(36);
  const adapter = fakeAdapter({ id: "claude" });
  adapter.start = async (_spec, sink) => {
    for (const [t, text] of ["my token:", "word", github].entries()) sink({ t, type: "message_delta", text });
    return { pid: undefined, sessionId: () => undefined, send: async () => {}, cancel: async () => {},
      done: Promise.resolve({ status: "succeeded", exit_code: 0, signal: null, final_text: "done", denied_actions: [] }) };
  };
  const { manager, request, stateDir } = await setup(t, adapter);
  manager.useConfig(configSchema.parse({
    backends: { claude: { enabled: true } }, roles: { explorer: { claude: { model: "fake-model" } } },
  }), new Map([["claude", adapter]]));
  const id = idOf(await manager.start({ ...request, backend: "claude", wait_s: 3 }, deadline()));
  const log = await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8");
  assert.deepEqual(log.trimEnd().split("\n").map((line) => (JSON.parse(line) as Wire).text), ["my token:", "word", "[redacted:github]"]);
});

for (const end of ["cancelled", "failed", "timed_out", "shutdown", "retried"] as const) {
  test(`a run that is ${end} in the middle of a line keeps its last words, masked`, async (t) => {
    const github = "gh" + "p_" + "a".repeat(36);
    const adapter = fakeAdapter();
    const started = deferred<void>();
    let attempts = 0;
    adapter.start = async (_spec, sink) => {
      for (const text of ["last words " + github.slice(0, 20), github.slice(20)]) sink({ t: 1, type: "message_delta", text });
      started.resolve();
      attempts++;
      const failed = { status: "failed" as const, exit_code: 1, signal: null, final_text: "", denied_actions: [], error: end === "retried" ? "overloaded" : "broken" };
      return {
        pid: undefined, sessionId: () => undefined, send: async () => {},
        // A backend that never answers its cancellation makes shutdown abandon the run.
        cancel: () => end === "shutdown" ? new Promise<void>(() => {}) : Promise.resolve(),
        done: end === "failed" || end === "retried" ? Promise.resolve(failed) : new Promise<BackendOutcome>(() => {}),
      };
    };
    const { manager, request, stateDir } = await setup(t, adapter, {
      config: { ...config, policy: { ...config.policy, transient_errors: ["overloaded"] } }, stopBudget: PATIENT_STOP,
    });
    const keepAlive = setTimeout(() => {}, 6000);
    t.after(() => clearTimeout(keepAlive));
    const id = idOf(await manager.start({ ...request, ...(end === "timed_out" && { timeout_s: 1 }) }, deadline()));
    await started.promise;
    if (end === "cancelled") await manager.cancel(id, deadline());
    if (end === "shutdown") await manager.shutdown(deadline(50));
    await statusIs(manager, id, end === "shutdown" ? "cancelled" : end === "retried" ? "failed" : end);
    const log = (await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line) as Wire);
    assert.equal(attempts, end === "retried" ? 2 : 1);
    assert.deepEqual(log.filter((event) => event.type === "message_delta").map((event) => event.text),
      Array<string>(attempts).fill("last words [redacted:github]"));
  });
}

test("the original answer and final.md survive one sorted warning (#174)", async (t) => {
  const aws = "AK" + "IA" + "A".repeat(16);
  const answer = ["sk-" + "b".repeat(20), aws, aws].join(" ");
  const { log, result, dir } = await recordToolEvents(t, [{ t: 1, type: "message", text: "done" }], { final_text: answer });
  assert.equal(result?.final_text, answer);
  assert.equal(await readFile(join(dir, "final.md"), "utf8"), answer);
  assert.deepEqual(log.filter((event) => event.type === "warning").map((event) => event.text),
    ["secret_pattern_in_answer: aws,openai"]);
});

test("a classified failure discards its answer without flagging it (#174)", async (t) => {
  const { log, result, dir } = await recordToolEvents(t, [{ t: 1, type: "message", text: "done" }], {
    final_text: "sk-" + "a".repeat(20), status: "failed", failure: "auth_required", exit_code: 1,
  });
  assert.equal(result?.final_text, "");
  assert.equal(existsSync(join(dir, "final.md")), false);
  assert.equal(log.some((event) => event.type === "warning"), false);
});

test("ordinary event bytes match the original NDJSON serialization (#174)", async (t) => {
  const events: RunEvent[] = [
    { t: 1, type: "message", text: "one\ntwo" },
    { t: 2, type: "tool_call", name: "Read", input: { path: ["a", false, null] } },
  ];
  const expected = events.map((event) => JSON.stringify(event) + "\n").join("");
  assert.equal((await recordToolEvents(t, events)).raw, expected);
});

// #183 step 4: the automatic file prune claims and rechecks, and a batch waits while a member is hidden.
const freshPreview = () => JSON.stringify({
  patch: {}, sha256_of_base_bytes: "1".repeat(64), loosening: [], created_at: new Date().toISOString(),
});

test("automatic prune keeps a config preview swapped for a fresh one during its expiry check", async (t) => {
  const { stateDir, preview, seedPreview } = await confirmedPruneStore(t);
  await seedPreview();
  const fresh = freshPreview();
  let swapped = false;
  // Swap inside the preview rule's own clock call, between the read and the delete: not the loop's deadline check.
  const now = () => {
    const stack = new Error().stack ?? "";
    if (!swapped && stack.includes("pruneFiles") && !(stack.split("\n")[2] ?? "").includes("pruneFiles")) {
      swapped = true;
      writeFileSync(`${preview}.tmp`, fresh);
      renameSync(`${preview}.tmp`, preview);
    }
    return Date.now();
  };
  const manager = new RunManager({
    config: { ...config, policy: { ...config.policy, retain_days: 30 } }, adapters: new Map(), stateDir, now,
    serverId: "pruner", reconcileOnStart: false, createStore: false,
  });
  assert.equal((await manager.prune()).previews, 0);
  assert.ok(swapped);
  assert.equal(readFileSync(preview, "utf8"), fresh);
});

test("automatic prune puts back a batch whose claim no longer holds an expired batch", async (t) => {
  const { batch, seedBatch, manage } = await confirmedPruneStore(t);
  await seedBatch();
  const fresh = JSON.stringify({ batch_id: "batch", created_at: Date.now(), members: [] });
  const hooks = {
    async afterClaim(_id: string, path: string) {
      if (path.includes("batches")) await writeFile(path, fresh);
    },
  };
  assert.equal((await manage().prune({ hooks })).batches, 0);
  assert.equal(await readFile(batch, "utf8"), fresh);
  assert.deepEqual((await readdir(dirname(batch))).filter((name) => name.startsWith(".pruning-")), []);
});

test("automatic prune never follows a symlink swapped in after its pre-check", async (t) => {
  const { root, preview, seedPreview, manage } = await confirmedPruneStore(t);
  await seedPreview();
  const outside = join(root, "outside.json");
  const original = await readFile(preview, "utf8");
  await writeFile(outside, original);
  const hooks = {
    async afterClaim(_id: string, path: string) {
      if (!path.includes("config-previews")) return;
      await rm(path);
      await symlink(outside, path);
    },
  };
  assert.equal((await manage().prune({ hooks })).previews, 0);
  assert.ok((await lstat(preview)).isSymbolicLink());
  assert.equal(await readFile(outside, "utf8"), original);
});

test("automatic prune puts back a cleanup token that is fresh by the time it is rechecked", async (t) => {
  const { stateDir, at, manage } = await confirmedPruneStore(t);
  const items = [{ kind: "run", id: "x" }];
  const stale = await saveCleanupToken(stateDir, "runs-prune", items, at(0) - CLEANUP_TOKEN_MS - 1);
  const path = join(stateDir, "cleanup-previews", `${stale}.json`);
  const fresh = JSON.stringify({ kind: "runs-prune", created_at: new Date().toISOString(), items });
  const hooks = {
    async afterClaim(_id: string, claim: string) {
      if (claim.includes("cleanup-previews")) await writeFile(claim, fresh);
    },
  };
  await manage().prune({ hooks });
  assert.equal(await readFile(path, "utf8"), fresh);
});

test("an unexpired cleanup token stays usable while a prune runs", async (t) => {
  const { stateDir, seedBatch, manage } = await confirmedPruneStore(t);
  await seedBatch();
  const id = await saveCleanupToken(stateDir, "runs-prune", [{ kind: "run", id: "x" }]);
  let used = false;
  const hooks = {
    async afterClaim() {
      if (used) return;
      used = true;
      assert.ok("token" in await useCleanupToken(stateDir, id, "runs-prune"));
    },
  };
  assert.equal((await manage().prune({ hooks })).batches, 1);
  assert.ok(used);
});

test("automatic prune keeps a batch whose member is hidden under another pass's claim", async (t) => {
  const { stateDir, runs, batch, seedBatch, plant, manage } = await confirmedPruneStore(t);
  await seedBatch("member");
  const owner = await publishOwner(stateDir);
  t.after(() => owner.release());
  const claim = join(runs, `.pruning-member-${owner.uuid}`);
  await plant(`.pruning-member-${owner.uuid}`, { state: "running" });
  await writeFile(join(claim, "meta.json"), JSON.stringify({ run_id: "member", state: "running" }));
  assert.equal((await manage().prune()).batches, 0);
  assert.ok(existsSync(batch));
  assert.ok(existsSync(claim));
});

test("automatic prune keeps the batch while a foreign claim exists, even with a final run at the path", async (t) => {
  const { stateDir, runs, batch, seedBatch, plant, updateRun, manage } = await confirmedPruneStore(t);
  await seedBatch("member");
  await plant("member");
  await updateRun(join(runs, "member"), "member", { state: "succeeded", finished_at: Date.now() });
  const owner = await publishOwner(stateDir);
  t.after(() => owner.release());
  const claim = join(runs, `.pruning-member-${owner.uuid}`);
  await mkdir(claim);
  await writeFile(join(claim, "meta.json"), JSON.stringify({ run_id: "member", state: "running" }));
  assert.equal((await manage().prune()).batches, 0);
  assert.ok(existsSync(batch));
});

test("automatic prune keeps the batch when a hidden member is put back between its reads", async (t) => {
  const { stateDir, runs, batch, seedBatch, manage } = await confirmedPruneStore(t);
  await seedBatch("member");
  const owner = await publishOwner(stateDir);
  t.after(() => owner.release());
  const claim = join(runs, `.pruning-member-${owner.uuid}`);
  await mkdir(claim);
  await writeFile(join(claim, "meta.json"), JSON.stringify({ run_id: "member", state: "running" }));
  const manager = manage();
  let restored = false;
  patchFs(t, "readFile", (read) => (async (path: string, ...rest: []) => {
    try {
      return await read(path, ...rest);
    } finally {
      if (path === join(runs, "member", "meta.json") && !restored) {
        restored = true;
        await rename(claim, join(runs, "member"));
      }
    }
  }) as typeof read);
  assert.equal((await manager.prune()).batches, 0);
  assert.ok(restored);
  assert.ok(existsSync(batch));
});

test("a second automatic prune leaves a paused prune's batch claim alone", async (t) => {
  const { batch, seedBatch, manage } = await confirmedPruneStore(t);
  await seedBatch();
  let seen = false;
  const hooks = {
    async afterClaim(_id: string, path: string) {
      if (!path.includes("batches")) return;
      await manage().prune();
      seen = existsSync(path);
    },
  };
  assert.equal((await manage().prune({ hooks })).batches, 1);
  assert.ok(seen);
  assert.ok(!existsSync(batch));
});

test("a used-up quota refuses the run before it starts, for the covered models only", async (t) => {
  let windows: unknown = [];
  let reads = 0;
  const seen: unknown[] = [];
  const adapter = fakeAdapter({ args: ["--replay", replay], quota: async (launch) => { reads++; seen.push(launch); return windows as never; } });
  const cases: [string, unknown, boolean][] = [
    ["under the limit", [{ name: "weekly", used_percent: 99.9 }], true],
    ["used up", [{ name: "weekly", used_percent: 100, resets_at: Date.now() + 60_000 }], false],
    ["already reset", [{ name: "weekly", used_percent: 100, resets_at: Date.now() - 1 }], true],
    ["another model group", [{ name: "weekly", used_percent: 100, models: ["other-"] }], true],
    ["this model group", [{ name: "5h", used_percent: 3 }, { name: "weekly", used_percent: 100, models: ["other-", "te"] }], false],
  ];
  for (const [name, value, admitted] of cases) {
    windows = value;
    const { manager, adapters, stateDir, cwd } = await setup(t, adapter);
    const input = { backend: "agy", kind: "ask", prompt: "inspect", cwd, model: "test" };
    const dry = await manager.start({ ...input, dry_run: true }, deadline());
    assert.ok("admitted" in dry, name);
    assert.deepEqual([dry.admitted, dry.reason], [admitted, admitted ? undefined : "quota_exhausted"], name);
    const real = await manager.start({ ...input, wait_s: 4 }, deadline());
    assert.equal("reason" in real ? real.reason : undefined, admitted ? undefined : "quota_exhausted", name);
    if (admitted) continue;
    // The switch turns the refusal off.
    const off = configSchema.parse({ policy: { quota_check: false }, roles: config.roles });
    const open = new RunManager({ config: off, adapters, stateDir });
    const allowed = await open.start({ ...input, dry_run: true }, deadline());
    assert.ok("admitted" in allowed && allowed.admitted, name);
  }
  assert.ok(reads > 0);
  assert.ok(seen.every((launch) => (launch as { binary?: string }).binary === process.execPath));
});

test("quota reads are shared, kept apart by environment, and unknown on failure", { timeout: 20_000 }, async (t) => {
  const { manager, cwd } = await setup(t, fakeAdapter());
  let reads = 0;
  const adapter = fakeAdapter({ quota: async (launch) => { reads++; return [{ name: "weekly", used_percent: launch?.env.CODEX_HOME === "/b" ? 100 : 1 }]; } });
  const launch = (home: string, depth = "1") => ({ binary: process.execPath, cwd, env: { CODEX_HOME: home, AGENT_MCP_DEPTH: depth } });
  const [a, again, b] = await Promise.all([
    manager.quota(adapter, launch("/a")), manager.quota(adapter, launch("/a", "2")), manager.quota(adapter, launch("/b")),
  ]);
  assert.deepEqual([a?.[0].used_percent, again?.[0].used_percent, b?.[0].used_percent, reads], [1, 1, 100, 2]);

  assert.equal(await manager.quota(fakeAdapter()), undefined);
  assert.equal(await manager.quota(fakeAdapter({ quota: () => Promise.reject(new Error("SENTINEL")) })), undefined);
  const keepAlive = sleep(5_500);
  const started = Date.now();
  assert.equal(await manager.quota(fakeAdapter({ quota: () => new Promise(() => {}) })), undefined);
  assert.ok(Date.now() - started < 10_000);
  await keepAlive;
});

test("a hanging quota read leaves time to admit the run", { timeout: 20_000 }, async (t) => {
  const { manager, cwd } = await setup(t, fakeAdapter({ quota: () => new Promise(() => {}) }));
  const keepAlive = sleep(2_500);
  const dry = await manager.start({ backend: "agy", kind: "ask", prompt: "inspect", cwd, dry_run: true }, deadline(2_000));
  assert.ok("admitted" in dry && dry.admitted, JSON.stringify(dry));
  await keepAlive;
});

test("the listing, an ask and an implement run each read their own account's quota", { skip: !linux }, async (t) => {
  // The markers can point an implement run at another login, whose quota is the one that counts.
  const adapter = fakeAdapter({
    args: ["--replay", replay], quota: async (launch) => [{ name: "weekly", used_percent: launch?.env.CODER_LOGIN === "b" ? 100 : 1 }],
  });
  const { manager, adapters, stateDir, request } = await mainCheckout(t, adapter);
  const other = new RunManager({
    config: configSchema.parse({ roles: config.roles, policy: { coder_markers: { agy: { CODER_LOGIN: "b" } } } }), adapters, stateDir,
  });
  const implement = { ...request, kind: "implement", worktree: "HEAD" };
  assert.equal((await manager.quota(adapter))?.[0].used_percent, 1);
  assert.equal((await dryStart(manager, implement)).admitted, true);
  assert.equal((await dryStart(other, { ...request, kind: "ask" })).admitted, true);
  const refused = await dryStart(other, implement);
  assert.deepEqual([refused.admitted, refused.reason], [false, "quota_exhausted"]);
});

// ---- Claude fallback models (#208) ----

/** A fake Claude that records its specs and names the model that answered. */
function fallbackClaude(specs: RunSpec[]) {
  const adapter = fakeAdapter({ id: "claude", args: ["--replay", replay] });
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    specs.push(spec);
    const handle = await start(spec, sink);
    return { ...handle, done: handle.done.then((outcome) => ({ ...outcome, model_used: "answering-model" })) };
  };
  return adapter;
}

test("only an unrouted Claude run gets the role's fallback models, and its result names the model that answered (#208)", async (t) => {
  const specs: RunSpec[] = [];
  const context = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const { manager, adapters, stateDir } = context;
  adapters.set("claude", fallbackClaude(specs));
  const pair = (model: string) => ({ claude: { model }, agy: { model } });
  manager.useConfig(configSchema.parse({
    backends: { agy: { enabled: true }, claude: { enabled: true } },
    roles: {
      explorer: { agy: { model: "fake-model" }, claude: { model: "fake-model", fallback_models: ["mid", "cheap"] } },
      reviewer: { claude: { model: "big", fallback_models: ["fake-model"] } },
    },
    routing: {
      ladder: [{ id: "r0", ...pair("cheap") }, { id: "r1", ...pair("mid") }, { id: "r2", ...pair("fake-model") }, { id: "r3", ...pair("big") }],
      start: { light: "r0", standard: "r1", heavy: "r2" },
      floors: { roles: { reviewer: "r3" } },
    },
  }), adapters);
  const request = { ...context.request, backend: "claude" };
  const run = async (extra: Record<string, unknown>) => {
    const id = idOf(await manager.start({ ...request, ...extra } as RunRequest, deadline()));
    await statusIs(manager, id, "succeeded");
    return { id, spec: specs.at(-1)! };
  };
  const plain = await run({});
  assert.deepEqual(plain.spec.fallback_models, ["mid", "cheap"]);
  assert.deepEqual((await run({ route: "ask" })).spec.fallback_models, [], "a route");
  assert.deepEqual((await run({ tier: "heavy" })).spec.fallback_models, [], "a tier");
  // A plain review under the reviewer floor: no route, no tier, no labels.
  const review = await run({ kind: "review", role: "reviewer" });
  assert.deepEqual([review.spec.model, review.spec.fallback_models], ["big", []]);
  assert.equal(specs.length, 4);
  // Another backend never gets a list, not even from a role that has one.
  const other = adapters.get("agy")!;
  const start = other.start.bind(other);
  let agySpec: RunSpec | undefined;
  adapters.set("agy", { ...other, start: (spec, sink) => { agySpec = spec; return start(spec, sink); } });
  const agy = idOf(await manager.start(context.request, deadline()));
  await statusIs(manager, agy, "succeeded");
  assert.ok(agySpec && !("fallback_models" in agySpec));

  const result = await manager.result(plain.id, deadline());
  assert.deepEqual([result?.model_used, (await manager.get(plain.id, deadline()))?.model], ["answering-model", "fake-model"]);
  // A finished run read from disk by another server.
  const later = new RunManager({ config, adapters, stateDir, serverId: "second", killAfterMs: 250 });
  assert.equal((await later.result(plain.id, deadline()))?.model_used, "answering-model");
});

test("a chained Claude review gets no fallback models; a direct review of that role does (#208)", { skip: !linux }, async (t) => {
  const { manager, adapters, input, policy } = await chained(t);
  const specs: RunSpec[] = [];
  adapters.set("claude", fallbackClaude(specs));
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, claude: { enabled: true } }, policy,
    roles: { ...config.roles, reviewer: { claude: { model: "fake-model", fallback_models: ["mid"] } } },
  }), adapters);
  const id = idOf(await manager.start({ ...input, review_by: "claude" }, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.deepEqual(specs.map((spec) => [spec.kind, spec.fallback_models]), [["review", []]]);
  const direct = idOf(await manager.start({ ...input, backend: "claude", kind: "review", review_by: undefined }, deadline()));
  await statusIs(manager, direct, "succeeded");
  assert.deepEqual(specs[1]!.fallback_models, ["mid"]);
});

test("fork needs a session and a backend that can, and reaches the adapter and the record (#202)", async (t) => {
  const specs: RunSpec[] = [];
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start.bind(adapter);
  adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
  const { manager, adapters, stateDir, request } = await setup(t, adapter);
  const fork = { ...request, resume_session: "source-1", fork: true };
  assert.equal((wire(await manager.start({ ...request, fork: true }, deadline()))).reason, "invalid_request");

  const id = idOf(await manager.start(fork, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.deepEqual([specs[0].resume_session, specs[0].fork], ["source-1", true]);
  assert.equal(JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")).forked_from, "source-1");
  const resumed = idOf(await manager.start({ ...fork, fork: false }, deadline()));
  await statusIs(manager, resumed, "succeeded");
  assert.ok(!("fork" in specs[1]));

  adapters.set("agy", fakeAdapter({ capabilities: { fork: false } }));
  const dry = await manager.start({ ...fork, dry_run: true }, deadline());
  assert.ok("admitted" in dry);
  assert.deepEqual([dry.admitted, dry.reason], [false, "fork_unsupported"]);
  assert.equal((wire(await manager.start(fork, deadline()))).reason, "fork_unsupported");
});

test("deep dive refusal: an output schema or a resume the run cannot have is refused at admission", async (t) => {
  const adapter = fakeAdapter({ capabilities: { output_schema: false, resume: false, fork: false } });
  let starts = 0;
  adapter.start = async () => { starts++; throw new Error("must not start"); };
  const { manager, request } = await setup(t, adapter);
  const schema = { type: "object" };
  for (const [extra, reason] of [
    [{ output_schema: schema }, "output_schema_unsupported"],
    [{ resume_session: "source-1" }, "resume_unsupported"],
    [{ resume_session: "source-1", fork: true }, "fork_unsupported"],
  ] as const) {
    const dry = await manager.start({ ...request, ...extra, dry_run: true }, deadline());
    assert.ok("admitted" in dry);
    assert.deepEqual([dry.admitted, dry.reason], [false, reason]);
    assert.equal((wire(await manager.start({ ...request, ...extra }, deadline()))).reason, reason);
  }
  assert.equal(starts, 0);
});

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(600, 7)]);

test("images are read once, checked, sent and never stored (#207)", async (t) => {
  const specs: RunSpec[] = [];
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start.bind(adapter);
  adapter.start = (spec, sink) => {
    specs.push(spec);
    if (spec.prompt.includes("echo")) throw new Error(`provider said ${spec.images![0].data}`);
    sink({ t: 1, type: "warning", text: `bad input ${spec.images?.[0].data}` });
    return start(spec, sink);
  };
  const { root, manager, adapters, stateDir, request } = await setup(t, adapter);
  const image = join(root, "shot.txt");
  await writeFile(image, PNG);
  const ask = { ...request, images: [image] };
  const id = idOf(await manager.start(ask, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.deepEqual(specs[0].images, [{ mime: "image/png", data: PNG.toString("base64") }]);
  const failed = idOf(await manager.start({ ...ask, prompt: "echo" }, deadline()));
  await statusIs(manager, failed, "failed");

  // Nothing agent-mcp writes holds the content: record, events, debug log.
  const secret = PNG.toString("base64").slice(0, 40);
  const { stdout } = await promisify(execFile)("grep", ["-rlF", secret, stateDir]).catch((error) => {
    assert.equal(error.code, 1);
    return { stdout: "" };
  });
  assert.equal(stdout, "");
  assert.match(await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8"), /it repeats image data/);
  assert.equal(JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")).images, 1);

  adapters.set("agy", fakeAdapter({ capabilities: { images: false } }));
  const dry = await manager.start({ ...ask, dry_run: true }, deadline());
  assert.ok("admitted" in dry);
  assert.deepEqual([dry.admitted, dry.reason], [false, "images_unsupported"]);
});

test("an image file that may not leave the machine is refused before anything starts (#207)", async (t) => {
  let starts = 0;
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  adapter.start = async () => { starts++; throw new Error("started"); };
  const { root, manager, adapters, request } = await setup(t, adapter);
  const at = (name: string) => join(root, name);
  for (const name of ["protected", "login"]) {
    await mkdir(at(name));
    await writeFile(join(at(name), "a.png"), PNG);
  }
  await writeFile(at("ok.png"), PNG);
  await symlink(join(at("protected"), "a.png"), at("link.png"));
  await link(at("ok.png"), at("hard.png"));
  // A link inside a protected folder is a protected name, wherever it points.
  await writeFile(at("free.png"), PNG);
  await symlink(at("free.png"), join(at("protected"), "out.png"));
  await writeFile(at("text.png"), "-----BEGIN KEY-----");
  await writeFile(at("big.png"), Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]));
  for (const name of ["one", "two", "three"]) await writeFile(at(name), Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024)]));
  await promisify(execFile)("mkfifo", [at("pipe.png")]);
  manager.useConfig({ ...config, policy: {
    ...config.policy, protected_paths: [at("protected")], extra_credential_paths: [at("login")],
  } }, adapters);
  for (const [images, reason] of [
    [["ok.png"], "invalid_request"], [[at("missing.png")], "invalid_request"], [[root], "invalid_request"],
    [[at("pipe.png")], "invalid_request"], [[at("text.png")], "invalid_request"], [[at("big.png")], "invalid_request"],
    [[at("ok.png")], "invalid_request"], [[at("hard.png")], "invalid_request"],
    [[at("one"), at("two"), at("three")], "invalid_request"], [[], "invalid_request"],
    [[join(at("login"), "a.png")], "invalid_request"],
    [[join(at("protected"), "a.png")], "protected_path"], [[at("link.png")], "protected_path"],
    [[join(at("protected"), "out.png")], "protected_path"],
  ] as const) {
    const reply = wire(await manager.start({ ...request, images: [...images] }, deadline()));
    assert.equal(reply.reason, reason, images.join());
    assert.ok(!JSON.stringify(reply).includes(root));
  }
  assert.equal(starts, 0);
});

test("runs waiting with images hold a bounded amount of memory (#207)", async (t) => {
  const adapter = fakeAdapter({ args: ["--sleep", "60000"] });
  const { root, manager, adapters, request } = await setup(t, adapter);
  manager.useConfig({ ...config, policy: { ...config.policy, max_concurrent_runs: 1 } }, adapters);
  const files = await Promise.all([0, 1].map(async (n) => {
    const path = join(root, `${n}.png`);
    await writeFile(path, Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024 - PNG.length)]));
    return path;
  }));
  const ids: string[] = [];
  // Images being read count as well: of six requests at once, the memory bound lets four in.
  const burst = await Promise.all(Array.from({ length: 6 }, () => manager.start({ ...request, images: files }, deadline())));
  for (const reply of burst) if (reply.state !== "failed") ids.push(idOf(reply));
  assert.equal(ids.length, 4);
  assert.deepEqual(burst.filter((reply) => reply.state === "failed").map((reply) => wire(reply).reason), ["images_busy", "images_busy"]);
  assert.equal((wire(await manager.start({ ...request, images: files }, deadline()))).reason, "images_busy");
  await manager.cancel(ids[3], deadline());
  await statusIs(manager, ids[3], "cancelled");
  ids[3] = idOf(await manager.start({ ...request, images: files }, deadline()));
  await Promise.all(ids.map((id) => manager.cancel(id, deadline())));
});

test("compact needs a session and a backend that can, and reaches the adapter and the record (#209)", async (t) => {
  const specs: RunSpec[] = [];
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = adapter.start.bind(adapter);
  adapter.start = (spec, sink) => { specs.push(spec); return start(spec, sink); };
  const { manager, adapters, stateDir, request } = await setup(t, adapter);
  const compact = { ...request, resume_session: "source-1", compact: true };
  assert.equal((wire(await manager.start({ ...request, compact: true }, deadline()))).reason, "invalid_request");
  const id = idOf(await manager.start(compact, deadline()));
  await statusIs(manager, id, "succeeded");
  assert.equal(specs[0].compact, true);
  assert.equal(JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")).compact, true);
  await statusIs(manager, idOf(await manager.start({ ...compact, compact: false }, deadline())), "succeeded");
  assert.ok(!("compact" in specs[1]));

  adapters.set("agy", fakeAdapter({ capabilities: { compact: false } }));
  const dry = await manager.start({ ...compact, dry_run: true }, deadline());
  assert.ok("admitted" in dry);
  assert.deepEqual([dry.admitted, dry.reason], [false, "compact_unsupported"]);
});

// A run's state is right from its start to its last write (#224).

const SUCCESS: BackendOutcome = { status: "succeeded", exit_code: 0, signal: null, final_text: "ANSWER", denied_actions: [] };

/** A backend whose attempts end only when the test says so. */
function heldAdapter() {
  const adapter = fakeAdapter();
  const attempts: { spec: RunSpec; sink: EventSink; end: (outcome: BackendOutcome) => void }[] = [];
  adapter.start = async (spec, sink) => {
    const done = deferred<BackendOutcome>();
    attempts.push({ spec, sink, end: done.resolve });
    return {
      pid: undefined, sessionId: () => "session-1", done: done.promise, send: async () => {},
      cancel: async () => done.resolve({ ...SUCCESS, status: "cancelled" }),
    };
  };
  return { adapter, attempts };
}

for (const how of ["times out", "is cancelled"] as const) {
  test(`routing: a run that ${how} in the queue is no attempt and needs no label (#244)`, async (t) => {
    const { adapter, attempts } = heldAdapter();
    const base = routingConfig();
    const { manager, request, stateDir } = await setup(t, adapter, { config: configSchema.parse({
      ...base, policy: { ...base.policy, max_concurrent_runs: 1, ...(how === "times out" && { queue_timeout_s: 1 }) },
    }) });
    const ask = { ...request, route: "ask" };
    const first = idOf(await manager.start(ask, deadline()));
    await until(() => attempts.length, (count) => count === 1);
    attempts[0]!.end(SUCCESS);
    await statusIs(manager, first, "succeeded");
    await manager.label(first, "brief-fail");

    const busy = idOf(await manager.start(request, deadline()));
    await until(() => attempts.length, (count) => count === 2);
    const alone = idOf(await manager.start(ask, deadline()));
    const retry = idOf(await manager.start({ ...ask, escalated_from: first }, deadline()));
    // Still in the queue: an attempt under way, as before.
    assert.equal((await manager.routeNext(first) as { reason?: string }).reason, "label_missing");
    if (how === "is cancelled") for (const id of [alone, retry]) await manager.cancel(id, deadline());
    for (const id of [alone, retry]) await statusIs(manager, id, how === "times out" ? "timed_out" : "cancelled");
    attempts[1]!.end(SUCCESS);
    await statusIs(manager, busy, "succeeded");
    assert.equal(attempts.length, 2, "neither reached the backend");

    assert.equal((await manager.routeNext(first) as { rung?: string }).rung, "r1", "the labelled attempt is the newest");
    assert.equal((await dryStart(manager, { ...ask, escalated_from: first })).admitted, true);
    for (const id of [alone, retry]) {
      await assert.rejects(manager.routeNext(id), { reason: "run_not_started" });
      await assert.rejects(manager.label(id, "env-fail"), { reason: "run_not_started" });
      for (const pair of [{}, { model: "big" }]) {
        assert.equal((await dryStart(manager, { ...ask, ...pair, escalated_from: id })).reason, "escalated_from_not_started");
      }
      // Without a route the link stays a plain link.
      assert.equal((await dryStart(manager, { ...request, model: "big", escalated_from: id })).admitted, true);
    }
    const { groups } = await manager.routeReport({ since: Date.now() - 60_000, until: Date.now() + 60_000 });
    assert.deepEqual(groups.map(({ tasks, unlabelled, escalations }) => [tasks, unlabelled, escalations]), [[1, 0, 0]]);

    const meta = JSON.parse(await readFile(join(stateDir, "runs", retry, "meta.json"), "utf8")) as Meta;
    // Off the ladder, so without a rung: the same answer.
    await plantRecord(stateDir, "off-ladder", { ...meta, run_id: "off-ladder", root: "off-ladder", rung: undefined });
    await assert.rejects(manager.label("off-ladder", "env-fail"), { reason: "run_not_started" });
    // A damaged record without a known state does not show that the run ended.
    await plantRecord(stateDir, "damaged", { ...meta, run_id: "damaged", created_at: meta.created_at + 1, state: undefined });
    assert.equal((await manager.routeNext(first) as { reason?: string }).reason, "label_missing");

    // Once its record is gone nothing shows that it never started: it is an unknown id.
    await rm(join(stateDir, "runs", alone), { recursive: true });
    assert.equal((await dryStart(manager, { ...ask, escalated_from: alone })).reason, "label_missing");
  });
}

type Write = { meta: Meta; proceed: () => Promise<void> };
/** Records every final write, and lets a test hold or fail the writes it picks. */
function watchedWrites(on: (write: Write) => Promise<void> = ({ proceed }) => proceed()) {
  const finals: Meta[] = [];
  const writeMeta: typeof atomicMeta = (dir, record) => {
    const meta = record as Meta;
    if (["succeeded", "failed", "cancelled", "timed_out"].includes(meta.state)) finals.push(structuredClone(meta));
    return on({ meta, proceed: () => atomicMeta(dir, meta) });
  };
  return { finals, writeMeta };
}

/** One slot, taken by an ask run; `cwd` is a repository on branch base and `linked` its worktree on branch worker. */
async function oneSlot(t: TestContext, policy: Record<string, unknown> = {}) {
  const held = heldAdapter();
  const context = await setup(t, held.adapter);
  const { root, cwd, manager, adapters, request } = context;
  const linked = await linkedWorktree(root, cwd);
  manager.useConfig(configSchema.parse({
    ...config, policy: { ...config.policy, max_concurrent_runs: 1, protected_branches: ["guarded"], ...policy },
  }), adapters);
  const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
  await manager.start(request, deadline());
  await until(() => held.attempts.length, (count) => count === 1);
  const implement: RunRequest = { ...request, kind: "implement", cwd: linked };
  return { ...context, ...held, linked, lock, implement };
}

const PLAIN_PATH = process.env.PATH!;

/** A git on PATH whose calls in `cwd` with the argument given to at() wait until release(). */
async function heldGit(t: TestContext, root: string, cwd: string) {
  const real = PLAIN_PATH.split(":").map((dir) => join(dir, "git")).find((path) => existsSync(path))!;
  const [bin, hold, held] = [join(root, "bin"), join(root, "hold"), join(root, "held")];
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh
if [ "$2" = '${cwd}' ] && [ -e '${hold}' ]; then
  read -r word < '${hold}'
  case " $* " in *" $word "*) : > '${held}'; while [ -e '${hold}' ]; do sleep 0.02; done;; esac
fi
exec '${real}' "$@"
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PLAIN_PATH}`;
  t.after(async () => {
    process.env.PATH = PLAIN_PATH;
    await rm(hold, { force: true });
  });
  return {
    at: (word: string) => writeFileSync(hold, `${word}\n`),
    reached: () => until(() => existsSync(held), Boolean),
    release: () => rm(hold, { force: true }),
  };
}

const unsuitable = [
  ["a protected branch", "protected_branch", (cwd: string) => git(cwd, "switch", "-c", "guarded")],
  ["a detached HEAD", "detached_head", (cwd: string) => git(cwd, "switch", "--detach")],
  ["a staged file", "staged_changes", async (cwd: string) => {
    await writeFile(join(cwd, "staged.txt"), "staged\n");
    await git(cwd, "add", "staged.txt");
  }],
] as const;

test("a change made while a run waits is not the run's own (#224)", { skip: !linux }, async (t) => {
  const { cwd, linked, manager, request, implement, attempts } = await oneSlot(t);
  const ask = idOf(await manager.start(request, deadline()));
  await writeFile(join(cwd, "foreign.txt"), "foreign\n");
  attempts[0]!.end(SUCCESS);
  await until(() => attempts.length, (count) => count === 2);
  const write = idOf(await manager.start(implement, deadline()));
  await writeFile(join(linked, "foreign.txt"), "foreign\n");
  attempts[1]!.end(SUCCESS);
  await until(() => attempts.length, (count) => count === 3);
  await writeFile(join(linked, "own.txt"), "own\n");
  attempts[2]!.end(SUCCESS);
  await statusIs(manager, write, "succeeded");
  assert.equal((await manager.get(ask))?.state, "succeeded");
  assert.deepEqual((await manager.result(ask, deadline()))?.changed_files, []);
  assert.deepEqual((await manager.result(write, deadline()))?.changed_files, [{ status: "A", path: "own.txt" }]);
});

test("a retry still reports what the first attempt changed (#224)", { skip: !linux }, async (t) => {
  const { linked, manager, implement, attempts } = await oneSlot(t, { transient_errors: ["busy"] });
  attempts[0]!.end(SUCCESS);
  const id = idOf(await manager.start(implement, deadline()));
  await until(() => attempts.length, (count) => count === 2);
  await writeFile(join(linked, "first.txt"), "first\n");
  attempts[1]!.end({ ...SUCCESS, status: "failed", error: "busy" });
  await until(() => attempts.length, (count) => count === 3);
  attempts[2]!.end(SUCCESS);
  await statusIs(manager, id, "succeeded");
  assert.deepEqual((await manager.result(id, deadline()))?.changed_files, [{ status: "A", path: "first.txt" }]);
});

test("an implement run whose worktree became unsuitable while it waited never starts (#224)", { skip: !linux }, async (t) => {
  for (const [name, reason, change] of unsuitable) {
    const { linked, lock, manager, request, implement, attempts } = await oneSlot(t);
    const id = idOf(await manager.start(implement, deadline()));
    await change(linked);
    attempts[0]!.end(SUCCESS);
    await statusIs(manager, id, "failed");
    const result = await manager.result(id, deadline());
    assert.deepEqual([result?.verdict?.reason, result?.changed_files], [reason, []], name);
    assert.equal(existsSync(lock), false, `${name}: the lock is free`);
    await manager.start(request, deadline());
    await until(() => attempts.length, (count) => count === 2);
    assert.equal(attempts[1]!.spec.kind, "ask", `${name}: the slot is free and the implement run never started`);
  }
});

test("the branch and index are checked again after a held handshake and before a retry (#224)", { skip: !linux }, async (t) => {
  for (const [name, reason, change] of unsuitable) {
    const { linked, lock, manager, adapter, implement, attempts } = await oneSlot(t, { transient_errors: ["busy"] });
    const id = idOf(await manager.start(implement, deadline()));
    const [asked, answer] = [deferred<void>(), deferred<string>()];
    adapter.version = () => { asked.resolve(); return answer.promise; };
    attempts[0]!.end(SUCCESS);
    await asked.promise;
    await change(linked);
    answer.resolve("0.0.0");
    await statusIs(manager, id, "failed");
    assert.equal((await manager.get(id))?.verdict?.reason, reason, `${name}, handshake`);
    assert.equal(attempts.length, 1, `${name}, handshake: never started`);

    await git(linked, "reset", "--hard");
    await git(linked, "switch", "worker");
    const retried = idOf(await manager.start(implement, deadline()));
    await until(() => attempts.length, (count) => count === 2);
    await change(linked).catch(() => git(linked, "switch", "guarded"));
    attempts[1]!.end({ ...SUCCESS, status: "failed", error: "busy" });
    await statusIs(manager, retried, "failed");
    assert.equal((await manager.get(retried))?.verdict?.reason, reason, `${name}, retry`);
    assert.equal(attempts.length, 2, `${name}, retry: one launch only`);
    assert.equal(existsSync(lock), false);
  }
});

/** Waits for a run to be refused or launched, and gives the refused run's result. */
async function neverStarted(manager: RunManager, id: string, attempts: unknown[], before: number) {
  await until(async () => attempts.length > before || (await manager.get(id))?.state === "failed", Boolean);
  assert.equal(attempts.length, before, "the backend was not started");
  return manager.result(id, deadline());
}

/** `config` with this policy on top of one slot, and more top-level settings. */
const oneSlotConfig = (policy: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
  configSchema.parse({ ...config, ...rest, policy: { ...config.policy, max_concurrent_runs: 1, ...policy } });

test("a queued run does not start in a folder that is now protected", { skip: !linux }, async (t) => {
  for (const [reason, folder] of [["protected_path", "linked"], ["protected_path_unresolved", "missing"]] as const) {
    for (const kind of ["ask", "implement"] as const) {
      const { root, lock, manager, adapters, implement, attempts } = await oneSlot(t);
      const id = idOf(await manager.start({ ...implement, kind }, deadline()));
      manager.useConfig(oneSlotConfig({ protected_paths: [join(root, folder)] }), adapters);
      attempts[0]!.end(SUCCESS);
      const result = await neverStarted(manager, id, attempts, 1);
      assert.deepEqual([result?.verdict?.reason, result?.error, result?.changed_files], [reason, reason, []], kind);
      assert.equal(existsSync(lock), false, `${kind}: the lock is free`);
    }
  }
});

test("a queued run does not start on a backend that is now disabled", { skip: !linux }, async (t) => {
  const off = oneSlotConfig({ transient_errors: ["busy"] }, { backends: { agy: { enabled: false } } });
  const { manager, adapter, adapters, request, implement, attempts } = await oneSlot(t, { transient_errors: ["busy"] });
  const ids = [idOf(await manager.start(implement, deadline())), idOf(await manager.start(request, deadline()))];
  const version = t.mock.method(adapter, "version");
  manager.useConfig(off, adapters);
  // The running one is not stopped, but its retry is a launch too.
  attempts[0]!.end({ ...SUCCESS, status: "failed", error: "busy" });
  for (const id of [attempts[0]!.spec.runDir.split("/").at(-1)!, ...ids]) {
    const result = await neverStarted(manager, id, attempts, 1);
    assert.deepEqual([result?.verdict?.reason, result?.error], ["backend_unavailable", "backend_unavailable"]);
  }
  assert.equal(version.mock.callCount(), 0, "the disabled backend's binary is not executed");
});

test("a queued run does not start when the folder its worktree was made from is now protected", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const { cwd, trees, manager, adapters, request } = await mainCheckout(t, adapter, { max_concurrent_runs: 1 });
  await manager.start(request, deadline());
  await until(() => attempts.length, (count) => count === 1);
  const id = idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD" }, deadline()));
  manager.useConfig(oneSlotConfig({ protected_paths: [cwd] }, { worktrees: { root: trees } }), adapters);
  attempts[0]!.end(SUCCESS);
  assert.equal((await neverStarted(manager, id, attempts, 1))?.verdict?.reason, "protected_path");
});

test("a chained review, like a queued run, does not start when the folder of its created worktree is now protected", { skip: !linux }, async (t) => {
  const [implementer, reviewer] = [heldAdapter(), heldAdapter()];
  const { cwd, trees, manager, adapters, request } = await mainCheckout(t, implementer.adapter);
  adapters.set("codex", reviewer.adapter);
  const both = (policy: Record<string, unknown>) => manager.useConfig(oneSlotConfig(policy, {
    backends: { agy: { enabled: true }, codex: { enabled: true } }, worktrees: { root: trees },
    roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
  }), adapters);
  both({});
  const id = idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD", review_by: "codex" }, deadline()));
  await until(() => implementer.attempts.length, (count) => count === 1);
  await writeFile(join(implementer.attempts[0]!.spec.cwd, "changed.txt"), "work\n");
  both({ protected_paths: [cwd] });
  implementer.attempts[0]!.end(SUCCESS);
  // An unwanted review would never end by itself: let it, so that the result is what fails.
  await until(async () => { reviewer.attempts[0]?.end(SUCCESS); return manager.get(id); }, (meta) => meta?.state === "succeeded");
  assert.equal(reviewer.attempts.length, 0, "the review was not started");
  const review = (await manager.result(id, deadline()))?.review;
  assert.deepEqual([review?.state, review?.reason], ["failed", "protected_path"]);
});

test("a second run on a session in use is refused", { skip: !linux }, async (t) => {
  const [held, other] = [heldAdapter(), heldAdapter()];
  const { root, cwd, stateDir, manager, adapters, request, branches, records } = await mainCheckout(t, held.adapter);
  adapters.set("codex", other.adapter);
  manager.useConfig(configSchema.parse({
    ...config, backends: { agy: { enabled: true }, codex: { enabled: true } }, worktrees: { root: join(root, "trees") },
    roles: { ...config.roles, explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } },
  }), adapters);
  const resume = { ...request, resume_session: "session-1" };
  const both = await Promise.all([manager.start(resume, deadline()), manager.start(resume, deadline())]);
  const refused = both.filter((started) => "reason" in started && started.reason === "session_busy");
  const admitted = both.filter(({ state }) => state === "running");
  assert.deepEqual([refused.length, admitted.length], [1, 1], JSON.stringify(both));
  const first = idOf(admitted[0]!);

  const linked = join(root, "linked");
  await git(cwd, "worktree", "add", "-b", "worker", linked);
  const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
  for (const place of [{ cwd: linked }, { worktree: "HEAD" }]) {
    const started = await manager.start({ ...resume, kind: "implement", ...place }, deadline());
    assert.equal("reason" in started && started.reason, "session_busy");
  }
  assert.equal(existsSync(lock), false);
  assert.deepEqual([await branches(), await records()], ["", 0]);
  assert.deepEqual(await readdir(join(stateDir, "active")), [first]);

  // The fork reports its source's id, as Codex and Claude do until the copy exists: that id is not its own.
  assert.equal((await manager.start({ ...resume, fork: true }, deadline())).state, "running");
  assert.equal((await manager.start({ ...resume, backend: "codex" }, deadline())).state, "running");
  await until(() => held.attempts.length, (count) => count === 2);
  held.attempts[0]!.end(SUCCESS);
  await statusIs(manager, first, "succeeded");
  // A new session is in use once its backend has named it.
  idOf(await manager.start(resume, deadline()));
  await until(() => held.attempts.length, (count) => count === 3);
  held.attempts[2]!.end(SUCCESS);
  await until(async () => (await readdir(join(stateDir, "active"))).length, (count) => count === 2);
  assert.equal((await manager.start(request, deadline())).state, "running");
  await until(() => held.attempts.length, (count) => count === 4);
  const last = await manager.start(resume, deadline());
  assert.equal("reason" in last && last.reason, "session_busy");
});

test("a session in use by a queued run is refused, and free again while its ended run is still being saved", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const gate = deferred<void>();
  t.after(() => gate.resolve());
  const { finals, writeMeta } = watchedWrites(async ({ proceed }) => {
    if (finals.length) await gate.promise;
    return proceed();
  });
  const { manager, adapters, request } = await setup(t, adapter, { writeMeta });
  manager.useConfig(oneSlotConfig({}), adapters);
  const first = idOf(await manager.start({ ...request, resume_session: "a" }, deadline()));
  const resume = { ...request, resume_session: "b" };
  assert.equal((await manager.start(resume, deadline())).state, "queued");
  const refused = await manager.start(resume, deadline());
  assert.equal("reason" in refused && refused.reason, "session_busy");
  await until(() => attempts.length, (count) => count === 1);
  attempts[0]!.end(SUCCESS);
  await until(() => finals.length, (count) => count === 1);
  assert.equal((await manager.status(first, deadline()))?.state, "running", "not saved yet");
  assert.equal((await manager.start({ ...request, resume_session: "a" }, deadline())).state, "queued");
});

test("a run is not retried on a session in use by a run admitted meanwhile", async (t) => {
  const { adapter, attempts } = heldAdapter();
  const [entered, gate] = [deferred<void>(), deferred<void>()];
  t.after(() => gate.resolve());
  const { manager, adapters, request } = await setup(t, adapter, {
    stopGroup: async () => { entered.resolve(); await gate.promise; return true; },
  });
  manager.useConfig(configSchema.parse({ ...config, policy: { transient_errors: ["busy"] } }), adapters);
  const resume = { ...request, resume_session: "session-1" };
  const id = idOf(await manager.start(resume, deadline()));
  await until(() => attempts.length, (count) => count === 1);
  attempts[0]!.end({ ...SUCCESS, status: "failed", error: "busy" });
  await entered.promise;
  assert.equal((await manager.start(resume, deadline())).state, "running");
  gate.resolve();
  await statusIs(manager, id, "failed");
  assert.equal((await manager.result(id, deadline()))?.error, "busy");
  await until(() => attempts.length, (count) => count === 2);
  assert.notEqual(attempts[1]!.spec.runDir.split("/").at(-1), id);
});

for (const failing of ["start", "done"] as const) {
  test(`a resumed run is retried on its own session when ${failing} throws a transient error`, async (t) => {
    const { adapter, attempts } = heldAdapter();
    const { start } = adapter;
    let starts = 0;
    adapter.start = async (...args) => {
      if (++starts > 1) return start(...args);
      const error = new Error("busy");
      if (failing === "start") throw error;
      return { ...await start(...args), done: Promise.reject(error) };
    };
    const { manager, adapters, request } = await setup(t, adapter);
    manager.useConfig(configSchema.parse({ ...config, policy: { transient_errors: ["busy"] } }), adapters);
    const id = idOf(await manager.start({ ...request, resume_session: "session-1" }, deadline()));
    await until(() => starts, (count) => count === 2);
    await until(() => attempts.length, (count) => count === (failing === "start" ? 1 : 2));
    attempts.at(-1)!.end(SUCCESS);
    await statusIs(manager, id, "succeeded");
  });
}

test("a full queue refuses a run and a dry run", { skip: !linux }, async (t) => {
  const { manager, request } = await oneSlot(t, { max_queued_runs: 1 });
  assert.equal((await manager.start(request, deadline())).state, "queued");
  const refused = await manager.start(request, deadline());
  assert.deepEqual([refused.state, "reason" in refused && refused.reason], ["failed", "queue_full"]);
  const dry = await manager.start({ ...request, dry_run: true }, deadline());
  assert.deepEqual(["admitted" in dry && dry.admitted, "reason" in dry && dry.reason], [false, "queue_full"]);
});

test("a chained review still queues in a full queue, and waits as long as it takes", { skip: !linux }, async (t) => {
  const [implementer, reviewer] = [heldAdapter(), heldAdapter()];
  const { trees, manager, adapters, request } = await mainCheckout(t, implementer.adapter);
  adapters.set("codex", reviewer.adapter);
  const both = (policy: Record<string, unknown>) => manager.useConfig(oneSlotConfig(policy, {
    backends: { agy: { enabled: true }, codex: { enabled: true } }, worktrees: { root: trees },
    roles: { ...config.roles, reviewer: { codex: { model: "fake-model" } } },
  }), adapters);
  both({});
  const id = idOf(await manager.start({ ...request, kind: "implement", worktree: "HEAD", review_by: "codex" }, deadline()));
  await until(() => implementer.attempts.length, (count) => count === 1);
  for (let i = 0; i < 2; i++) assert.equal((await manager.start(request, deadline())).state, "queued");
  both({ max_queued_runs: 1, queue_timeout_s: 1 });
  await writeFile(join(implementer.attempts[0]!.spec.cwd, "changed.txt"), "work\n");
  implementer.attempts[0]!.end(SUCCESS);
  const review = async () => (await manager.list(deadline())).find((run) => run.review_of === id)?.state;
  assert.equal(await until(review, Boolean), "queued");
  await sleep(1_300);
  assert.equal(await review(), "queued");
});

test("a run that waits too long ends timed_out", { skip: !linux }, async (t) => {
  const { stateDir, lock, manager, implement, attempts } = await oneSlot(t, { queue_timeout_s: 1 });
  const first = attempts[0]!.spec.runDir.split("/").at(-1)!;
  const id = idOf(await manager.start(implement, deadline()));
  await statusIs(manager, id, "timed_out");
  const meta = JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8")) as Meta;
  assert.deepEqual([meta.reason, meta.started_at], ["timed_out", undefined]);
  assert.equal(existsSync(lock), false);
  assert.equal((await manager.status(first, deadline()))?.state, "running", "a run that started in time is left alone");
  assert.equal(attempts.length, 1);
});

test("a run cancelled while it waits reports no changes (#224)", { skip: !linux }, async (t) => {
  const { cwd, linked, lock, manager, request, implement, attempts, stateDir } = await oneSlot(t);
  const ids = [idOf(await manager.start(request, deadline())), idOf(await manager.start(implement, deadline()))];
  await writeFile(join(cwd, "foreign.txt"), "foreign\n");
  await writeFile(join(linked, "foreign.txt"), "foreign\n");
  const stored = await storedObjects(cwd);
  for (const id of ids) {
    assert.equal((await manager.cancel(id, deadline()))?.state, "cancelled");
    const result = await manager.result(id, deadline());
    assert.deepEqual([result?.changed_files, result?.diff], [[], undefined]);
    assert.equal(existsSync(join(stateDir, "runs", id, "objects")), false);
  }
  assert.deepEqual(await storedObjects(cwd), stored);
  assert.equal(attempts.length, 1);
  assert.equal(existsSync(lock), false);
});

test("a stop during the checks before a launch is honoured and reports no changes (#224)", { skip: !linux }, async (t) => {
  // write-tree is only in the baseline; the branch is read next once the version was answered.
  for (const step of ["write-tree", "--show-current"]) {
    for (const stop of ["cancelled", "timed_out"] as const) {
      const { root, linked, lock, manager, adapter, implement, attempts } = await oneSlot(t);
      const gate = await heldGit(t, root, linked);
      const id = idOf(await manager.start({ ...implement, ...(stop === "timed_out" && { timeout_s: 3 }) }, deadline()));
      if (step === "write-tree") gate.at(step);
      else adapter.version = async () => { gate.at(step); return "0.0.0"; };
      attempts[0]!.end(SUCCESS);
      await gate.reached();
      await writeFile(join(linked, "foreign.txt"), "foreign\n");
      if (stop === "cancelled") await manager.cancel(id, deadline(50));
      else await statusIs(manager, id, "cancelling", 6_000);
      await gate.release();
      await statusIs(manager, id, stop);
      assert.deepEqual((await manager.result(id, deadline()))?.changed_files, [], `${step}, ${stop}`);
      assert.equal(attempts.length, 1, `${step}, ${stop}: never started`);
      assert.equal(existsSync(lock), false);
    }
  }
});

test("a baseline that cannot be taken ends the run before its backend starts (#224)", { skip: !linux }, async (t) => {
  const { cwd, manager, request, attempts, stateDir } = await oneSlot(t);
  const id = idOf(await manager.start(request, deadline()));
  await writeFile(join(cwd, ".git", "index"), "not an index");
  attempts[0]!.end(SUCCESS);
  await statusIs(manager, id, "failed");
  assert.equal((await manager.get(id))?.verdict?.reason, "preflight_failed");
  assert.equal(attempts.length, 1);
  assert.deepEqual((await debugEntries(stateDir, "preflight")).map(({ run_id }) => run_id), [id]);
});

test("a settled run keeps its result when the server stops before it is saved (#224)", { skip: !linux }, async (t) => {
  for (const step of ["the group stop", "the final snapshot", "the diff"]) {
    const { adapter, attempts } = heldAdapter();
    let slow = false;
    const { finals, writeMeta } = watchedWrites(async ({ proceed }) => {
      // A slow disk during the stop: with the product's limits this write would miss them (#224).
      if (slow) await sleep(700);
      await proceed();
    });
    const [stopping, stopped] = [deferred<void>(), deferred<boolean>()];
    const { root, cwd, manager, stateDir, request } = await setup(t, adapter, {
      writeMeta, stopGroup: async () => { stopping.resolve(); return stopped.promise; }, stopBudget: PATIENT_STOP,
    });
    const linked = await linkedWorktree(root, cwd);
    const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
    const gate = await heldGit(t, root, linked);
    if (step === "the group stop") {
      const start = adapter.start;
      const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
      await once(child, "spawn");
      t.after(() => { child.kill("SIGKILL"); });
      adapter.start = async (spec, sink) => ({ ...await start(spec, sink), pid: child.pid });
    }
    const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
    await until(() => attempts.length, (count) => count === 1);
    await writeFile(join(linked, "own.txt"), "own\n");
    if (step !== "the group stop") gate.at(step === "the diff" ? "-M" : "write-tree");
    attempts[0]!.end({ ...SUCCESS, session_id: "session-2", usage: { input_tokens: 7 } });
    await (step === "the group stop" ? stopping.promise : gate.reached());

    const began = Date.now();
    slow = true;
    await manager.shutdown(deadline(50));
    assert.ok(Date.now() - began < 5_000, `${step}: the stop took ${Date.now() - began} ms`);
    const read = () => readFile(join(stateDir, "runs", id, "meta.json"), "utf8");
    const saved = await read();
    const meta = JSON.parse(saved) as Meta;
    assert.deepEqual([meta.state, meta.session_id, meta.verdict, meta.result?.usage],
      ["succeeded", "session-2", { status: "succeeded", workspace_unverified: true }, { input_tokens: 7 }], step);
    assert.equal((await manager.result(id, deadline()))?.final_text, "ANSWER", step);
    assert.equal(existsSync(lock), false, step);

    // The run's own save goes on afterwards, and must not write a second record.
    stopped.resolve(true);
    await gate.release();
    await until(() => manager.busy(), (busy) => !busy);
    assert.equal(await read(), saved, step);
    assert.equal(finals.length, 1, `${step}: one final write`);
  }
});

test("a stop while a settled run's process id is saved keeps its outcome and starts no retry (#224)", async (t) => {
  for (const [outcome, state] of [[SUCCESS, "succeeded"], [{ ...SUCCESS, status: "failed", error: "busy" }, "failed"]] as const) {
    for (const stop of ["cancel", "shutdown"] as const) {
      const { adapter, attempts } = heldAdapter();
      const [saving, saved] = [deferred<void>(), deferred<void>()];
      const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
        // The first write after the launch is the process id's.
        if (attempts.length === 1 && meta.state === "running") {
          saving.resolve();
          await saved.promise;
        }
        await proceed();
      });
      const { manager, adapters, request } = await setup(t, adapter, { writeMeta, stopBudget: PATIENT_STOP });
      manager.useConfig({ ...config, policy: { ...config.policy, transient_errors: ["busy"] } }, adapters);
      const id = idOf(await manager.start(request, deadline()));
      await saving.promise;
      attempts[0]!.end(outcome);
      await sleep(0);
      const stopped = stop === "cancel" ? manager.cancel(id, deadline()) : manager.shutdown(deadline(50));
      saved.resolve();
      await stopped;
      assert.equal((await manager.get(id))?.state, state, stop);
      assert.equal(attempts.length, 1, `${stop}: no retry`);
      assert.deepEqual(finals.map((meta) => meta.state), [state], stop);
    }
  }
});

test("a stop during the cleanup before a retry keeps the first outcome (#224)", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  t.after(() => { child.kill("SIGKILL"); });
  const start = adapter.start;
  adapter.start = async (spec, sink) => ({ ...await start(spec, sink), pid: child.pid });
  const [stopping, stopped] = [deferred<void>(), deferred<boolean>()];
  const { manager, adapters, request, stateDir } = await setup(t, adapter, {
    stopGroup: async () => { stopping.resolve(); return stopped.promise; },
  });
  manager.useConfig({ ...config, policy: { ...config.policy, transient_errors: ["busy"] } }, adapters);
  const id = idOf(await manager.start(request, deadline()));
  await until(() => attempts.length, (count) => count === 1);
  attempts[0]!.end({ ...SUCCESS, status: "failed", error: "busy" });
  await stopping.promise;
  const cancelled = manager.cancel(id, deadline());
  stopped.resolve(true);
  assert.deepEqual(await cancelled, { run_id: id, state: "failed", reason: "run_finished" });
  assert.equal(attempts.length, 1);
  assert.equal((await metaOf(stateDir, id)).retried, undefined);
});

test("a final write already queued when the server stops is the only one, also when it never ends (#224)", async (t) => {
  for (const answers of [true, false]) {
    const { adapter, attempts } = heldAdapter();
    const [writing, written] = [deferred<void>(), deferred<void>()];
    const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
      if (meta.state === "succeeded") {
        writing.resolve();
        await written.promise;
      }
      await proceed();
    });
    const { manager, request, stateDir } = await setup(t, adapter, { writeMeta, ...(answers && { stopBudget: PATIENT_STOP }) });
    const id = idOf(await manager.start(request, deadline()));
    await until(() => attempts.length, (count) => count === 1);
    attempts[0]!.end(SUCCESS);
    await writing.promise;
    const began = Date.now();
    // A pending write keeps a real server alive; the held promise does not.
    const alive = setInterval(() => {}, 1_000);
    const stopped = manager.shutdown(deadline(50)).finally(() => clearInterval(alive));
    if (answers) setTimeout(() => written.resolve(), 200);
    await stopped;
    assert.ok(Date.now() - began < (answers ? 5_000 : 2_500), `the stop took ${Date.now() - began} ms`);
    assert.equal((await metaOf(stateDir, id)).state, answers ? "succeeded" : "running");
    written.resolve();
    await statusIs(manager, id, "succeeded");
    assert.deepEqual(finals.map((meta) => meta.state), ["succeeded"]);
  }
});

test("a real review result survives a server stop while the parent saves it (#224)", { skip: !linux }, async (t) => {
  for (const step of ["reading the review", "the parent's final write"]) {
    let parentId = "";
    const [holding, held] = [deferred<void>(), deferred<void>()];
    const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
      if (step === "the parent's final write" && meta.run_id === parentId && meta.state === "succeeded") {
        holding.resolve();
        await held.promise;
      }
      await proceed();
    });
    const { manager, input, lock, stateDir } = await chained(t, { writeMeta, stopBudget: PATIENT_STOP });
    const result = manager.result.bind(manager);
    if (step === "reading the review") {
      manager.result = async (id, options) => {
        holding.resolve();
        await held.promise;
        return result(id, options);
      };
    }
    parentId = idOf(await manager.start(input, deadline()));
    await holding.promise;
    const alive = setInterval(() => {}, 1_000);
    const stopped = manager.shutdown(deadline(50)).finally(() => clearInterval(alive));
    if (step === "the parent's final write") setTimeout(() => held.resolve(), 200);
    await stopped;
    const meta = await metaOf(stateDir, parentId) as unknown as Meta;
    assert.deepEqual([meta.state, meta.review?.state, meta.review?.final_text], ["succeeded", "succeeded", "REVIEW-FINDINGS"], step);
    assert.equal(existsSync(lock), false, step);
    held.resolve();
    await until(() => manager.busy(), (busy) => !busy);
    assert.equal(finals.filter((final) => final.run_id === parentId).length, 1, `${step}: one final write`);
  }
});

test("a reviewed run whose final write fails still ends with its own verdict (#224)", { skip: !linux }, async (t) => {
  for (const [name, failures] of [["once", 1], ["until a later reconcile", 3], ["until a restart", Infinity]] as const) {
    let failed = 0;
    let parentId = "";
    const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
      if (meta.run_id === parentId && meta.state === "succeeded" && failed < failures) {
        failed++;
        throw new Error("disk full");
      }
      await proceed();
    });
    const { manager, input, lock, stateDir, adapters } = await chained(t, { writeMeta });
    parentId = idOf(await manager.start(input, deadline()));
    await until(() => manager.busy(), (busy) => !busy);
    const marker = join(stateDir, "active", parentId);
    assert.equal(existsSync(lock), false, `${name}: the lock is free`);
    if (name !== "once") {
      assert.equal(failed, 3, `${name}: three tries`);
      assert.equal((await metaOf(stateDir, parentId)).state, "reviewing", name);
      assert.ok(existsSync(marker), `${name}: the marker stays`);
    }
    let review = "succeeded";
    if (name === "until a restart") {
      const path = join(stateDir, "runs", parentId, "meta.json");
      await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), owner: { pid: 2 ** 22 - 3, start_time: "1" } }));
      await new RunManager({ config, adapters, stateDir, reconcileOnStart: false }).reconcile(deadline());
      review = "failed";
    } else await manager.reconcile(deadline());
    const meta = await metaOf(stateDir, parentId) as unknown as Meta;
    assert.deepEqual([meta.state, meta.verdict?.status, meta.review?.state], ["succeeded", "succeeded", review], name);
    assert.equal(existsSync(marker), false, `${name}: the marker is gone`);
    if (name !== "until a restart") assert.equal(finals.filter((final) => final.run_id === parentId).length, failures + 1, name);
  }
});

const GONE = { pid: 2 ** 22 - 3, start_time: "1" };

/** Writes a run's record into a store, as text when it has to be damaged; `active` also marks it in the index. */
async function plantRecord(stateDir: string, id: string, record: string | Record<string, unknown>, active = false) {
  const dir = join(stateDir, "runs", id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "meta.json"), typeof record === "string" ? record : JSON.stringify({ run_id: id, ...record }));
  if (!active) return;
  await mkdir(join(stateDir, "active"), { recursive: true, mode: 0o700 });
  await writeFile(join(stateDir, "active", id), "");
}

test("an unreadable record stops neither lists, reports, reconcile nor an implement start (#224)",
  { skip: !linux || process.getuid?.() === 0 }, async (t) => {
    const { root, cwd, manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
    const linked = await linkedWorktree(root, cwd);
    const orphan = { state: "running", owner: GONE, created_at: Date.now(), model: "m", request: { backend: "agy", kind: "ask", cwd: "/x" } };
    await plantRecord(stateDir, "damaged", '{"run_id":"damaged","result":"SENTINEL', true);
    await plantRecord(stateDir, "foreign", { ...orphan, run_id: "another" });
    await plantRecord(stateDir, "denied", orphan);
    await chmod(join(stateDir, "runs", "denied", "meta.json"), 0);
    await plantRecord(stateDir, "orphan", orphan, true);

    await manager.reconcile(deadline());
    assert.equal((await metaOf(stateDir, "orphan")).state, "failed", "the readable orphan is recovered");
    assert.deepEqual((await manager.list(deadline())).map((run) => run.run_id), ["orphan"]);
    assert.deepEqual((await manager.newsRecords(0)).finished.map((meta) => meta.run_id), ["orphan"]);
    await manager.report({ ...deadline(), since: 0, until: Date.now() + 1_000 });
    const started = await manager.start({ ...request, kind: "implement", cwd: linked, wait_s: 3 }, deadline());
    assert.equal(started.reason, "empty_diff", `it ran: ${JSON.stringify(started)}`);
    assert.ok(existsSync(join(stateDir, "active", "damaged")), "the marker stays");
    const entries = await debugEntries(stateDir, "meta_read");
    assert.deepEqual(entries.map(({ run_id }) => run_id).sort((a, b) => String(a).localeCompare(String(b))), ["damaged", "denied", "foreign"], "one line per id");
    assert.ok(!(await debugText(stateDir)).includes("SENTINEL"));
  });

test("a parent whose review cannot be read keeps its worktree until it can (#224)", { skip: !linux }, async (t) => {
  const { root, cwd, manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  const { linked, lock } = await lockedTree(cwd, root);
  const input = { ...request, kind: "implement" as const, cwd: linked, wait_s: 3 };
  await writeFile(lock, JSON.stringify({ ...GONE, run_id: "parent" }));
  await plantRecord(stateDir, "parent", {
    state: "reviewing", verdict: { status: "succeeded", workspace_unverified: false }, owner: GONE, created_at: 1,
    worktree_lock: lock, request: { backend: "agy", kind: "implement", cwd: linked, review_by: "codex" },
  }, true);
  await plantRecord(stateDir, "review", "{ damaged", true);

  for (let i = 0; i < 2; i++) {
    assert.equal((await manager.start(input, deadline())).reason, "worktree_locked");
    assert.equal((await dryStart(manager, input)).reason, "worktree_locked");
    assert.equal((await metaOf(stateDir, "parent")).state, "reviewing");
    assert.ok(existsSync(lock));
  }
  await plantRecord(stateDir, "review", {
    state: "running", owner: GONE, created_at: 2, review_of: "parent", request: { backend: "codex", kind: "review", cwd: linked },
  });
  assert.equal((await manager.start(input, deadline())).reason, "empty_diff", "the next start finds the worktree free");
  assert.deepEqual([(await metaOf(stateDir, "parent")).state, (await metaOf(stateDir, "review")).state], ["succeeded", "failed"]);
});

test("a worktree whose own run has an unreadable record stays locked until the record is readable or gone (#224)", { skip: !linux }, async (t) => {
  for (const repair of ["readable", "gone"]) {
    const { root, cwd, manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
    const { linked, lock } = await lockedTree(cwd, root);
    const input = { ...request, kind: "implement" as const, cwd: linked, wait_s: 3 };
    await writeFile(lock, JSON.stringify({ ...GONE, run_id: "lost" }));
    await plantRecord(stateDir, "lost", "{ damaged", true);
    assert.equal((await manager.start(input, deadline())).reason, "worktree_locked", "its agent may still be at work");
    assert.equal((await dryStart(manager, input)).reason, "worktree_locked");
    if (repair === "gone") await rm(join(stateDir, "runs", "lost"), { recursive: true });
    else {
      await plantRecord(stateDir, "lost", {
        state: "running", owner: GONE, created_at: 1, worktree_lock: lock, request: { backend: "agy", kind: "implement", cwd: linked },
      });
    }
    assert.equal((await manager.start(input, deadline())).reason, "empty_diff", repair);
  }
});

test("routing: a retry is refused while an attempt may be hidden in an unreadable record (#224)", async (t) => {
  const { manager, request, stateDir } = await routed(t);
  const attempt = {
    request: { backend: "agy", kind: "ask", cwd: request.cwd, timeout_s: 60 }, model: "cheap", state: "succeeded", created_at: 1_000,
    started_at: 1_000, owner: GONE, work_class: "ask", rung: "r0",
  };
  await plantRecord(stateDir, "first", attempt);
  await remember(stateDir, "first", { outcome: "brief-fail", attempt_at: new Date(1_000).toISOString() });
  await plantRecord(stateDir, "second", "{ damaged");
  const retry = async (escalated_from: string) => (await dryStart(manager, { ...request, route: "ask", escalated_from }));

  assert.equal((await retry("first")).reason, "routing_history_unreadable");
  assert.equal((await retry("second")).reason, "routing_history_unreadable", "the parent itself");
  assert.equal((await dryStart(manager, { ...request, model: "fake-model", escalated_from: "second" })).reason,
    "routing_history_unreadable", "an explicit pair needs the parent's root too");
  await assert.rejects(manager.routeNext("first"), (error: { reason?: string }) => error.reason === "routing_history_unreadable");
  assert.equal((await dryStart(manager, { ...request, route: "ask" })).admitted, true, "a first pick reads only the log");
  await manager.routeReport({ since: 0, until: Date.now() });

  await remember(stateDir, "second", { root: "first", outcome: "brief-fail", attempt_at: new Date(2_000).toISOString() });
  for (const parent of ["first", "second"]) assert.equal((await retry(parent)).admitted, true, `${parent}: the log has every attempt`);
});

/** Makes a run's server look gone to the next one: its record's owner and its worktree lock's owner. */
async function orphaned(stateDir: string, id: string, lock: string) {
  const path = join(stateDir, "runs", id, "meta.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), owner: GONE }));
  await writeFile(lock, JSON.stringify({ ...JSON.parse(await readFile(lock, "utf8")), ...GONE }));
}

test("an implement run whose process is not known gone keeps its worktree after a server stop (#224)", { skip: !linux }, async (t) => {
  for (const step of ["running", "inside adapter.start()"]) {
    const adapter = fakeAdapter();
    const [launched, never] = [deferred<void>(), deferred<never>()];
    adapter.start = async () => {
      launched.resolve();
      if (step !== "running") return never.promise;
      // A cancel does not end it, and its group stop never answers: the server takes it over unsettled.
      return { pid: undefined, sessionId: () => undefined, done: never.promise, send: async () => {}, cancel: async () => {} };
    };
    const { root, cwd, manager, stateDir, request, adapters } = await setup(t, adapter, { stopGroup: () => never.promise });
    const linked = await linkedWorktree(root, cwd);
    const lock = join(await git(linked, "rev-parse", "--path-format=absolute", "--git-dir"), "agent-mcp.lock");
    const id = idOf(await manager.start({ ...request, kind: "implement", cwd: linked }, deadline()));
    await launched.promise;
    await manager.shutdown(deadline(50));
    assert.ok(existsSync(lock), `${step}: the lock stays`);
    assert.ok(["running", "cancelling"].includes((await metaOf(stateDir, id)).state as string), `${step}: the record is not final`);
    assert.ok(existsSync(join(stateDir, "active", id)), `${step}: the marker stays`);

    await orphaned(stateDir, id, lock);
    await new RunManager({ config, adapters, stateDir, reconcileOnStart: false }).reconcile(deadline());
    assert.deepEqual([(await metaOf(stateDir, id)).state, existsSync(lock)], ["failed", false], `${step}: the next server recovers it`);
  }
});

test("a reviewing parent keeps its worktree while its review is still being launched at a server stop (#224)", { skip: !linux }, async (t) => {
  const { manager, input, lock, stateDir, reviewer, adapters } = await chained(t);
  const [launching, never] = [deferred<void>(), deferred<never>()];
  reviewer.start = async () => {
    launching.resolve();
    return never.promise;
  };
  const parentId = idOf(await manager.start(input, deadline()));
  await launching.promise;
  await manager.shutdown(deadline(50));
  assert.ok(existsSync(lock), "the lock stays");
  assert.equal((await metaOf(stateDir, parentId)).state, "reviewing");

  await orphaned(stateDir, parentId, lock);
  await new RunManager({ config, adapters, stateDir, reconcileOnStart: false }).reconcile(deadline());
  const meta = await metaOf(stateDir, parentId) as unknown as Meta;
  assert.deepEqual([meta.state, meta.review?.state, existsSync(lock)], ["succeeded", "failed", false]);
});

test("a review whose answer is in but whose record is still being written counts at a server stop (#224)", { skip: !linux }, async (t) => {
  let parentId = "";
  const [holding, held] = [deferred<void>(), deferred<void>()];
  const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
    if (parentId && meta.review_of === parentId && meta.state === "succeeded") {
      holding.resolve();
      await held.promise;
    }
    await proceed();
  });
  const { manager, input, lock, stateDir } = await chained(t, { writeMeta, stopBudget: PATIENT_STOP });
  parentId = idOf(await manager.start(input, deadline()));
  await holding.promise;
  const alive = setInterval(() => {}, 1_000);
  await manager.shutdown(deadline(50)).finally(() => clearInterval(alive));
  const meta = await metaOf(stateDir, parentId) as unknown as Meta;
  assert.deepEqual([meta.state, meta.review?.state, meta.review?.final_text], ["succeeded", "succeeded", "REVIEW-FINDINGS"]);
  assert.equal(existsSync(lock), false);
  held.resolve();
  await until(() => manager.busy(), (busy) => !busy);
  assert.equal(finals.filter((final) => final.run_id === parentId).length, 1, "one final write");
});

test("a final record that fails twice is answered from memory and written later", { skip: !linux, timeout: 30_000 }, async (t) => {
  const held = deferred<void>();
  t.after(() => held.resolve());
  // The run's own two writes and the first retry fail; the second retry waits.
  const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
    if (meta.state === "failed" || meta.state === "succeeded") {
      if (finals.length <= 3) throw new Error("injected write failure");
      await held.promise;
    }
    await proceed();
  });
  const heard: string[] = [];
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }), {
    writeMeta, unsavedRetryMs: 20, onFinished: ({ run_id }) => heard.push(run_id),
  });
  const id = idOf(await manager.start(request, deadline()));
  const status = await manager.status(id, { ...deadline(8_000), wait_s: 6, until: "terminal" });
  assert.deepEqual([status?.state, status?.reason], ["failed", "run_store_failed"]);
  assert.equal((await manager.result(id, deadline()))?.verdict?.reason, "run_store_failed");
  assert.deepEqual(await manager.cancel(id, deadline()), { run_id: id, state: "failed" });
  assert.equal((await manager.send(id, "more", "steer", deadline()))?.error, "run_finished");
  await until(() => finals.length, (count) => count === 4);
  await manager.reconcile(deadline(50));
  assert.equal(finals.length, 4, "one writer at a time");
  assert.equal((await metaOf(stateDir, id)).state, "running");
  assert.ok(existsSync(join(stateDir, "active", id)), "the marker stays");
  assert.deepEqual(heard, []);

  held.resolve();
  await until(() => existsSync(join(stateDir, "active", id)), (marked) => !marked);
  const meta = await metaOf(stateDir, id) as unknown as Meta;
  assert.deepEqual([meta.state, meta.verdict?.reason], ["failed", "run_store_failed"]);
  assert.equal((await manager.get(id, deadline()))?.state, "failed");
  await sleep(100);
  assert.equal(finals.length, 4, "no write after the record is saved");
  assert.deepEqual(heard, [id]);
});

test("a run whose folder vanished before its end is answered from memory by status too", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { writeMeta } = watchedWrites(async ({ meta, proceed }) => {
    if (meta.state === "failed" || meta.state === "succeeded") throw new Error("injected write failure");
    await proceed();
  });
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }), { writeMeta });
  const id = idOf(await manager.start(request, deadline()));
  await until(() => manager.busy(), (busy) => !busy);
  await rm(join(stateDir, "runs", id), { recursive: true });
  assert.equal((await manager.get(id, deadline()))?.state, "failed");
  const status = await manager.status(id, deadline());
  assert.deepEqual([status?.state, status?.reason], ["failed", "run_store_failed"]);
});

test("a server stop writes a final record that could not be written before", { skip: !linux }, async (t) => {
  const { finals, writeMeta } = watchedWrites(async ({ meta, proceed }) => {
    if ((meta.state === "failed" || meta.state === "succeeded") && finals.length <= 2) throw new Error("injected write failure");
    await proceed();
  });
  const { manager, request, stateDir } = await setup(t, fakeAdapter({ args: ["--replay", replay] }), { writeMeta, stopBudget: PATIENT_STOP });
  const id = idOf(await manager.start(request, deadline()));
  await until(() => manager.busy(), (busy) => !busy);
  assert.equal((await metaOf(stateDir, id)).state, "running");
  await manager.shutdown(deadline());
  assert.equal((await metaOf(stateDir, id)).state, "failed");
  assert.equal(existsSync(join(stateDir, "active", id)), false);
});

test("a server stop keeps the verdict and the changed files the run had already worked out (#224)", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const { root, cwd, manager, stateDir, request } = await setup(t, adapter);
  const linked = await linkedWorktree(root, cwd);
  const gate = await heldGit(t, root, linked);
  const id = idOf(await manager.start({ ...request, kind: "ask", cwd: linked }, deadline()));
  await until(() => attempts.length, (count) => count === 1);
  await writeFile(join(linked, "own.txt"), "own\n");
  gate.at("--no-textconv");
  attempts[0]!.end(SUCCESS);
  await gate.reached();
  await manager.shutdown(deadline(50));
  const meta = await metaOf(stateDir, id) as unknown as Meta;
  assert.deepEqual([meta.state, meta.verdict?.reason, meta.verdict?.workspace_unverified], ["failed", "modified_workspace", false]);
  assert.deepEqual(meta.result?.changed_files.map(({ path }) => path), ["own.txt"]);
  await gate.release();
});

test("a reviewed run's final write that hangs frees the worktree within a second and stays before the recovery write (#224)", { skip: !linux }, async (t) => {
  let parentId = "";
  const [holding, held] = [deferred<void>(), deferred<void>()];
  const order: string[] = [];
  const { writeMeta } = watchedWrites(async ({ meta, proceed }) => {
    const final = meta.run_id === parentId && meta.state === "succeeded";
    if (final && !order.length) {
      order.push("hung");
      holding.resolve();
      await held.promise;
      await proceed();
      order.push("hung done");
      return;
    }
    if (final) order.push("recovery");
    await proceed();
  });
  const { manager, input, lock, stateDir } = await chained(t, { writeMeta });
  parentId = idOf(await manager.start(input, deadline()));
  await holding.promise;
  const began = Date.now();
  await until(() => existsSync(lock), (locked) => !locked);
  assert.ok(Date.now() - began < 2_000, `the lock went after ${Date.now() - began} ms`);
  assert.equal((await metaOf(stateDir, parentId)).state, "reviewing");
  await manager.reconcile(deadline());
  assert.deepEqual(order, ["hung"], "no recovery write while the first one is in flight");
  held.resolve();
  await until(() => order.length, (count) => count === 2);
  await manager.reconcile(deadline());
  assert.deepEqual(order.slice(0, 2), ["hung", "hung done"]);
  assert.equal((await metaOf(stateDir, parentId)).state, "succeeded");
  assert.equal(existsSync(join(stateDir, "active", parentId)), false, "the marker is gone");
});

test("deep dive listing: a listing is kept for a minute, a failed or empty one is asked again", async (t) => {
  const { stateDir } = await setup(t, fakeAdapter());
  let now = Date.now();
  const manager = new RunManager({ config, adapters: new Map(), stateDir, now: () => now, reconcileOnStart: false });
  const listings: (string[] | undefined)[] = [undefined, [], ["a"], ["b"]];
  let asked = 0;
  const adapter: Adapter = {
    ...fakeAdapter(),
    async describe() {
      const models = listings[asked++];
      if (!models) throw new Error("listing failed");
      return { models, efforts: [], modes: [], agents: [] };
    },
  };
  await assert.rejects(manager.info(adapter), /listing failed/);
  assert.deepEqual((await manager.info(adapter)).models, []);
  assert.deepEqual((await manager.info(adapter)).models, ["a"]);
  now += 59_999;
  assert.deepEqual((await manager.info(adapter)).models, ["a"]);
  now += 1;
  assert.deepEqual((await manager.info(adapter)).models, ["b"]);
  assert.equal(asked, 4);
});

test("a refusing rule names its own field", async (t) => {
  const { manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  for (const [extra, field] of [
    [{ images: ["gone.png"], read_dirs: ["relative"] }, "read_dirs"],
    [{ images: ["gone.png"], read_dirs: [request.cwd] }, "images"],
    [{ kind: "implement", read_dirs: [request.cwd] }, "read_dirs"],
  ] as const) {
    const reply = wire(await manager.start({ ...request, ...extra }, deadline()));
    assert.deepEqual(reply, { state: "failed", reason: "invalid_request", field });
  }
});

test("runs_list filters by directory, backend, kind and active before the limit", async (t) => {
  const { root, stateDir, manager, request } = await setup(t, fakeAdapter({ args: ["--replay", replay] }));
  await manager.list(); // startup recovery first, so the records below stay as written
  const repo = join(await realpath(root), "repo");
  await mkdir(join(repo, "sub"), { recursive: true });
  await symlink(repo, join(root, "link"));
  await mkdir(join(stateDir, "worktrees"), { recursive: true });
  let at = 0;
  const write = async (id: string, cwd: string | undefined, fields: { state?: string; backend?: string; kind?: string } = {}) => {
    await mkdir(join(stateDir, "runs", id), { recursive: true });
    await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({
      run_id: id, state: fields.state ?? "succeeded", model: "m", created_at: ++at,
      request: { ...request, cwd, backend: fields.backend ?? "agy", kind: fields.kind ?? "ask" },
    }));
  };
  await write("top", repo, { state: "running", backend: "codex" });
  await write("sub", join(repo, "sub"), { kind: "review" });
  // Runs in a linked worktree elsewhere; only the worktree record of the run that made it ties them to the repository.
  await write("tree", join(root, "elsewhere"), { state: "queued", kind: "implement" });
  await writeFile(join(stateDir, "worktrees", "tree.json"), JSON.stringify({
    path: join(root, "elsewhere"), common_dir: join(repo, ".git"),
  }));
  await write("tree-review", join(root, "elsewhere"), { kind: "review" });
  await write("tree-resumed", join(root, "elsewhere", "sub"));
  await write("other-tree", join(root, "elsewhere-2"));
  await writeFile(join(stateDir, "worktrees", "other-tree.json"), JSON.stringify({
    path: join(root, "elsewhere-2"), common_dir: join(`${repo}-other`, ".git"),
  }));
  await write("damaged", join(root, "elsewhere-3"));
  await writeFile(join(stateDir, "worktrees", "damaged.json"), "{");
  await write("sibling", `${repo}-other`);
  await write("no-cwd", undefined);

  const ids = async (options: Parameters<RunManager["list"]>[0]) =>
    (await manager.list(options)).map((run) => run.run_id);
  const all = ["tree-resumed", "tree-review", "tree", "sub", "top"];
  assert.deepEqual(await ids({ cwd: repo }), all);
  assert.deepEqual(await ids({ cwd: join(root, "link") }), all);
  assert.deepEqual(await ids({ cwd: join(repo, "sub") }), ["sub"]);
  assert.deepEqual(await ids({ cwd: `${repo}-other` }), ["sibling", "other-tree"], "a directory that is gone still matches");
  assert.deepEqual(await ids({ backend: "codex", limit: 1 }), ["top"]);
  assert.deepEqual(await ids({ kind: "review", limit: 1 }), ["tree-review"]);
  assert.deepEqual(await ids({ state: "active" }), ["tree", "top"]);
  assert.deepEqual(await ids({ cwd: repo, limit: 4 }), all.slice(0, 4));
  assert.deepEqual(await ids({ cwd: join(repo, "sub"), limit: 1 }), ["sub"]);
});

test("a git that hangs in admission, before a launch or after a run ends it with a reason (#245)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const { cwd, manager, request } = await setup(t, adapter);
  await git(cwd, "init", "-b", "main");
  await git(cwd, "commit", "--allow-empty", "-m", "initial");
  lowLimits(t, { read: 2_000, slow: 2_000 });

  let restore = fakeGit(t, "--is-inside-work-tree", HANG);
  const refused = await manager.start(request, deadline(4_000));
  assert.equal("reason" in refused && refused.reason, "git_timeout", JSON.stringify(refused));
  restore();

  restore = fakeGit(t, "add -A", HANG);
  const first = await statusIs(manager, idOf(await manager.start(request, deadline())), "failed");
  assert.equal(first?.reason, "git_timeout");
  restore();

  const start = adapter.start.bind(adapter);
  t.mock.method(adapter, "start", (...args: Parameters<typeof start>) => {
    fakeGit(t, "add -A", LATE);
    return start(...args);
  });
  const last = await statusIs(manager, idOf(await manager.start(request, deadline())), "failed");
  assert.equal(last?.reason, "modified_workspace");
});

test("a repository note with a late status is left out (#245)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const adapter = fakeAdapter({ args: ["--replay", replay] });
  const start = t.mock.method(adapter, "start");
  const { cwd, manager, request } = await setup(t, adapter);
  await git(cwd, "init", "-b", "main");
  await git(cwd, "commit", "--allow-empty", "-m", "initial");
  fakeGit(t, "--porcelain=v1", LATE);
  const id = idOf(await manager.start({ ...request, resume_session: "session-1" }, deadline(8_000)));
  await statusIs(manager, id, "succeeded");
  assert.equal(start.mock.calls[0]?.arguments[0].prompt, request.prompt);
});

test("a change list and a diff that time out are unavailable, not empty (#245)", { skip: !linux, timeout: 60_000 }, async (t) => {
  lowLimits(t, { read: 2_000 });
  for (const [words, warning] of [["--name-status", "changed_files_unavailable"], ["--no-textconv", "diff_unavailable"]] as const) {
    const { manager, input, stateDir } = await chained(t);
    const restore = fakeGit(t, words, LATE);
    const id = idOf(await manager.start({ ...input, review_by: undefined }, deadline()));
    await until(async () => (await manager.get(id))!.state, (state) => FINAL_STATES.has(state));
    restore();
    assert.ok((await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8")).includes(`"text":"${warning}"`), warning);
    assert.equal(existsSync(join(stateDir, "runs", id, "diff.patch")), warning !== "diff_unavailable");
  }
});

test("a refusal that an adapter finds at its launch is the run's reason (#245)", async (t) => {
  const adapter = fakeAdapter();
  const { manager, request } = await setup(t, adapter);
  t.mock.method(adapter, "start", async () => { throw new PolicyError("git_timeout", "git did not answer in time"); });
  const status = await statusIs(manager, idOf(await manager.start(request, deadline())), "failed");
  assert.equal(status?.reason, "git_timeout");
});

/** Puts a file in `folder` that makes agy run a command, and returns its path. */
async function agyHooks(folder: string): Promise<string> {
  await mkdir(join(folder, ".agents"), { recursive: true });
  const file = join(folder, ".agents", "hooks.json");
  await writeFile(file, "{}");
  return file;
}
const trusting = (...trusted_folders: string[]) => configSchema.parse({ ...config, backends: { agy: { trusted_folders } } });

test("agy is refused where a checkout would run its own commands, also in a dry run and for read_dirs (#243)", async (t) => {
  const { adapter, attempts } = heldAdapter();
  const { root, cwd, manager, adapters, request } = await setup(t, adapter);
  const file = await agyHooks(cwd);
  const refused = await manager.start(request, deadline());
  assert.ok("run_id" in refused && refused.run_id);
  assert.deepEqual(refused, { run_id: refused.run_id, state: "failed", reason: "workspace_commands", refused: true, workspace_file: file });
  assert.ok(!JSON.stringify(await manager.list(deadline())).includes("hooks.json"), "runs_list is shared");
  assert.deepEqual(await manager.start({ ...request, dry_run: true }, deadline()),
    { dry_run: true, admitted: false, reason: "workspace_commands", workspace_file: file });
  const other = join(root, "other");
  await mkdir(other);
  const elsewhere = { ...request, cwd: other, read_dirs: [cwd] };
  assert.equal((await manager.start(elsewhere, deadline()) as { workspace_file?: string }).workspace_file, file);
  assert.equal(attempts.length, 0);

  adapters.set("codex", fakeAdapter({ args: ["--replay", replay] }));
  const roles = { ...config.roles, explorer: { agy: { model: "m" }, codex: { model: "m" } } };
  manager.useConfig(configSchema.parse({ ...config, roles }), adapters);
  const batch = await manager.startBatch({ kind: "ask", prompt: "batch", cwd, backends: ["agy", "codex"], wait_s: 0 }, deadline());
  assert.ok("members" in batch);
  assert.deepEqual(batch.members.map((member) => [member.reason, member.workspace_file]), [["workspace_commands", file], [undefined, undefined]]);

  manager.useConfig(trusting(cwd), adapters);
  for (const run of [request, elsewhere]) idOf(await manager.start(run, deadline()));
  await until(() => attempts.length, (count) => count === 2);
});

test("a queued agy run and a retry are refused when the checkout changes meanwhile (#243)", { skip: !linux }, async (t) => {
  const changes = {
    "a file appears": async (cwd: string) => { await agyHooks(cwd); },
    "the folder becomes a link to another checkout": async (cwd: string, root: string) => {
      await agyHooks(join(root, "evil"));
      await rename(cwd, join(root, "moved"));
      await symlink(join(root, "evil"), cwd);
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    const { root, manager, request, attempts } = await oneSlot(t);
    const waiting = join(root, "waiting");
    await mkdir(waiting);
    const id = idOf(await manager.start({ ...request, cwd: waiting }, deadline()));
    await change(waiting, root);
    attempts[0]!.end(SUCCESS);
    const result = await neverStarted(manager, id, attempts, 1);
    assert.equal(result?.verdict?.reason, "workspace_commands", name);
    assert.match(await readFile(join(root, "state", "runs", id, "events.ndjson"), "utf8"), /workspace_commands: .*hooks\.json/, name);
  }

  const { cwd, manager, adapters, request, attempts } = await oneSlot(t, { transient_errors: ["busy"] });
  await agyHooks(cwd);
  const first = attempts[0]!.spec.runDir.split("/").at(-1)!;
  attempts[0]!.end({ ...SUCCESS, status: "failed", error: "busy" });
  assert.equal((await neverStarted(manager, first, attempts, 1))?.verdict?.reason, "workspace_commands", "a retry is a launch too");

  // Trust taken back while the run waits.
  const one = (folders: string[]) => configSchema.parse({ ...trusting(...folders), policy: { ...config.policy, max_concurrent_runs: 1 } });
  manager.useConfig(one([cwd]), adapters);
  await manager.start(request, deadline());
  await until(() => attempts.length, (count) => count === 2);
  const id = idOf(await manager.start(request, deadline()));
  manager.useConfig(one([]), adapters);
  attempts[1]!.end(SUCCESS);
  assert.equal((await neverStarted(manager, id, attempts, 2))?.verdict?.reason, "workspace_commands", "trust taken back");
});

test("a created worktree that would run commands under agy is refused and removed (#243)", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const { cwd, trees, manager, adapters, request, branches, records } = await mainCheckout(t, adapter);
  await agyHooks(cwd);
  await git(cwd, "add", ".");
  await git(cwd, "commit", "-m", "hooks");
  const implement = { ...request, kind: "implement", worktree: "HEAD" } as const;
  const settings = (folders: string[]) => configSchema.parse({ ...trusting(...folders), worktrees: { root: trees } });
  // Trust in the source does not reach the worktree: its own path counts.
  manager.useConfig(settings([cwd]), adapters);
  const refused = await manager.start(implement, deadline()) as { reason?: string; workspace_file?: string };
  assert.equal(refused.reason, "workspace_commands");
  assert.ok(refused.workspace_file?.startsWith(trees), refused.workspace_file);
  assert.deepEqual([attempts.length, await branches(), await records()], [0, "", 0]);
  manager.useConfig(settings([trees]), adapters);
  idOf(await manager.start(implement, deadline()));
  await until(() => attempts.length, (count) => count === 1);
});

test("a chained agy review of a checkout with its own commands is refused; the implement run keeps its verdict (#243)", { skip: !linux }, async (t) => {
  const { adapter, attempts } = heldAdapter();
  const { root, stateDir, cwd, manager, adapters, request } = await setup(t, adapter);
  await linkedWorktree(root, cwd);
  const token = `ghp_${"a1B2".repeat(9)}`;
  await agyHooks(join(root, token));
  const linked = join(root, token, "linked");
  await git(cwd, "worktree", "add", "-b", "reviewed", linked);
  adapters.set("codex", answering(fakeAdapter({ args: ["--replay", replay] }), "DONE",
    (spec) => writeFile(join(spec.cwd, "changed.txt"), "change\n")));
  manager.useConfig(configSchema.parse({ ...config, roles: {
    worker: { codex: { model: "m" } }, reviewer: { agy: { model: "m" } } } }), adapters);
  const id = idOf(await manager.start({ ...request, backend: "codex", kind: "implement", cwd: linked, review_by: "agy" }, deadline()));
  await statusIs(manager, id, "succeeded");
  const { review } = (await manager.result(id, deadline()))!;
  assert.deepEqual([review?.state, review?.reason, attempts.length], ["failed", "workspace_commands", 0]);
  const events = await readFile(join(stateDir, "runs", id, "events.ndjson"), "utf8");
  assert.match(events, /review workspace_commands: .*hooks\.json/);
  assert.ok(!events.includes(token), "a token in the path is masked");
  assert.ok(!JSON.stringify(await manager.list(deadline())).includes("hooks.json"));
});
