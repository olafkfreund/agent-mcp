import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { guardHash } from "../src/probes.ts";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { appendFile, chmod, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { BackendOutcome, RunSpec } from "../src/backends/types.ts";
import { configFiles, configSchema, loadConfig } from "../src/config.ts";
import { gitEnv } from "../src/git-env.ts";
import {
  acquireLock, capFor, checkDepth, checkGuards, checkWorkspace, childEnv, childMcp, resolveCwd, resolveModel, resolveSkills, scratchObjects, snapshot,
  verdict,
  execGit, git as policyGit, insideWorktree, PolicyError,
  openedIs, readUpTo, resolveReadDirs, AGY_FOLDERS, checkWorkspaceCommands,
} from "../src/policy.ts";
import { lockHeld, ownerState, processIdentity, removeStaleLock, selfOwner, withReapLock } from "../src/owner.ts";
import { captureDiff } from "../src/diff.ts";
import { fakeAdapter } from "./fake-adapter.ts";
import { fakeGit, HANG, LATE, lowLimits } from "./fake-git.ts";

const exec = promisify(execFile);
const defaults = configSchema.parse({});
test("system filesystem read directories are refused", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "read-dirs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink("/proc/self", join(dir, "link"));
  for (const path of ["/proc", "/proc/self", "/sys", join(dir, "link")]) {
    await assert.rejects(resolveReadDirs([path], dir, defaults), { reason: "invalid_request" });
  }
  await assert.rejects(resolveReadDirs([dir], dir, defaults, async () => ({ type: 0x62656572 })), { reason: "invalid_request" });
});

const success: BackendOutcome = {
  status: "succeeded", exit_code: 0, signal: null, final_text: "Done", denied_actions: [],
};

async function scratch(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const { stdout } = await exec("git", [
    "-C", cwd, "-c", "user.name=Policy Test", "-c", "user.email=policy@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { env });
  return stdout.trimEnd();
}

async function repo(t: TestContext, folder = "") {
  const root = join(await scratch(t), folder);
  await mkdir(root, { recursive: true });
  const primary = join(root, "primary");
  const cwd = join(root, "linked");
  await git(root, "init", "--initial-branch=base", primary);
  await writeFile(join(primary, "tracked"), "original\n");
  await writeFile(join(primary, ".gitignore"), "ignored\n");
  await git(primary, "add", "-A");
  await git(primary, "commit", "-m", "baseline");
  await git(primary, "worktree", "add", "-b", "worker", cwd);
  return { root, primary, cwd, tracked: join(cwd, "tracked") };
}

function capture(cwd: string) {
  const replay = fileURLToPath(new URL("fixtures/agy/ask.ndjson", import.meta.url));
  const adapter = fakeAdapter({ args: ["--capture", cwd, "--replay", replay] });
  const spec: RunSpec = {
    cwd, runDir: cwd, kind: "implement", prompt: "test", model: "fake-model",
    timeout_s: 10, env: {}, child_mcp: [], depth: 1,
  };
  return { adapter, spec, spawnCount: () => readFile(join(cwd, "spawns"), "utf8") };
}

test("preflight refuses unsafe workspaces and recursion before starting a backend", async (t) => {
  const { root, primary, cwd, tracked } = await repo(t);
  const { adapter, spec, spawnCount } = capture(root);
  const guard = join(root, "guard");
  const config = configSchema.parse({ policy: {
    required_guards: { codex: [{ path: guard, kind: "executable" }] },
    guard_probe: { codex: [guard] },
  } });
  const start = async (path: string, env = {}, settings = defaults) => {
    const depth = checkDepth(env, settings);
    const workspace = await checkWorkspace("implement", path, settings);
    try {
      await checkGuards("codex", "implement", settings, { version: "1" });
      const handle = await adapter.start({ ...spec, cwd: path, depth: depth + 1 }, () => {});
      await handle.done;
    } finally {
      if (!workspace.workspace_unverified) await workspace.release?.();
    }
  };

  await assert.rejects(start(primary), { reason: "linked_worktree_required" });
  const main = join(root, "main");
  await git(primary, "worktree", "add", "-b", "main", main);
  await assert.rejects(start(main), { reason: "protected_branch" });
  const detached = join(root, "detached");
  await git(primary, "worktree", "add", "--detach", detached);
  await assert.rejects(start(detached), { reason: "detached_head" });
  const alias = join(root, "alias");
  const protectedAlias = join(root, "protected-alias");
  const nested = join(cwd, "nested");
  await mkdir(nested);
  await symlink(nested, alias);
  await symlink(cwd, protectedAlias);
  const protectedConfig = configSchema.parse({ policy: { protected_paths: [protectedAlias] } });
  await assert.rejects(start(alias, {}, protectedConfig), { reason: "protected_path" });
  await assert.rejects(start(cwd, {}, protectedConfig), { reason: "protected_path" });
  assert.equal(await resolveCwd(primary, protectedConfig), primary);
  await assert.rejects(resolveCwd(".", defaults), { reason: "invalid_cwd" });
  await assert.rejects(resolveCwd(join(root, "absent"), defaults), { reason: "invalid_cwd" });
  await assert.rejects(resolveCwd("absent", defaults), { reason: "invalid_cwd" });
  await assert.rejects(start(cwd, { AGENT_MCP_DEPTH: "2" }), { reason: "max_depth" });
  assert.throws(() => checkDepth({ AGENT_MCP_DEPTH: "-1" }, defaults), { reason: "invalid_depth" });
  assert.equal(checkDepth({}, defaults), 0);

  await assert.rejects(start(cwd, {}, config), { reason: "guard_missing" });
  await writeFile(guard, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
  await assert.rejects(start(cwd, {}, config), { reason: "guard_missing" });
  await chmod(guard, 0o700);
  await assert.rejects(start(cwd, {}, config), { reason: "guard_unprobed" });
  await assert.rejects(checkGuards("codex", "implement", config, {
    version: "2", guard: { version: "1", passed: true },
  }), { reason: "guard_unprobed" });
  for (const command_hash of [undefined, guardHash([guard, "other"])]) {
    await assert.rejects(checkGuards("codex", "implement", config, { version: "1", guard: { version: "1", passed: true, command_hash } }),
      { reason: "guard_unprobed" });
  }
  await checkGuards("codex", "implement", config, { version: "1", guard: { version: "1", passed: true, command_hash: guardHash([guard]) } });
  const noProbe = configSchema.parse({ policy: { required_guards: config.policy.required_guards } });
  await checkGuards("codex", "implement", noProbe, {});
  await checkGuards("codex", "review", config, {});

  await writeFile(tracked, "staged\n");
  await git(cwd, "add", "tracked");
  await assert.rejects(start(cwd), { reason: "staged_changes" });
  await assert.rejects(spawnCount(), { code: "ENOENT" });
});

test("an empty reap marker stays held at any age", { skip: process.platform !== "linux" }, async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  // Our own pid with a start time it never had: an owner that is gone.
  await writeFile(lock, JSON.stringify({ pid: process.pid, start_time: "1", run_id: "r" }));
  mkdirSync(`${lock}.reap`);
  assert.equal(removeStaleLock(lock, "r"), false);
  const old = (Date.now() - 120_000) / 1000;
  utimesSync(`${lock}.reap`, old, old);
  assert.equal(removeStaleLock(lock, "r"), false);
  await assert.rejects(acquireLock(root), { reason: "worktree_locked", message: /remove it by hand/ });
  assert.ok(lstatSync(`${lock}.reap`).isDirectory());
});

test("recovery rechecks the same worktree lock contents under the reap marker", { skip: process.platform !== "linux" }, async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  const stale = JSON.stringify({ pid: process.pid, start_time: "0", run_id: "stale" });
  await writeFile(lock, stale);
  const mkdirOriginal = fs.mkdirSync;
  const mock = t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof fs.mkdirSync>) => {
    const result = mkdirOriginal(...args);
    if (args[0] === `${lock}.reap`) writeFileSync(lock, `${stale}\n`);
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(removeStaleLock(lock, "stale"), false);
    assert.equal(readFileSync(lock, "utf8"), `${stale}\n`);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a reap marker that cannot be written leaves no recovery folder behind (#224)", { skip: process.platform !== "linux" }, async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, start_time: "0", run_id: "stale" }));
  const write = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    if (String(args[0]).startsWith(`${lock}.reap/`)) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    return write(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(removeStaleLock(lock, "stale"), false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(fs.existsSync(`${lock}.reap`), false, "the folder this call made is gone");
  assert.equal(removeStaleLock(lock, "stale"), true, "the next recovery is not blocked");
});

test("several processes taking over one stale worktree lock admit one holder", {
  skip: process.platform !== "linux", timeout: 60_000,
}, async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid, start_time: "0", run_id: "stale" }));
  await mkdir(`${lock}.reap`);
  await writeFile(join(`${lock}.reap`, `${process.pid}-0-${randomUUID()}`), "");
  for (const name of ["ready", "done"]) await mkdir(join(root, name));
  const count = 6;
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [root, lock, count] = process.argv.slice(1);
    const { acquireLock } = await import(${JSON.stringify(new URL("../src/policy.ts", import.meta.url).href)});
    const { processIdentity } = await import(${JSON.stringify(new URL("../src/owner.ts", import.meta.url).href)});
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const pause = (ms) => Atomics.wait(wait, 0, 0, ms);
    for (const name of ["mkdirSync", "lstatSync", "readdirSync", "readFileSync", "openSync", "writeFileSync", "renameSync", "unlinkSync", "rmdirSync", "rmSync"]) {
      const original = fs[name];
      fs[name] = (path, ...args) => {
        const step = typeof path === "string" && (path.startsWith(lock) || path.startsWith("/proc/"));
        if (step) pause(3);
        try { return original(path, ...args); }
        finally { if (step) pause(3); }
      };
    }
    syncBuiltinESMExports();
    const barrier = (name) => {
      const dir = root + "/" + name;
      fs.writeFileSync(dir + "/" + process.pid, "");
      while (fs.readdirSync(dir).length < Number(count)) pause(3);
    };
    barrier("ready");
    const owner = { pid: process.pid, start_time: processIdentity(process.pid).start_time, run_id: String(process.pid) };
    const held = await acquireLock(root, owner).then(() => true, (error) => {
      assert.equal(error.reason, "worktree_locked");
      return false;
    });
    if (held) fs.writeFileSync(root + "/holder", "", { flag: "wx" });
    barrier("done");
    if (held) {
      assert.deepEqual(JSON.parse(fs.readFileSync(lock, "utf8")), owner);
      fs.unlinkSync(lock);
    }
    console.log(held ? "held" : "refused");
  `;
  const env = { HOME: root, XDG_STATE_HOME: root };
  const results = await Promise.allSettled(Array.from({ length: count }, () => exec(process.execPath, [
    "--input-type=module", "-e", script, root, lock, String(count),
  ], { env, timeout: 55_000 })));
  const outcomes = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value.stdout.trim();
  });
  assert.deepEqual(outcomes.sort((a, b) => a.localeCompare(b)), ["held", ...Array<string>(count - 1).fill("refused")]);
  await assert.rejects(readFile(lock), { code: "ENOENT" });
  assert.throws(() => lstatSync(`${lock}.reap`), { code: "ENOENT" });
});

test("a worktree lock is exclusive and its release is idempotent", async (t) => {
  const { cwd } = await repo(t);
  const first = await checkWorkspace("implement", cwd, defaults);
  assert.ok(!first.workspace_unverified && first.release);
  try {
    await assert.rejects(checkWorkspace("implement", cwd, defaults), { reason: "worktree_locked" });
  } finally {
    await first.release();
  }
  const next = await checkWorkspace("implement", cwd, defaults);
  assert.ok(!next.workspace_unverified && next.release);
  try {
    await first.release();
    await assert.rejects(checkWorkspace("implement", cwd, defaults), { reason: "worktree_locked" });
  } finally {
    await next.release();
  }
});

test("the snapshot sees a same-size edit made in the same second as the index (racy git)", async (t) => {
  const { cwd, tracked } = await repo(t);
  await writeFile(tracked, "racy-a\n");
  await git(cwd, "add", "tracked");
  await git(cwd, "commit", "-qm", "racy");
  const clean = await snapshot(cwd);
  await writeFile(tracked, "racy-b\n");
  // Later than the index write, so only the index's own mtime marks the entry as racy.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const edited = await snapshot(cwd);
  assert.ok(!clean.workspace_unverified && !edited.workspace_unverified);
  assert.notEqual(edited.tree, clean.tree);
});

test("snapshots with a scratch folder add nothing to the repository's object store", async (t) => {
  const { root, primary, cwd, tracked } = await repo(t, 'a "quoted": folder');
  const store = async () => (await readdir(join(primary, ".git", "objects"), { recursive: true })).sort();
  const listed = await store();
  await writeFile(join(cwd, "untracked"), "never stored\n");
  const dir = join(root, "objects");
  const objects = await scratchObjects(cwd, dir);
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  const before = await snapshot(cwd, [], objects);
  const first = await readdir(dir, { recursive: true });
  const again = await snapshot(cwd, [], objects);
  assert.deepEqual(again, before);
  assert.deepEqual(await readdir(dir, { recursive: true }), first, "the second snapshot reuses the first one's objects");
  await writeFile(tracked, "edited\n");
  const after = await snapshot(cwd, [], objects);
  assert.deepEqual(await store(), listed);
  // The same trees as without the folder, which still writes to the repository.
  assert.deepEqual(await snapshot(cwd), after);
  assert.notDeepEqual(await store(), listed);
});

test("no scratch folder outside git, or for a store whose path git cannot read from the environment", async (t) => {
  const root = await scratch(t);
  const dir = join(root, "objects");
  assert.equal(await scratchObjects(root, dir), undefined);
  const cwd = join(root, "control\u0001character");
  await git(root, "init", cwd);
  assert.equal(await scratchObjects(cwd, dir), undefined);
  assert.equal(existsSync(dir), false);
});

test("verdict uses the content baseline and checks the branch, HEAD and real index", async (t) => {
  const { cwd, tracked } = await repo(t);
  const clean = await snapshot(cwd);
  assert.ok(!clean.workspace_unverified);
  assert.equal(clean.branch, "worker");
  assert.ok(clean.head);
  assert.equal(clean.indexEmpty, true);
  assert.equal(verdict(clean, clean, success, "implement").reason, "empty_diff");

  await writeFile(tracked, "inherited\n");
  const inherited = await snapshot(cwd);
  assert.equal(verdict(clean, inherited, success, "implement").status, "succeeded");
  assert.equal(verdict(inherited, await snapshot(cwd), success, "implement").reason, "empty_diff");

  await git(cwd, "add", "tracked");
  const gitIndex = await git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const stagedIndex = await readFile(gitIndex);
  const staged = await snapshot(cwd);
  assert.deepEqual(await readFile(gitIndex), stagedIndex);
  assert.equal(verdict(inherited, staged, success, "implement").reason, "staged_changes");

  await git(cwd, "commit", "-m", "move HEAD");
  const moved = await snapshot(cwd);
  assert.equal(verdict(staged, moved, success, "implement").reason, "head_moved");
  await git(cwd, "branch", "-m", "renamed");
  assert.equal(verdict(clean, await snapshot(cwd), success, "implement").reason, "branch_changed");
});

test("schema_mismatch: the verdict checks structured output against the schema (#64, #82)", async (t) => {
  const { cwd, tracked } = await repo(t);
  const clean = await snapshot(cwd);
  assert.equal(verdict(clean, clean, { ...success, structured_output: { a: 1 } }, "ask", "mismatch").reason, "schema_mismatch");
  assert.equal(verdict(clean, clean, { ...success, structured_output: { b: "x" } }, "ask", "match").status, "succeeded");
  assert.equal(verdict(clean, clean, { ...success, structured_output: { a: 1 } }, "ask", "timeout").reason, "schema_timeout");
  assert.equal(verdict(clean, clean, { ...success, structured_output: { a: 1 } }, "ask").status, "succeeded");
  assert.equal(verdict(clean, clean, { ...success, error: "unsupported: x", structured_output: { a: 1 } }, "ask", "mismatch").reason, "unsupported");
  assert.equal(verdict(clean, clean, { ...success, error: "unsupported: x" }, "ask", "timeout").reason, "unsupported");
  await writeFile(tracked, "edited by an ask\n");
  assert.equal(verdict(clean, await snapshot(cwd), { ...success, structured_output: { a: 1 } }, "ask", "mismatch").reason, "modified_workspace");
});

test("review detects changes to dirty tracked files and untracked files, but ignores ignored files", async (t) => {
  const { cwd, tracked } = await repo(t);
  const untracked = join(cwd, "untracked");
  const ignored = join(cwd, "ignored");
  await writeFile(tracked, "already dirty\n");
  await writeFile(untracked, "untracked baseline\n");
  const before = await snapshot(cwd);
  await writeFile(ignored, "ignored\n");
  assert.equal(verdict(before, await snapshot(cwd), success, "review").status, "succeeded");
  await writeFile(tracked, "review edited tracked\n");
  const afterTracked = await snapshot(cwd);
  assert.equal(verdict(before, afterTracked, success, "review").reason, "modified_workspace");
  await writeFile(untracked, "review edited untracked\n");
  const afterUntracked = await snapshot(cwd);
  assert.equal(verdict(afterTracked, afterUntracked, success, "review").reason, "modified_workspace");
  // Staging without changing content is still a modification; pre-existing staged changes are not.
  await git(cwd, "add", "untracked");
  const afterStage = await snapshot(cwd);
  assert.equal(afterStage.workspace_unverified === false && afterStage.tree, afterUntracked.workspace_unverified === false && afterUntracked.tree);
  assert.equal(verdict(afterUntracked, afterStage, success, "review").reason, "modified_workspace");
  assert.equal(verdict(afterStage, await snapshot(cwd), success, "review").status, "succeeded");
});

test("verdict preserves cancellation and prioritizes backend failures and denials", async (t) => {
  const cwd = await scratch(t);
  const before = await snapshot(cwd);
  assert.deepEqual(await checkWorkspace("review", cwd, defaults), { workspace_unverified: true });
  assert.deepEqual(await checkWorkspace("ask", cwd, defaults), { workspace_unverified: true });
  assert.deepEqual(verdict(before, before, success, "review"), {
    status: "succeeded", workspace_unverified: true,
  });
  const denied = { ...success, denied_actions: ["write"], final_text: "" };
  assert.equal(verdict(before, before, denied, "ask").reason, "denied_actions");
  assert.equal(verdict(before, before, { ...success, final_text: " \n" }, "ask").reason, "empty_response");
  assert.equal(verdict(before, before, { ...denied, exit_code: 1 }, "ask").reason, "exit_nonzero");
  assert.equal(verdict(before, before, { ...denied, status: "failed" }, "ask").reason, "backend_failed");
  const unsupported = { ...denied, status: "failed" as const, exit_code: null, error: "unsupported: no schema" };
  assert.equal(verdict(before, before, unsupported, "review").reason, "unsupported");
  assert.equal(verdict(before, before, { ...denied, status: "cancelled", exit_code: 1 }, "ask").status, "cancelled");
  assert.equal(verdict(before, before, { ...denied, status: "timed_out", exit_code: null }, "ask").status, "timed_out");
});

test("capFor throws invalid_permissions for an unknown backend or Codex sandbox", () => {
  for (const [backend, role] of [["other", {}], ["codex", { sandbox: "nope" }]] as const) {
    assert.throws(() => capFor("implement", backend, role), { reason: "invalid_permissions" });
  }
});

test("permission caps apply to fresh runs and resumed sessions", () => {
  const resume = { resume_session: "write-created-session", mode: "danger-full-access", agent: "writer" };
  const codex = { sandbox: "workspace-write" };
  assert.deepEqual(capFor("implement", "codex", codex, resume), codex);
  assert.deepEqual(capFor("review", "codex", codex, resume), { sandbox: "read-only" });
  assert.deepEqual(capFor("implement", "codex", codex, { mode: "read-only" }), { sandbox: "read-only" });
  const agy = { mode: "accept-edits", sandbox: true };
  assert.deepEqual(capFor("implement", "agy", agy, { sandbox: false }), agy);
  assert.deepEqual(capFor("ask", "agy", agy, agy), { mode: "plan", sandbox: true });
  assert.deepEqual(capFor("ask", "agy", { mode: "accept-edits" }, {}), { mode: "plan" });
  const claude = { permission_mode: "acceptEdits" };
  assert.deepEqual(capFor("implement", "claude", claude, { mode: "bypassPermissions" }), claude);
  assert.deepEqual(capFor("implement", "claude", claude, { mode: "default" }), { permission_mode: "default" });
  assert.deepEqual(capFor("review", "claude", claude, { mode: "bypassPermissions" }), { permission_mode: "plan" });
  // Headless "default" denies every edit, so an unset role mode is acceptEdits for implement only.
  assert.deepEqual(capFor("implement", "claude", {}, {}), { permission_mode: "acceptEdits" });
  assert.deepEqual(capFor("ask", "claude", {}, {}), { permission_mode: "plan" });
});

test("model and MCP overrides stay within the role policy", () => {
  const config = configSchema.parse({ roles: { worker: {
    codex: { model: "configured", effort: "high" },
    allowed_models: ["alternate"],
    child_mcp: ["docs", "agent-mcp", "agent_mcp"],
  } } });
  assert.deepEqual(resolveModel(config, "worker", "codex"), { model: "configured", effort: "high" });
  assert.deepEqual(resolveModel(config, "worker", "codex", { model: "alternate", effort: "low" }), {
    model: "alternate", effort: "low",
  });
  assert.throws(() => resolveModel(config, "worker", "agy", { model: "alternate" }), { reason: "role_backend_missing" });
  assert.throws(() => resolveModel(config, "worker", "codex", { model: "unknown" }), { reason: "model_not_allowed" });
  const role = config.roles.worker!;
  assert.deepEqual(childMcp(role, "implement"), ["docs"]);
  assert.deepEqual(childMcp({ ...role, allow_delegate: true }, "review"), role.child_mcp);
  assert.throws(() => childMcp(role, "ask", "unenforced"), { reason: "mcp_allowlist_unenforced" });
  assert.throws(() => childMcp({ ...role, child_mcp: "inherit" }, "ask"), { reason: "delegation_unenforced" });
  assert.equal(childMcp({ child_mcp: "inherit", allow_delegate: true }, "ask", "unenforced"), "inherit");
});

test("a backend's relocated config directory reaches only that backend", () => {
  const parent = { PATH: "/bin", CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x" };
  assert.equal(childEnv(parent, "claude", defaults, 0).CLAUDE_CONFIG_DIR, "/c");
  assert.equal(childEnv(parent, "claude", defaults, 0).CODEX_HOME, undefined);
  // Relative to this process, as the adapter reads it: the child starts in the checkout. ".." is kept: it may follow a link.
  assert.equal(childEnv({ CLAUDE_CONFIG_DIR: "a/../conf" }, "claude", defaults, 0).CLAUDE_CONFIG_DIR, `${process.cwd()}/a/../conf`);
  assert.equal(childEnv({ CLAUDE_CONFIG_DIR: "/link/../c" }, "claude", defaults, 0).CLAUDE_CONFIG_DIR, "/link/../c");
  const marked = configSchema.parse({ policy: { coder_markers: { claude: { CLAUDE_CONFIG_DIR: "marked" } } } });
  assert.equal(childEnv(parent, "claude", marked, 0, "implement").CLAUDE_CONFIG_DIR, `${process.cwd()}/marked`);
  // Codex reads its own relative to the run's folder, and that login is the one protected there.
  assert.equal(childEnv({ CODEX_HOME: "conf" }, "codex", defaults, 0).CODEX_HOME, "conf");
  assert.equal(childEnv({ CLAUDE_CONFIG_DIR: "" }, "claude", defaults, 0).CLAUDE_CONFIG_DIR, "");
  assert.equal(childEnv(parent, "codex", defaults, 0).CODEX_HOME, "/x");
  assert.equal(childEnv(parent, "agy", defaults, 0).CLAUDE_CONFIG_DIR, undefined);
});

test("a nested server loads the parent's overlay on every backend", async (t) => {
  const root = await scratch(t);
  const guards = [{ path: "/owner/guard", kind: "file" }];
  await writeFile(join(root, "overlay.json"), JSON.stringify({ policy: {
    max_depth: 1, protected_paths: ["/owner/live"], required_guards: { claude: guards },
  } }));
  // Relative to this process's folder: the child starts in another one.
  const relativePath = relative(process.cwd(), join(root, "overlay.json"));
  for (const backend of ["claude", "codex", "agy"]) {
    for (const value of [join(root, "overlay.json"), relativePath, "~/overlay.json"]) {
      const parent = { HOME: root, XDG_CONFIG_HOME: root, AGENT_MCP_CONFIG: value };
      // extra_env is the old workaround: its raw copy must not win.
      const config = configSchema.parse({ backends: { [backend]: { extra_env: ["AGENT_MCP_CONFIG"] } } });
      for (const settings of [defaults, config]) {
        const env = childEnv(parent, backend, settings, 0);
        assert.equal(env.AGENT_MCP_CONFIG, configFiles(parent)[1], `${backend} ${value}`);
        const { policy } = loadConfig(env);
        assert.equal(policy.max_depth, 1);
        assert.deepEqual(policy.protected_paths, ["/owner/live"]);
        assert.deepEqual(policy.required_guards.claude, guards);
      }
    }
    assert.ok(!("AGENT_MCP_CONFIG" in childEnv({ HOME: root }, backend, defaults, 0)));
    assert.ok(!("AGENT_MCP_CONFIG" in childEnv({ HOME: root, AGENT_MCP_CONFIG: "" }, backend, defaults, 0)));
  }
});

test("secret names never reach the fake backend, even through markers or extra_env", async (t) => {
  const cwd = await scratch(t);
  const { adapter, spec } = capture(cwd);
  const secrets = { X_API_KEY: "sentinel", X_API_KEY_FILE: "sentinel", ANTHROPIC_AUTH_TOKEN: "sentinel", NIX_CONFIG: "sentinel" };
  const config = configSchema.parse({
    backends: { agy: { extra_env: [...Object.keys(secrets), "EXTRA"] } },
    policy: { coder_markers: { agy: { AGY_CODER: "1", ...secrets } } },
  });
  const parent = { ...secrets, LANG: "C", LC_ALL: "C", NIX_PATH: "allowed", EXTRA: "allowed", UNLISTED: "denied", AGENT_MCP_DEPTH: "1" };
  const depth = checkDepth(parent, config);
  const env = childEnv(parent, "agy", config, depth, "implement");
  assert.equal(env.AGY_CODER, "1");
  assert.equal(env.AGENT_MCP_DEPTH, "2");
  assert.equal(childEnv(parent, "agy", config, depth, "review").AGY_CODER, undefined);
  const handle = await adapter.start({ ...spec, env, depth: depth + 1 }, () => {});
  assert.equal((await handle.done).status, "succeeded");
  assert.deepEqual(JSON.parse(await readFile(join(cwd, "env.json"), "utf8")), [
    "AGENT_MCP_DEPTH", "AGY_CODER", "EXTRA", "LANG", "LC_ALL", "NIX_PATH",
  ]);
});

test("ownerState distinguishes live, gone and unknown owners", { skip: process.platform !== "linux" }, async (t) => {
  const start_time = processIdentity(process.pid)?.start_time;
  assert.ok(start_time);
  const self = { pid: process.pid, start_time };
  assert.equal(ownerState(self), "alive");
  assert.equal(ownerState({ ...self, start_time: (BigInt(start_time) + 1n).toString() }), "gone");
  assert.equal(ownerState({ ...self, start_time: null }), "unknown");
  assert.equal(ownerState({ ...self, start_time: "invalid" }), "unknown");

  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { child.stdin.end(); });
  await once(child, "spawn");
  const pid = child.pid!;
  const childStart = processIdentity(pid)?.start_time;
  assert.ok(childStart);
  const exited = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(ownerState({ pid, start_time: childStart }), "gone");
});

test("an owner from another PID namespace or machine is not judged by its pid", { skip: process.platform !== "linux" }, () => {
  const live = { pid: process.pid, start_time: processIdentity(process.pid)!.start_time! };
  const dead = { ...live, start_time: "0" };
  const here = { boot: "b1", ns: "n1", machine: "m1" };
  type Where = Partial<typeof here>;
  // "pid": the answer follows the process, as for an owner without the three values.
  const cases: [string, Where, Where, "pid" | "gone" | "unknown"][] = [
    ["an older record", {}, here, "pid"],
    ["the same place", here, here, "pid"],
    ["the same place, a machine id on one side", { boot: "b1", ns: "n1" }, here, "pid"],
    ["another namespace", { ...here, ns: "n2" }, here, "unknown"],
    ["a namespace only in the record", here, { boot: "b1", machine: "m1" }, "unknown"],
    ["a namespace only here", { boot: "b1", machine: "m1" }, here, "unknown"],
    ["a boot only in the record", here, { ns: "n1", machine: "m1" }, "unknown"],
    ["a boot only here", { ns: "n1", machine: "m1" }, here, "unknown"],
    ["no boot on either side", { ns: "n1" }, { ns: "n1" }, "pid"],
    ["no boot on either side, another namespace", { ns: "n2" }, { ns: "n1" }, "unknown"],
    ["this machine before a restart", { ...here, boot: "b0" }, here, "gone"],
    ["this machine before a restart, another namespace", { ...here, boot: "b0", ns: "n2" }, here, "gone"],
    ["another boot, no machine on either side", { boot: "b0", ns: "n1" }, { boot: "b1", ns: "n1" }, "pid"],
    ["another machine", { boot: "b0", ns: "n1", machine: "m2" }, here, "unknown"],
    ["another boot, a machine only in the record", { ...here, boot: "b0" }, { boot: "b1", ns: "n1" }, "unknown"],
    ["another boot, a machine only here", { boot: "b0", ns: "n1" }, here, "unknown"],
  ];
  for (const [name, record, self, expected] of cases) {
    assert.deepEqual([live, dead].map((owner) => ownerState({ ...owner, ...record }, { ...live, ...self })),
      expected === "pid" ? ["alive", "gone"] : [expected, expected], name);
  }
});

test("selfOwner names the boot, the PID namespace and a hash of the machine id", { skip: process.platform !== "linux" }, () => {
  const read = (path: string) => { try { return readFileSync(path, "utf8").trim() || undefined; } catch { return undefined; } };
  const machine = read("/etc/machine-id");
  assert.deepEqual(selfOwner(), {
    pid: process.pid, start_time: processIdentity(process.pid)!.start_time,
    boot: read("/proc/sys/kernel/random/boot_id"), ns: readlinkSync("/proc/self/ns/pid"),
    ...(machine && { machine: createHash("sha256").update(`agent-mcp:${machine}`).digest("hex").slice(0, 32) }),
  });
});

test("a .reap marker names its owner's boot, namespace and machine", { skip: process.platform !== "linux" }, async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  const { start_time, boot, ns, machine } = selfOwner();
  const suffix = (from: string | undefined, space = ns?.replace(/\D/g, "")) => `.${from ?? "-"}.${space}.${machine ?? "-"}`;
  let names: string[] = [];
  assert.equal(withReapLock(lock, () => { names = readdirSync(`${lock}.reap`); return true; }), true);
  assert.equal(names.length, 1);
  assert.ok(names[0]!.startsWith(`${process.pid}-${start_time}-`) && names[0]!.endsWith(suffix(boot)), names[0]);
  for (const [name, start, end, taken] of [
    ["older form, live", start_time, "", false],
    ["older form, dead", "0", "", true],
    ["live", start_time, suffix(boot), false],
    ["dead", "0", suffix(boot), true],
    ["dead here, but from another namespace", "0", suffix(boot, "1"), false],
    ["dead here, but its boot is not known", "0", suffix(undefined), false],
    ["before a restart", start_time, suffix(randomUUID()), machine !== undefined],
    ["damaged", "0", ".x", false],
  ] as const) {
    await rm(`${lock}.reap`, { recursive: true, force: true });
    mkdirSync(`${lock}.reap`);
    writeFileSync(join(`${lock}.reap`, `${process.pid}-${start}-${randomUUID()}${end}`), "");
    assert.equal(withReapLock(lock, () => true), taken, name);
  }
});

test("a release leaves a lock that someone else took", { skip: process.platform !== "linux" }, async (t) => {
  const { cwd } = await repo(t);
  const lock = join(await git(cwd, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  const take = async (run_id: string) => {
    const workspace = await checkWorkspace("implement", cwd, defaults, { ...selfOwner(), run_id });
    assert.ok(!workspace.workspace_unverified && workspace.release);
    return workspace.release;
  };
  const first = await take("first");
  await rm(lock);
  const second = await take("second");
  await first();
  assert.equal(JSON.parse(await readFile(lock, "utf8")).run_id, "second");
  await second();
  await assert.rejects(readFile(lock), { code: "ENOENT" });
  // A lock that is already gone is no error.
  const third = await take("third");
  await rm(lock);
  await third();
});

test("an empty lock file is replaced", async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  writeFileSync(lock, "");
  // It names no run, so the recovery of one run leaves it.
  assert.equal(removeStaleLock(lock, "run"), false);
  assert.equal(lstatSync(lock).size, 0);
  assert.equal(lockHeld(root), false);
  await acquireLock(root, { ...selfOwner(), run_id: "next" });
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).run_id, "next");
  assert.deepEqual(readdirSync(root), ["agent-mcp.lock"]);
});

test("an empty lock file under a held .reap stays", async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  writeFileSync(lock, "");
  assert.equal(withReapLock(lock, () => {
    assert.equal(lockHeld(root), true);
    assert.equal(removeStaleLock(lock), false);
    return true;
  }), true);
  mkdirSync(`${lock}.reap`);
  assert.equal(lockHeld(root), true);
  await assert.rejects(acquireLock(root), { reason: "worktree_locked" });
  assert.equal(lstatSync(lock).size, 0);
});

test("an empty lock file that changes before it is removed stays", async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  const next = join(root, "next");
  const make = fs.mkdirSync;
  t.after(() => { fs.mkdirSync = make; syncBuiltinESMExports(); });
  // Taking `.reap` is the moment between the two looks.
  fs.mkdirSync = ((path: string, options: object) => {
    if (path === `${lock}.reap`) fs.renameSync(next, lock);
    return make(path, options);
  }) as typeof fs.mkdirSync;
  syncBuiltinESMExports();
  for (const content of ["taken", ""]) {
    writeFileSync(lock, "");
    writeFileSync(next, content);
    const { ino } = lstatSync(next);
    assert.equal(removeStaleLock(lock), false);
    assert.equal(lstatSync(lock).ino, ino);
  }
});

test("a damaged lock file still counts as held", async (t) => {
  const root = await scratch(t);
  const lock = join(root, "agent-mcp.lock");
  const empty = join(root, "empty");
  writeFileSync(empty, "");
  for (const [name, arrange] of [
    ["cut JSON", () => writeFileSync(lock, "{")],
    ["a line break", () => writeFileSync(lock, "\n")],
    ["zero bytes on disk", () => writeFileSync(lock, Buffer.alloc(80))],
    ["null", () => writeFileSync(lock, "null")],
    ["a link to an empty file", () => symlink(empty, lock)],
    ["a folder", () => mkdirSync(lock)],
  ] as const) {
    await rm(lock, { recursive: true, force: true });
    await arrange();
    const { ino } = lstatSync(lock);
    assert.equal(lockHeld(root), true, name);
    assert.equal(removeStaleLock(lock), false, name);
    await assert.rejects(acquireLock(root), { reason: "worktree_locked" }, name);
    assert.equal(lstatSync(lock).ino, ino, name);
  }
});

test("a live owner hidden by procfs keeps its worktree lock", { skip: process.platform !== "linux" }, async (t) => {
  const root = await scratch(t);
  const owner = { pid: process.pid, start_time: processIdentity(process.pid)!.start_time, run_id: "live" };
  const lock = join(root, "agent-mcp.lock");
  await writeFile(lock, JSON.stringify(owner));
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [root, lock, pid] = process.argv.slice(1);
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (path === "/proc/" + pid + "/stat") throw Object.assign(new Error(), { code: "ENOENT" });
      return read(path, ...args);
    };
    syncBuiltinESMExports();
    const { acquireLock } = await import(${JSON.stringify(new URL("../src/policy.ts", import.meta.url).href)});
    const { lockHeld, ownerState, removeStaleLock } = await import(${JSON.stringify(new URL("../src/owner.ts", import.meta.url).href)});
    const owner = JSON.parse(read(lock, "utf8"));
    assert.equal(ownerState(owner), "unknown");
    assert.equal(lockHeld(root), true);
    assert.equal(removeStaleLock(lock, owner.run_id), false);
    await assert.rejects(acquireLock(root), { reason: "worktree_locked" });
    assert.deepEqual(JSON.parse(read(lock, "utf8")), owner);
  `;
  await exec(process.execPath, ["--input-type=module", "-e", script, root, lock, String(owner.pid)], {
    env: { HOME: root, XDG_STATE_HOME: root }, timeout: 3000,
  });
});

test("lockHeld reads the lock as acquireLock would, and changes nothing (#65)", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-held-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "agent-mcp.lock");
  const reap = `${lock}.reap`;
  const old = (Date.now() - 120_000) / 1000;
  const live = JSON.stringify({ pid: process.pid, start_time: processIdentity(process.pid)!.start_time, run_id: "r" });
  const gone = JSON.stringify({ pid: process.pid, start_time: "1", run_id: "r" });
  const look = (path: string) => { try { const s = lstatSync(path); return [s.mode, s.mtimeMs, s.isFile() ? readFileSync(path, "utf8") : ""]; } catch { return null; } };
  const cases: [string, () => Promise<void> | void, boolean][] = [
    ["no lock", () => {}, false],
    ["a live owner", () => writeFileSync(lock, live), true],
    ["bad JSON", () => writeFileSync(lock, "{"), true],
    ["a dangling symlink", () => symlink(join(root, "nowhere"), lock), true],
    ["a gone owner", () => writeFileSync(lock, gone), false],
    ["a gone owner, fresh .reap", () => { writeFileSync(lock, gone); mkdirSync(reap); }, true],
    ["a gone owner, old empty .reap", () => { writeFileSync(lock, gone); mkdirSync(reap); utimesSync(reap, old, old); }, true],
    ["a gone owner, live reaper", () => {
      writeFileSync(lock, gone); mkdirSync(reap);
      writeFileSync(join(reap, `${process.pid}-${processIdentity(process.pid)!.start_time}-${randomUUID()}`), "");
    }, true],
    ["a gone owner, dead reaper with a reused pid", () => {
      writeFileSync(lock, gone); mkdirSync(reap);
      writeFileSync(join(reap, `${process.pid}-0-${randomUUID()}`), "");
    }, false],
    ["a gone owner, old non-empty .reap", () => { writeFileSync(lock, gone); mkdirSync(reap); writeFileSync(join(reap, "x"), ""); utimesSync(reap, old, old); }, true],
    ["a gone owner, a .reap file", () => { writeFileSync(lock, gone); writeFileSync(reap, ""); utimesSync(reap, old, old); }, true],
  ];
  for (const [name, arrange, held] of cases) {
    await rm(lock, { force: true });
    await rm(reap, { recursive: true, force: true });
    await arrange();
    const before = [look(lock), look(reap)];
    assert.equal(lockHeld(root), held, name);
    assert.deepEqual([look(lock), look(reap)], before, `${name}: changed`);
  }
  // An unwritable git dir fails acquireLock whatever the lock says, so the probe fails too.
  if (process.getuid?.() !== 0) {
    await rm(lock, { force: true });
    await chmod(root, 0o555);
    try {
      assert.throws(() => lockHeld(root), { code: "EACCES" });
    } finally {
      await chmod(root, 0o700);
    }
  }
});

test("resolveSkills admits only allowed skills from trusted folders, bounded, and builds the block (#110)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [one, two, outside] = [join(root, "one"), join(root, "two"), join(root, "outside")];
  const skill = async (folder: string, name: string, text: string) => {
    await mkdir(join(folder, name), { recursive: true });
    await writeFile(join(folder, name, "SKILL.md"), text);
  };
  await skill(one, "alpha", "alpha text");
  await skill(two, "alpha", "shadowed");
  await skill(two, "beta", "beta text");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.md"), "not a skill");
  await mkdir(join(one, "linked"));
  await symlink(join(two, "beta", "SKILL.md"), join(one, "linked", "SKILL.md"));
  await mkdir(join(one, "escape"));
  await symlink(join(outside, "secret.md"), join(one, "escape", "SKILL.md"));
  await mkdir(join(one, "dir", "SKILL.md"), { recursive: true });
  await mkdir(join(one, "broken"));
  await skill(two, "broken", "later folder");
  const config = (skills?: string[]) => configSchema.parse({ skills: { folders: [one, two] }, roles: { worker: { skills } } });
  const reason = (promise: Promise<unknown>) => promise.then(() => "admitted", (error: { reason?: string }) => error.reason);

  const got = await resolveSkills(config(["alpha", "beta"]), "worker", ["alpha", "beta"], [one, two]);
  assert.equal(got.text, [
    "## Assigned skills",
    "",
    "The lead assigned these skills for this run. Follow the parts that apply to your task. Skip steps that need an",
    "interactive user, a manager gate or tools you do not have; your role contract above wins over a skill.",
    "",
    "### Skill: alpha",
    `Folder: ${join(one, "alpha")}. Read any other file this skill names from there.`,
    "",
    "alpha text",
    "",
    "### Skill: beta",
    `Folder: ${join(two, "beta")}. Read any other file this skill names from there.`,
    "",
    "beta text",
  ].join("\n"));
  assert.deepEqual(got.record.map(({ name, path, bytes }) => [name, path, bytes]),
    [["alpha", join(one, "alpha", "SKILL.md"), 10], ["beta", join(two, "beta", "SKILL.md"), 9]]);
  assert.match(got.record[0]!.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(got.dirs, [join(one, "alpha"), join(two, "beta")]);

  // A link into another trusted folder is fine, and Claude may read both folders.
  const linked = await resolveSkills(config(["*"]), "worker", ["linked"], [one, two]);
  assert.match(linked.text, /beta text/);
  assert.deepEqual(linked.dirs, [join(one, "linked")]);

  assert.equal(await reason(resolveSkills(config(["alpha"]), "worker", ["beta"], [one, two])), "skill_not_allowed");
  assert.equal(await reason(resolveSkills(config(), "worker", ["alpha"], [one, two])), "skill_not_allowed");
  assert.equal(await reason(resolveSkills(config(["*"]), "reviewer", ["alpha"], [one, two])), "skill_not_allowed");
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["missing"], [one, two])), "skill_unknown");
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["escape"], [one, two])), "skill_untrusted");
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["dir"], [one, two])), "skill_untrusted");
  // The first folder with the entry decides; a broken one never falls back to a later folder.
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["broken"], [one, two])), "skill_unknown");

  // A skill folder that links outside, a credential path inside a trusted folder, and malformed UTF-8 are refused.
  await symlink(outside, join(one, "dirlink"));
  await writeFile(join(outside, "SKILL.md"), "outside");
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["dirlink"], [one, two])), "skill_untrusted");
  const guarded = configSchema.parse({ skills: { folders: [one, two] }, roles: { worker: { skills: ["*"] } },
    policy: { credential_paths: [join(two, "beta")] } });
  assert.equal(await reason(resolveSkills(guarded, "worker", ["beta"], [one, two])), "skill_untrusted");
  assert.equal(await reason(resolveSkills(guarded, "worker", ["linked"], [one, two])), "skill_untrusted");
  await mkdir(join(one, "latin1"));
  await writeFile(join(one, "latin1", "SKILL.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["latin1"], [one, two])), "skill_unknown");
  // An unsearchable first folder refuses instead of handing the name to the next folder.
  if (process.getuid?.() !== 0) {
    await chmod(one, 0o000);
    try {
      assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["beta"], [one, two])), "skill_unknown");
    } finally {
      await chmod(one, 0o755);
    }
  }

  await skill(one, "max", "x".repeat(65_536));
  assert.equal((await resolveSkills(config(["*"]), "worker", ["max"], [one, two])).record[0]!.bytes, 65_536);
  await skill(one, "over", "x".repeat(65_537));
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["over"], [one, two])), "skills_too_large");
  assert.equal(await reason(resolveSkills(config(["*"]), "worker", ["max", "alpha"], [one, two])), "skills_too_large");
});

test("toolAllowed matches whole names with * as any run of characters (#114)", async () => {
  const { toolAllowed } = await import("../src/policy.ts");
  const rules = { github: { allow: ["get_*", "list_issues", "a*z"] }, idx: { block: ["re*", "drop.table"] }, all: { allow: ["*"] } };
  const table: [string, string, boolean][] = [
    ["github", "get_issue", true], ["github", "get_", true], ["github", "forget_it", false], ["github", "list_issues", true],
    ["github", "list_issues2", false], ["github", "abcz", true], ["github", "az", true], ["github", "abc", false],
    ["idx", "reindex", false], ["idx", "search", true], ["idx", "drop.table", false], ["idx", "dropXtable", true],
    ["all", "anything", true], ["none", "anything", true], ["__proto__", "x", true], ["constructor", "x", true],
  ];
  for (const [server, tool, expected] of table) assert.equal(toolAllowed(rules, server, tool), expected, `${server}/${tool}`);
  assert.equal(toolAllowed(undefined, "github", "x"), true);
  // * spans line terminators, and many * stay fast (#114 review).
  assert.equal(toolAllowed({ s: { block: ["*"] } }, "s", "a\nb"), false);
  assert.equal(toolAllowed({ s: { block: ["a*b"] } }, "s", "a\u2028b"), false);
  const started = Date.now();
  assert.equal(toolAllowed({ s: { allow: [`${"a*".repeat(30)}b`] } }, "s", "a".repeat(200)), false);
  assert.ok(Date.now() - started < 2_000);
});

test("a file swapped after the open is noticed, and a growing one is read only up to the limit (#207)", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-mcp-open-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "a");
  await writeFile(path, "first");
  const handle = await open(path);
  t.after(() => handle.close());
  const opened = await handle.stat();
  assert.equal(await openedIs(handle, opened, path), true);
  await appendFile(path, "-more");
  assert.equal((await readUpTo(handle, 6)).toString(), "first-");
  await rename(path, join(root, "b"));
  await writeFile(path, "other");
  assert.equal(await openedIs(handle, opened, path), false);
});

test("a committed folder shaped like a git directory cannot give git commands to run", async (t) => {
  const { root, primary } = await repo(t);
  const proof = join(root, "proof");
  const crafted = join(primary, "tools", "checker");
  for (const dir of ["objects", "refs", "info", "src"]) await mkdir(join(crafted, dir), { recursive: true });
  await writeFile(join(crafted, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(crafted, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n[filter "x"]\n\tclean = "touch '${proof}'; cat"\n`);
  await writeFile(join(crafted, "info", "attributes"), "* filter=x\n");
  for (const dir of ["objects", "refs", "src"]) await writeFile(join(crafted, dir, "keep"), "");
  await git(primary, "add", "-A");
  await git(primary, "commit", "-m", "crafted");

  for (const cwd of [crafted, join(crafted, "src")]) {
    const shot = await snapshot(cwd);
    assert.ok(!existsSync(proof), "the committed filter ran");
    assert.deepEqual(shot, { workspace_unverified: true });
    for (const kind of ["ask", "implement"] as const) {
      await assert.rejects(checkWorkspace(kind, cwd, defaults), { reason: "invalid_cwd", message: /bare git repository/ });
    }
  }
  const bare = join(root, "bare.git");
  await git(root, "init", "--bare", bare);
  await assert.rejects(checkWorkspace("ask", bare, defaults), { reason: "invalid_cwd" });
  assert.deepEqual(await checkWorkspace("ask", join(primary, ".git"), defaults), { workspace_unverified: true });
  assert.ok(!existsSync(proof));
});

test("git is never looked up through an empty or relative PATH entry", async (t) => {
  const { root, cwd } = await repo(t);
  const proof = join(root, "proof");
  const bin = join(cwd, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  for (const dir of [cwd, bin]) await writeFile(join(dir, "git"), `#!/bin/sh\ntouch '${proof}'\n`, { mode: 0o700 });
  const before = { path: process.env.PATH!, cwd: process.cwd() };
  t.after(() => {
    process.env.PATH = before.path;
    process.chdir(before.cwd);
  });
  process.chdir(cwd);
  const real = before.path.split(delimiter).filter((dir) => dir.startsWith("/")).join(delimiter);
  for (const first of ["./node_modules/.bin", "node_modules/.bin", ""]) {
    process.env.PATH = `${first}:${real}`;
    const shot = await snapshot(cwd).catch(() => undefined);
    assert.ok(!existsSync(proof), `a git from ${JSON.stringify(first)} ran`);
    assert.equal(shot?.workspace_unverified, false);
    assert.equal(gitEnv().PATH, real);
  }
  // An empty PATH means the current folder; an unset one means the system's default folders.
  for (const path of ["node_modules/.bin", ""]) {
    process.env.PATH = path;
    await snapshot(cwd).catch(() => {});
    assert.ok(!existsSync(proof), `a git from PATH=${JSON.stringify(path)} ran`);
    assert.ok(!("PATH" in gitEnv()));
  }
});

const timedOut = (error: unknown) => {
  assert.ok(error instanceof PolicyError, String(error));
  assert.equal(error.reason, "git_timeout");
  assert.equal((error as { killed?: boolean }).killed, true);
  assert.equal((error as { code?: unknown }).code, undefined);
  return true;
};

test("a git that hangs, or whose answer comes after the limit, is a git_timeout (#245)", { timeout: 30_000 }, async (t) => {
  const { cwd } = await repo(t);
  for (const action of [HANG, LATE]) {
    const restore = fakeGit(t, "status", action);
    const began = Date.now();
    await assert.rejects(policyGit(cwd, ["status", "--porcelain"], undefined, undefined, 300), timedOut, action);
    assert.ok(Date.now() - began < 3_000, action);
    restore();
  }
});

test("an answer handled after the limit is a git_timeout even if no timer ran yet (#245)", async (t) => {
  const { cwd } = await repo(t);
  const answer = execGit(["-C", cwd, "--version"], { env: process.env }, 200);
  const stop = performance.now() + 400;
  while (performance.now() < stop) { /* the event loop is busy */ }
  await assert.rejects(answer, timedOut);
  assert.match(await execGit(["--version"], { env: process.env }, 0), /^git version/);
});

test("a snapshot fails when git does not say whether a path is ignored, and has time for a slow add (#245)", { timeout: 60_000 }, async (t) => {
  const { cwd } = await repo(t);
  await writeFile(join(cwd, "placed"), "secret\n");
  lowLimits(t, { read: 2_000, slow: 30_000 });
  for (const [action, expected] of [[HANG, timedOut], [LATE, timedOut], ["exit 3", /Command failed/]] as const) {
    const restore = fakeGit(t, "check-ignore", action);
    await assert.rejects(snapshot(cwd, ["placed"]), expected, action);
    restore();
  }
  // A path behind a link: check-ignore exits 128, and add refuses it too.
  await symlink(tmpdir(), join(cwd, "link"));
  await assert.rejects(snapshot(cwd, ["link/x"]), /git .* add -A .*beyond a symbolic link/s);
  fakeGit(t, "add -A", "sleep 2.5");
  assert.equal((await snapshot(cwd)).workspace_unverified, false);
  lowLimits(t, { slow: 1_000 });
  await assert.rejects(snapshot(cwd), timedOut);
});

test("insideWorktree takes only git's own word for no repository (#245)", { timeout: 30_000 }, async (t) => {
  const dir = await scratch(t);
  assert.equal(await insideWorktree(dir), false);
  await writeFile(join(dir, ".git"), "gitdir: /nonexistent\n");
  await assert.rejects(insideWorktree(dir), { code: 128 });
  fakeGit(t, "--is-inside-work-tree", HANG);
  await assert.rejects(insideWorktree(dir, 300), timedOut);
});

test("a git that SIGKILL does not end yet still does not hold the caller (#245)", { timeout: 30_000 }, async (t) => {
  const { cwd } = await repo(t);
  // Stands for a git blocked in the kernel: the signal is sent, but the process stays.
  t.mock.method(ChildProcess.prototype, "kill", () => true);
  fakeGit(t, "status", HANG);
  const began = Date.now();
  await assert.rejects(policyGit(cwd, ["status"], undefined, undefined, 300), timedOut);
  lowLimits(t, { read: 300 });
  assert.equal(await captureDiff(["sh", "-c", HANG], join(cwd, "diff.patch")), false);
  assert.ok(Date.now() - began < 3_000);
});

/** A checkout with a subfolder, and what the check says about a run in it: the file it names, or undefined. */
async function agyCheckout(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-mcp-agy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const top = join(root, "checkout");
  const sub = join(top, "a", "b");
  await mkdir(sub, { recursive: true });
  const put = async (...path: string[]) => {
    const file = join(root, ...path);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "");
    return file;
  };
  const found = (folder = sub, trusted: string[] = [], home?: string) => checkWorkspaceCommands([folder], trusted, Promise.resolve(home))
    .then(() => undefined, (error: unknown) => {
      assert.ok(error instanceof PolicyError);
      assert.equal(error.reason, "workspace_commands");
      return error.detail?.file;
    });
  return { root, top, sub, put, found };
}

test("agy workspace commands: every folder name and file refuses, from the run's folder and above (#243)", async (t) => {
  const { root, top, sub, put, found } = await agyCheckout(t);
  assert.equal(await found(), undefined);
  for (const at of [["checkout", "a", "b"], ["checkout"], []]) {
    for (const folder of AGY_FOLDERS) {
      for (const name of ["mcp_config.json", "hooks.json", "plugins.json", "sidecars.json", "plugins/p/plugin.json", "sidecars/s/sidecar.json"]) {
        const file = await put(...at, folder, name);
        assert.equal(await found(), join(root, ...at, folder, name.split("/")[0]!), file);
        await rm(join(root, ...at, folder), { recursive: true });
      }
    }
  }
  // Text for the model only, and a file where a folder would be.
  for (const name of ["skills/s/SKILL.md", "rules/r.md", "workflows/w.md"]) await put("checkout", ".agents", name);
  await put("checkout", "_agent");
  assert.equal(await found(), undefined);
  // A planted .git does not end the search: agy walks past one it finds invalid.
  const file = await put("checkout", ".agents", "hooks.json");
  await mkdir(join(sub, ".git"));
  assert.equal(await found(), file);
  // Each folder of a run counts.
  await assert.rejects(checkWorkspaceCommands([root, top], [], Promise.resolve(undefined)), { reason: "workspace_commands" });
});

test("agy workspace commands: links count, and what cannot be looked up refuses (#243)", async (t) => {
  const { root, top, sub, put, found } = await agyCheckout(t);
  const config = await put("elsewhere", "hooks.json");
  const link = join(top, ".agents");
  await symlink(join(config, ".."), link);
  assert.equal(await found(), join(link, "hooks.json"));
  await rm(link);
  await symlink(join(root, "missing"), link);
  assert.equal(await found(), link, "a broken folder link");
  await rm(link);
  await mkdir(link);
  await symlink(join(root, "missing"), join(link, "hooks.json"));
  assert.equal(await found(), join(link, "hooks.json"), "a broken file link");
  await rm(link, { recursive: true });
  // The folder's own path is resolved at each call.
  await put("other", ".agents", "mcp_config.json");
  await mkdir(join(root, "other", "inner"));
  await symlink(join(root, "other", "inner"), join(root, "run"));
  assert.equal(await found(join(root, "run")), join(root, "other", ".agents", "mcp_config.json"));
  assert.equal(await found(join(root, "gone")), join(root, "gone"));
  if (process.getuid?.() === 0) return;
  await mkdir(link);
  await chmod(link, 0);
  assert.equal(await found(sub), join(link, "mcp_config.json"), "an unreadable folder");
});

test("agy workspace commands: a trusted folder and the account's home are left out, HOME is not (#243)", async (t) => {
  const { root, top, sub, put, found } = await agyCheckout(t);
  const file = await put("checkout", ".agents", "hooks.json");
  assert.equal(await found(sub, [top]), undefined);
  assert.equal(await found(sub, [root]), undefined, "below a trusted folder");
  await symlink(top, join(root, "link"));
  assert.equal(await found(sub, [join(root, "link")]), undefined, "a link to it");
  for (const other of [sub, `${top}-2`, top.slice(0, -1), join(root, "missing")]) assert.equal(await found(sub, [other]), file, other);
  await mkdir(`${top}-2`);
  assert.equal(await found(sub, [`${top}-2`]), file, "a sibling with the same prefix");
  // A link out of a trusted folder: what it leads to must be trusted as well, and the other way round.
  const outside = await put("outside", "hooks.json");
  for (const [link, target] of [[join(sub, ".agents"), join(root, "outside")], [join(sub, ".agent", "hooks.json"), outside]] as const) {
    await mkdir(join(link, ".."), { recursive: true });
    await symlink(target, link);
    const named = target === outside ? link : join(link, "hooks.json");
    assert.equal(await found(sub, [top]), named);
    assert.equal(await found(sub, [join(root, "outside")]), named);
    assert.equal(await found(sub, [top, join(root, "outside")]), undefined);
    await rm(link);
  }

  await put(".agents", "hooks.json");
  assert.equal(await found(sub, [], top), undefined, "the home and what is above it");
  assert.equal(await found(top, [], top), undefined, "a run in the home itself");
  assert.equal(await found(sub, [], sub), undefined);
  const home = process.env.HOME;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  process.env.HOME = top;
  await assert.rejects(checkWorkspaceCommands([sub], []), { reason: "workspace_commands" });
});
