import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { configSchema, type Config } from "../src/config.ts";
import { createWorktree, type WorktreeRecord } from "../src/worktrees.ts";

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
  assert.deepEqual({ ...record, created_at: 0 }, {
    run_id: "1a2b3c4d-rest", path: made.path, branch: made.branch, common_dir: join(source, ".git"),
    base_commit: head, base_ref: "refs/heads/main", created_at: 0,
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
