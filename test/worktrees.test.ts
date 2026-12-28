import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { saveCleanupToken, useCleanupToken } from "../src/cleanup.ts";
import { configSchema, type Config } from "../src/config.ts";
import { checkWorktreeBase, cleanConfirmed, cleanWorktrees, createWorktree, type CleanEntry, type WorktreeRecord } from "../src/worktrees.ts";
import { acquireLock, snapshot } from "../src/policy.ts";
import { processIdentity, selfOwner } from "../src/owner.ts";
import { scanTrees } from "../src/process-scan.ts";
import { capture, compare, returnLinks, takeLinks, writeRestoreMd } from "../src/worktree-patches.ts";
import { fakeGit, HANG, LATE, lowLimits } from "./fake-git.ts";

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
    base_commit: head, base_ref: "refs/heads/main", created_at: 0, marker: "", placed: [],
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
  const clean = async (options: { dryRun?: boolean; days?: number; over?: Config } = {}) => {
    const now = Date.now() + (options.days ?? 0) * DAY;
    const activeConfig = options.over ?? config;
    const { entries, items } = await cleanWorktrees({ stateDir, config: activeConfig, now });
    if (options.dryRun || items.length === 0) return entries;
    const id = await saveCleanupToken(stateDir, "worktree-clean", items, now);
    const used = await useCleanupToken(stateDir, id, "worktree-clean", now);
    if ("reason" in used) throw new Error(used.reason);
    const result = await cleanConfirmed({ token: used.token.items, stateDir, config: activeConfig, now });
    if (result.refused) throw new Error(result.refused);
    const byPath = new Map<string, CleanEntry>();
    for (const item of result.removed) {
      byPath.set(item.path, { path: item.path, outcome: "removed", ...(item.branchKept && { why: "branch kept" }) });
    }
    for (const path of result.dropped) {
      byPath.set(path, { path, outcome: "dropped" });
    }
    for (const failure of result.failures) {
      byPath.set(failure.path, { path: failure.path, outcome: "kept", why: failure.reason });
    }
    return entries.map((entry) =>
      entry.outcome === "would remove" || entry.outcome === "would drop" ? (byPath.get(entry.path) ?? entry) : entry,
    );
  };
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

test("clean drops the record of a deleted worktree, lists unrecorded worktrees and bad records without removing them", { skip: !linux }, async (t) => {
  const { root, source, stateDir, create, outcome, branchExists, clean } = await cleaning(t);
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
  // A claim without its confirm folder is stranded; one with it belongs to that confirm.
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const stranded = await create("HEAD", "stranded-1");
  const claim = join(dir, `.pruning-stranded-1-${uuid(1)}.json`);
  await rename(join(dir, "stranded-1.json"), claim);
  const journaled = await create("HEAD", "journaled-1");
  await rename(join(dir, "journaled-1.json"), join(dir, `.pruning-journaled-1-${uuid(2)}.json`));
  await mkdir(join(stateDir, "worktree-patches", `confirm-${uuid(2)}`), { recursive: true });
  // Not worktrees: a plain folder, a dot name, a symlink, and a `.git` that is a folder.
  const agent = dirname(manual);
  await mkdir(join(agent, "plain"));
  await mkdir(join(agent, "clone", ".git"), { recursive: true });
  await mkdir(join(agent, ".hidden"));
  await writeFile(join(agent, ".hidden", ".git"), "gitdir: x");
  await symlink(manual, join(agent, "linked"));
  const locked = join(root, "trees", "locked", "agent");
  await mkdir(locked, { recursive: true });
  await chmod(locked, 0o000);
  const old = await create("HEAD", "old-1");

  const entries = await clean({ days: 30 });
  await chmod(locked, 0o700);
  const listed = (path: string) => entries.filter((entry) => entry.path === path).map(({ outcome, why }) => `${outcome} (${why})`);
  const none = ["kept (no record; check it and remove it by hand)"];
  assert.deepEqual(listed(manual), none);
  assert.deepEqual(listed(victim.path), none);
  assert.deepEqual(listed(stranded.path), [
    `kept (cleanup was interrupted; if none is running, move ${claim} back to stranded-1.json and preview again)`,
  ]);
  assert.deepEqual(listed(journaled.path), []);
  assert.deepEqual(listed(locked), ["kept (path unreadable)"]);
  assert.equal(entries.find(({ path }) => path === old.path)?.outcome, "removed");
  assert.deepEqual(new Set(entries.map(({ path }) => path)), new Set([locked, manual, old.path, stranded.path, victim.path]));
  assert.ok([manual, victim.path, stranded.path, journaled.path].every((path) => existsSync(path)));
  assert.deepEqual((await readdir(dir)).filter((name) => !name.startsWith(".pruning-")).sort(),
    ["badpath.json", "broken.json", "mismatch.json", "victim00-1.json"]);
});

test("clean: without its base, a branch counts as merged when another branch contains it", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create, commit, outcome, branchExists } = await cleaning(t);
  const tip = (path: string) => git(path, "rev-parse", "HEAD");
  // The base was a commit, so there is no base_ref.
  const detached = await create(await tip(source));
  await commit(detached.path);
  assert.equal(await outcome(detached.path), "kept (unmerged commits)");
  await git(source, "branch", "feature", await tip(detached.path));
  assert.equal(await outcome(detached.path, { dryRun: true }), "would remove");
  // The confirm asks again: the other branch is gone by then.
  const { items } = await cleanWorktrees({ stateDir, config, now: Date.now() });
  await git(source, "branch", "-D", "feature");
  assert.match((await cleanConfirmed({ token: items, stateDir, config, now: Date.now() })).refused ?? "", /reason no longer holds/);
  assert.ok(existsSync(detached.path));
  await git(source, "update-ref", "refs/remotes/origin/feature", await tip(detached.path));
  assert.equal(await outcome(detached.path), "removed (branch kept)");
  assert.equal(await branchExists(detached.branch), true);

  // The base branch was merged into main and deleted.
  await git(source, "branch", "topic");
  const landed = await create("topic");
  await commit(landed.path, "landed.txt");
  await git(source, "update-ref", "refs/heads/topic", await tip(landed.path));
  await git(source, "merge", "--no-ff", "-m", "merge", "topic");
  await git(source, "branch", "-D", "topic");
  assert.equal(await outcome(landed.path), "removed");
});

test("clean: another branch does not count when it is an agent's, when the base is there, or without commits", { skip: !linux }, async (t) => {
  const { source, create, commit, outcome } = await cleaning(t);
  const tip = (path: string) => git(path, "rev-parse", "HEAD");
  const base = await tip(source);
  const pushed = await create(base);
  await commit(pushed.path, "pushed.txt");
  await git(source, "update-ref", `refs/remotes/origin/${pushed.branch}`, await tip(pushed.path));
  // The remote's default branch is the agent's own, as after a first push to an empty repository.
  await git(source, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${pushed.branch}`);
  assert.equal(await outcome(pushed.path), "kept (unmerged commits)");

  const sibling = await create(base);
  await commit(sibling.path, "sibling.txt");
  await git(source, "branch", "agent/other", await tip(sibling.path));
  assert.equal(await outcome(sibling.path), "kept (unmerged commits)");

  const based = await create("main");
  await commit(based.path, "based.txt");
  await git(source, "branch", "feature", await tip(based.path));
  assert.equal(await outcome(based.path), "kept (unmerged commits)");

  const fresh = await create(base);
  assert.equal(await outcome(fresh.path), "kept (recent)");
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

async function treeHashes(dir: string): Promise<[string, string][]> {
  if (!existsSync(dir)) return [];
  const entries: [string, string][] = [];
  const walk = async (at: string, prefix: string) => {
    const names = (await readdir(at)).sort();
    for (const name of names) {
      const full = join(at, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(full);
      if (info.isDirectory()) {
        entries.push([rel, "dir"]);
        await walk(full, rel);
      } else if (info.isSymbolicLink()) {
        entries.push([rel, `link:${await readlink(full)}`]);
      } else {
        entries.push([rel, createHash("sha256").update(await readFile(full)).digest("hex")]);
      }
    }
  };
  await walk(dir, "");
  return entries;
}

const lockPathOf = async (path: string) => join(await git(path, "rev-parse", "--absolute-git-dir"), "agent-mcp.lock");

test("preview leaves worktrees and records byte-equal and writes no token", { skip: !linux }, async (t) => {
  const { source, stateDir, trees, config, create, commit } = await cleaning(t);
  const merged = await create();
  await commit(merged.path);
  await git(source, "merge", "--no-ff", "-m", "merge", merged.branch);
  const stale = await create();
  await rm(stale.path, { recursive: true });
  await git(source, "worktree", "prune");
  const dirty = await create();
  await writeFile(join(dirty.path, "untracked.txt"), "dirty");

  const recordsBefore = await treeHashes(join(stateDir, "worktrees"));
  const treesBefore = await treeHashes(trees);
  const stateBefore = (await readdir(stateDir)).sort();

  const { entries, items } = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY });
  assert.equal(entries.find((e) => e.path === merged.path)?.outcome, "would remove");
  assert.equal(entries.find((e) => e.path === stale.path)?.outcome, "would drop");
  assert.equal(entries.find((e) => e.path === dirty.path)?.outcome, "kept");
  assert.equal(items.length, 2);
  assert.equal(items.some((item) => "path" in item && item.path === dirty.path), false);
  assert.deepEqual(await treeHashes(join(stateDir, "worktrees")), recordsBefore);
  assert.deepEqual(await treeHashes(trees), treesBefore);
  assert.deepEqual((await readdir(stateDir)).sort(), stateBefore);
});

test("confirm happy path removes only listed items and drops stale-record-only preview", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create, commit, branchExists, records } = await cleaning(t);
  const merged = await create("HEAD", "merged00-1");
  await commit(merged.path);
  await git(source, "merge", "--no-ff", "-m", "merge", merged.branch);
  const later = await create("HEAD", "later000-1");

  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now: Date.now() });
  assert.equal(items.length, 1);
  // `later` becomes eligible after preview, but is not in items.
  const result = await cleanConfirmed({ token: items, stateDir, config, now });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed, [{ path: merged.path, branchKept: false }]);
  assert.deepEqual(result.dropped, []);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.leftClaims, []);
  assert.ok(!existsSync(merged.path));
  assert.equal(await branchExists(merged.branch), false);
  assert.ok(existsSync(later.path));
  assert.deepEqual(await records(), ["later000-1.json"]);

  // Stale-record-only preview
  const gone = await create("HEAD", "gone0000-1");
  await rm(gone.path, { recursive: true });
  await git(source, "worktree", "prune");
  const stalePreview = await cleanWorktrees({ stateDir, config, now: Date.now() });
  const staleOnly = stalePreview.items.filter((item) => "path" in item && item.path === gone.path);
  assert.equal(staleOnly.length, 1);
  const dropResult = await cleanConfirmed({ token: staleOnly, stateDir, config, now: Date.now() });
  assert.equal(dropResult.refused, undefined);
  assert.deepEqual(dropResult.dropped, [gone.path]);
  assert.equal(await branchExists(gone.branch), true);
  assert.ok(!existsSync(join(stateDir, "worktrees", "gone000-1.json")));
  assert.ok(!existsSync(join(stateDir, "worktrees", "gone0000-1.json")));
});

test("confirm refuses on new commit, edited file, re-added path, and changed record", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create, commit, records } = await cleaning(t);
  const now = Date.now() + 30 * DAY;

  // 1. New commit
  const committed = await create("HEAD", "commit00-1");
  const p1 = await cleanWorktrees({ stateDir, config, now });
  await commit(committed.path);
  const r1 = await cleanConfirmed({ token: p1.items, stateDir, config, now });
  assert.ok(r1.refused);
  assert.ok(existsSync(committed.path));

  // 2. Edited file
  const edited = await create("HEAD", "edited00-1");
  const p2 = await cleanWorktrees({ stateDir, config, now });
  await writeFile(join(edited.path, "tracked.txt"), "dirty\n");
  const r2 = await cleanConfirmed({ token: p2.items.filter((i) => "path" in i && i.path === edited.path), stateDir, config, now });
  assert.ok(r2.refused);
  assert.ok(existsSync(edited.path));

  // 3. Re-added path
  const readded = await create("HEAD", "readd000-1");
  const p3 = await cleanWorktrees({ stateDir, config, now });
  await git(source, "worktree", "remove", readded.path);
  await git(source, "worktree", "add", readded.path, readded.branch);
  const r3 = await cleanConfirmed({ token: p3.items.filter((i) => "path" in i && i.path === readded.path), stateDir, config, now });
  assert.ok(r3.refused);
  assert.ok(existsSync(readded.path));

  // 4. Changed record
  const changed = await create("HEAD", "change00-1");
  const p4 = await cleanWorktrees({ stateDir, config, now });
  const recPath = join(stateDir, "worktrees", "change00-1.json");
  await writeFile(recPath, `${await readFile(recPath, "utf8")} `);
  const r4 = await cleanConfirmed({ token: p4.items.filter((i) => "path" in i && i.path === changed.path), stateDir, config, now });
  assert.ok(r4.refused);
  assert.ok(existsSync(changed.path));
  assert.equal((await records()).length, 4);
});

test("confirm refuses when an outside lock is held on the 2nd worktree and releases its own 1st lock", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const first = await create("HEAD", "aaaa0000-1");
  const second = await create("HEAD", "bbbb0000-1");
  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(items.length, 2);

  const liveLock = await lockPathOf(second.path);
  const owner = { pid: process.pid, start_time: processIdentity(process.pid)!.start_time, run_id: "outside" };
  await writeFile(liveLock, JSON.stringify(owner));

  const result = await cleanConfirmed({ token: items, stateDir, config, now });
  assert.ok(result.refused);
  assert.deepEqual(result.removed, []);
  assert.ok(existsSync(first.path));
  assert.ok(existsSync(second.path));
  assert.ok(!existsSync(await lockPathOf(first.path)), "1st lock taken by confirm must be released");
  assert.ok(existsSync(liveLock), "outside lock on 2nd worktree must remain");
});

test("confirm never deletes a replacement record written after the check", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const wt = await create("HEAD", "replwt00-1");
  const stale = await create("HEAD", "replst00-1");
  await rm(stale.path, { recursive: true });
  await git(source, "worktree", "prune");

  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(items.length, 2);

  const wtRecord = join(stateDir, "worktrees", "replwt00-1.json");
  const staleRecord = join(stateDir, "worktrees", "replst00-1.json");
  const result = await cleanConfirmed({
    token: items,
    stateDir,
    config,
    now,
    hooks: {
      afterCheck: async () => {
        await writeFile(wtRecord, "{\"replacement\":\"wt\"}");
        await writeFile(staleRecord, "{\"replacement\":\"stale\"}");
      },
    },
  });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed, [{ path: wt.path, branchKept: false }]);
  assert.deepEqual(result.dropped, [stale.path]);
  assert.equal(await readFile(wtRecord, "utf8"), "{\"replacement\":\"wt\"}");
  assert.equal(await readFile(staleRecord, "utf8"), "{\"replacement\":\"stale\"}");
});

test("confirm partial failure: 2nd of 3 fails, 1st and 3rd removed, stale record dropped, all locks released", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const w1 = await create("HEAD", "part1000-1");
  const w2 = await create("HEAD", "part2000-1");
  const w3 = await create("HEAD", "part3000-1");
  const stale = await create("HEAD", "partst00-1");
  await rm(stale.path, { recursive: true });
  await git(source, "worktree", "prune");

  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(items.length, 4);

  const lock2 = await lockPathOf(w2.path);
  const result = await cleanConfirmed({
    token: items,
    stateDir,
    config,
    now,
    hooks: {
      afterCheck: async () => {
        await writeFile(join(w2.path, "dirty.txt"), "dirty");
      },
    },
  });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed.map((r) => r.path), [w1.path, w3.path]);
  assert.deepEqual(result.dropped, [stale.path]);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.path, w2.path);
  assert.deepEqual(result.leftClaims, []);
  assert.ok(!existsSync(w1.path));
  assert.ok(existsSync(w2.path));
  assert.ok(!existsSync(w3.path));
  assert.ok(existsSync(join(stateDir, "worktrees", "part2000-1.json")));
  assert.ok(!existsSync(join(stateDir, "worktrees", "partst00-1.json")));
  assert.ok(!existsSync(lock2), "lock on failed 2nd worktree must be released");
});

test("preview lists stale lock for removal and keeps live lock", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const busy = await create("HEAD", "busy0000-1");
  const stale = await create("HEAD", "stale000-1");
  const live = { pid: process.pid, start_time: processIdentity(process.pid)!.start_time, run_id: "live" };
  await writeFile(await lockPathOf(busy.path), JSON.stringify(live));
  await writeFile(await lockPathOf(stale.path), JSON.stringify({ ...live, start_time: "0" }));

  const now = Date.now() + 30 * DAY;
  const { entries, items } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(entries.find((e) => e.path === busy.path)?.outcome, "kept");
  assert.equal(entries.find((e) => e.path === busy.path)?.why, "in use");
  assert.equal(entries.find((e) => e.path === stale.path)?.outcome, "would remove");
  assert.deepEqual(items.map((i) => "path" in i && i.path), [stale.path]);

  const result = await cleanConfirmed({ token: items, stateDir, config, now });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed, [{ path: stale.path, branchKept: false }]);
  assert.ok(existsSync(busy.path));
  assert.ok(!existsSync(stale.path));
});

test("confirm refuses swapped clean worktree moved into path after check; both survive", { skip: !linux }, async (t) => {
  const { root, source, stateDir, config, create } = await cleaning(t);
  const target = await create("HEAD", "swap1000-1");
  const other = await create("HEAD", "swap2000-1");
  const away = join(root, "moved-away");

  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  const listed = items.filter((i) => "path" in i && i.path === target.path);
  assert.equal(listed.length, 1);

  const result = await cleanConfirmed({
    token: listed,
    stateDir,
    config,
    now,
    hooks: {
      afterCheck: async () => {
        await git(source, "worktree", "move", target.path, away);
        await git(source, "worktree", "move", other.path, target.path);
      },
    },
  });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed, []);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.path, target.path);
  assert.ok(existsSync(away), "original worktree moved away must survive");
  assert.ok(existsSync(target.path), "swapped worktree at path must survive");
  assert.ok(existsSync(join(stateDir, "worktrees", "swap1000-1.json")));
});

test("confirm reports claim path when record unlink fails after removal, and continues", {
  skip: !linux || process.getuid?.() === 0,
}, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const w1 = await create("HEAD", "unlk1000-1");
  const w2 = await create("HEAD", "unlk2000-1");
  const recordsFolder = join(stateDir, "worktrees");
  t.after(async () => {
    await chmod(recordsFolder, 0o700).catch(() => {});
  });

  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(items.length, 2);

  const result = await cleanConfirmed({
    token: items,
    stateDir,
    config,
    now,
    hooks: {
      afterCheck: async () => {
        await chmod(recordsFolder, 0o555);
      },
    },
  });
  await chmod(recordsFolder, 0o700);
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed.map((r) => r.path), [w1.path, w2.path]);
  assert.equal(result.leftClaims.length, 2);
  assert.ok(result.leftClaims.every((c) => c.startsWith(recordsFolder) && existsSync(c)));
  assert.ok(!existsSync(w1.path));
  assert.ok(!existsSync(w2.path));
});

test("confirm refuses worktree made dirty after check and keeps the file", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const wt = await create("HEAD", "dirty000-1");
  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(items.length, 1);

  const lock = await lockPathOf(wt.path);
  const file = join(wt.path, "unsaved.txt");
  const result = await cleanConfirmed({
    token: items,
    stateDir,
    config,
    now,
    hooks: {
      afterCheck: async () => {
        await writeFile(file, "keep me");
      },
    },
  });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed, []);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.path, wt.path);
  assert.equal(await readFile(file, "utf8"), "keep me");
  assert.ok(!existsSync(lock), "lock must be released");
});

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  test(`#225 O3: preview and confirmation keep an edit hidden by ${flag}`, { skip: !linux }, async (t) => {
    const { stateDir, config, create, records } = await cleaning(t);
    const wt = await create("HEAD", "hidden-edit");
    const args = { stateDir, config, now: Date.now() + 30 * DAY };
    const { items } = await cleanWorktrees(args);
    assert.equal(items.length, 1);
    const lock = await lockPathOf(wt.path);
    const file = join(wt.path, "tracked.txt");
    const result = await cleanConfirmed({ ...args, token: items, hooks: {
      afterCheck: async () => {
        await git(wt.path, "update-index", `--${flag}`, "tracked.txt");
        await writeFile(file, "hidden edit\n");
      },
    } });
    assert.equal(await readFile(file, "utf8"), "hidden edit\n");
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.failures, [{ path: wt.path, reason: "index flags" }]);
    assert.deepEqual(await records(), ["hidden-edit.json"]);
    assert.ok(!existsSync(lock));
    const previews = await Promise.all([cleanWorktrees(args), cleanWorktrees({ ...args, includeDirty: true })]);
    for (const preview of previews) {
      assert.deepEqual(preview.entries, [{ path: wt.path, outcome: "kept", why: "index flags" }]);
      assert.deepEqual(preview.items, []);
    }
  });
}

test("#225 O3: a sparse checkout is removable once the skip-worktree path is absent", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  await mkdir(join(source, "excluded"));
  await writeFile(join(source, "excluded", "file"), "committed\n");
  await git(source, "add", "excluded");
  await git(source, "commit", "-m", "add excluded file");
  const wt = await create();
  await git(wt.path, "sparse-checkout", "set", "--no-cone", "/tracked.txt");
  assert.match(await git(wt.path, "ls-files", "-v"), /^S excluded\/file$/m);
  assert.ok(!existsSync(join(wt.path, "excluded", "file")));
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  await mkdir(join(wt.path, "excluded"));
  const present = join(wt.path, "excluded", "file");
  await writeFile(present, "committed\n");
  assert.deepEqual((await cleanWorktrees(args)).entries, [{ path: wt.path, outcome: "kept", why: "index flags" }]);
  assert.equal(await readFile(present, "utf8"), "committed\n");
  await rm(present);
  const { items } = await cleanWorktrees(args);
  assert.equal(items.length, 1);
  const result = await cleanConfirmed({ ...args, token: items });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.removed.map(({ path }) => path), [wt.path]);
  assert.ok(!existsSync(wt.path));
  assert.equal(await readFile(join(source, "excluded", "file"), "utf8"), "committed\n");
});

test("#225 O4: late untracked work survives status.showUntrackedFiles=no", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  await git(source, "config", "status.showUntrackedFiles", "no");
  const wt = await create();
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees(args);
  assert.equal(items.length, 1);
  const lock = await lockPathOf(wt.path);
  const file = join(wt.path, "late.txt");
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterCheck: () => writeFile(file, "keep me"),
  } });
  assert.equal(await readFile(file, "utf8"), "keep me");
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.failures, [{ path: wt.path, reason: "uncommitted changes" }]);
  assert.ok(!existsSync(lock));
});

test("#225 O4: a process entering a clean worktree after the first check keeps it", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const wt = await create();
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees(args);
  assert.equal(items.length, 1);
  const lock = await lockPathOf(wt.path);
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterCheck: async () => {
      const child = spawn(process.execPath, ["-e", 'process.send("ready"); setInterval(() => {}, 60000)'], {
        cwd: wt.path, stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      t.after(() => { child.kill(); });
      await once(child, "message");
    },
  } });
  assert.equal(await readFile(join(wt.path, "tracked.txt"), "utf8"), "tracked\n");
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.failures, [{ path: wt.path, reason: "in use by a process" }]);
  assert.ok(!existsSync(lock));
});

test("#225 O4: confirmation can run from inside the clean worktree", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const wt = await create();
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees(args);
  assert.equal(items.length, 1);
  const script = `import { cleanConfirmed } from ${JSON.stringify(new URL("../src/worktrees.ts", import.meta.url).href)};
    console.log(JSON.stringify(await cleanConfirmed(JSON.parse(process.argv[1]))));`;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script,
    JSON.stringify({ ...args, token: items })], { cwd: wt.path });
  assert.deepEqual(JSON.parse(stdout).removed.map(({ path }: { path: string }) => path), [wt.path]);
  assert.ok(!existsSync(wt.path));
  assert.equal(await readFile(join(source, "tracked.txt"), "utf8"), "tracked\n");
});

for (const changed of ["first", "second"] as const) {
  test(`#225 O4: a late edit in the ${changed} dirty worktree survives and cleanup continues`, { skip: !linux }, async (t) => {
    const { source, stateDir, config, create, records } = await cleaning(t);
    const first = await create("HEAD", "dirty-01");
    const second = await create("HEAD", "dirty-02");
    const clean = await create("HEAD", "clean-01");
    for (const wt of [first, second]) await writeFile(join(wt.path, "work"), "saved in patch");
    const args = { stateDir, config, now: Date.now() + 30 * DAY };
    const { items } = await cleanWorktrees({ ...args, includeDirty: true });
    assert.deepEqual(items.map(({ kind }) => kind), ["remove-dirty", "remove-dirty", "remove"]);
    const locks = await Promise.all([first, second, clean].map(wt => lockPathOf(wt.path)));
    const kept = changed === "first" ? first : second;
    const keptId = changed === "first" ? "dirty-01" : "dirty-02";
    const other = changed === "first" ? second : first;
    const edit = async (runId: string) => {
      const parent = dirname(kept.path);
      const name = (await readdir(parent)).find(n => n.startsWith(`.agent-mcp-removing-${runId}-`));
      assert.ok(name);
      await writeFile(join(parent, name, "work"), "late edit");
    };
    const result = await cleanConfirmed({ ...args, token: items, hooks: {
      afterMove: id => { if (changed === "first" && id === "dirty-02") return edit("dirty-01"); },
      afterRemove: id => { if (changed === "second" && id === "dirty-01") return edit("dirty-02"); },
    } });
    assert.equal(await readFile(join(kept.path, "work"), "utf8"), "late edit");
    assert.equal(result.refused, undefined);
    assert.deepEqual(result.removed.map(({ path }) => path), [other.path, clean.path]);
    assert.equal(result.failures[0]?.path, kept.path);
    assert.match(result.failures[0]?.reason ?? "", /changed during cleanup.*work can't be saved exactly/);
    assert.equal(result.failures.length, 1);
    assert.deepEqual(result.leftClaims, []);
    assert.deepEqual(result.leftLocks, []);
    assert.deepEqual(await records(), [`${keptId}.json`]);
    assert.ok(!existsSync(other.path) && !existsSync(clean.path));
    assert.ok(locks.every(lock => !existsSync(lock)));
    const base = join(stateDir, "worktree-patches");
    const [journal] = await readdir(base);
    assert.ok(existsSync(join(base, journal, "done")));
    assert.ok(!existsSync(join(base, journal, `removing-${keptId}`)));
    assert.match(await readFile(join(base, journal, keptId, "worktree.patch"), "utf8"), /saved in patch/);
    assert.equal(await readFile(join(source, "tracked.txt"), "utf8"), "tracked\n");
  });
}

/** A fixed set of trees in every state the default preview reports, for comparing outputs across versions (#182 O1). */
async function o1Fixture(t: TestContext) {
  const context = await cleaning(t);
  const { create, commit, source } = context;
  const merged = await create("HEAD", "o1-merged-x");
  await commit(merged.path);
  await git(source, "merge", "--no-ff", "-m", "merge", merged.branch);
  await create("HEAD", "o1-recent-x");
  await commit((await create("HEAD", "o1-unmerged-x")).path, "unmerged.txt");
  await writeFile(join((await create("HEAD", "o1-modified-x")).path, "tracked.txt"), "edited\n");
  await writeFile(join((await create("HEAD", "o1-untracked-x")).path, "new.txt"), "new");
  const ignored = await create("HEAD", "o1-ignored-x");
  await mkdir(join(ignored.path, "build"));
  await writeFile(join(ignored.path, "build", "out.bin"), "x");
  const gone = await create("HEAD", "o1-gone-x");
  await git(source, "worktree", "remove", "--force", gone.path);
  const mask = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(context.root, "<root>")
    .replace(/"sha256":"[0-9a-f]{64}"/g, '"sha256":"<sha>"').replace(/"head":"[0-9a-f]{40,64}"/g, '"head":"<head>"'));
  return { ...context, mask };
}

// Taken once from the #186 code (main at 5e963ac), before #182 changed the preview; #190 adds the ignored-files why.
const O1_EXPECTED = {
  entries: [
    { path: "<root>/trees/myrepo/agent/implement-o1-merge", outcome: "would remove" },
    { path: "<root>/trees/myrepo/agent/implement-o1-recen", outcome: "would remove" },
    { path: "<root>/trees/myrepo/agent/implement-o1-unmer", outcome: "kept", why: "unmerged commits" },
    { path: "<root>/trees/myrepo/agent/implement-o1-modif", outcome: "kept", why: "uncommitted changes" },
    { path: "<root>/trees/myrepo/agent/implement-o1-untra", outcome: "kept", why: "uncommitted changes" },
    { path: "<root>/trees/myrepo/agent/implement-o1-ignor", outcome: "would remove", why: "1 ignored: build/" },
    { path: "<root>/trees/myrepo/agent/implement-o1-gone-", outcome: "would drop" },
  ],
  items: [
    { kind: "remove", run_id: "o1-merged-x", path: "<root>/trees/myrepo/agent/implement-o1-merge", sha256: "<sha>", head: "<head>", reason: "merged" },
    { kind: "remove", run_id: "o1-recent-x", path: "<root>/trees/myrepo/agent/implement-o1-recen", sha256: "<sha>", head: "<head>", reason: "abandoned" },
    { kind: "remove", run_id: "o1-ignored-x", path: "<root>/trees/myrepo/agent/implement-o1-ignor", sha256: "<sha>", head: "<head>", reason: "abandoned" },
    { kind: "drop", run_id: "o1-gone-x", path: "<root>/trees/myrepo/agent/implement-o1-gone-", sha256: "<sha>" },
  ],
};

test("#182 O1: without --include-dirty the preview is what #186 printed", { skip: !linux }, async (t) => {
  const { stateDir, config, mask } = await o1Fixture(t);
  const preview = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY });
  assert.deepEqual(mask(preview), O1_EXPECTED);
});

/** One removable tree with extra ignore rules and the given files, previewed alone (#190). Its record is an old one, without `placed`. */
async function ignoredPreview(t: TestContext, files: string[],
  { exclude = [] as string[], worktrees = {}, arm = () => {} } = {}) {
  const context = await cleaning(t, worktrees);
  await writeFile(join(context.source, ".git", "info", "exclude"), exclude.join("\n") + "\n");
  const made = await context.create("HEAD", "ignored0-1");
  const record = join(context.stateDir, "worktrees", "ignored0-1.json");
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), placed: undefined }));
  const preview = () => cleanWorktrees({ stateDir: context.stateDir, config: context.config, now: Date.now() + 30 * DAY });
  const { items: before } = await preview();
  for (const file of files) {
    await mkdir(dirname(join(made.path, file)), { recursive: true });
    await writeFile(join(made.path, file), "x");
  }
  arm();
  const after = await preview();
  assert.equal(before.length, 1);
  assert.deepEqual(after.items, before, "the token item is unchanged (#190 O3)");
  assert.equal(after.entries[0]?.outcome, "would remove");
  return after.entries[0]?.why;
}

const linked = { copy: [".env"], symlink: ["node_modules"] };

test("#190 O1: the preview names ignored files, without configured copies and links", { skip: !linux }, async (t) => {
  assert.equal(await ignoredPreview(t, ["build/out.bin", "notes.db", ".env", "node_modules/pkg/index.js"],
    { exclude: ["notes.db"], worktrees: linked }), "2 ignored: build/, notes.db");
});

test("#190 O1: more than three ignored names show three and an ellipsis", { skip: !linux }, async (t) => {
  assert.equal(await ignoredPreview(t, ["a.log", "b.log", "c.log", "d.log", "e.log"], { exclude: ["*.log"] }),
    "5 ignored: a.log, b.log, c.log, …");
});

test("#190 O1: a configured copy inside an ignored folder is left out, its siblings are not", { skip: !linux }, async (t) => {
  const options = { exclude: ["cache/"], worktrees: { copy: ["cache/.env"] } };
  assert.equal(await ignoredPreview(t, ["cache/.env"], options), undefined);
  assert.equal(await ignoredPreview(t, ["cache/.env", "cache/db"], options), "1 ignored: cache/db");
});

test("#190 O1: control characters in a name are escaped on one line", { skip: !linux }, async (t) => {
  const why = await ignoredPreview(t, ["evil\x1b[31m\nx.log"], { exclude: ["*.log"] });
  assert.equal(why, "1 ignored: evil\\u001b[31m\\u000ax.log");
});

test("#190 O2: a tree whose only ignored files are configured copies and links previews as before", { skip: !linux }, async (t) => {
  assert.equal(await ignoredPreview(t, [".env", "node_modules/pkg/index.js"], { worktrees: linked }), undefined);
  assert.equal(await ignoredPreview(t, []), undefined);
});

test("#190 O3: a failed listing keeps the tree removable and says the list is missing", { skip: !linux }, async (t) => {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-git-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(join(bin, "git"), `#!/bin/sh\nfor a; do [ "$a" = --directory ] && exit 1; done\nexec '${real}' "$@"\n`, { mode: 0o700 });
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  const arm = () => { process.env.PATH = `${bin}:${path}`; };
  assert.equal(await ignoredPreview(t, ["build/out.bin"], { arm }), "ignored files not listed");
});

test("#190: a character above U+FFFF is escaped whole", { skip: !linux }, async (t) => {
  assert.equal(await ignoredPreview(t, ["\u{e0001}.log"], { exclude: ["*.log"] }), "1 ignored: \\u{e0001}.log");
});

/** One removable tree with a placed copy, a copy in an ignored folder and a link, and a config that no longer names them. */
async function placedTree(t: TestContext) {
  const context = await cleaning(t, { copy: [".env", "build/local.env", "missing.env"], symlink: ["node_modules"] });
  const { root, source, stateDir, create } = context;
  await writeFile(join(source, ".env"), "SECRET=1\n");
  await mkdir(join(source, "build"));
  await writeFile(join(source, "build", "local.env"), "SECRET=2\n");
  await mkdir(join(source, "node_modules"));
  const made = await create("HEAD", "placed00-1");
  const file = join(stateDir, "worktrees", "placed00-1.json");
  const config = configSchema.parse({ worktrees: { root: join(root, "trees") } });
  const preview = async () => (await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY })).entries
    .map(({ outcome, why }) => `${outcome}${why ? ` (${why})` : ""}`);
  return { ...context, made, file, preview };
}

test("the record says what was placed, and the preview leaves out only what is still untouched", { skip: !linux }, async (t) => {
  const { source, made, file, preview } = await placedTree(t);
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.deepEqual((JSON.parse(await readFile(file, "utf8")) as WorktreeRecord).placed, [
    { path: ".env", sha256: digest("SECRET=1\n") },
    { path: "build/local.env", sha256: digest("SECRET=2\n") },
    { path: "node_modules", link: join(source, "node_modules") },
  ]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await preview(), ["would remove"], "the config no longer names them, the record does");

  await writeFile(join(source, ".env"), "SECRET=changed in the source\n");
  assert.deepEqual(await preview(), ["would remove"], "only the worktree's own copy counts");
  await writeFile(join(made.path, ".env"), "SECRET=edited by the child\n");
  assert.deepEqual(await preview(), ["would remove (1 ignored: .env)"]);
  await rm(join(made.path, "node_modules"));
  await symlink(join(source, "build"), join(made.path, "node_modules"));
  assert.deepEqual(await preview(), ["would remove (2 ignored: .env, node_modules)"]);
});

test("a record without placed files uses the config lists as before", { skip: !linux }, async (t) => {
  const { config, stateDir, made, file, preview } = await placedTree(t);
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), placed: undefined }));
  await writeFile(join(made.path, ".env"), "SECRET=edited by the child\n");
  assert.deepEqual(await preview(), ["would remove (3 ignored: .env, build/, node_modules)"]);
  const { entries } = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY });
  assert.deepEqual(entries, [{ path: made.path, outcome: "would remove" }]);
});

test("a record with an invalid placed list is ignored, and its worktree stays", { skip: !linux }, async (t) => {
  const { outcome, made, file, preview } = await placedTree(t);
  const record = JSON.parse(await readFile(file, "utf8")) as WorktreeRecord;
  const hash = "0".repeat(64);
  const bad: unknown[] = [
    null, {}, "x", [null], [{ path: ".env" }], [{ path: ".env", link: "/x", sha256: hash }], [{ sha256: hash }],
    ...["../x", "a/../../x", "/x", "", ".git", ".git/config", "a\0b", 1].map((path) => [{ path, sha256: hash }]),
    ...["relative", "/a\0b", "", null].map((link) => [{ path: ".env", link }]),
    ...["0", hash.slice(1), `${hash}\n`, "g".repeat(64), 1].map((sha256) => [{ path: ".env", sha256 }]),
  ];
  for (const placed of bad) {
    await writeFile(file, JSON.stringify({ ...record, placed }));
    assert.deepEqual(await preview(), ["kept (no record; check it and remove it by hand)"], JSON.stringify(placed));
  }
  assert.equal(await outcome(made.path, { days: 30 }), "kept (no record; check it and remove it by hand)");
  assert.ok(existsSync(join(made.path, ".env")));
});

test("#182 O1: a clean-tree token refuses once the tree became dirty, and the work stays", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const made = await create();
  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now });
  assert.deepEqual(items.map((item) => item.kind), ["remove"]);
  await writeFile(join(made.path, "late.txt"), "late work");
  const result = await cleanConfirmed({ token: items, stateDir, config, now });
  assert.deepEqual(result.removed, []);
  assert.equal(await readFile(join(made.path, "late.txt"), "utf8"), "late work");
});

test("#182 O2: --include-dirty previews a dirty tree with its counts and binds both patch digests", { skip: !linux }, async (t) => {
  const { stateDir, config, create, commit, source, root } = await cleaning(t);
  const dirty = await create("HEAD", "o2-dirty-x");
  await writeFile(join(dirty.path, "tracked.txt"), "staged\n");
  await git(dirty.path, "add", "tracked.txt");
  await writeFile(join(dirty.path, "tracked.txt"), "staged then edited\n");
  const binary = Buffer.from([0, 255, 42]);
  await writeFile(join(dirty.path, "new.txt"), binary);
  const unmerged = await create("HEAD", "o2-unmerged-x");
  await commit(unmerged.path, "unmerged.txt");
  await writeFile(join(unmerged.path, "tracked.txt"), "edited\n");
  const ignored = await create("HEAD", "o2-ignored-x");
  await writeFile(join(ignored.path, "tracked.txt"), "edited\n");
  await writeFile(join(ignored.path, ".env"), "SECRET=1\n");
  const now = Date.now() + 30 * DAY;
  const status = async () => git(source, "-C", dirty.path, "status", "--porcelain");
  const objects = () => readdir(join(source, ".git", "objects"), { recursive: true }).then(names => names.sort());
  const beforeObjects = await objects();
  const before = await status();

  const plain = await cleanWorktrees({ stateDir, config, now });
  assert.deepEqual(plain.entries.map(({ outcome, why }) => `${outcome} (${why})`),
    ["kept (uncommitted changes)", "kept (uncommitted changes)", "kept (uncommitted changes)"]);
  assert.deepEqual(plain.items, []);

  const { entries, items } = await cleanWorktrees({ stateDir, config, now, includeDirty: true });
  assert.deepEqual(entries.map(({ outcome, why }) => `${outcome} (${why})`),
    ["would remove (dirty) (1 staged, 1 unstaged, 1 untracked)", "kept (unmerged commits)", "kept (ignored files)"]);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.ok(item.kind === "remove-dirty");
  assert.equal(item.path, dirty.path);
  assert.equal(item.reason, "abandoned");
  assert.match(item.staged_sha256, /^[0-9a-f]{64}$/);
  assert.match(item.worktree_sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(item.staged_sha256, item.worktree_sha256);
  // The preview changes nothing: same status, and no scratch or patch folder is left.
  assert.equal(await status(), before);
  assert.deepEqual(await readdir(join(stateDir, "worktree-patches")), []);
  assert.ok(!(await readdir(root)).some((name) => name.startsWith(".scratch") || name.startsWith(".preview")));
  assert.deepEqual(await objects(), beforeObjects);
  const index = await git(dirty.path, "ls-files", "-s");
  const confirmed = await cleanConfirmed({ token: items, stateDir, config, now });
  assert.equal(confirmed.refused, undefined);
  const patches = confirmed.removed[0].patches!;
  assert.equal((await stat(patches)).mode & 0o777, 0o700);
  assert.match(await readFile(join(patches, "restore.md"), "utf8"), new RegExp(item.head));
  assert.deepEqual(await objects(), beforeObjects);
  for (const name of ["staged.patch", "worktree.patch", "restore.md"]) assert.equal((await stat(join(patches, name))).mode & 0o777, 0o600);
  const restored = join(root, "restored");
  await git(source, "worktree", "add", "--detach", restored, item.head);
  await git(restored, "apply", "--index", join(patches, "staged.patch"));
  await git(restored, "apply", join(patches, "worktree.patch"));
  assert.equal(await git(restored, "ls-files", "-s"), index);
  assert.equal(await readFile(join(restored, "tracked.txt"), "utf8"), "staged then edited\n");
  assert.deepEqual(await readFile(join(restored, "new.txt")), binary);
  assert.deepEqual((await readdir(restored)).sort(), [".git", ".gitignore", "new.txt", "tracked.txt"]);
});

test("#225 O5: an invalid journal keeps its claims and allows unrelated preview items", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const ordinary = await create("HEAD", "ordinary-invalid");
  const claimed = await create("HEAD", "claimed-invalid");
  const now = Date.now() + 30 * DAY;
  const patches = join(stateDir, "worktree-patches");
  const open = "confirm-00000000-0000-4000-8000-000000000001";
  const done = "confirm-00000000-0000-4000-8000-000000000002";
  const empty = "confirm-00000000-0000-4000-8000-000000000003";
  for (const name of [open, done, empty]) await mkdir(join(patches, name), { recursive: true });
  await writeFile(join(patches, open, "journal.json"), '{"items":[]}');
  await writeFile(join(patches, done, "journal.json"), '{"items":[]}');
  await writeFile(join(patches, done, "done"), "");
  await mkdir(join(patches, "not-a-journal"));
  const records = join(stateDir, "worktrees");
  const claim = join(records, ".pruning-claimed-invalid-00000000-0000-4000-8000-000000000001.json");
  await rename(join(records, "claimed-invalid.json"), claim);
  for (const includeDirty of [false, true]) {
    const { entries, items } = await cleanWorktrees({ stateDir, config, now, includeDirty });
    assert.deepEqual(entries.map(({ path, outcome }) => ({ path, outcome })), [
      { path: join(patches, open), outcome: "kept" }, { path: ordinary.path, outcome: "would remove" },
    ]);
    assert.match(entries[0]?.why ?? "", /inspect journal.json/);
    assert.deepEqual(items.map(item => item.kind), ["remove"]);
  }
  assert.ok(existsSync(claim));
  assert.equal(await readFile(join(claimed.path, "tracked.txt"), "utf8"), "tracked\n");
});

test("#182 a changed dirty binding refuses the whole batch before claiming", { skip: !linux }, async t => {
  const { create, stateDir, config, records } = await cleaning(t);
  const clean = await create("HEAD", "clean-bind");
  const dirty = await create("HEAD", "dirty-bind");
  const file = join(dirty.path, "work");
  await writeFile(file, "a");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees({ ...args, includeDirty: true });
  const token = items.map(i => i.kind === "remove-dirty" ? { ...i, staged_sha256: "0".repeat(64) } : i);
  assert.match((await cleanConfirmed({ ...args, token })).refused!, /digest changed/);
  await writeFile(file, "b");
  assert.match((await cleanConfirmed({ ...args, token: items })).refused!, /digest changed/);
  assert.ok(existsSync(clean.path));
  const patches = join(stateDir, "worktree-patches");
  assert.deepEqual(await readdir(patches), []);
  await rm(patches, { recursive: true });
  await symlink(clean.path, patches);
  assert.match((await cleanConfirmed({ ...args, token: items })).refused!, /state directory inside a worktree/);
  await rm(patches);
  await git(dirty.path, "commit", "--allow-empty", "-m", "same tree");
  assert.match((await cleanConfirmed({ ...args, token: items })).refused!, /HEAD changed/);
  assert.deepEqual((await records()).sort(), ["clean-bind.json", "dirty-bind.json"]);
});

for (const change of ["cwd", "fd", "ignored", "failed put-back"]) {
  test(`#182 post-move ${change} rolls back`, { skip: !linux }, async t => {
    const { create, stateDir, config, records } = await cleaning(t);
    const dirty = await create("HEAD", "dirty-move");
    await writeFile(join(dirty.path, "work"), "keep me");
    const args = { stateDir, config, now: Date.now() + 30 * DAY };
    const { items } = await cleanWorktrees({ ...args, includeDirty: true });
    const result = await cleanConfirmed({ ...args, token: items, hooks: {
      afterMove: async id => {
        const parent = dirname(dirty.path);
        const to = join(parent, (await readdir(parent)).find(n => n.startsWith(`.agent-mcp-removing-${id}-`))!);
        if (change === "ignored" || change === "failed put-back") {
          await writeFile(join(to, ".env"), "late");
          if (change === "failed put-back") await writeFile(join(stateDir, "worktrees", id + ".json"), "replacement");
          return;
        }
        const child = spawn(process.execPath, ["-e",
          'if (process.argv[1]) require("fs").openSync(process.argv[1],"r"); process.send("ready"); setInterval(()=>{},60000)',
          ...(change === "fd" ? [join(to, "work")] : [])], { cwd: change === "cwd" ? to : dirname(to), stdio: ["ignore", "ignore", "ignore", "ipc"] });
        t.after(() => { child.kill(); });
        await once(child, "message");
      },
    } });
    assert.match(result.refused!, change === "cwd" || change === "fd" ? /in use by a process/ : /ignored files/);
    assert.equal(await readFile(join(dirty.path, "work"), "utf8"), "keep me");
    const base = join(stateDir, "worktree-patches");
    const [journal] = await readdir(base);
    assert.equal(existsSync(join(base, journal, "done")), change !== "failed put-back");
    assert.equal(result.leftClaims.length, change === "failed put-back" ? 1 : 0);
    if (change !== "failed put-back") assert.deepEqual(await records(), ["dirty-move.json"]);
  });
}

test("#182 a locked second move restores the first tree and all claims including a gone repository", { skip: !linux }, async t => {
  const { create, stateDir, config, records } = await cleaning(t);
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const other = await repo(t);
  const gone = await createWorktree({ source: other.source, base: "HEAD", runId: "gone-repo", kind: "implement", config, stateDir });
  await rm(gone.path, { recursive: true });
  await rm(other.source, { recursive: true });
  const first = await create("HEAD", "aaa-dirty");
  const second = await create("HEAD", "bbb-dirty");
  await create("HEAD", "ccc-clean");
  for (const tree of [first, second]) await writeFile(join(tree.path, "work"), "keep");
  const before = (await records()).sort();
  const { items } = await cleanWorktrees({ ...args, includeDirty: true });
  assert.equal(items.length, 4);
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterMove: async id => {
      assert.equal(id, "aaa-dirty");
      await git(second.path, "worktree", "lock", second.path);
    },
  } });
  assert.match(result.refused!, /locked/i);
  for (const tree of [first, second]) assert.equal(await readFile(join(tree.path, "work"), "utf8"), "keep");
  assert.deepEqual((await records()).sort(), before);
  const base = join(stateDir, "worktree-patches");
  const [folder] = await readdir(base);
  assert.ok(existsSync(join(base, folder, "done")));
  const { items: journalItems } = JSON.parse(await readFile(join(base, folder, "journal.json"), "utf8"));
  const drop = journalItems.find((i: { kind: string }) => i.kind === "drop");
  assert.equal(drop.run_id, "gone-repo");
  assert.equal(drop.gitDir, undefined);
});

for (const hook of ["afterJournal", "afterClaim", "afterMove", "duringMoveBack", "afterRemoving", "afterRemove"]) {
  test(`#182 recover a confirm killed at ${hook}`, { skip: !linux, timeout: 300_000 }, async t => {
    const { stateDir, config, create } = await cleaning(t);
    const dirty = await create("HEAD", "dirty-crash");
    if (hook === "afterMove") await create("HEAD", "clean-crash");
    await writeFile(join(dirty.path, "work"), "saved");
    const args = { stateDir, config, now: Date.now() + 30 * DAY };
    const { items } = await cleanWorktrees({ ...args, includeDirty: true });
    const script = `import { cleanConfirmed } from "./src/worktrees.ts";
      const hooks = { [process.argv[2]]: () => process.exit(77) };
      if (process.argv[2] === "duringMoveBack") hooks.afterMove = () => { throw Error("rollback") };
      await cleanConfirmed({ ...JSON.parse(process.argv[1]), hooks });`;
    await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", script,
      JSON.stringify({ ...args, token: items }), hook]), { code: 77 });
    const { items: token } = await cleanWorktrees(args);
    assert.equal(token.length, 1);
    assert.ok(token[0].kind === "recover");
    if (hook === "afterMove") {
      const xdg = join(dirname(stateDir), "xdg");
      await mkdir(xdg);
      await symlink(stateDir, join(xdg, "agent-mcp"));
      const run = join(stateDir, "runs", "old-run");
      const old = Date.now() - 60 * DAY;
      await mkdir(run, { recursive: true });
      await writeFile(join(run, "meta.json"), JSON.stringify({ run_id: "old-run", state: "succeeded", created_at: old, finished_at: old }));
      const prune = (...args: string[]) => exec(process.execPath, ["src/cli.ts", "runs", "prune", ...args], {
        env: { PATH: process.env.PATH, HOME: dirname(stateDir), XDG_STATE_HOME: xdg },
      });
      const preview = await prune();
      await prune("--confirm", /runs prune --confirm (\S+)/.exec(preview.stdout)![1]);
      assert.equal(existsSync(run), false);
      await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", script,
        JSON.stringify({ ...args, token }), "afterRecoveryLease"]), { code: 77 });
    }
    const result = await cleanConfirmed({ ...args, token });
    assert.equal(result.refused, undefined);
    assert.deepEqual(result.failures, []);
    assert.ok(existsSync(join(stateDir, "worktree-patches", token[0].journal, "done")));
    const restored = !["afterRemoving", "afterRemove"].includes(hook);
    assert.equal(existsSync(dirty.path), restored);
    assert.equal(existsSync(join(stateDir, "worktrees", "dirty-crash.json")), restored);
    if (restored) assert.equal(await readFile(join(dirty.path, "work"), "utf8"), "saved");
    if (hook === "afterMove") assert.ok(existsSync(join(stateDir, "worktrees", "clean-crash.json")));
  });
}

const journals = async (stateDir: string) =>
  (await readdir(join(stateDir, "worktree-patches")).catch(() => [])).filter((name) => name.startsWith("confirm-"));

/** Runs a confirm in a child that exits with 77 at `hook`. */
const killConfirm = (args: object, hook: string) => assert.rejects(exec(process.execPath, ["--input-type=module", "-e",
  `import { cleanConfirmed } from "./src/worktrees.ts";
    await cleanConfirmed({ ...JSON.parse(process.argv[1]), hooks: { [process.argv[2]]: () => process.exit(77) } });`,
  JSON.stringify(args), hook]), { code: 77 });

for (const hook of ["afterJournal", "afterClaim", "afterCheck"]) {
  test(`a clean-only confirm killed at ${hook} is listed and restored`, { skip: !linux, timeout: 120_000 }, async t => {
    const { stateDir, config, create, records } = await cleaning(t);
    const made = [await create("HEAD", "crash001-x"), await create("HEAD", "crash002-x"), await create("HEAD", "crash003-x")];
    const args = { stateDir, config, now: Date.now() + 30 * DAY };
    const first = await cleanWorktrees(args);
    assert.deepEqual(first.items.map((item) => item.kind), ["remove", "remove", "remove"]);
    await killConfirm({ ...args, token: first.items }, hook);

    const { entries, items } = await cleanWorktrees(args);
    assert.deepEqual(items.map((item) => item.kind), ["recover"]);
    assert.deepEqual(entries.map(({ path, outcome }) => ({ path, outcome })),
      made.map(({ path }) => ({ path, outcome: "would recover" })));
    const result = await cleanConfirmed({ ...args, token: items });
    assert.equal(result.refused, undefined);
    assert.deepEqual(result.failures, []);
    assert.equal(result.recovered?.length, 1);
    assert.deepEqual((await records()).sort(), ["crash001-x.json", "crash002-x.json", "crash003-x.json"]);
    assert.ok(made.every(({ path }) => existsSync(join(path, "tracked.txt"))));
    assert.deepEqual(await cleanWorktrees(args), first);
  });
}

test("a drop-only confirm killed after its claim is recovered, and a finished one leaves no journal", { skip: !linux, timeout: 120_000 }, async t => {
  const { source, stateDir, config, create, records } = await cleaning(t);
  const args = { stateDir, config };
  const gone = async (id: string) => {
    const { path } = await create("HEAD", id);
    await git(source, "worktree", "remove", path);
    const { items } = await cleanWorktrees(args);
    assert.deepEqual(items.map((item) => item.kind), ["drop"]);
    return { path, token: items };
  };
  const killed = await gone("dropkill-x");
  await killConfirm({ ...args, token: killed.token }, "afterClaim");
  const recover = async (why: string) => {
    const { entries, items } = await cleanWorktrees(args);
    assert.deepEqual(entries, [{ path: killed.path, outcome: "would recover", why }]);
    assert.deepEqual((await cleanConfirmed({ ...args, token: items })).failures, []);
  };
  await recover("restore record");
  assert.deepEqual(await cleanWorktrees(args), { entries: [{ path: killed.path, outcome: "would drop" }], items: killed.token });

  // Killed after the claim was deleted, before the journal was: nothing is left to restore.
  await killConfirm({ ...args, token: killed.token }, "afterClaim");
  await rm(join(stateDir, "worktrees", (await readdir(join(stateDir, "worktrees")))[0]));
  await recover("finish journal");
  assert.deepEqual(await readdir(join(stateDir, "worktrees")), []);

  const before = await journals(stateDir);
  const dropped = await gone("dropdone-x");
  assert.deepEqual((await cleanConfirmed({ ...args, token: dropped.token })).dropped, [dropped.path]);
  assert.deepEqual(await records(), []);
  assert.deepEqual(await journals(stateDir), before);
});

test("recovery of a killed drop keeps the record of a worktree that is back", { skip: !linux, timeout: 120_000 }, async t => {
  const { root, source, trees, stateDir, config, create } = await cleaning(t);
  const made = await create("HEAD", "dropback-x");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const before = await cleanWorktrees(args);
  // The repository and the root are gone together, as on a disk that is not mounted.
  await rename(source, join(root, "away"));
  await rename(trees, join(root, "away-trees"));
  const { items: token } = await cleanWorktrees(args);
  assert.deepEqual(token.map((item) => item.kind), ["drop"]);
  await killConfirm({ ...args, token }, "afterClaim");
  await rename(join(root, "away"), source);
  await rename(join(root, "away-trees"), trees);
  const { items } = await cleanWorktrees(args);
  assert.deepEqual((await cleanConfirmed({ ...args, token: items })).failures, []);
  assert.deepEqual(await cleanWorktrees(args), before);
  assert.ok(existsSync(made.path));
});

test("a clean-only confirm writes a journal before its first claim and removes it at the end", { skip: !linux }, async t => {
  const { stateDir, config, create } = await cleaning(t);
  const made = await create();
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const token = (await cleanWorktrees(args)).items;
  assert.ok(!existsSync(join(stateDir, "worktree-patches")), "the preview creates nothing");
  await cleanConfirmed({ ...args, token: [] });
  assert.ok(!existsSync(join(stateDir, "worktree-patches")), "an empty token creates nothing");
  let during: string[] = [];
  const result = await cleanConfirmed({ ...args, token, hooks: { afterClaim: async () => { during = await journals(stateDir); } } });
  assert.deepEqual(result.removed.map(({ path }) => path), [made.path]);
  assert.equal(during.length, 1);
  assert.deepEqual(await readdir(join(stateDir, "worktree-patches")), []);
});

test("a clean worktree that holds the state directory is kept by the preview and refused by the confirm", { skip: !linux }, async t => {
  const { stateDir, config, create } = await cleaning(t);
  const holder = await create("HEAD", "holder00-x");
  const other = await create("HEAD", "other000-x");
  const now = Date.now() + 30 * DAY;
  const { items: token } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(token.length, 2);
  // build/ is ignored, so the worktree stays clean.
  await mkdir(join(holder.path, "build"));
  const within = join(holder.path, "build", "state");
  await rename(stateDir, within);
  const { entries, items } = await cleanWorktrees({ stateDir: within, config, now });
  assert.deepEqual(entries, [
    { path: holder.path, outcome: "kept", why: "state directory inside a worktree" },
    { path: other.path, outcome: "would remove" },
  ]);
  assert.deepEqual(items.map((item) => "path" in item && item.path), [other.path]);
  const result = await cleanConfirmed({ stateDir: within, config, now, token });
  assert.equal(result.refused, "state directory inside a worktree");
  assert.ok(existsSync(join(within, "worktrees", "holder00-x.json")) && existsSync(other.path));
});

async function recoveryFixture(t: TestContext, shared?: Awaited<ReturnType<typeof cleaning>>, sequence = 1) {
  const context = shared ?? await cleaning(t);
  const { stateDir, config, create, source } = context;
  const id = sequence === 1 ? "recover-test" : "blocked-test";
  const { path } = await create("HEAD", id);
  const recordPath = join(stateDir, "worktrees", `${id}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8")) as WorktreeRecord;
  const uuid = `00000000-0000-4000-8000-00000000000${sequence}`;
  const folder = join(stateDir, "worktree-patches", `confirm-${uuid}`);
  const patches = join(folder, id);
  const to = join(dirname(path), `.agent-mcp-removing-${id}-${uuid}`);
  const gitDir = await git(path, "rev-parse", "--absolute-git-dir");
  const claimPath = join(dirname(recordPath), `.pruning-${id}-${uuid}.json`);
  await writeFile(join(path, "work"), "saved");
  await mkdir(folder, { recursive: true });
  await capture(path, gitDir, record.common_dir, patches);
  await writeRestoreMd(patches, { ...record, head: record.base_commit });
  await writeFile(join(folder, "journal.json"), JSON.stringify({ owner: { pid: process.pid, start_time: "0" },
    items: [{ ...record, kind: "remove-dirty", gitDir, recordPath, claimPath, to }] }));
  await rename(recordPath, claimPath);
  const move = () => git(source, "worktree", "move", path, to);
  const mark = () => writeFile(join(folder, `removing-${id}`), "");
  return { ...context, args: { stateDir, config }, path, to, folder, patches, gitDir, claimPath, recordPath, move, mark };
}

for (const change of ["unchanged", "partial", "edited", "added", "ignored", "commit", "other commit", "mode", "link", "directory", "no git", "unknown HEAD", "taken", "moved back", "after preview"]) {
  test(`#225 recovery O1/O2: ${change}`, { skip: !linux }, async t => {
    const { args, path, to, folder, patches, recordPath, claimPath, move, mark, source } = await recoveryFixture(t);
    await move();
    await mark();
    let file = "work";
    let content = "saved";
    if (change === "edited") await writeFile(join(to, file), content = "edited");
    if (change === "added" || change === "ignored") await writeFile(join(to, file = change === "ignored" ? ".env" : "new"), content = "new bytes");
    if (change === "commit" || change === "other commit") {
      file = change === "commit" ? "work" : "other";
      await writeFile(join(to, file), content = "committed bytes");
      await git(to, "add", file);
      await git(to, "commit", "-m", "after marker");
    }
    if (change === "mode") await chmod(join(to, file), 0o600);
    if (change === "link") {
      await rm(join(to, file));
      await symlink("tracked.txt", join(to, file));
      content = "tracked\n";
    }
    if (change === "directory") {
      await rm(join(to, file));
      await mkdir(join(to, file));
    }
    if (change === "partial") await rm(join(to, "tracked.txt"));
    if (change === "no git") await rm(join(to, ".git"));
    if (change === "unknown HEAD") await rm(join(patches, "restore.md"));
    if (change === "taken") await writeFile(path, "occupied");
    if (change === "moved back") await git(source, "worktree", "move", to, path);
    const { entries, items } = await cleanWorktrees(args);
    if (change === "after preview") await writeFile(join(to, file), content = "late edit");
    const result = await cleanConfirmed({ ...args, token: items });
    const blocked = ["no git", "unknown HEAD", "taken"].includes(change);
    const deleted = ["unchanged", "partial"].includes(change);
    if (change === "directory") {
      assert.ok((await lstat(join(path, file))).isDirectory());
      assert.equal(await readFile(join(path, "tracked.txt"), "utf8"), "tracked\n");
    } else if (!deleted) assert.equal(await readFile(join(blocked ? to : path, file), "utf8"), content);
    if (change === "link") assert.equal(await readlink(join(path, file)), "tracked.txt");
    if (change === "mode") assert.equal((await stat(join(path, file))).mode & 0o777, 0o600);
    assert.equal(result.failures.length, Number(blocked));
    assert.equal(existsSync(to), blocked);
    assert.equal(existsSync(join(folder, "done")), !blocked);
    assert.equal(existsSync(recordPath), !blocked && !deleted);
    assert.equal(existsSync(claimPath), blocked);
    if (change === "taken") assert.equal(await readFile(path, "utf8"), "occupied");
    if (deleted) assert.match(await readFile(join(patches, "worktree.patch"), "utf8"), /saved/);
    assert.equal(entries[0]?.path, to);
    assert.ok(entries[0]?.why?.includes(path));
    assert.match(entries[0]?.why ?? "", blocked ? /copy out|free|restore/ : deleted || change === "after preview" ? /remove/ : /restore/);
  });
}

test("#225 recovery O2: confirmation cannot delete a tree previewed for restoration", { skip: !linux }, async t => {
  const { args, path, to, folder, move, mark } = await recoveryFixture(t);
  await move();
  await mark();
  const file = join(to, "work");
  await writeFile(file, "different");
  const { items } = await cleanWorktrees(args);
  await writeFile(file, "saved");
  const result = await cleanConfirmed({ ...args, token: items });
  assert.equal(await readFile(file, "utf8"), "saved");
  assert.ok(!existsSync(path) && !existsSync(join(folder, "done")));
  assert.match(result.failures[0]?.reason ?? "", /new preview/);
});

test("#225 recovery O1: a kill after the recovery move back leaves the record restorable", { skip: !linux }, async t => {
  const { args, path, to, claimPath, recordPath, move, mark } = await recoveryFixture(t);
  await move();
  await mark();
  await writeFile(join(to, "work"), "late edit");
  const { items } = await cleanWorktrees(args);
  const script = `import { cleanConfirmed } from ${JSON.stringify(new URL("../src/worktrees.ts", import.meta.url).href)};
    await cleanConfirmed({ ...JSON.parse(process.argv[1]), hooks: { duringMoveBack: () => process.kill(process.pid, "SIGKILL") } });`;
  await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", script, JSON.stringify({ ...args, token: items })]), { signal: "SIGKILL" });
  assert.equal(await readFile(join(path, "work"), "utf8"), "late edit");
  assert.ok(existsSync(claimPath) && !existsSync(recordPath));
  const preview = await cleanWorktrees(args);
  assert.deepEqual((await cleanConfirmed({ ...args, token: preview.items })).failures, []);
  assert.equal(await readFile(join(path, "work"), "utf8"), "late edit");
  assert.ok(!existsSync(claimPath) && existsSync(recordPath));
});

test("#225 recovery O1: HEAD changing during the comparison keeps the worktree", { skip: !linux }, async t => {
  const { root, args, path, to, move, mark } = await recoveryFixture(t);
  await move();
  await mark();
  const { items } = await cleanWorktrees(args);
  const bin = join(root, "bin");
  await mkdir(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const ran = join(root, "commit-ran");
  await writeFile(join(bin, "git"), `#!/bin/sh
for arg; do
  if [ "$arg" = -u ] && [ ! -f '${ran}' ]; then
    touch '${ran}'
    '${real}' -C '${to}' -c user.name=Test -c user.email=test@example.invalid -c commit.gpgSign=false commit --allow-empty -qm late || exit 1
  fi
done
exec '${real}' "$@"
`, { mode: 0o700 });
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = `${bin}:${originalPath}`;
  const result = await cleanConfirmed({ ...args, token: items });
  assert.ok(existsSync(ran));
  assert.equal(await readFile(join(path, "work"), "utf8"), "saved");
  assert.equal(await git(path, "log", "-1", "--format=%s"), "late");
  assert.deepEqual(result.failures, []);
});

for (const variant of ["moved", "original", "relative gitdir", "saved staged change", "changed index", "live lock"]) {
  test(`#225 O5: lost worktree with ${variant}`, { skip: !linux }, async t => {
    const { args, path, to, folder, patches, gitDir, claimPath, move, mark, source } = await recoveryFixture(t);
    const moved = variant !== "original";
    const gone = moved ? to : path;
    if (variant === "saved staged change") {
      await writeFile(join(path, "staged-saved"), Buffer.from([0, 1, 255]));
      await git(path, "add", "staged-saved");
      await capture(path, gitDir, join(source, ".git"), patches);
    }
    if (moved) { await move(); await mark(); }
    if (variant === "relative gitdir") await writeFile(join(gitDir, "gitdir"), relative(gitDir, join(gone, ".git")) + "\n");
    if (variant === "changed index") {
      await writeFile(join(gone, "staged-only"), "late staged bytes");
      await git(gone, "add", "staged-only");
    }
    const index = await readFile(join(gitDir, "index"));
    await rm(gone, { recursive: true });
    if (variant === "live lock") await acquireLock(gitDir);
    const { items, entries } = await cleanWorktrees(args);
    const result = await cleanConfirmed({ ...args, token: items });
    const keep = ["changed index", "live lock"].includes(variant);
    if (keep) assert.deepEqual(await readFile(join(gitDir, "index")), index);
    assert.equal(result.failures.length, Number(keep));
    assert.equal(existsSync(claimPath), keep);
    assert.equal(existsSync(join(folder, "done")), !keep);
    assert.equal(existsSync(gitDir), keep);
    if (!keep) {
      assert.ok(!(await git(source, "worktree", "list", "--porcelain")).includes(gone));
      assert.ok(result.recoveryNotes?.some(note => note.includes(patches)));
    }
    if (variant === "changed index") {
      assert.match(entries[0]?.why ?? "", /git diff --cached --binary/);
      assert.match(await git(source, `--git-dir=${gitDir}`, "diff", "--cached", "--binary", "HEAD"), /late staged bytes/);
    }
    assert.match(await readFile(join(patches, "worktree.patch"), "utf8"), /saved/);
    assert.equal(await readFile(join(source, "tracked.txt"), "utf8"), "tracked\n");
  });
}

test("#225 O5: one CLI preview and confirmation handle recoverable, blocked and ordinary worktrees", { skip: !linux, timeout: 90_000 }, async t => {
  const context = await cleaning(t);
  const { root, stateDir, create } = context;
  const ready = await recoveryFixture(t, context);
  const blocked = await recoveryFixture(t, context, 2);
  for (const item of [ready, blocked]) { await item.move(); await item.mark(); }
  await rm(join(blocked.to, ".git"));
  const ordinary = await create("HEAD", "ordinary-clean");
  const recordPath = join(stateDir, "worktrees", "ordinary-clean.json");
  const record = JSON.parse(await readFile(recordPath, "utf8")) as WorktreeRecord;
  await writeFile(recordPath, JSON.stringify({ ...record, created_at: Date.now() - 90 * DAY }));
  const xdg = join(root, "xdg");
  await mkdir(xdg);
  const cliState = join(xdg, "agent-mcp");
  await rename(stateDir, cliState);
  await symlink(cliState, stateDir);
  for (const item of [ready, blocked]) {
    const journal = join(item.folder, "journal.json");
    await writeFile(journal, (await readFile(journal, "utf8")).replaceAll(stateDir, cliState));
  }
  const run = (...args: string[]) => exec(process.execPath, ["src/cli.ts", "worktree", "clean", ...args], {
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: xdg },
  });
  const preview = await run();
  assert.ok(preview.stdout.includes(`would recover ${ready.to} (original path ${ready.path}; remove`), preview.stdout);
  assert.ok(preview.stdout.includes(`kept ${blocked.to} (original path ${blocked.path}; invalid worktree`));
  assert.ok(preview.stdout.includes(`would remove ${ordinary.path}`));
  const token = /--confirm (\S+)$/m.exec(preview.stdout)?.[1];
  assert.ok(token);
  await assert.rejects(run("--confirm", token), (error: { code: number; stdout: string; stderr: string }) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /recovered confirm-/);
    assert.ok(error.stdout.includes(`removed ${ordinary.path}`));
    assert.ok(error.stderr.includes(blocked.to));
    return true;
  });
  assert.equal(await readFile(join(blocked.to, "work"), "utf8"), "saved");
  assert.ok(existsSync(blocked.claimPath) && !existsSync(join(blocked.folder, "done")));
  assert.ok(!existsSync(ready.to) && !existsSync(ordinary.path));
  assert.match(await readFile(join(ready.patches, "worktree.patch"), "utf8"), /saved/);
});

for (const row of ["1", "2a", "2b", "2c", "2d", "3a", "3b", "3c", "4-present", "4-gone", "5", "6", "left", "locked"]) {
  test(`#182 seeded recovery row ${row}`, { skip: !linux }, async t => {
    const { stateDir, config, create, source } = await cleaning(t);
    const id = "seeded-run";
    const { path } = await create("HEAD", id);
    const uuid = "00000000-0000-4000-8000-000000000001";
    const journal = join(stateDir, "worktree-patches", "confirm-" + uuid);
    await mkdir(journal, { recursive: true });
    const recordPath = join(stateDir, "worktrees", id + ".json");
    const record = JSON.parse(await readFile(recordPath, "utf8")) as WorktreeRecord;
    const gitDir = await git(path, "rev-parse", "--absolute-git-dir");
    const claimPath = join(dirname(recordPath), `.pruning-${id}-${uuid}.json`);
    const to = join(dirname(path), `.agent-mcp-removing-${id}-${uuid}`);
    const kind = row.startsWith("4") ? "remove" : row === "5" ? "drop" : "remove-dirty";
    const item = { ...record, recordPath, claimPath, kind, gitDir, to, patches: join(journal, id) };
    if (["2a", "2c", "6"].includes(row)) {
      await capture(path, gitDir, record.common_dir, item.patches);
      await writeRestoreMd(item.patches, { ...record, head: record.base_commit });
    }
    await writeFile(join(journal, "journal.json"), JSON.stringify({ owner: { pid: process.pid, start_time: "0" }, items: [item] }));
    if (row !== "1") await rename(recordPath, claimPath);
    if (row.startsWith("2")) await writeFile(join(journal, "removing-" + id), "");
    if (["2a", "2c", "2d", "3b", "3c"].includes(row)) await git(source, "worktree", "move", path, to);
    if (row === "2c") await rm(to, { recursive: true });
    if (row === "2d") await git(source, "worktree", "remove", to);
    if (row === "4-gone") await git(source, "worktree", "remove", path);
    if (row === "2b") await mkdir(to);
    if (row === "3c") await writeFile(path, "replacement");
    if (row === "6") await rm(path, { recursive: true });
    if (row === "left") await writeFile(recordPath, "replacement");
    const { items: token } = await cleanWorktrees({ stateDir, config });
    const result = await cleanConfirmed({ token, stateDir, config, hooks: {
      afterRecoveryLease: async () => { if (row === "locked") await acquireLock(gitDir); },
    } });
    const open = ["2b", "3c", "left", "locked"].includes(row);
    assert.equal(result.refused, undefined);
    assert.equal(result.failures.length, Number(open));
    assert.equal(existsSync(join(journal, "done")), !open);
    assert.equal(existsSync(claimPath), open);
    assert.equal(existsSync(recordPath), ["1", "3a", "3b", "4-present", "5", "left"].includes(row));
    if (row === "2b") assert.ok(existsSync(to));
    if (row === "3c") assert.equal(await readFile(path, "utf8"), "replacement");
    if (row === "left") assert.equal(await readFile(recordPath, "utf8"), "replacement");
    if (["2a", "2c"].includes(row)) assert.equal(existsSync(gitDir), false);
  });
}

test("#225 O5: busy, changed and live journals leave other journals and ordinary cleanup actionable", { skip: !linux }, async t => {
  const { stateDir, config, create } = await cleaning(t);
  const ordinary = await create();
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const folders = [];
  for (let i = 0; i < 4; i++) {
    const folder = join(stateDir, "worktree-patches", `confirm-00000000-0000-4000-8000-00000000000${i}`);
    folders.push(folder);
    await mkdir(folder, { recursive: true });
    const owner = { pid: process.pid, start_time: i === 2 ? processIdentity(process.pid)?.start_time : "0" };
    await writeFile(join(folder, "journal.json"), JSON.stringify({ owner, items: [] }));
  }
  const { items: token } = await cleanWorktrees(args);
  assert.ok(folders.every(folder => !existsSync(join(folder, "done"))));
  await acquireLock(folders[0]);
  await writeFile(join(folders[1], "journal.json"), "{}");
  const result = await cleanConfirmed({ ...args, token });
  assert.equal(result.failures.length, 3);
  assert.ok(folders.slice(0, 3).every(folder => !existsSync(join(folder, "done"))));
  assert.ok(existsSync(join(folders[3], "done")));
  assert.deepEqual(result.removed.map(item => item.path), [ordinary.path]);
  assert.ok(!existsSync(ordinary.path));
});

test("#182 concurrent recoverers finish a journal once", { skip: !linux }, async t => {
  const { stateDir, config } = await cleaning(t);
  const folder = join(stateDir, "worktree-patches", "confirm-00000000-0000-4000-8000-000000000001");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "journal.json"), JSON.stringify({ owner: { pid: process.pid, start_time: "0" }, items: [] }));
  const { items: token } = await cleanWorktrees({ stateDir, config });
  const recover = () => cleanConfirmed({ stateDir, config, token });
  const results = await Promise.all([recover(), recover()]);
  assert.deepEqual(results.map(result => result.recovered!.length).sort((a, b) => a - b), [0, 1]);
  assert.deepEqual(results.map(result => result.failures.length).sort((a, b) => a - b), [0, 1]);
});

test("a journal of an owner in another PID namespace is not recovered", { skip: !linux }, async t => {
  const { stateDir, config } = await cleaning(t);
  const folder = join(stateDir, "worktree-patches", "confirm-00000000-0000-4000-8000-000000000001");
  await mkdir(folder, { recursive: true });
  const owner = { ...selfOwner(), start_time: "0", ns: "pid:[1]" };
  await writeFile(join(folder, "journal.json"), JSON.stringify({ owner, items: [] }));
  const { items: token } = await cleanWorktrees({ stateDir, config });
  const result = await cleanConfirmed({ stateDir, config, token });
  assert.deepEqual([result.recovered, result.failures.map(({ reason }) => reason)], [[], ["journal owner is live or unknown"]]);
});

// #182 diff review: a tree that can't move back keeps its claim and the journal open, until recovery returns it.
test("#182 a rollback that can't move a tree back keeps it owned by the journal, and recovery returns it", { skip: !linux, timeout: 300_000 }, async t => {
  const { create, stateDir, config, records } = await cleaning(t);
  const dirty = await create("HEAD", "dirty-stuck");
  await writeFile(join(dirty.path, "work"), "keep me");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees({ ...args, includeDirty: true });
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterMove: async () => {
      await writeFile(dirty.path, "replacement");
      throw new Error("rollback");
    },
  } });
  assert.match(result.refused!, /original path taken/);
  assert.equal(result.leftClaims.length, 1);
  assert.deepEqual((await records()).filter((name) => !name.startsWith(".pruning-")), []);
  const base = join(stateDir, "worktree-patches");
  const [journal] = await readdir(base);
  assert.ok(!existsSync(join(base, journal, "done")));
  // Recovery needs the confirmer gone: hand the journal to a process that has exited.
  const ended = spawn(process.execPath, ["-e", ""]);
  await once(ended, "exit");
  const journalPath = join(base, journal, "journal.json");
  const parsed = JSON.parse(await readFile(journalPath, "utf8"));
  parsed.owner = { ...parsed.owner, pid: ended.pid };
  await writeFile(journalPath, JSON.stringify(parsed));

  const first = await cleanWorktrees(args);
  assert.deepEqual(first.items.map((item) => item.kind), ["recover"]);
  const blocked = await cleanConfirmed({ ...args, token: first.items });
  assert.match(blocked.failures.map((failure) => failure.reason).join(), /original path taken/);
  assert.equal(await readFile(dirty.path, "utf8"), "replacement");
  assert.ok(!existsSync(join(base, journal, "done")));

  await rm(dirty.path);
  const second = await cleanWorktrees(args);
  const recovered = await cleanConfirmed({ ...args, token: second.items });
  assert.deepEqual(recovered.failures, []);
  assert.equal(await readFile(join(dirty.path, "work"), "utf8"), "keep me");
  assert.deepEqual(await records(), ["dirty-stuck.json"]);
  assert.ok(existsSync(join(base, journal, "done")));
});

test("#182 a HEAD change after the move rolls the tree back to its path", { skip: !linux, timeout: 300_000 }, async t => {
  const { create, stateDir, config, records } = await cleaning(t);
  const dirty = await create("HEAD", "dirty-head");
  await writeFile(join(dirty.path, "work"), "keep me");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees({ ...args, includeDirty: true });
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterMove: async (id) => {
      const parent = dirname(dirty.path);
      const to = join(parent, (await readdir(parent)).find((name) => name.startsWith(`.agent-mcp-removing-${id}-`))!);
      await git(to, "commit", "--allow-empty", "-m", "moved HEAD");
    },
  } });
  assert.match(result.refused!, /HEAD changed/);
  assert.deepEqual(result.failures, []);
  assert.equal(await readFile(join(dirty.path, "work"), "utf8"), "keep me");
  assert.deepEqual(await records(), ["dirty-head.json"]);
  const base = join(stateDir, "worktree-patches");
  const [journal] = await readdir(base);
  assert.ok(existsSync(join(base, journal, "done")));
});

test("#225 O5: an unreadable journal leaves unrelated removals available", { skip: !linux || process.getuid?.() === 0 }, async t => {
  const { stateDir, config, create } = await cleaning(t);
  await create();
  const folder = join(stateDir, "worktree-patches", "confirm-00000000-0000-4000-8000-000000000009");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "journal.json"), "{}");
  await chmod(join(folder, "journal.json"), 0o000);
  t.after(() => chmod(join(folder, "journal.json"), 0o600).catch(() => {}));
  const preview = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY, includeDirty: true });
  assert.deepEqual(preview.items.map(item => item.kind), ["remove"]);
  assert.deepEqual(preview.entries.map(entry => entry.outcome), ["kept", "would remove"]);
});

test("#182 a state directory resolving inside another tree of the batch keeps dirty trees", { skip: !linux }, async t => {
  const { stateDir, config, create } = await cleaning(t);
  const dirty = await create("HEAD", "dirty-a");
  await writeFile(join(dirty.path, "work"), "keep me");
  const other = await create("HEAD", "clean-b");
  await symlink(other.path, join(stateDir, "worktree-patches"));
  const { entries, items } = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY, includeDirty: true });
  assert.deepEqual(entries.find((entry) => entry.path === dirty.path),
    { path: dirty.path, outcome: "kept", why: "state directory inside a worktree" });
  assert.ok(!items.some((item) => item.kind === "remove-dirty"));
  assert.deepEqual(await readdir(other.path), [".git", ".gitignore", "tracked.txt"].sort());
});

test("cleanup preview: an unreadable path is kept, beside a removable worktree", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const wt = await create();
  const broken = await create();
  const records = await Promise.all((await readdir(join(stateDir, "worktrees"))).map(async (name) => {
    const file = join(stateDir, "worktrees", name);
    return { file, record: JSON.parse(await readFile(file, "utf8")) };
  }));
  const { file, record } = records.find((item) => item.record.path === broken.path)!;
  const path = join(source, "tracked.txt", "below");
  await writeFile(file, JSON.stringify({ ...record, path }));
  const { entries, items } = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY });
  assert.equal(entries.find((entry) => entry.path === path)?.why, "path unreadable");
  assert.deepEqual(items.map((item) => item.kind !== "recover" && item.path), [wt.path]);
});

test("cleanup preview: a git-locked worktree is kept", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const wt = await create();
  await git(source, "worktree", "lock", "--reason", "mine", wt.path);
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const clean = await cleanWorktrees(args);
  assert.deepEqual([clean.entries[0].why, clean.items], ["locked", []]);
  await writeFile(join(wt.path, "new.txt"), "work\n");
  const dirty = await cleanWorktrees({ ...args, includeDirty: true });
  assert.deepEqual([dirty.entries[0].why, dirty.items], ["locked", []]);
});

test("cleanup preview: a populated submodule is kept", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const other = (await repo(t)).source;
  const allow = ["-c", "protocol.file.allow=always"];
  await git(source, ...allow, "submodule", "add", other, "sub");
  await git(source, "commit", "-qm", "sub");
  const initialised = await create();
  await git(initialised.path, ...allow, "submodule", "update", "--init", "-q");
  // Cloned by hand: no modules folder in the git dir, only the index entry and its .git.
  const cloned = await create();
  await git(cloned.path, "clone", "-q", other, "sub");
  const { entries, items } = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY });
  assert.deepEqual(entries.map((entry) => entry.why), ["submodules", "submodules"]);
  assert.deepEqual(items, []);
});

test("cleanup confirm: a failed removal shows git's reason", { skip: !linux }, async (t) => {
  const { source, stateDir, config, create } = await cleaning(t);
  const wt = await create();
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees(args);
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterCheck: async () => { await git(source, "worktree", "lock", wt.path); },
  } });
  assert.deepEqual(result.removed, []);
  assert.match(result.failures[0].reason, /^git worktree remove failed: .*locked/);
});

/** `.claude/` is ignored, as in a repository where an agent makes its own worktrees there. */
async function nesting(t: TestContext) {
  const context = await cleaning(t);
  await writeFile(join(context.source, ".gitignore"), ".claude/\n");
  await git(context.source, "commit", "-qam", "ignore .claude");
  const wt = await context.create();
  const sub = join(wt.path, ".claude", "worktrees", "sub");
  const unsaved = join(sub, "unsaved.txt");
  const nest = async () => {
    await git(wt.path, "worktree", "add", "-q", "--detach", sub);
    await writeFile(unsaved, "work\n");
  };
  return { ...context, wt, sub, unsaved, nest, args: { stateDir: context.stateDir, config: context.config, now: Date.now() + 30 * DAY } };
}

test("cleanup preview: a worktree holding another one is kept until that one is gone", { skip: !linux }, async (t) => {
  const { wt, sub, nest, args } = await nesting(t);
  await nest();
  const { entries, items } = await cleanWorktrees(args);
  assert.deepEqual(entries, [{ path: wt.path, outcome: "kept", why: "nested repository" }]);
  assert.deepEqual(items, []);
  // Still registered, but nothing is left to lose.
  await rm(sub, { recursive: true });
  assert.equal((await cleanWorktrees(args)).entries[0].outcome, "would remove");
});

test("cleanup preview: a nested worktree is found when the root became a symlink", { skip: !linux }, async (t) => {
  const { trees, nest, args } = await nesting(t);
  await rename(trees, `${trees}-moved`);
  await symlink(`${trees}-moved`, trees);
  await nest();
  const { entries, items } = await cleanWorktrees(args);
  assert.deepEqual([entries.map((entry) => entry.why), items], [["nested repository"], []]);
});

test("cleanup preview: an unreadable worktree elsewhere does not keep the others, one inside does", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const { root, source, wt, sub, nest, args } = await nesting(t);
  const closed = async (dir: string) => {
    await chmod(dir, 0o000);
    try { return await cleanWorktrees(args); } finally { await chmod(dir, 0o700); }
  };
  await git(source, "worktree", "add", "-q", "--detach", join(root, "mine", "own"));
  assert.deepEqual((await closed(join(root, "mine"))).entries, [{ path: wt.path, outcome: "would remove" }]);
  await nest();
  const { entries, items } = await closed(dirname(sub));
  assert.deepEqual([entries, items], [[{ path: wt.path, outcome: "kept", why: "nested repository" }], []]);
});

test("cleanup preview: a failed worktree listing keeps the worktree", { skip: !linux }, async (t) => {
  const { root, wt, nest, args } = await nesting(t);
  await nest();
  const bin = join(root, "bin");
  await mkdir(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  await writeFile(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" worktree list "*) exit 1;; esac\nexec '${real}' "$@"\n`, { mode: 0o700 });
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${bin}:${path}`;
  const { entries, items } = await cleanWorktrees(args);
  assert.deepEqual([entries, items], [[{ path: wt.path, outcome: "kept", why: "git error" }], []]);
});

test("cleanup preview: a worktree with a record is listed once, by symlink or unreadable", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const { trees, stateDir, create, clean } = await cleaning(t);
  const wt = await create("HEAD", "listed00-x");
  const why = async () => (await clean({ dryRun: true })).map((entry) => [entry.path, entry.why]);
  await chmod(wt.path, 0o000);
  assert.deepEqual(await why(), [[wt.path, "no longer matches its record"]]);
  await chmod(wt.path, 0o700);
  await rename(trees, `${trees}-moved`);
  await symlink(`${trees}-moved`, trees);
  assert.deepEqual(await why(), [[wt.path, "recent"]]);
  // A claim without its confirm folder is matched the same way.
  const dir = join(stateDir, "worktrees");
  await rename(join(dir, "listed00-x.json"), join(dir, ".pruning-listed00-x-00000000-0000-4000-8000-000000000001.json"));
  const [[path, text], ...rest] = await why();
  assert.deepEqual([path, rest], [wt.path.replace(trees, `${trees}-moved`), []]);
  assert.match(text!, /^cleanup was interrupted/);
});

test("cleanup confirm: a worktree added inside after the check is kept with its record", { skip: !linux }, async (t) => {
  const { wt, unsaved, nest, records, args } = await nesting(t);
  const { items } = await cleanWorktrees(args);
  assert.equal(items.length, 1);
  const before = await records();
  const result = await cleanConfirmed({ ...args, token: items, hooks: { afterCheck: nest } });
  assert.deepEqual([result.removed, result.failures], [[], [{ path: wt.path, reason: "nested repository" }]]);
  assert.equal(await readFile(unsaved, "utf8"), "work\n");
  assert.deepEqual(await records(), before);
});

/** One removable tree with two placed links that git shows as untracked: a pattern with a trailing slash matches no link. */
async function linkedTree(t: TestContext) {
  const context = await cleaning(t, { symlink: ["linked", "web/linked"] });
  const { source, stateDir, config, create } = context;
  await writeFile(join(source, ".gitignore"), "linked/\n");
  await git(source, "commit", "-qam", "ignore linked folders");
  for (const folder of ["linked", "web/linked"]) {
    await mkdir(join(source, folder), { recursive: true });
    await writeFile(join(source, folder, "file.txt"), "source\n");
  }
  const { path } = await create("HEAD", "linked00-1");
  assert.equal(await git(path, "status", "--porcelain", "--untracked-files=all"), "?? linked\n?? web/linked");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const links = () => Promise.all(["linked", "web/linked"].map((name) => readlink(join(path, name))));
  const targets = [join(source, "linked"), join(source, "web", "linked")];
  return { ...context, path, file: join(stateDir, "worktrees", "linked00-1.json"), args, links, targets };
}

test("placed links that git does not ignore are clean, and go without their targets", { skip: !linux }, async (t) => {
  const { path, args, targets, records } = await linkedTree(t);
  const { entries, items } = await cleanWorktrees(args);
  assert.deepEqual(entries, [{ path, outcome: "would remove" }]);
  const result = await cleanConfirmed({ ...args, token: items });
  assert.deepEqual([result.refused, result.failures, result.removed], [undefined, [], [{ path, branchKept: false }]]);
  assert.ok(!existsSync(path));
  assert.deepEqual(await records(), []);
  for (const target of targets) assert.equal(await readFile(join(target, "file.txt"), "utf8"), "source\n");
});

test("a placed link that changed, other untracked work and an old record keep the worktree", { skip: !linux }, async (t) => {
  const { source, path, file, args } = await linkedTree(t);
  const link = join(path, "linked");
  const kept = async (what: string) => {
    const { entries, items } = await cleanWorktrees(args);
    assert.deepEqual([entries, items], [[{ path, outcome: "kept", why: "uncommitted changes" }], []], what);
  };
  await rm(link);
  await symlink(join(source, "web"), link);
  await kept("the link points elsewhere");
  await rm(link);
  await writeFile(link, "work\n");
  await kept("a file took its place");
  await rm(link);
  await symlink(join(source, "linked"), link);
  await writeFile(join(path, "web", "new.txt"), "work\n");
  await kept("one more untracked file");
  await rm(join(path, "web", "new.txt"));
  assert.equal((await cleanWorktrees(args)).entries[0].outcome, "would remove", "as placed again");
  await git(path, "add", "linked");
  await kept("a staged link is a change");
  await git(path, "reset", "-q");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), placed: undefined }));
  await kept("the record does not say what was placed");
});

test("a listing too long to read is uncommitted work, not a git error", { skip: !linux }, async (t) => {
  const { path, args } = await linkedTree(t);
  await mkdir(join(path, "many"));
  for (let i = 0; i < 4500; i++) await writeFile(join(path, "many", String(i).padStart(240, "n")), "");
  assert.deepEqual((await cleanWorktrees(args)).entries, [{ path, outcome: "kept", why: "uncommitted changes" }]);
});

test("cleanup confirm: placed links are put back when the worktree can't be removed", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const { source, path, args, links, targets, records } = await linkedTree(t);
  const web = join(path, "web");
  const confirm = async (afterCheck: () => Promise<void>) => {
    const { items } = await cleanWorktrees(args);
    assert.equal(items.length, 1);
    const result = await cleanConfirmed({ ...args, token: items, hooks: { afterCheck } });
    assert.deepEqual([result.removed, result.leftClaims, await records()], [[], [], ["linked00-1.json"]]);
    return result.failures.map((failure) => failure.reason);
  };
  const [locked] = await confirm(async () => { await git(source, "worktree", "lock", path); });
  assert.match(locked, /^git worktree remove failed: .*locked/);
  assert.deepEqual(await links(), targets);
  await git(source, "worktree", "unlock", path);

  // The first link goes, the second can't.
  assert.deepEqual(await confirm(() => chmod(web, 0o555)), ["could not remove a placed link"]);
  assert.deepEqual(await links(), targets);
  await chmod(web, 0o755);

  const work = join(path, "linked");
  assert.deepEqual(await confirm(async () => { await rm(work); await writeFile(work, "work\n"); }), ["uncommitted changes"]);
  assert.equal(await readFile(work, "utf8"), "work\n");
});

test("cleanup confirm: a placed link that can't be put back is named", { skip: !linux || process.getuid?.() === 0 }, async (t) => {
  const { path, args, links, targets } = await linkedTree(t);
  const parent = dirname(path);
  const confirm = async (hook: "afterCheck" | "afterUnlink") => {
    const { items } = await cleanWorktrees(args);
    const result = await cleanConfirmed({ ...args, token: items, hooks: { [hook]: () => chmod(parent, 0o555) } });
    await chmod(parent, 0o755);
    assert.deepEqual(result.removed, []);
    return result.failures[0]!.reason;
  };
  // Without a private folder no link is taken, so git is not even asked (#246).
  assert.equal(await confirm("afterCheck"), "could not remove a placed link");
  assert.deepEqual(await links(), targets);
  // Git empties the worktree, `web/` too, then can't delete the folder itself.
  assert.match(await confirm("afterUnlink"), /^git worktree remove failed: .*; links not put back: .*web\/linked; put them back/);
});

/** One worktree with an untouched ignored copy and link, and one untracked file. */
async function dirtyPlacedTree(t: TestContext) {
  const context = await cleaning(t, { copy: [".env"], symlink: ["node_modules"] });
  const { source, stateDir, config, create } = context;
  await writeFile(join(source, ".env"), "SECRET=1\n");
  await mkdir(join(source, "node_modules"));
  await writeFile(join(source, "node_modules", "pkg.js"), "source\n");
  const { path } = await create("HEAD", "dirtyplaced-1");
  await writeFile(join(path, "work"), "saved\n");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const preview = () => cleanWorktrees({ ...args, includeDirty: true });
  const movedTo = async () => join(dirname(path), (await readdir(dirname(path))).find((name) => name.startsWith(".agent-mcp-removing-"))!);
  return { ...context, path, args, preview, movedTo };
}

test("--include-dirty leaves out untouched placed files, and the patches hold only the work", { skip: !linux }, async (t) => {
  const { source, path, args, preview, records } = await dirtyPlacedTree(t);
  const { entries, items } = await preview();
  assert.deepEqual(entries, [{ path, outcome: "would remove (dirty)", why: "0 staged, 0 unstaged, 1 untracked" }]);
  const result = await cleanConfirmed({ ...args, token: items });
  assert.deepEqual([result.refused, result.failures], [undefined, []]);
  assert.ok(!existsSync(path));
  assert.deepEqual(await records(), []);
  const { patches } = result.removed[0];
  assert.equal(await readFile(join(patches!, "staged.patch"), "utf8"), "");
  assert.deepEqual((await readFile(join(patches!, "worktree.patch"), "utf8")).match(/^diff --git .*$/gm), ["diff --git a/work b/work"]);
  assert.equal(await readFile(join(source, "node_modules", "pkg.js"), "utf8"), "source\n");
});

test("--include-dirty keeps a worktree whose placed files changed", { skip: !linux }, async (t) => {
  const { source, path, preview } = await dirtyPlacedTree(t);
  const kept = async (what: string) => assert.deepEqual(await preview(),
    { entries: [{ path, outcome: "kept", why: "ignored files" }], items: [] }, what);
  await writeFile(join(path, ".env"), "SECRET=edited\n");
  await kept("an edited copy");
  await writeFile(join(path, ".env"), "SECRET=1\n");
  assert.equal((await preview()).entries[0].outcome, "would remove (dirty)", "as placed again");
  const link = join(path, "node_modules");
  await rm(link);
  await symlink(join(source, ".git"), link);
  await kept("a link with another target");
  await rm(link);
  await mkdir(link);
  await writeFile(join(link, "pkg.js"), "source\n");
  await kept("a folder in place of the link");
});

test("--include-dirty saves a placed link that git does not ignore in the patch", { skip: !linux }, async (t) => {
  const { path, args } = await linkedTree(t);
  await writeFile(join(path, "work"), "saved\n");
  const { entries, items } = await cleanWorktrees({ ...args, includeDirty: true });
  assert.deepEqual(entries, [{ path, outcome: "would remove (dirty)", why: "0 staged, 0 unstaged, 3 untracked" }]);
  const result = await cleanConfirmed({ ...args, token: items });
  assert.deepEqual([result.refused, result.failures], [undefined, []]);
  assert.deepEqual((await readFile(join(result.removed[0].patches!, "worktree.patch"), "utf8")).match(/(?<=^diff --git a\/)\S+/gm),
    ["linked", "web/linked", "work"]);
});

test("a placed copy edited after the move sends the dirty worktree back", { skip: !linux }, async (t) => {
  const { path, args, preview, movedTo, records } = await dirtyPlacedTree(t);
  const { items } = await preview();
  const result = await cleanConfirmed({ ...args, token: items, hooks: {
    afterMove: async () => writeFile(join(await movedTo(), ".env"), "SECRET=edited\n"),
  } });
  assert.equal(result.refused, "ignored files");
  assert.deepEqual([result.removed, result.leftClaims, await records()], [[], [], ["dirtyplaced-1.json"]]);
  assert.equal(await readFile(join(path, ".env"), "utf8"), "SECRET=edited\n");
  assert.equal(await readFile(join(path, "work"), "utf8"), "saved\n");
});

for (const change of ["nothing", "an edited copy", "an old journal"]) {
  test(`recovery of a dirty removal with placed files, after ${change}`, { skip: !linux, timeout: 120_000 }, async (t) => {
    const { stateDir, path, args, preview, movedTo, records } = await dirtyPlacedTree(t);
    await killConfirm({ ...args, token: (await preview()).items }, "afterRemoving");
    if (change === "an edited copy") await writeFile(join(await movedTo(), ".env"), "SECRET=edited\n");
    if (change === "an old journal") {
      const file = join(stateDir, "worktree-patches", (await journals(stateDir))[0], "journal.json");
      const journal = JSON.parse(await readFile(file, "utf8"));
      assert.equal(journal.items[0].placed.length, 2);
      delete journal.items[0].placed;
      await writeFile(file, JSON.stringify(journal));
    }
    const { entries, items } = await cleanWorktrees(args);
    const removes = change === "nothing";
    assert.match(entries[0].why!, removes ? /remove worktree with saved patches$/ : /restore worktree and record$/);
    const result = await cleanConfirmed({ ...args, token: items });
    assert.deepEqual([result.refused, result.failures, result.recovered?.length], [undefined, [], 1]);
    assert.equal(await movedTo().then(existsSync, () => false), false);
    assert.equal(existsSync(path), !removes);
    assert.deepEqual(await records(), removes ? [] : ["dirtyplaced-1.json"]);
    if (!removes) assert.equal(await readFile(join(path, ".env"), "utf8"), change === "an old journal" ? "SECRET=1\n" : "SECRET=edited\n");
  });
}

test("the --include-dirty preview scans the processes once for all worktrees", { skip: !linux }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const paths: string[] = [];
  for (const id of ["scan-1", "scan-2"]) {
    const { path } = await create("HEAD", id);
    await writeFile(join(path, "new.txt"), "work\n");
    paths.push(path);
  }
  const calls: string[][] = [];
  const scan: typeof scanTrees = (asked, opts) => { calls.push([...asked].sort()); return scanTrees(asked, opts); };
  const args = { stateDir, config, now: Date.now() + 30 * DAY, scan };
  await cleanWorktrees(args);
  assert.deepEqual(calls, []);
  const { entries } = await cleanWorktrees({ ...args, includeDirty: true });
  assert.deepEqual(calls, [paths.sort()]);
  assert.deepEqual(entries.map(entry => entry.outcome), ["would remove (dirty)", "would remove (dirty)"]);
});

test("a worktree made from a linked worktree of a bare clone is cleaned, restored and recovered", { skip: !linux }, async (t) => {
  const context = await cleaning(t);
  const { root, stateDir, config, commit } = context;
  const bare = join(root, "bare.git");
  const source = join(root, "linked");
  await git(root, "clone", "--bare", context.source, bare);
  await git(bare, "worktree", "add", source, "main");
  const create = (base = "HEAD", runId = "bare0000-1") =>
    createWorktree({ source, runId, kind: "implement", base, config, stateDir });

  const merged = await create("HEAD", "merged00-1");
  await commit(merged.path);
  await git(source, "merge", "--no-ff", "-m", "merge", merged.branch);
  const gone = await create("HEAD", "gone0000-1");
  await rm(gone.path, { recursive: true });
  await git(bare, "worktree", "prune");
  const clean = await cleanWorktrees({ stateDir, config });
  const cleaned = await cleanConfirmed({ stateDir, config, token: clean.items });
  assert.deepEqual(cleaned.removed, [{ path: merged.path, branchKept: false }]);
  assert.deepEqual(cleaned.dropped, [gone.path]);
  assert.deepEqual(cleaned.failures, []);

  // Two trees with work: one is saved and removed, the other changes late and moves back.
  const late = await create("HEAD", "dirty-01");
  const dirty = await create("HEAD", "dirty-02");
  for (const { path } of [late, dirty]) await writeFile(join(path, "work"), "saved in patch");
  const args = { stateDir, config, now: Date.now() + 30 * DAY };
  const { items } = await cleanWorktrees({ ...args, includeDirty: true });
  const result = await cleanConfirmed({ ...args, token: items, hooks: { afterMove: async (id) => {
    if (id !== "dirty-02") return;
    const parent = dirname(late.path);
    const name = (await readdir(parent)).find((entry) => entry.startsWith(".agent-mcp-removing-dirty-01-"))!;
    await writeFile(join(parent, name, "work"), "late edit");
  } } });
  assert.equal(result.refused, undefined);
  assert.deepEqual(result.removed.map(({ path, branchKept }) => [path, branchKept]), [[dirty.path, false]]);
  assert.deepEqual(result.failures.map(({ path }) => path), [late.path]);
  assert.equal(await readFile(join(late.path, "work"), "utf8"), "late edit");

  // Interrupted cleanups: an unchanged tree is removed, an edited one moves back.
  for (const [sequence, edited] of [[1, false], [2, true]] as const) {
    const { path, to, args: recovery, move, mark } = await recoveryFixture(t, { ...context, source, create }, sequence);
    await move();
    await mark();
    if (edited) await writeFile(join(to, "work"), "late edit");
    const preview = await cleanWorktrees(recovery);
    assert.deepEqual((await cleanConfirmed({ ...recovery, token: preview.items })).failures, []);
    assert.deepEqual([existsSync(to), existsSync(path)], [false, edited]);
  }
});

test("a confirm killed after it removed the placed links puts them back on recovery, and replaces nothing", { skip: !linux, timeout: 120_000 }, async (t) => {
  const { path, args, links, targets, records } = await linkedTree(t);
  const { items: token } = await cleanWorktrees(args);
  await killConfirm({ ...args, token }, "afterUnlink");
  await assert.rejects(links(), { code: "ENOENT" });
  await symlink("mine", join(path, "linked"));

  const { items } = await cleanWorktrees(args);
  assert.deepEqual(items.map((item) => item.kind), ["recover"]);
  const result = await cleanConfirmed({ ...args, token: items });
  assert.deepEqual([result.refused, result.failures], [undefined, []]);
  assert.deepEqual(await links(), ["mine", targets[1]]);
  assert.deepEqual(await records(), ["linked00-1.json"]);
});

test("recovery puts no link through a folder that was replaced, and keeps the claim", { skip: !linux, timeout: 120_000 }, async (t) => {
  const { root, path, args, links, targets, records } = await linkedTree(t);
  await killConfirm({ ...args, token: (await cleanWorktrees(args)).items }, "afterUnlink");
  const outside = join(root, "outside");
  await mkdir(outside);
  await rename(join(path, "web"), join(root, "web-aside"));
  await symlink(outside, join(path, "web"));

  const result = await cleanConfirmed({ ...args, token: (await cleanWorktrees(args)).items });
  assert.match(result.failures[0]!.reason, /links not put back: web\/linked; put them back/);
  assert.deepEqual([await readdir(outside), (await records()).map((name) => name.startsWith(".pruning-linked00-1-"))], [[], [true]]);

  await rm(join(path, "web"));
  await rename(join(root, "web-aside"), join(path, "web"));
  assert.deepEqual((await cleanConfirmed({ ...args, token: (await cleanWorktrees(args)).items })).failures, []);
  assert.deepEqual([await links(), await records()], [targets, ["linked00-1.json"]]);
});

test("a clean worktree that holds the state directory is kept although its patch folder is a link to elsewhere", { skip: !linux }, async (t) => {
  const { source, root, stateDir, config, create } = await cleaning(t);
  await writeFile(join(source, ".gitignore"), "store/\n");
  await git(source, "commit", "-qam", "ignore the store");
  const { path } = await create("HEAD", "holds000-1");
  const now = Date.now() + 30 * DAY;
  const { items: token } = await cleanWorktrees({ stateDir, config, now });
  assert.equal(token.length, 1);
  const store = join(path, "store");
  await rename(stateDir, store);
  await rm(join(store, "worktree-patches"), { recursive: true, force: true });
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "elsewhere"), join(store, "worktree-patches"));
  const { entries, items } = await cleanWorktrees({ stateDir: store, config, now });
  assert.deepEqual([items, entries.map(({ why }) => why)], [[], ["state directory inside a worktree"]]);
  const result = await cleanConfirmed({ stateDir: store, config, now, token });
  assert.equal(result.refused, "state directory inside a worktree");
  assert.ok(existsSync(path));
});

test("a creation is refused, with nothing made, when git does not answer about the base or the branch (#245)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { source, trees, create, records } = await repo(t);
  await git(source, "branch", "feature");
  lowLimits(t, { read: 1_500, slow: 1_500 });
  for (const [words, base, action, reason] of [
    ["symbolic-ref", "HEAD", HANG, "git_timeout"],
    ["symbolic-ref", "HEAD", "exit 128", "worktree_create_failed"],
    ["--symbolic-full-name", "feature", LATE, "git_timeout"],
    ["--symbolic-full-name", "feature", "exit 1", "worktree_create_failed"],
    ["show-ref", "HEAD", HANG, "git_timeout"],
    ["show-ref", "HEAD", "exit 128", "worktree_create_failed"],
    ["worktree add", "HEAD", HANG, "git_timeout"],
  ] as const) {
    const restore = fakeGit(t, words, action);
    await assert.rejects(create(base), refusal(reason), `${words}: ${action}`);
    restore();
    assert.deepEqual(await readdir(join(trees, "myrepo", "agent")).catch(() => []), [], words);
    assert.deepEqual(await records(), [], words);
    assert.equal(await git(source, "branch", "--list", "agent/*"), "", words);
  }
  // A detached HEAD and a plain commit have no name, and that is an answer.
  await git(source, "switch", "--detach");
  await create();
  await create(await git(source, "rev-parse", "HEAD"));
  assert.equal((await records()).length, 2);
});

test("a copy whose ignore check times out refuses with that reason (#245)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { source, create } = await repo(t, { copy: [".env"] });
  await writeFile(join(source, ".env"), "SECRET=1\n");
  lowLimits(t, { read: 1_500 });
  fakeGit(t, "check-ignore", HANG);
  await assert.rejects(create(), refusal("git_timeout"));
});

test("a rollback keeps the worktree when git does not answer (#245)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { create } = await repo(t);
  const made = await create();
  await writeFile(join(made.path, "work.txt"), "work");
  lowLimits(t, { read: 1_500 });
  fakeGit(t, "status", LATE);
  await made.rollback();
  assert.equal(await readFile(join(made.path, "work.txt"), "utf8"), "work");
});

test("clean keeps a worktree when git does not answer (#245)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { source, stateDir, config, create, commit } = await cleaning(t);
  const preview = async () => {
    const { entries, items } = await cleanWorktrees({ stateDir, config, now: Date.now() + 30 * DAY });
    return { items: items.length, entry: `${entries[0]?.outcome} (${entries[0]?.why})` };
  };
  const made = await create("main");
  await mkdir(join(made.path, "build"));
  await writeFile(join(made.path, "build", "out.bin"), "x");
  assert.deepEqual(await preview(), { items: 1, entry: "would remove (1 ignored: build/)" });
  lowLimits(t, { read: 1_500, slow: 1_500 });
  for (const [words, action, entry] of [
    ["--directory", HANG, "kept (git error)"],
    ["--directory", LATE, "kept (git error)"],
    ["ls-files -v", LATE, "kept (git error)"],
  ] as const) {
    const restore = fakeGit(t, words, action);
    assert.deepEqual(await preview(), { items: 0, entry }, `${words}: ${action}`);
    restore();
  }
  await writeFile(join(made.path, "work.txt"), "work");
  let restore = fakeGit(t, "status", LATE);
  assert.deepEqual(await preview(), { items: 0, entry: "kept (git error)" });
  restore();
  await rm(join(made.path, "work.txt"));
  await commit(made.path);
  for (const action of [HANG, "exit 128"]) {
    restore = fakeGit(t, "merge-base", action);
    assert.deepEqual(await preview(), { items: 0, entry: "kept (git error)" }, action);
    restore();
  }
  assert.deepEqual(await preview(), { items: 0, entry: "kept (unmerged commits)" });
  await git(source, "merge", "--no-ff", "-m", "merge", made.branch);
  assert.equal((await preview()).items, 1);
  assert.ok(existsSync(join(made.path, "build", "out.bin")));
});

test("a restore check that hangs does not vouch for the patches (#245)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { source, root, create } = await repo(t);
  const made = await create();
  await writeFile(join(made.path, "work.txt"), "work");
  const [gitDir, common, out] = [await git(made.path, "rev-parse", "--path-format=absolute", "--git-dir"), join(source, ".git"), join(root, "out")];
  await mkdir(out, { mode: 0o700 });
  await capture(made.path, gitDir, common, out);
  assert.deepEqual(await compare(made.path, gitDir, common, out), { ok: true });
  lowLimits(t, { slow: 1_500 });
  for (const action of [HANG, LATE]) {
    const restore = fakeGit(t, "read-tree", action);
    const began = Date.now();
    assert.deepEqual(await compare(made.path, gitDir, common, out), { ok: false, reason: "work can't be saved exactly" });
    assert.ok(Date.now() - began < 4_000);
    restore();
  }
});

test("a slow worktree add gets its time, and a removal is never cut short (#245)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { create, outcome } = await cleaning(t);
  lowLimits(t, { read: 1_500, slow: 20_000 });
  let restore = fakeGit(t, "worktree add", "sleep 2");
  const made = await create();
  restore();
  lowLimits(t, { slow: 1_500 });
  restore = fakeGit(t, "worktree remove", "sleep 2");
  assert.equal(await outcome(made.path, { days: 30 }), "removed");
  restore();
  assert.ok(!existsSync(made.path));
});

test("a restore check that hangs during a confirmed cleanup puts the worktree back (#245)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { stateDir, config, create } = await cleaning(t);
  const made = await create();
  await writeFile(join(made.path, "work.txt"), "work");
  const now = Date.now() + 30 * DAY;
  const { items } = await cleanWorktrees({ stateDir, config, now, includeDirty: true });
  assert.equal(items.length, 1);
  lowLimits(t, { slow: 1_500 });
  const result = await cleanConfirmed({ token: items, stateDir, config, now, hooks: {
    afterMove: () => { fakeGit(t, "read-tree", LATE); },
  } });
  assert.match(result.refused ?? "", /work can't be saved exactly/);
  assert.deepEqual(result.removed, []);
  assert.equal(await readFile(join(made.path, "work.txt"), "utf8"), "work");
});

/** linkedTree() with the token of its one removal, a folder outside it, and what is in the folders beside the worktree. */
async function takenTree(t: TestContext) {
  const tree = await linkedTree(t);
  const outside = join(tree.root, "outside");
  await mkdir(outside);
  const { items: token } = await cleanWorktrees(tree.args);
  const beside = async () => (await readdir(dirname(tree.path))).filter((name) => name.startsWith(".agent-mcp-links-"));
  const recover = async () => cleanConfirmed({ ...tree.args, token: (await cleanWorktrees(tree.args)).items });
  /** Puts a link to `outside` where the folder `at` was. The result puts the folder back. */
  const swap = async (at: string) => {
    await rename(at, `${at}-aside`);
    await symlink(outside, at);
    return async () => { await rm(at); await rename(`${at}-aside`, at); };
  };
  const once = (act: () => Promise<unknown>) => { let ran = false; return async () => { if (!ran) { ran = true; await act(); } }; };
  return { ...tree, outside, token, beside, recover, swap, once };
}

test("a file or folder that took a link's place just before the removal survives, and the worktree stays (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { path, args, targets, token, beside, records, once } = await takenTree(t);
  const place = join(path, "linked");
  let result = await cleanConfirmed({ ...args, token, hooks: { beforeTake: once(async () => {
    await rm(place);
    await writeFile(place, "my work");
  }) } });
  assert.deepEqual([result.removed, result.failures.length, result.leftClaims], [[], 1, []]);
  assert.match(result.failures[0]!.reason, /could not remove a placed link/);
  assert.equal(await readFile(place, "utf8"), "my work");
  assert.equal(await readlink(join(path, "web", "linked")), targets[1]);
  assert.deepEqual([await beside(), await records(), await journals(args.stateDir)], [[], ["linked00-1.json"], []]);

  await rm(place);
  await symlink(targets[0], place);
  result = await cleanConfirmed({ ...args, token: (await cleanWorktrees(args)).items, hooks: { beforeTake: once(async () => {
    await rm(place);
    await mkdir(place);
    await writeFile(join(place, "work.txt"), "my work");
  }) } });
  // A folder cannot be put back without the risk of replacing something, so it stays where the message says.
  const at = /what stood there is now (\S+)\)/.exec(result.failures[0]!.reason)![1]!;
  assert.equal(await readFile(join(at, "work.txt"), "utf8"), "my work");
  assert.equal(await readlink(join(path, "web", "linked")), targets[1]);
  assert.equal(result.leftClaims.length, 1);
});

test("links are neither taken from nor put into a folder that was swapped (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  for (const at of ["web", "."]) {
    const { path, args, targets, links, token, outside, records, swap, once } = await takenTree(t);
    await mkdir(join(outside, "web"));
    for (const name of ["linked", "web/linked"]) await writeFile(join(outside, name), "not agent-mcp's");
    let back = async () => {};
    const result = await cleanConfirmed({ ...args, token, hooks: {
      afterUnlink: once(async () => { back = await swap(join(path, at)); }),
    } });
    assert.deepEqual(result.removed, [], at);
    assert.match(result.failures[0]!.reason, /links not put back: .*web\/linked/, at);
    assert.deepEqual((await readdir(outside)).sort(), ["linked", "web"], at);
    for (const name of ["linked", "web/linked"]) assert.equal(await readFile(join(outside, name), "utf8"), "not agent-mcp's", at);
    await back();
    assert.equal((await records()).some((name) => name.startsWith(".pruning-")), true, at);
    // The journal's owner is this live process, so the recovery is tried again only with another owner.
    const [journal] = await journals(args.stateDir);
    const file = join(args.stateDir, "worktree-patches", journal!, "journal.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...saved, owner: { ...saved.owner, pid: 2 ** 22 + 1 } }));
    const again = await cleanConfirmed({ ...args, token: (await cleanWorktrees(args)).items });
    assert.deepEqual([again.refused, again.failures], [undefined, []], at);
    assert.deepEqual([await links(), await records()], [targets, ["linked00-1.json"]], at);
  }
});

test("a swap right before a link is taken removes nothing outside (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { path, args, targets, token, outside, swap } = await takenTree(t);
  await symlink(targets[1], join(outside, "linked"));
  const { ino } = await lstat(join(outside, "linked"));
  let taken = 0;
  let back = async () => {};
  const result = await cleanConfirmed({ ...args, token, hooks: {
    beforeTake: async () => { if (++taken === 2) back = await swap(join(path, "web")); },
  } });
  assert.deepEqual(result.removed, []);
  // By inode: an undo could have made an equal link again.
  assert.equal((await lstat(join(outside, "linked"))).ino, ino);
  await back();
  assert.deepEqual([await readlink(join(path, "linked")), await readlink(join(path, "web", "linked"))], targets);
});

for (const hook of ["beforeTake", "afterTake", "afterVerify", "afterUnlink"]) {
  test(`a confirm killed at ${hook} gets every link back (#246)`, { skip: !linux, timeout: 60_000 }, async (t) => {
    const { args, links, targets, token, beside, recover, records } = await takenTree(t);
    await killConfirm({ ...args, token }, hook);
    const result = await recover();
    assert.deepEqual([result.refused, result.failures], [undefined, []]);
    assert.deepEqual([await links(), await records(), await beside()], [targets, ["linked00-1.json"], []]);
  });
}

test("recovery goes on after a link it cannot put back, and finishes on the next try (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { root, path, args, links, targets, token, beside, recover, records } = await takenTree(t);
  await killConfirm({ ...args, token }, "afterUnlink");
  // The first link in the list is the one in web/.
  const [journal] = await journals(args.stateDir);
  const list = join(args.stateDir, "worktree-patches", journal!, "links-linked00-1");
  await writeFile(list, JSON.stringify(JSON.parse(await readFile(list, "utf8")).reverse()));
  await rename(join(path, "web"), join(root, "web-aside"));
  const first = await recover();
  assert.match(first.failures[0]!.reason, /links not put back: web\/linked; put them back or repair their folders, then run `worktree clean` again/);
  assert.equal(await readlink(join(path, "linked")), targets[0]);
  await rename(join(root, "web-aside"), join(path, "web"));
  assert.deepEqual((await recover()).failures, []);
  assert.deepEqual([await links(), await records(), await beside()], [targets, ["linked00-1.json"], []]);
});

test("recovery returns a foreign file a crash left aside, also one put back halfway (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  for (const state of ["aside", "halfway", "taken"] as const) {
    const { path, args, token, beside, recover } = await takenTree(t);
    await killConfirm({ ...args, token }, "afterTake");
    const kept = join(dirname(path), (await beside())[0]!, "0");
    const place = join(path, "linked");
    await rm(kept);
    await writeFile(kept, "my work");
    if (state === "halfway") await link(kept, place);
    if (state === "taken") await writeFile(place, "newer work");
    const result = await recover();
    if (state === "taken") {
      assert.ok(result.failures[0]!.reason.includes(`what stood there is now ${kept}`));
      assert.deepEqual([await readFile(kept, "utf8"), await readFile(place, "utf8")], ["my work", "newer work"]);
      await rm(kept);
      assert.deepEqual((await recover()).failures, []);
      assert.equal(await readFile(place, "utf8"), "newer work");
    } else {
      assert.deepEqual(result.failures, [], state);
      assert.equal(await readFile(place, "utf8"), "my work", state);
    }
    assert.deepEqual(await beside(), [], state);
  }
});

test("a recovery is refused when the links it would put back changed since its preview (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  const { path, args, token, beside, records } = await takenTree(t);
  await killConfirm({ ...args, token }, "afterTake");
  const [journal] = await journals(args.stateDir);
  const list = join(args.stateDir, "worktree-patches", journal!, "links-linked00-1");
  const bytes = await readFile(list);
  const { items } = await cleanWorktrees(args);
  const refused = async (what: string) => {
    const result = await cleanConfirmed({ ...args, token: items });
    assert.deepEqual(result.failures.map(({ reason }) => reason), ["journal changed"], what);
    assert.equal((await records()).some((name) => name.startsWith(".pruning-")), true, what);
  };
  await rm(list);
  await refused("list removed");
  await writeFile(list, "[]");
  await refused("list replaced");
  await writeFile(list, bytes);
  const kept = join(dirname(path), (await beside())[0]!, "0");
  const target = await readlink(kept);
  await rm(kept);
  await refused("entry removed");
  await writeFile(kept, "other");
  await refused("entry replaced under its name");
  await rm(kept);
  await symlink(target, kept);
  const fresh = (await cleanWorktrees(args)).items;
  assert.deepEqual((await cleanConfirmed({ ...args, token: fresh })).failures, []);
});

test("journals of 0.3.0, without a list or with a patch folder of that name, are still recovered (#246)", { skip: !linux, timeout: 60_000 }, async (t) => {
  for (const folder of [false, true]) {
    const { path, args, targets, token, recover, records } = await takenTree(t);
    await killConfirm({ ...args, token }, "afterClaim");
    const [journal] = await journals(args.stateDir);
    if (folder) await mkdir(join(args.stateDir, "worktree-patches", journal!, "links-linked00-1"));
    const result = await recover();
    assert.deepEqual(result.failures, []);
    assert.deepEqual(await records(), ["linked00-1.json"]);
    assert.equal(await readlink(join(path, "linked")), targets[0]);
  }
});

test("a journal of 0.3.1, with a list and no private folder, gets its links back (#246)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { args, links, targets, token, recover, records, path, beside } = await takenTree(t);
  await killConfirm({ ...args, token }, "afterUnlink");
  for (const name of await beside()) await rmdir(join(dirname(path), name));
  assert.deepEqual((await recover()).failures, []);
  assert.deepEqual([await links(), await records()], [targets, ["linked00-1.json"]]);
});

test("a swapped folder higher up is not followed, neither to take a link nor to return it (#246)", { skip: !linux }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-mcp-swap-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [tree, outside, held] = [join(root, "tree"), join(root, "outside"), join(root, "held")];
  for (const top of [join(tree, "a"), outside]) {
    await mkdir(join(top, "b"), { recursive: true });
    await symlink("target", join(top, "b", "linked"));
  }
  const placed = [{ path: "a/b/linked", link: "target" }];
  const swap = async () => { await rename(join(tree, "a"), join(root, "aside")); await symlink(outside, join(tree, "a")); };
  await assert.rejects(takeLinks(tree, placed, held, { beforeTake: swap }), /moved or replaced/);
  assert.equal(await readlink(join(outside, "b", "linked")), "target");
  await rm(join(outside, "b", "linked"));
  assert.deepEqual(await returnLinks(tree, placed, held), ["a/b/linked"]);
  assert.deepEqual(await readdir(join(outside, "b")), []);
});

test("off Linux a worktree whose links git shows as untracked is kept (#246)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { args, token, links, targets } = await takenTree(t);
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => { Object.defineProperty(process, "platform", real); });
  Object.defineProperty(process, "platform", { ...real, value: "darwin" });
  const { entries, items } = await cleanWorktrees(args);
  assert.deepEqual([entries[0]?.why, items], ["links git shows as untracked; ignore them or remove them by hand", []]);
  assert.match((await cleanConfirmed({ ...args, token })).refused!, /links git shows as untracked/);
  assert.deepEqual(await links(), targets);
});

test("a private folder that is swapped is not followed, neither to delete nor to put back (#246)", { skip: !linux }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agent-mcp-held-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [tree, outside, held] = [join(root, "tree"), join(root, "outside"), join(root, "held")];
  await mkdir(tree);
  await mkdir(outside);
  await symlink("target", join(tree, "linked"));
  await symlink("target", join(outside, "0"));
  const { ino } = await lstat(join(outside, "0"));
  const placed = [{ path: "linked", link: "target" }];
  await takeLinks(tree, placed, held, { afterVerify: async () => {
    await rename(held, join(root, "aside"));
    await symlink(outside, held);
  } });
  assert.equal((await lstat(join(outside, "0"))).ino, ino);
  assert.deepEqual(await readdir(join(root, "aside")), []);
  assert.deepEqual(await returnLinks(tree, placed, held), [held]);
  assert.deepEqual([(await lstat(join(outside, "0"))).ino, await readdir(tree)], [ino, []]);
});

test("the worktree that is checked is the one whose links are taken, also behind a swapped parent (#246)", { skip: !linux, timeout: 30_000 }, async (t) => {
  const { root, path, args, token, links, targets } = await takenTree(t);
  // The same path below another parent, with equal links but no worktree of ours.
  const parent = dirname(path);
  const other = join(root, "other");
  await mkdir(join(other, basename(path), "web"), { recursive: true });
  for (const [i, name] of ["linked", "web/linked"].entries()) await symlink(targets[i]!, join(other, basename(path), name));
  const result = await cleanConfirmed({ ...args, token, hooks: { afterCheck: async () => {
    await rename(parent, `${parent}-aside`);
    await symlink(other, parent);
  } } });
  assert.deepEqual([result.removed, result.failures.length], [[], 1]);
  assert.deepEqual((await readdir(join(other, basename(path)))).sort(), ["linked", "web"]);
  await rm(parent);
  await rename(`${parent}-aside`, parent);
  assert.deepEqual(await links(), targets);
});

test("a journal whose saved list cannot be read is only listed as kept (#246)", { skip: !linux || process.getuid?.() === 0, timeout: 30_000 }, async (t) => {
  const { args, token } = await takenTree(t);
  await killConfirm({ ...args, token }, "afterUnlink");
  const [journal] = await journals(args.stateDir);
  const list = join(args.stateDir, "worktree-patches", journal!, "links-linked00-1");
  await chmod(list, 0);
  const { entries, items } = await cleanWorktrees(args);
  await chmod(list, 0o600);
  assert.deepEqual([entries.map(({ outcome }) => outcome), items], [["kept"], []]);
});
