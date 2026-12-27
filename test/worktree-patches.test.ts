import { capture, compare, digest, refusals, untouched } from "../src/worktree-patches.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gitEnv } from "../src/git-env.ts";
import { writeRestoreMd } from "../src/worktree-patches.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "patch-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // gitEnv strips GIT_* for production calls. Isolate those calls from system config too.
  const gitBinary = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), '#!/bin/sh\nexport GIT_CONFIG_NOSYSTEM=1\n[ -f /dev/stdout ] && echo "$*" >> "$HOME/to-file.log"\nexec "$PATCH_TEST_GIT" "$@"\n', { mode: 0o700 });
  const env = { ...gitEnv(), HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: "1",
    PATCH_TEST_GIT: gitBinary, PATH: bin + ":" + process.env.PATH };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env });
  const repo = join(root, "repo");
  const tree = join(root, "agent");
  const out = join(root, "patch");
  git(root, "init", "-q", repo);
  git(repo, "config", "user.name", "tester");
  git(repo, "config", "user.email", "tester@example.org");
  git(repo, "config", "core.filemode", "true");
  writeFileSync(join(repo, "tracked"), "base\n");
  writeFileSync(join(repo, "exec"), "script\n", { mode: 0o755 });
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "--detach", tree);
  const dirs = [tree, git(tree, "rev-parse", "--absolute-git-dir").toString().trim(), join(repo, ".git")] as const;
  assert.notEqual(dirs[1], dirs[2]);
  const old = { PATH: process.env.PATH, PATCH_TEST_GIT: process.env.PATCH_TEST_GIT, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  Object.assign(process.env, { PATH: env.PATH, PATCH_TEST_GIT: gitBinary, HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: "1" });
  t.after(() => { for (const [key, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  return { root, tree, repo, out, dirs, git };
}

function listing(tree: string, contents = false): unknown[] {
  return readdirSync(tree, { recursive: true, encoding: "utf8" }).sort().filter(n => n !== ".git").map(n => {
    const path = join(tree, n);
    const s = lstatSync(path);
    return [n, s.size, contents ? [s.mode, s.isSymbolicLink() ? readlinkSync(path) : s.isFile() ? readFileSync(path) : null] : null];
  });
}

for (const scenario of ["staged", "unstaged", "partial", "untracked", "modes", "same-size", "CRLF", "filter"]) {
  test("round trip " + scenario, async t => {
    const { root, tree, repo, out, dirs, git } = fixture(t);
    const tracked = join(tree, "tracked");
    if (["partial", "staged"].includes(scenario)) {
      writeFileSync(tracked, "staged\n");
      git(tree, "add", "tracked");
    }
    if (["partial", "unstaged"].includes(scenario)) writeFileSync(tracked, "unstaged\n");
    if (scenario === "untracked") {
      writeFileSync(join(tree, "ü and space"), "some text");
      writeFileSync(join(tree, "binary"), randomBytes(1100000));
      symlinkSync("ü and space", join(tree, "link"));
    }
    if (scenario === "modes") {
      chmodSync(tracked, 0o755);
      chmodSync(join(tree, "exec"), 0o644);
    }
    if (scenario === "same-size") {
      const stamp = statSync(join(dirs[1], "index"));
      writeFileSync(tracked, "edit\n");
      utimesSync(join(dirs[1], "index"), stamp.atimeMs / 1000, stamp.mtimeMs / 1000);
    }
    if (scenario === "CRLF") {
      git(repo, "config", "core.autocrlf", "true");
      // Convert the existing checkout to the configured representation too.
      for (const name of ["tracked", "exec"]) rmSync(join(tree, name));
      git(tree, "checkout-index", "-a");
      writeFileSync(tracked, "changed\r\n");
    }
    if (scenario === "filter") {
      git(repo, "config", "filter.lower.clean", "tr A-Z a-z");
      writeFileSync(join(tree, ".gitattributes"), "tracked filter=lower\n");
      writeFileSync(tracked, "lowercase\n");
    }
    const objects = join(dirs[2], "objects");
    const before = listing(objects);
    assert.equal(await refusals(...dirs), undefined);
    const saved = await capture(...dirs, out);
    assert.deepEqual(await compare(...dirs, out), { ok: true });
    assert.deepEqual(listing(objects), before);
    assert.equal(statSync(out).mode & 0o777, 0o700);
    const fresh = join(root, "fresh");
    git(repo, "worktree", "add", "-q", "--detach", fresh, "HEAD");
    for (const [half, hash, args] of [[saved.staged, saved.stagedSha256, ["--index"]], [saved.worktree, saved.worktreeSha256, []]] as const) {
      const bytes = readFileSync(half);
      assert.equal(statSync(half).mode & 0o777, 0o600);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
      if (bytes.length) git(fresh, "apply", ...args, "--whitespace=nowarn", half);
    }
    assert.deepEqual(git(fresh, "ls-files", "-s", "-z"), git(tree, "ls-files", "-s", "-z"));
    assert.deepEqual(listing(fresh, true), listing(tree, true));
    if (scenario === "untracked") {
      assert.ok(statSync(saved.worktree).size > 1024 ** 2);
      assert.deepEqual(saved.counts, { staged: 0, unstaged: 0, untracked: 3 });
    }
    const head = git(tree, "rev-parse", "HEAD").toString().trim();
    await writeRestoreMd(out, { head, branch: "agent", path: tree });
    assert.ok(readFileSync(join(out, "restore.md"), "utf8").includes(head));
    assert.ok(!readdirSync(root).some(n => n.startsWith(".scratch-")));
  });
}

for (const variant of ["CRLF", "filter"]) test("refuses lossy " + variant, async t => {
  const { tree, repo, out, dirs, git } = fixture(t);
  if (variant === "CRLF") git(repo, "config", "core.autocrlf", "true");
  else {
    git(repo, "config", "filter.lower.clean", "tr A-Z a-z");
    writeFileSync(join(tree, ".gitattributes"), "tracked filter=lower\n");
  }
  writeFileSync(join(tree, "tracked"), "UPPER\n");
  const before = listing(tree, true);
  const index = readFileSync(join(dirs[1], "index"));
  await capture(...dirs, out);
  assert.deepEqual(await compare(...dirs, out), { ok: false, reason: "work can't be saved exactly" });
  assert.deepEqual(listing(tree, true), before);
  assert.deepEqual(readFileSync(join(dirs[1], "index")), index);
});

test("refusal reasons in order", async t => {
  const { tree, dirs, git, out } = fixture(t);
  writeFileSync(join(tree, ".gitignore"), "ignored\n");
  writeFileSync(join(tree, "ignored"), "x");
  execFileSync("mkfifo", [join(tree, "fifo")]);
  mkdirSync(join(tree, "nested/.git"), { recursive: true });
  writeFileSync(join(tree, ".gitmodules"), "");
  const head = git(tree, "rev-parse", "HEAD").toString().trim();
  git(tree, "update-index", "--add", "--cacheinfo", "160000," + head + ",module");
  git(tree, "update-index", "--assume-unchanged", "tracked");
  assert.equal(await refusals(...dirs), "index flags");
  git(tree, "update-index", "--no-assume-unchanged", "tracked");
  git(tree, "update-index", "--skip-worktree", "tracked");
  assert.equal(await refusals(...dirs), "index flags");
  git(tree, "update-index", "--no-skip-worktree", "tracked");
  assert.equal(await refusals(...dirs), "submodules");
  git(tree, "update-index", "--force-remove", "module");
  assert.equal(await refusals(...dirs), "submodules");
  rmSync(join(tree, ".gitmodules"));
  assert.equal(await refusals(...dirs), "nested repository");
  rmSync(join(tree, "nested"), { recursive: true });
  assert.equal(await refusals(...dirs), "special file");
  rmSync(join(tree, "fifo"));
  assert.equal(await refusals(...dirs), "ignored files");
  rmSync(join(tree, "ignored"));
  await assert.rejects(capture(...dirs, out, 1), { message: "too large to save" });
  git(tree, "switch", "-qc", "side");
  writeFileSync(join(tree, "tracked"), "side");
  git(tree, "commit", "-qam", "side");
  git(tree, "checkout", "-q", "--detach", head);
  writeFileSync(join(tree, "tracked"), "ours");
  git(tree, "commit", "-qam", "ours");
  assert.throws(() => git(tree, "merge", "side"));
  assert.equal(await refusals(...dirs), "unmerged entries");
});

test("missing promised blob refuses offline", async t => {
  const { root, repo, git, out } = fixture(t);
  const bare = join(root, "bare");
  git(root, "clone", "-q", "--bare", repo, bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  const clone = join(root, "clone");
  git(root, "clone", "-q", "--no-checkout", "--filter=blob:none", "file://" + bare, clone);
  const tree = join(root, "partial");
  git(clone, "worktree", "add", "--detach", "--no-checkout", tree);
  git(tree, "read-tree", "HEAD");
  const common = join(clone, ".git");
  const dirs = [tree, git(tree, "rev-parse", "--absolute-git-dir").toString().trim(), common] as const;
  const objects = join(common, "objects");
  const before = listing(objects);
  assert.match(git(tree, "rev-list", "--objects", "--missing=print", "HEAD").toString(), /^\?/m);
  try {
    await capture(...dirs, out);
    assert.deepEqual(await compare(...dirs, out), { ok: false, reason: "work can't be saved exactly" });
  } catch (error) { assert.equal((error as Error).message, "work can't be saved exactly"); }
  assert.deepEqual(listing(objects), before);

});

test("refuses patch and scratch locations resolving inside the tree", async t => {
  const { root, dirs, tree } = fixture(t);
  symlinkSync(tree, join(root, "alias"));
  const path = join(root, "alias", "missing", "patch");
  await assert.rejects(capture(...dirs, path), { message: "state directory inside a worktree" });
  assert.deepEqual(await compare(...dirs, path), { ok: false, reason: "state directory inside a worktree" });
  assert.equal(lstatSync(join(tree, "missing"), { throwIfNoEntry: false }), undefined);
});

test("untouched: a placed entry counts only below real folders, with the same target or hash", async t => {
  const root = mkdtempSync(join(tmpdir(), "placed-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "tree");
  mkdirSync(join(tree, "sub"), { recursive: true });
  writeFileSync(join(tree, "sub", "copy"), "secret");
  symlinkSync("/target", join(tree, "sub", "link"));
  const sha256 = await digest(join(tree, "sub", "copy"));
  const copy = { path: "sub/copy", sha256 };
  const link = { path: "sub/link", link: "/target" };
  assert.deepEqual(await untouched(tree, [copy, { path: "sub/gone", sha256 }, link]), ["sub/copy", "sub/link"]);
  assert.deepEqual(await untouched(tree, [{ ...copy, sha256: "0".repeat(64) }, { ...link, link: "/other" }]), []);
  assert.deepEqual(await untouched(tree, [{ path: "sub/link", sha256 }, { path: "sub/copy", link: "/target" }, { path: "sub", sha256 }]), []);

  // The same copy behind a link: neither a linked file nor a linked parent folder is the entry that was placed.
  symlinkSync(join(tree, "sub", "copy"), join(tree, "alias"));
  symlinkSync(join(tree, "sub"), join(tree, "folder"));
  assert.deepEqual(await untouched(tree, [{ path: "alias", sha256 }, { path: "folder/copy", sha256 }, { path: "folder/link", link: "/target" }]), []);
  // A FIFO must not make the check wait for a writer.
  execFileSync("mkfifo", [join(tree, "pipe")]);
  assert.deepEqual(await untouched(tree, [{ path: "pipe", sha256 }]), []);
});

test("placed: only an untouched entry that git ignores is left out, by its raw name", async t => {
  const { tree, dirs, out } = fixture(t);
  writeFileSync(join(tree, ".gitignore"), "copy\nodd*\n");
  writeFileSync(join(tree, "copy"), "secret");
  symlinkSync("/target", join(tree, "link"));
  const placed = [{ path: "copy", sha256: await digest(join(tree, "copy")) }, { path: "link", link: "/target" }];
  assert.equal(await refusals(...dirs), "ignored files");
  assert.equal(await refusals(...dirs, placed), undefined);
  await capture(...dirs, out);
  assert.match(readFileSync(join(out, "worktree.patch"), "utf8"), /^diff --git a\/link b\/link$/m);
  const inexact = { ok: false, reason: "work can't be saved exactly" };
  assert.deepEqual(await compare(...dirs, out), inexact);
  assert.deepEqual(await compare(...dirs, out, undefined, placed), { ok: true });
  writeFileSync(join(tree, "copy"), "edited");
  assert.equal(await refusals(...dirs, placed), "ignored files");
  assert.deepEqual(await compare(...dirs, out, undefined, placed), inexact);
  writeFileSync(join(tree, "copy"), "secret");

  // A name that is not UTF-8 decodes to the placed one.
  if (process.platform !== "linux") return;
  writeFileSync(join(tree, "odd\uFFFD"), "secret");
  placed.push({ path: "odd\uFFFD", sha256: placed[0].sha256! });
  assert.equal(await refusals(...dirs, placed), undefined);
  writeFileSync(Buffer.concat([Buffer.from(join(tree, "odd")), Buffer.from([0xff])]), "work");
  assert.equal(await refusals(...dirs, placed), "ignored files");
  assert.deepEqual(await compare(...dirs, out, undefined, placed), inexact);
});

test("capture stops a patch at the cap, and git never writes one to a file", async t => {
  const { root, tree, repo, out, dirs, git } = fixture(t);
  const log = () => readFileSync(join(root, "to-file.log"), { encoding: "utf8", flag: "a+" });
  writeFileSync(join(tree, "big"), randomBytes(100_000));
  await assert.rejects(capture(...dirs, out, 1_000), { message: "too large to save" });
  assert.equal(log(), "");
  assert.deepEqual(readdirSync(out), ["staged.patch"]);

  // Git warns about the line endings: only the patch counts towards the cap.
  git(repo, "config", "core.autocrlf", "input");
  writeFileSync(join(tree, "tracked"), "crlf\r\n");
  const size = statSync((await capture(...dirs, out)).worktree).size;
  await capture(...dirs, out, size);
  assert.equal(statSync(join(out, "worktree.patch")).size, size);
  await assert.rejects(capture(...dirs, out, size - 1), { message: "too large to save" });
  assert.equal(log(), "");
});

test("a placed link is compared by its target's bytes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "placed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync("a\ufffd", join(dir, "same"));
  symlinkSync(Buffer.from([0x61, 0xff]), join(dir, "changed"));
  const placed = ["same", "changed"].map((path) => ({ path, link: "a\ufffd" }));
  assert.deepEqual(await untouched(dir, placed), ["same"]);
});
