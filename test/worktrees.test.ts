import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { configSchema, type Config } from "../src/config.ts";
import { checkWorktreeBase, cleanWorktrees, createWorktree, type WorktreeRecord } from "../src/worktrees.ts";
import { processIdentity, snapshot } from "../src/policy.ts";

const exec = promisify(execFile);
const linux = process.platform === "linux";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const { stdout } = await exec("git", [
    "-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", ...args,
  ], { env });
  return stdout.trim();
}

/** A main checkout on `main` with one commit, a state dir and a worktree root, all in a temporary directory. */
async function repo(t: TestContext, worktrees: Record<string, unknown> = {}, policy: Record<string, unknown> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-mcp-wt-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "my repo!");
  await mkdir(source);
  await git(source, "init", "-b", "main");
  await writeFile(join(source, ".gitignore"), ".env\nnode_modules\nbuild/\n");
  await writeFile(join(source, "tracked.txt"), "tracked\n");
  await git(source, "add", ".");
  await git(source, "commit", "-m", "base");
  const stateDir = join(root, "state");
  const trees = join(root, "trees");
  const config: Config = configSchema.parse({ worktrees: { root: trees, ...worktrees }, policy });
  const create = (base = "HEAD", runId = `run${Math.random().toString(16).slice(2, 10)}-x`, over: Config = config) =>
    createWorktree({ source, runId, kind: "implement", base, config: over, stateDir });
  const records = async () => (await readdir(join(stateDir, "worktrees")).catch(() => [])).filter((name) => name.endsWith(".json"));
  return { root, source, stateDir, trees, config, create, records };
}

const refusal = (reason: string) => (error: unknown) => (error as { reason?: string }).reason === reason;

test("a created worktree branches from HEAD under the root and is recorded", { skip: !linux }, async (t) => {
  const { source, stateDir, trees, create, records } = await repo(t);
  const made = await create("HEAD", "1a2b3c4d-rest");
  assert.equal(made.branch, "agent/implement-1a2b3c4d");
  assert.equal(made.path, join(trees, "myrepo", "agent", "implement-1a2b3c4d"));
  assert.equal(await git(made.path, "branch", "--show-current"), made.branch);
  const head = await git(source, "rev-parse", "HEAD");
  assert.equal(await git(made.path, "rev-parse", "HEAD"), head);
  const file = join(stateDir, "worktrees", "1a2b3c4d-rest.json");
  const record = JSON.parse(await readFile(file, "utf8")) as WorktreeRecord;
  assert.match(record.marker, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...record, created_at: 0, marker: "" }, {
    run_id: "1a2b3c4d-rest", path: made.path, branch: made.branch, common_dir: join(source, ".git"),
    base_commit: head, base_ref: "refs/heads/main", created_at: 0, marker: "",
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(stateDir, "worktrees"))).mode & 0o777, 0o700);
  assert.equal((await stat(join(trees, "myrepo"))).mode & 0o777, 0o700);
  await made.rollback();
  assert.ok(!existsSync(made.path));
  assert.equal(await git(source, "branch", "--list", made.branch), "");
  assert.deepEqual(await records(), []);
});

test("the base: branches, remote-tracking refs, commits, a detached HEAD, and bad values", { skip: !linux }, async (t) => {
  const { source, stateDir, create } = await repo(t);
  const head = await git(source, "rev-parse", "HEAD");
  await git(source, "branch", "feature");
  await git(source, "update-ref", "refs/remotes/origin/main", head);
  const ref = async (runId: string) => (JSON.parse(await readFile(join(stateDir, "worktrees", `${runId}.json`), "utf8")) as WorktreeRecord).base_ref;
  await create("feature", "aaaaaaaa-1");
  assert.equal(await ref("aaaaaaaa-1"), "refs/heads/feature");
  await create("origin/main", "bbbbbbbb-1");
  assert.equal(await ref("bbbbbbbb-1"), "refs/remotes/origin/main");
  await create(head, "cccccccc-1");
  assert.equal(await ref("cccccccc-1"), undefined);
  await git(source, "checkout", "--detach");
  await create("HEAD", "dddddddd-1");
  assert.equal(await ref("dddddddd-1"), undefined);
  for (const bad of ["no-such-ref", "-x", "", "a b"]) await assert.rejects(create(bad), refusal("invalid_base"), bad);
});

test("an existing branch or path is refused and left alone", { skip: !linux }, async (t) => {
  const { source, trees, create, records } = await repo(t);
  await git(source, "branch", "agent/implement-eeeeeeee");
  await assert.rejects(create("HEAD", "eeeeeeee-1"), refusal("worktree_create_failed"));
  assert.notEqual(await git(source, "branch", "--list", "agent/implement-eeeeeeee"), "");
  const taken = join(trees, "myrepo", "agent", "implement-ffffffff");
  await mkdir(taken, { recursive: true });
  await writeFile(join(taken, "mine"), "keep");
  await assert.rejects(create("HEAD", "ffffffff-1"), refusal("worktree_create_failed"));
  assert.equal(await readFile(join(taken, "mine"), "utf8"), "keep");
  assert.equal(await git(source, "branch", "--list", "agent/implement-ffffffff"), "");
  assert.deepEqual(await records(), []);
});

test("a root under protected_paths, directly or through a symlink, is refused before anything is written", { skip: !linux }, async (t) => {
  const { root, source, create, config } = await repo(t);
  const guarded = join(root, "guarded");
  await mkdir(guarded);
  const direct = configSchema.parse({ worktrees: { root: join(guarded, "trees") }, policy: { protected_paths: [guarded] } });
  await assert.rejects(create("HEAD", undefined, direct), refusal("protected_path"));
  await symlink(guarded, join(root, "alias"));
  const aliased = configSchema.parse({ worktrees: { root: join(root, "alias", "trees") }, policy: { protected_paths: [guarded] } });
  await assert.rejects(create("HEAD", undefined, aliased), refusal("protected_path"));
  assert.deepEqual(await readdir(guarded), []);
  assert.equal(await git(source, "branch", "--list", "agent/*"), "");
  assert.ok(config); // the default config is untouched
});

test("copy and symlink: ignored regular files and links only, never outside the checkout", { skip: !linux }, async (t) => {
  const { root, source, create, records } = await repo(t, { copy: [".env", "missing.env"], symlink: ["node_modules"] });
  await writeFile(join(source, ".env"), "SECRET=1\n", { mode: 0o640 });
  await mkdir(join(source, "node_modules"));
  const made = await create();
  assert.equal(await readFile(join(made.path, ".env"), "utf8"), "SECRET=1\n");
  assert.equal((await stat(join(made.path, ".env"))).mode & 0o777, 0o640);
  assert.ok(!existsSync(join(made.path, "missing.env")));
  assert.equal(await readlink(join(made.path, "node_modules")), join(source, "node_modules"));
  assert.equal(await git(made.path, "status", "--porcelain"), "");

  const outside = join(root, "outside.txt");
  await writeFile(outside, "PRIVATE");
  const cases: [Record<string, unknown>, () => Promise<void>][] = [
    [{ copy: [".env"] }, async () => { await rm(join(source, ".env")); await symlink(outside, join(source, ".env")); }],
    [{ copy: ["build"] }, async () => { await mkdir(join(source, "build")); }],
    [{ copy: ["plain.txt"] }, async () => { await writeFile(join(source, "plain.txt"), "not ignored"); }],
    [{ symlink: ["inside-git"] }, async () => { await symlink(join(source, ".git", "config"), join(source, "inside-git")); }],
  ];
  for (const [worktrees, arrange] of cases) {
    await arrange();
    const before = await records();
    const config = configSchema.parse({ worktrees: { root: join(root, "trees"), ...worktrees } });
    await assert.rejects(create("HEAD", undefined, config), refusal("worktree_create_failed"), JSON.stringify(worktrees));
    assert.deepEqual(await records(), before, "a refused creation leaves no record");
  }
  assert.equal(await git(source, "branch", "--list", "agent/*"), `+ ${made.branch}`, "only the first worktree's branch exists");
});

test("a tracked destination is left alone, and a tracked symlinked parent can't redirect a copy", { skip: !linux }, async (t) => {
  const { root, source, create } = await repo(t, { copy: ["tracked.txt", "link/.env"] });
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await symlink(elsewhere, join(source, "link"));
  await git(source, "add", "link");
  await git(source, "commit", "-m", "a tracked symlink");
  await rm(join(source, "link"));
  await mkdir(join(source, "link"));
  await writeFile(join(source, "link", ".env"), "SECRET");
  await assert.rejects(create(), refusal("worktree_create_failed"));
  assert.deepEqual(await readdir(elsewhere), []);

  const plain = await repo(t, { copy: ["tracked.txt"] });
  await writeFile(join(plain.source, "tracked.txt"), "changed in the source\n");
  const made = await plain.create();
  assert.equal(await readFile(join(made.path, "tracked.txt"), "utf8"), "tracked\n");
});

test("repository hooks don't run when the worktree is created", { skip: !linux }, async (t) => {
  const { root, source, create } = await repo(t);
  const marker = join(root, "hook-ran");
  await mkdir(join(source, ".hooks"));
  await writeFile(join(source, ".hooks", "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(source, ".hooks", "post-checkout"), 0o755);
  await git(source, "add", ".hooks");
  await git(source, "commit", "-m", "hooks");
  await git(source, "config", "core.hooksPath", ".hooks");
  await create();
  assert.ok(!existsSync(marker));
});

test("rollback keeps a worktree whose branch moved", { skip: !linux }, async (t) => {
  const { source, create, records } = await repo(t);
  const made = await create();
  await writeFile(join(made.path, "work.txt"), "work");
  await git(made.path, "add", "work.txt");
  await git(made.path, "commit", "-m", "work");
  await made.rollback();
  assert.ok(existsSync(join(made.path, "work.txt")));
  assert.notEqual(await git(source, "branch", "--list", made.branch), "");
  assert.equal((await records()).length, 1);
  assert.ok((await lstat(made.path)).isDirectory());
});

const DAY = 86_400_000;

/** A repository with created worktrees, and a clean() that reports outcomes by worktree path. */
async function cleaning(t: TestContext, worktrees: Record<string, unknown> = {}) {
  const context = await repo(t, worktrees);
  const { source, stateDir, config } = context;
  const clean = async (options: { dryRun?: boolean; days?: number; over?: Config } = {}) =>
    cleanWorktrees({ stateDir, config: options.over ?? config, dryRun: options.dryRun, now: Date.now() + (options.days ?? 0) * DAY });
  const outcome = async (path: string, options?: Parameters<typeof clean>[0]) => {
    const entry = (await clean(options)).find((item) => item.path === path);
    return entry && `${entry.outcome}${entry.why ? ` (${entry.why})` : ""}`;
  };
  const commit = async (path: string, name = "work.txt") => {
    await writeFile(join(path, name), name);
    await git(path, "add", name);
    await git(path, "commit", "-m", name);
  };
  const branchExists = async (branch: string) => (await git(source, "branch", "--list", branch)) !== "";
  return { ...context, clean, outcome, commit, branchExists };
}

test("clean removes a merged worktree and its branch", { skip: !linux }, async (t) => {
  const { source, create, commit, outcome, branchExists, records } = await cleaning(t);
  const made = await create();
  await commit(made.path);
  await git(source, "merge", "--no-ff", "-m", "merge", made.branch);
  assert.equal(await outcome(made.path), "removed");
  assert.ok(!existsSync(made.path));
  assert.equal(await branchExists(made.branch), false);
  assert.deepEqual(await records(), []);
});

test("clean: a fresh branch falls under the age rule only, and retain_days 0 never removes by age", { skip: !linux }, async (t) => {
  const { create, outcome, root } = await cleaning(t);
  const made = await create();
  assert.equal(await outcome(made.path), "kept (recent)");
  assert.equal(await outcome(made.path, { days: 8, over: configSchema.parse({ worktrees: { root: join(root, "trees"), retain_days: 0 } }) }), "kept (recent)");
  assert.equal(await outcome(made.path, { days: 8, dryRun: true }), "would remove");
  assert.ok(existsSync(made.path));
  assert.equal(await outcome(made.path, { days: 8 }), "removed");
  assert.ok(!existsSync(made.path));
});

test("clean keeps unmerged commits, uncommitted and untracked work, and removes ignored-only leftovers", { skip: !linux }, async (t) => {
  const { create, commit, outcome } = await cleaning(t);
  const unmerged = await create();
  await commit(unmerged.path);
  assert.equal(await outcome(unmerged.path, { days: 30 }), "kept (unmerged commits)");
  const modified = await create();
  await writeFile(join(modified.path, "tracked.txt"), "edited\n");
  assert.equal(await outcome(modified.path, { days: 30 }), "kept (uncommitted changes)");
  const untracked = await create();
  await writeFile(join(untracked.path, "new.txt"), "new");
  assert.equal(await outcome(untracked.path, { days: 30 }), "kept (uncommitted changes)");
  const ignored = await create();
  await mkdir(join(ignored.path, "build"));
  await writeFile(join(ignored.path, "build", "out.bin"), "x");
  assert.equal(await outcome(ignored.path, { days: 30 }), "removed");
});

test("clean keeps a worktree in use, takes a stale lock, and keeps one that no longer matches its record", { skip: !linux }, async (t) => {
  const { create, outcome, stateDir } = await cleaning(t);
  const busy = await create();
  const lockOf = async (path: string) => join(await git(path, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");
  const live = { pid: process.pid, start_time: processIdentity(process.pid)!.start_time, run_id: "live" };
  await writeFile(await lockOf(busy.path), JSON.stringify(live));
  assert.equal(await outcome(busy.path, { days: 30 }), "kept (in use)");
  assert.ok(existsSync(await lockOf(busy.path)), "a live lock is left alone");
  const stale = await create();
  await writeFile(await lockOf(stale.path), JSON.stringify({ ...live, start_time: "0" }));
  assert.equal(await outcome(stale.path, { days: 30 }), "removed");

  const switched = await create();
  await git(switched.path, "switch", "-c", "elsewhere");
  assert.equal(await outcome(switched.path, { days: 30 }), "kept (no longer matches its record)");
  const moved = await create("HEAD", "moved000-1");
  const file = join(stateDir, "worktrees", "moved000-1.json");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), common_dir: "/elsewhere/.git" }));
  assert.equal(await outcome(moved.path, { days: 30 }), "kept (no longer matches its record)");
  assert.ok(existsSync(moved.path) && existsSync(switched.path));
});

test("clean drops the record of a deleted worktree, ignores unrecorded worktrees and bad records", { skip: !linux }, async (t) => {
  const { root, source, stateDir, create, outcome, branchExists, records, clean } = await cleaning(t);
  const gone = await create();
  await rm(gone.path, { recursive: true });
  assert.equal(await outcome(gone.path), "kept (missing, still known to git)");
  await git(source, "worktree", "prune");
  assert.equal(await outcome(gone.path, { dryRun: true }), "would drop");
  assert.equal(await outcome(gone.path), "dropped");
  assert.equal(await branchExists(gone.branch), true, "the branch stays");

  const manual = join(root, "trees", "myrepo", "agent", "implement-manual00");
  await git(source, "worktree", "add", "-b", "agent/implement-manual00", manual);
  const dir = join(stateDir, "worktrees");
  const victim = await create("HEAD", "victim00-1");
  const record = JSON.parse(await readFile(join(dir, "victim00-1.json"), "utf8"));
  // Replace the good record with a symlink to a copy, a record under another name, and a broken file.
  await writeFile(join(root, "elsewhere.json"), JSON.stringify(record));
  await rm(join(dir, "victim00-1.json"));
  await symlink(join(root, "elsewhere.json"), join(dir, "victim00-1.json"));
  await writeFile(join(dir, "mismatch.json"), JSON.stringify(record));
  await writeFile(join(dir, "broken.json"), "{ not json");
  await writeFile(join(dir, "badpath.json"), JSON.stringify({ ...record, run_id: "badpath", path: "relative" }));
  const entries = await clean({ days: 30 });
  assert.deepEqual(entries.filter(({ path }) => path === manual || path === victim.path || path === "relative"), []);
  assert.ok(existsSync(manual) && existsSync(victim.path));
  assert.deepEqual((await readdir(dir)).sort(), ["badpath.json", "broken.json", "mismatch.json", "victim00-1.json"]);
});

test("clean removes the worktree but keeps a branch git won't delete", { skip: !linux }, async (t) => {
  const { source, create, commit, outcome, branchExists } = await cleaning(t);
  await git(source, "branch", "feature");
  const made = await create("feature");
  await commit(made.path);
  // Merged into its base (feature) but not into the main checkout's HEAD (main): git branch -d refuses.
  await git(source, "update-ref", "refs/heads/feature", await git(made.path, "rev-parse", "HEAD"));
  assert.equal(await outcome(made.path), "removed (branch kept)");
  assert.ok(!existsSync(made.path));
  assert.equal(await branchExists(made.branch), true);
});

test("a dry run changes nothing", { skip: !linux }, async (t) => {
  const { source, stateDir, create, commit, clean } = await cleaning(t);
  const merged = await create();
  await commit(merged.path);
  await git(source, "merge", "--no-ff", "-m", "merge", merged.branch);
  await create();
  const state = async () => [
    await readdir(join(stateDir, "worktrees")), await git(source, "worktree", "list", "--porcelain"), await git(source, "branch", "--list"),
  ];
  const before = await state();
  const entries = await clean({ dryRun: true, days: 30 });
  assert.deepEqual(entries.map(({ outcome }) => outcome), ["would remove", "would remove"]);
  assert.deepEqual(await state(), before);
});

test("rollback keeps a worktree with changes at the base tip, or locked by another run", { skip: !linux }, async (t) => {
  const { source, create, records } = await repo(t);
  const dirty = await create();
  await writeFile(join(dirty.path, "tracked.txt"), "edited\n");
  await dirty.rollback();
  assert.ok(existsSync(dirty.path));
  const locked = await create();
  await writeFile(join(await git(locked.path, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock"), JSON.stringify({ pid: 1, run_id: "other" }));
  await locked.rollback();
  assert.ok(existsSync(locked.path));
  assert.equal((await records()).length, 2);
  assert.notEqual(await git(source, "branch", "--list", dirty.branch), "");
});

test("repository hooks don't run during snapshots, rollback or clean either", { skip: !linux }, async (t) => {
  const { root, source, create, clean } = await cleaning(t);
  const marker = join(root, "hook-ran");
  await mkdir(join(source, ".hooks"));
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction"]) {
    await writeFile(join(source, ".hooks", hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`);
    await chmod(join(source, ".hooks", hook), 0o755);
  }
  await git(source, "add", ".hooks");
  await git(source, "commit", "-m", "hooks");
  await git(source, "config", "core.hooksPath", ".hooks");
  await git(source, "config", "core.fsmonitor", join(source, ".hooks", "post-checkout"));
  const rolled = await create();
  await writeFile(join(rolled.path, "new.txt"), "x");
  await snapshot(rolled.path);
  await rm(join(rolled.path, "new.txt"));
  await rolled.rollback();
  assert.ok(!existsSync(rolled.path));
  const old = await create();
  assert.equal((await clean({ days: 30 })).find(({ path }) => path === old.path)?.outcome, "removed");
  assert.ok(!existsSync(marker), existsSync(marker) ? await readFile(marker, "utf8") : "");
});

test("a symlink below the root, or a FIFO to copy, is refused", { skip: !linux }, async (t) => {
  const { root, source, create, trees } = await repo(t, { copy: [".env"] });
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(trees, { recursive: true });
  await symlink(elsewhere, join(trees, "myrepo"));
  await assert.rejects(create(), refusal("worktree_create_failed"));
  assert.deepEqual(await readdir(elsewhere), []);
  await rm(join(trees, "myrepo"));
  execFileSync("mkfifo", [join(source, ".env")]);
  const started = Date.now();
  await assert.rejects(create(), refusal("worktree_create_failed"));
  assert.ok(Date.now() - started < 3000, "a FIFO must not block creation");
});

test("clean keeps a worktree re-added at a recorded path", { skip: !linux }, async (t) => {
  const { source, create, outcome } = await cleaning(t);
  const made = await create();
  await git(source, "worktree", "remove", made.path);
  await git(source, "worktree", "add", made.path, made.branch);
  assert.equal(await outcome(made.path, { days: 30 }), "kept (no longer matches its record)");
  assert.ok(existsSync(made.path));
});

test("checkWorktreeBase refuses what creation would, and creates nothing (#65)", { skip: !linux }, async (t) => {
  const { root, source, trees, config, create } = await repo(t);
  const check = (over: Config = config, base = "HEAD") => checkWorktreeBase({ source, base, config: over });
  await assert.rejects(check(config, "nope^^"), refusal("invalid_base"));
  const protectedRoot = configSchema.parse({ worktrees: { root: trees }, policy: { protected_paths: [root] } });
  await assert.rejects(check(protectedRoot), refusal("protected_path"));
  // A missing root: checked, never made.
  await check();
  assert.equal(existsSync(trees), false);
  // A symlink at <root>/<repo>.
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await mkdir(trees, { recursive: true });
  await symlink(elsewhere, join(trees, "myrepo"));
  await assert.rejects(check(), refusal("worktree_create_failed"));
  await rm(join(trees, "myrepo"));
  // A regular file at the root, or above it: the same outcome as creating.
  const outcome = (promise: Promise<unknown>) => promise.then(() => "ok", (error) => (error as { reason?: string; code?: string }).reason ?? (error as { code?: string }).code);
  for (const file of [join(root, "file-root"), join(root, "file-parent")]) {
    await writeFile(file, "");
    const over = configSchema.parse({ worktrees: { root: file.endsWith("parent") ? join(file, "trees") : file } });
    assert.equal(await outcome(check(over)), await outcome(create("HEAD", undefined, over)), file);
  }
});

test("checkWorktreeBase offline never fetches into a partial clone (#65)", { skip: !linux }, async (t) => {
  const { root, source } = await repo(t);
  await git(source, "config", "uploadpack.allowFilter", "true");
  const blob = await git(source, "rev-parse", "HEAD:tracked.txt");
  const clone = join(root, "partial");
  execFileSync("git", ["clone", "-q", "--no-local", "--filter=blob:none", "--no-checkout", `file://${source}`, clone],
    { env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))) });
  const packs = async () => (await readdir(join(clone, ".git", "objects", "pack"))).length;
  const before = await packs();
  const config = configSchema.parse({ worktrees: { root: join(root, "trees") } });
  await assert.rejects(checkWorktreeBase({ source: clone, base: blob, config, offline: true }), refusal("invalid_base"));
  assert.equal(await packs(), before, "the dry check fetched an object");
});
