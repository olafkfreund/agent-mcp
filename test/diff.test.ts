import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { captureDiff, changedFiles, diffSize, reviewDiff, REVIEW_DIFF_CAP } from "../src/diff.ts";
import { git, snapshot } from "../src/policy.ts";
import { fakeGit, HANG, LATE, lowLimits } from "./fake-git.ts";

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "review-diff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function commit(cwd: string, message: string) {
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "--allow-empty", "-m", message]);
}

async function repo(t: TestContext) {
  const dir = await scratch(t);
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["config", "commit.gpgSign", "false"]);
  await writeFile(join(dir, "tracked"), "initial\n");
  await commit(dir, "initial commit");
  return dir;
}

test("uncommitted includes staged and unstaged edits and only the untracked names", async (t) => {
  const dir = await repo(t);
  await writeFile(join(dir, "staged"), "staged change\n");
  await git(dir, ["add", "staged"]);
  await writeFile(join(dir, "tracked"), "unstaged change\n");
  await writeFile(join(dir, "untracked"), "private contents");
  const diff = await reviewDiff(dir, "uncommitted");
  assert.match(diff, /^\+staged change$/m);
  assert.match(diff, /^\+unstaged change$/m);
  assert.match(diff, /content.*not included[^\n]*\nuntracked/im);
  assert.doesNotMatch(diff, /private contents/);
});

test("base compares the merge base with the feature worktree", async (t) => {
  const dir = await repo(t);
  const feature = join(await scratch(t), "feature");
  await git(dir, ["worktree", "add", "-b", "feature", feature]);
  await writeFile(join(feature, "added"), "feature change\n");
  await commit(feature, "feature commit");
  await writeFile(join(dir, "main-only"), "main change\n");
  await commit(dir, "advance main");
  await writeFile(join(feature, "tracked"), "pending change\n");
  await writeFile(join(feature, "feature-new"), "private base contents");
  const diff = await reviewDiff(feature, "base:main");
  assert.match(diff, /^\+feature change$/m);
  assert.match(diff, /^\+pending change$/m);
  assert.match(diff, /content.*not included[^\n]*\nfeature-new/im);
  assert.doesNotMatch(diff, /private base contents/);
  assert.doesNotMatch(diff, /main-only|main change/);
});

test("commit includes its message and patch despite pretty, signature and notes configuration", async (t) => {
  const dir = await repo(t);
  await git(dir, ["config", "format.pretty", "format:"]);
  await git(dir, ["config", "log.showSignature", "true"]);
  const sha = await git(dir, ["rev-parse", "HEAD"]);
  await git(dir, ["notes", "add", "-m", "private note", sha]);
  const diff = await reviewDiff(dir, `commit:${sha}`);
  assert.match(diff, /initial commit/);
  assert.match(diff, /^\+initial$/m);
  assert.doesNotMatch(diff, /private note/);
});

test("all targets scope changes and untracked names to the workspace", async (t) => {
  const dir = await repo(t);
  const base = await git(dir, ["rev-parse", "HEAD"]);
  for (const folder of ["sub", "sibling"]) {
    await mkdir(join(dir, folder));
    await writeFile(join(dir, folder, "tracked"), folder + " committed\n");
  }
  await commit(dir, "add files");
  const sha = await git(dir, ["rev-parse", "HEAD"]);
  for (const folder of ["sub", "sibling"]) {
    await writeFile(join(dir, folder, "tracked"), folder + " edit\n");
    await writeFile(join(dir, folder, folder + "-new"), "untracked");
  }
  const sub = join(dir, "sub");
  for (const target of ["uncommitted", `base:${base}`, `commit:${sha}`] as const) {
    const diff = await reviewDiff(sub, target);
    assert.match(diff, target.startsWith("commit:") ? /\+sub committed/ : /\+sub edit/);
    assert.doesNotMatch(diff, /sibling/);
    if (target.startsWith("commit:")) assert.doesNotMatch(diff, /sub-new/);
    else assert.match(diff, /sub-new/);
  }
});

test("changed files do not depend on the user's git diff settings (#222)", async (t) => {
  const dir = await repo(t);
  const [sub, inner] = [join(dir, "sub"), join(dir, "inner")];
  await mkdir(sub);
  await writeFile(join(sub, "x"), "x");
  await git(dir, ["init", inner]);
  await git(inner, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "one"]);
  await commit(dir, "a folder and a nested repository");
  const before = await snapshot(sub);
  await writeFile(join(dir, "tracked"), "changed\n");
  await git(inner, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "two"]);
  const after = await snapshot(sub);
  const expected = [{ status: "M", path: "inner" }, { status: "M", path: "tracked" }];
  assert.deepEqual(await changedFiles(sub, before, after), expected);
  await git(dir, ["config", "diff.relative", "true"]);
  assert.deepEqual(await changedFiles(sub, before, after), expected);
  await git(dir, ["config", "--unset", "diff.relative"]);
  await git(dir, ["config", "diff.ignoreSubmodules", "all"]);
  assert.deepEqual(await changedFiles(sub, before, after), expected);
});

test("more than 1 MiB of changed file names is listed in full (#222)", async (t) => {
  const dir = await repo(t);
  const before = await snapshot(dir);
  const names = Array.from({ length: 4600 }, (_, i) => `${String(i).padStart(5, "0")}${"n".repeat(230)}`);
  for (const name of names) writeFileSync(join(dir, name), "");
  const files = await changedFiles(dir, before, await snapshot(dir));
  assert.deepEqual(files?.map(({ path }) => path), names);
});

test("clean worktree returns the empty-diff message", async (t) => {
  assert.equal(await reviewDiff(await repo(t), "uncommitted"), "agent-mcp: the diff for uncommitted is empty");
});

test("the cap retains complete lines and counts the entire diff including untracked names", async (t) => {
  const dir = await repo(t);
  await writeFile(join(dir, "extra"), "omitted");
  const names = await reviewDiff(dir, "uncommitted");
  await writeFile(join(dir, "tracked"), "012345678é\n".repeat(23_000));
  const patch = await git(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "HEAD", "--", "."]) + "\n";
  const whole = patch + names;
  const kept = whole.slice(0, REVIEW_DIFF_CAP);
  assert.equal(REVIEW_DIFF_CAP, 200_000);
  assert.equal(await reviewDiff(dir, "uncommitted"), kept.slice(0, kept.lastIndexOf("\n") + 1) +
    `agent-mcp: diff cut at 200,000 of ${whole.length} characters`);
});

test("bad refs and non-repositories return only the failing step and status", async (t) => {
  const dir = await repo(t);
  const other = await scratch(t);
  for (const [cwd, target] of [[dir, "base:-x"], [dir, "base:no-such-ref"], [dir, "commit:0000000"],
    [other, "uncommitted"]] as const) {
    await assert.rejects(reviewDiff(cwd, target), { message: /^review_diff_failed: (ref|rev-parse) \d+$/ });
  }
});

test("repository hooks and external diff scripts do not run", async (t) => {
  const dir = await repo(t);
  const scripts = await scratch(t);
  const marker = join(scripts, "marker");
  const script = join(scripts, "post-index-change");
  await writeFile(script, '#!/bin/sh\ntouch "$(dirname "$0")/marker"\n', { mode: 0o755 });
  await git(dir, ["config", "core.hooksPath", scripts]);
  await git(dir, ["config", "diff.external", script]);
  await writeFile(join(dir, "tracked"), "changed\n");
  assert.match(await reviewDiff(dir, "uncommitted"), /^\+changed$/m);
  assert.equal(existsSync(marker), false);
});

test("a diff stopped by the time limit is never stored, whatever its exit code (#245)", { timeout: 30_000 }, async (t) => {
  const dir = await scratch(t);
  const file = join(dir, "diff.patch");
  const flood = "head -c 2000000 /dev/zero";
  // Over 1 MiB in time: stored and marked. Also shows that the limit alone makes the difference below.
  assert.equal(await captureDiff(["sh", "-c", flood], file), true);
  assert.match(readFileSync(file, "utf8"), /diff truncated at 1 MiB\n$/);
  await rm(file);
  lowLimits(t, { read: 0 });
  assert.equal(await captureDiff(["sh", "-c", "echo part"], file), true, "0 is no limit");
  await rm(file);
  lowLimits(t, { read: 500 });
  for (const script of ["exec sleep 5", "echo part; sleep 5 & exit 0", `sleep 5 & exec ${flood}`]) {
    const began = Date.now();
    assert.equal(await captureDiff(["sh", "-c", script], file), false, script);
    assert.ok(Date.now() - began < 3_000, script);
    assert.deepEqual(readdirSync(dir), [], script);
  }
});

test("a change list or diff size that comes after the limit is no answer (#245)", { timeout: 30_000 }, async (t) => {
  const dir = await repo(t);
  const before = await snapshot(dir);
  await writeFile(join(dir, "tracked"), "changed\n");
  const after = await snapshot(dir);
  const file = join(await scratch(t), "diff.patch");
  await writeFile(file, "diff");
  assert.deepEqual(await diffSize(dir, before, after, file), { added: 1, deleted: 1, bytes: 4 });
  lowLimits(t, { read: 500 });
  for (const action of [HANG, LATE]) {
    let restore = fakeGit(t, "--name-status", action);
    await assert.rejects(changedFiles(dir, before, after), { reason: "git_timeout" });
    restore();
    restore = fakeGit(t, "--shortstat", action);
    assert.equal(await diffSize(dir, before, after, file), undefined);
    restore();
  }
});
