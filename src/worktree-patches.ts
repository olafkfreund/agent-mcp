import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { putBackFile } from "./cleanup.ts";
import { gitEnv } from "./git-env.ts";
import { GIT_SAFE, gitLimits, OFFLINE } from "./policy.ts";

const inexact = "work can't be saved exactly";
const diff = ["--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const nulCount = (bytes: Buffer) => bytes.reduce((count, byte) => count + Number(byte === 0), 0);

function run(cwd: string, env: NodeJS.ProcessEnv, args: string[], input?: Buffer, limit?: number): Buffer {
  const result = spawnSync("git", ["-C", cwd, ...GIT_SAFE, "-c", "core.quotePath=false", "-c", "diff.noprefix=false",
    "-c", "diff.mnemonicPrefix=false", "-c", "color.ui=false", "-c", "diff.external=", ...args], {
    env: { ...gitEnv(), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...OFFLINE, ...env },
    // Node counts stderr towards maxBuffer too, and nothing reads it.
    stdio: ["pipe", "pipe", "ignore"], input, maxBuffer: limit ?? 64 * 1024 ** 2,
    // Past it `error` is set, even when git itself exited with 0 (#245). Blocking is fine: only the CLI's clean runs this.
    timeout: gitLimits.slow, killSignal: "SIGKILL",
  });
  if (limit !== undefined && (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") throw new Error("too large to save");
  if (result.status !== 0 || result.error) throw new Error(inexact);
  return result.stdout;
}

export async function fsyncDir(path: string) {
  const dir = await open(path, "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

export async function fsyncPublish(path: string, bytes: string | Uint8Array) {
  const tmp = join(dirname(path), `.tmp-${randomUUID()}`);
  const file = await open(tmp, "wx", 0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await rename(tmp, path);
    await fsyncDir(dirname(path));
  } finally { await rm(tmp, { force: true }); }
}

export async function digest(path: string | Buffer) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** An entry agent-mcp put into a worktree: a link with its target, or a copy with its hash, never both. */
export type Placed = { path: string; link?: string; sha256?: string };

/** Whether the folder of `path` is the tree's own. A parent swapped for a link would lead outside the worktree. */
const parentInTree = async (tree: string, path: string) =>
  await realpath(dirname(join(tree, path))) === join(await realpath(tree), dirname(path));

/**
 * Runs `act` with a path to the folder of `path` that stays on that folder when its name is swapped for something else.
 * `root` is the tree's real path from before its identity was checked. Linux only: elsewhere it always throws (#246).
 */
async function inFolderOf(root: string, path: string, act: (dir: string) => Promise<void>): Promise<void> {
  const folder = join(root, dirname(path));
  const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const dir = `/proc/self/fd/${handle.fd}`;
    const check = async () => { if (await readlink(dir) !== folder) throw new Error("the folder was moved or replaced"); };
    await check();
    await act(dir);
    await check();
  } finally { await handle.close(); }
}

/** Runs `act` with a path to the private folder `held` that stays on that folder, and refuses a link in its place. */
async function inHeld<T>(held: string, act: (dir: string) => Promise<T>): Promise<T> {
  const handle = await open(held, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { return await act(`/proc/self/fd/${handle.fd}`); } finally { await handle.close(); }
}

export type TakeHooks = { beforeTake?: () => unknown; afterTake?: () => unknown; afterVerify?: () => unknown };

/**
 * Deletes the placed `links` of a tree. Each is first renamed into the new private folder `held`, under its number, and
 * checked there: a file put in its place a moment ago is not deleted. Throws at the first problem (#246).
 */
export async function takeLinks(root: string, links: Placed[], held: string, hooks: TakeHooks = {}): Promise<void> {
  await mkdir(held, { mode: 0o700 });
  await inHeld(held, async (inside) => {
    for (const [i, { path, link }] of links.entries()) {
      const taken = join(inside, String(i));
      await hooks.beforeTake?.();
      await inFolderOf(root, path, (dir) => rename(join(dir, basename(path)), taken));
      await hooks.afterTake?.();
      if (!(await readlink(taken, "buffer")).equals(Buffer.from(link!))) throw new Error("not the placed link");
      await hooks.afterVerify?.();
      await unlink(taken);
    }
  });
}

/**
 * Undoes takeLinks(), also one that a crash cut short, and replaces nothing. Returns the links it could not put back, with
 * the path of an entry that stays in `held`; empty when all is done, and `held` is gone then.
 */
export async function returnLinks(root: string, links: Placed[], held: string): Promise<string[]> {
  const present = (path: string) => lstat(path).then(() => true, () => false);
  if (!await present(held)) return await putBack(undefined);
  try {
    const left = await inHeld(held, putBack);
    if (left.length) return left;
  } catch { return [held]; } // Not our folder, so nothing in it is touched.
  return await rmdir(held).then(() => [], (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : [held]);

  async function putBack(inside: string | undefined): Promise<string[]> {
    const left: string[] = [];
    for (const [i, { path, link }] of links.entries()) {
      const taken = inside && join(inside, String(i));
      try {
        await inFolderOf(root, path, async (dir) => {
          const at = join(dir, basename(path));
          if (taken && await present(taken)) {
            if ("left" in await putBackFile(taken, at)) throw new Error("its place is taken, or it is a folder");
          } else if (link !== undefined) {
            await symlink(link, at).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
          }
        });
      } catch {
        left.push(taken && await present(taken) ? `${path} (what stood there is now ${join(held, String(i))})` : path);
      }
    }
    return left;
  }
}

/** The paths of the entries that are still as agent-mcp placed them. Any error means an entry is not. */
export async function untouched(tree: string, placed: Placed[]): Promise<string[]> {
  const same = async ({ path, link, sha256 }: Placed) => {
    const at = join(tree, path);
    if (!await parentInTree(tree, path)) return false;
    if (link !== undefined) return (await readlink(at, "buffer")).equals(Buffer.from(link));
    return (await lstat(at)).isFile() && await digest(at) === sha256;
  };
  const paths: string[] = [];
  for (const entry of placed) if (await same(entry).catch(() => false)) paths.push(entry.path);
  return paths;
}

// Keep raw pathname bytes, including names that do not decode as UTF-8.
async function* walk(root: Buffer, prefix = Buffer.alloc(0) as Buffer): AsyncGenerator<{ name: Buffer, path: Buffer, mode: number, kind: string }> {
  for (const entry of await readdir(root, { withFileTypes: true, encoding: "buffer" })) {
    const name = Buffer.concat([prefix, entry.name]);
    if (name.equals(Buffer.from(".git"))) continue;
    const path = Buffer.concat([root, Buffer.from("/"), entry.name]);
    if (entry.name.equals(Buffer.from(".git"))) yield { name, path, mode: 0, kind: "nested" };
    else if (entry.isDirectory()) {
      yield { name, path, mode: 0, kind: "directory" };
      yield* walk(path, Buffer.concat([name, Buffer.from("/")]));
    }
    else {
      const mode = (await lstat(path)).mode;
      const kind = entry.isFile() ? "file" : entry.isSymbolicLink() ? "link" : "special";
      yield { name, path, mode, kind };
    }
  }
}

export function hiddenIndexEdits(tree: string, gitDir: string, commonDir: string): boolean {
  const env = { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir };
  // Git clears visible skip-worktree flags in memory when sparse checkout is enabled.
  const entries = run(tree, env, ["-c", "core.sparseCheckout=false", "ls-files", "-v", "-z"]).toString("latin1").split("\0");
  return entries.some(entry => {
    if (/^[Ss] /.test(entry)) {
      const path = Buffer.concat([Buffer.from(tree + sep), Buffer.from(entry.slice(2), "latin1")]);
      return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    }
    return /^[a-z] /.test(entry);
  });
}

/** True when an index submodule holds a `.git`, as git's own test before `worktree remove`. */
export function populatedSubmodules(tree: string, gitDir: string, commonDir: string): boolean {
  const env = { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir };
  const entries = run(tree, env, ["ls-files", "-s", "-z"]).toString("latin1").split("\0");
  return entries.some(entry => {
    if (!entry.startsWith("160000 ")) return false;
    const path = Buffer.from(entry.slice(entry.indexOf("\t") + 1), "latin1");
    const dotGit = Buffer.concat([Buffer.from(tree + sep), path, Buffer.from(`${sep}.git`)]);
    return lstatSync(dotGit, { throwIfNoEntry: false }) !== undefined;
  });
}

/** The names git ignores, as latin1 to keep their raw bytes: the untouched `placed` entries, and all others. */
async function ignoredNames(tree: string, gitDir: string, commonDir: string, placed: Placed[]) {
  const listed = run(tree, { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir }, ["ls-files", "-z", "-o", "-i", "--exclude-standard"]);
  const names = listed.toString("latin1").split("\0").filter(Boolean);
  const same = new Set((await untouched(tree, placed)).map(path => Buffer.from(path).toString("latin1")));
  return { ours: names.filter(name => same.has(name)), others: names.filter(name => !same.has(name)) };
}

export async function refusals(tree: string, gitDir: string, commonDir: string, placed: Placed[] = []) {
  const env = { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir };
  if (run(tree, env, ["ls-files", "-u", "-z"]).length) return "unmerged entries";
  if (hiddenIndexEdits(tree, gitDir, commonDir)) return "index flags";
  if (/(?:^|\0)160000 /.test(run(tree, env, ["ls-files", "-s", "-z"]).toString("latin1")) ||
      lstatSync(join(tree, ".gitmodules"), { throwIfNoEntry: false })) return "submodules";
  let special = false;
  for await (const entry of walk(Buffer.from(tree))) {
    if (entry.kind === "nested") return "nested repository";
    if (entry.kind === "special") special = true;
  }
  if (special) return "special file";
  if ((await ignoredNames(tree, gitDir, commonDir, placed)).others.length) return "ignored files";
}

export async function resolvedParent(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(path, { throwIfNoEntry: false })) throw error;
    return resolve(await resolvedParent(dirname(path)), basename(path));
  }
}

async function scratch<T>(tree: string, gitDir: string, commonDir: string, out: string,
  use: (dir: string, env: NodeJS.ProcessEnv) => Promise<T>) {
  const root = await realpath(tree);
  for (const location of [dirname(resolve(out)), resolve(out)]) {
    const dest = await resolvedParent(location);
    if (dest === root || dest.startsWith(root + sep)) throw new Error("state directory inside a worktree");
  }
  await mkdir(out, { recursive: true, mode: 0o700 });
  const output = await lstat(out);
  if (!output.isDirectory() || (output.mode & 0o077)) throw new Error("patch directory must be private");
  await fsyncDir(dirname(out));
  const dir = join(dirname(resolve(out)), `.scratch-${randomUUID()}`);
  await mkdir(dir, { mode: 0o700 });
  try {
    const index = join(dir, "index");
    const original = join(gitDir, "index");
    const times = await stat(original);
    await copyFile(original, index);
    await utimes(index, times.atimeMs / 1000, times.mtimeMs / 1000);
    const objects = join(dir, "objects");
    await mkdir(objects);
    return await use(dir, { GIT_DIR: gitDir, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(commonDir, "objects")), GIT_LITERAL_PATHSPECS: "1" });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function capture(tree: string, gitDir: string, commonDir: string, outDir: string, cap = 64 * 1024 ** 2) {
  return scratch(tree, gitDir, commonDir, outDir, async (_dir, env) => {
    const staged = join(outDir, "staged.patch");
    const worktree = join(outDir, "worktree.patch");
    const save = (path: string, args: string[]) => fsyncPublish(path, run(tree, env, args, undefined, cap));
    const names = (args: string[]) => nulCount(run(tree, env, ["diff", "--no-renames", "--name-only", "-z", ...args]));
    const untracked = run(tree, env, ["ls-files", "-z", "-o", "--exclude-standard"]);
    const counts = { staged: names(["--cached", "HEAD"]), unstaged: names([]), untracked: nulCount(untracked) };
    await save(staged, ["diff", "--cached", ...diff, "HEAD", "--"]);
    if (untracked.length) run(tree, env, ["add", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"], untracked);
    await save(worktree, ["diff", ...diff, "--"]);
    return { staged, worktree, stagedSha256: await digest(staged), worktreeSha256: await digest(worktree), counts };
  });
}

async function inventory(tree: string, includeDirectories: boolean) {
  const files = new Map<string, string>();
  const modeMask = includeDirectories ? 0o7777 : 0o100;
  for await (const { name, path, kind, mode } of walk(Buffer.from(tree))) {
    if (kind === "link") files.set(name.toString("hex"), "link " + (await readlink(path, { encoding: "hex" })));
    else if (kind === "file") files.set(name.toString("hex"), `${mode & modeMask} ${await digest(path)}`);
    else if (kind === "directory") {
      if (includeDirectories) files.set(name.toString("hex"), `directory ${(await lstat(path)).mode & modeMask}`);
    }
    else throw new Error(inexact);
  }
  return files;
}

export async function compare(tree: string, gitDir: string, commonDir: string, patchDir: string, recoveryHead?: string, placed: Placed[] = []): Promise<{ok: true} | {ok: false, reason: string}> {
  const allowMissing = recoveryHead !== undefined;
  try {
    return await scratch(tree, gitDir, commonDir, patchDir, async (dir, env) => {
      const entries = ["ls-files", "-s", "-z"];
      const expected = run(tree, env, entries);
      const dest = join(dir, "tree");
      await mkdir(dest);
      env.GIT_WORK_TREE = dest;
      env.GIT_INDEX_FILE = join(dir, "restore-index");
      run(dest, env, ["read-tree", recoveryHead ?? "HEAD"]);
      run(dest, env, ["checkout-index", "-a", "-u"]);
      for (const half of ["staged", "worktree"]) {
        const patch = resolve(patchDir, half + ".patch");
        if ((await stat(patch)).size) run(dest, env, ["apply", ...(half === "staged" ? ["--index"] : []), "--binary", "--whitespace=nowarn", patch]);
      }
      if (!expected.equals(run(dest, env, entries))) throw new Error(inexact);
      const real = await inventory(tree, allowMissing);
      const restored = await inventory(dest, allowMissing);
      // Asked after the inventory, so that a copy edited in between still counts as work.
      for (const name of placed.length ? (await ignoredNames(tree, gitDir, commonDir, placed)).ours : []) {
        const key = Buffer.from(name, "latin1").toString("hex");
        real.delete(key);
        restored.delete(key);
      }
      if ((!allowMissing && real.size !== restored.size) || [...real].some(([k, v]) => restored.get(k) !== v)) throw new Error(inexact);
      if (recoveryHead && run(tree, env, ["rev-parse", "--verify", "HEAD"]).toString().trim() !== recoveryHead) {
        return { ok: false as const, reason: "HEAD changed" };
      }
      return { ok: true as const };
    });
  } catch (error) {
    return { ok: false, reason: error instanceof Error && error.message === "state directory inside a worktree" ? error.message : inexact };
  }
}

export async function readRestoreHead(patchDir: string): Promise<string | undefined> {
  const file = join(patchDir, "restore.md");
  if (!(await lstat(file)).isFile()) return;
  const instructions = await readFile(file, "utf8");
  return /^git worktree add --detach restored '([0-9a-f]{40,64})'$/m.exec(instructions)?.[1];
}

export async function savedIndexMatches(gitDir: string, commonDir: string, patchDir: string, head: string): Promise<boolean> {
  return scratch(gitDir, gitDir, commonDir, patchDir, async (dir, env) => {
    env.GIT_WORK_TREE = dir;
    const entries = ["ls-files", "-s", "-z"];
    const actual = run(dir, env, entries);
    env.GIT_INDEX_FILE = join(dir, "restore-index");
    run(dir, env, ["read-tree", head]);
    const patch = join(patchDir, "staged.patch");
    if ((await stat(patch)).size) run(dir, env, ["apply", "--cached", "--binary", "--whitespace=nowarn", patch]);
    return actual.equals(run(dir, env, entries));
  });
}

export function writeRestoreMd(patchDir: string, info: { head: string, branch: string, path: string }) {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  return fsyncPublish(join(patchDir, "restore.md"), [
    "# Restore saved work", "", `Original tree: ${JSON.stringify(info.path)}`, `Original branch: ${JSON.stringify(info.branch)}`,
    "", "From the repository, choose an unused destination and run:", "", "```sh",
    `git worktree add --detach restored ${quote(info.head)}`, "cd restored",
    ...["staged", "worktree"].map(half => {
      const patch = quote(resolve(patchDir, half + ".patch"));
      return `if test -s ${patch}; then git apply ${half === "staged" ? "--index " : ""}--binary --whitespace=nowarn ${patch}; fi`;
    }), "```", "",
  ].join("\n"));
}
