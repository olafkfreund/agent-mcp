import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { RunKind } from "./backends/types.ts";
import { worktreeRoot, type Config } from "./config.ts";
import { checkProtected, git, PolicyError } from "./policy.ts";

/** What agent-mcp remembers about a worktree it created; `clean` acts only on these (#34). */
export type WorktreeRecord = {
  run_id: string;
  path: string;
  branch: string;
  common_dir: string;
  base_commit: string;
  base_ref?: string;
  created_at: number;
};

export type Created = { path: string; branch: string; rollback(): Promise<void> };

const validBase = /^[^\s\0-][^\s\0]*$/;
const failed = () => new PolicyError("worktree_create_failed", "the worktree could not be created");

export const inside = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

const recordsDir = (stateDir: string) => join(stateDir, "worktrees");

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Creates each missing component below `base` itself; any component that exists must be a real directory. */
async function mkdirs(base: string, parts: string[], mode?: number): Promise<void> {
  let at = base;
  for (const part of parts) {
    at = join(at, part);
    await mkdir(at, { mode }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const info = await lstat(at);
    if (!info.isDirectory() || info.isSymbolicLink()) throw failed();
  }
}

/** The planned path with its existing part resolved, checked before anything is written. */
async function place(path: string, config: Config): Promise<{ base: string; missing: string[] }> {
  const missing: string[] = [];
  let at = path;
  while (!(await exists(at))) {
    missing.unshift(basename(at));
    const up = dirname(at);
    if (up === at) throw failed();
    at = up;
  }
  const base = await realpath(at);
  await checkProtected(join(base, ...missing), config);
  return { base, missing };
}

async function rev(cwd: string, args: string[]): Promise<string | undefined> {
  return git(cwd, args).catch(() => undefined);
}

async function writeRecord(stateDir: string, record: WorktreeRecord): Promise<string> {
  const dir = recordsDir(stateDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${record.run_id}.json`);
  const temp = `${file}.tmp-${randomUUID()}`;
  await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  await rename(temp, file);
  return file;
}

async function copyInto(top: string, common: string, worktree: string, entry: string, kind: "copy" | "symlink", config: Config) {
  let source: string;
  try {
    source = await realpath(join(top, entry));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  // A committed symlink must not make agent-mcp read or link anything outside the checkout.
  if (!inside(top, source) || source === common || inside(common, source)) throw failed();
  const dest = join(worktree, entry);
  const parts = entry.split("/");
  await mkdirs(worktree, parts.slice(0, -1));
  if (await exists(dest)) return; // a tracked file wins
  if (kind === "symlink") {
    await checkProtected(source, config);
    await symlink(source, dest);
    return;
  }
  // Bind the checks to the opened file: no symlink, a regular file.
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await input.stat();
    if (!info.isFile()) throw failed();
    // A directory swapped for a symlink after the realpath check shows up here.
    if (process.platform === "linux" && !inside(top, await realpath(`/proc/self/fd/${input.fd}`))) throw failed();
    const output = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, info.mode & 0o777);
    try {
      await output.writeFile(await input.readFile());
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  // An unignored copy would be staged by the run's snapshot, writing the secret into the shared object store.
  if ((await git(worktree, ["check-ignore", "-q", "--", entry]).then(() => true, () => false)) !== true) throw failed();
}

export async function createWorktree(
  { source, runId, kind, base, config, stateDir }:
  { source: string; runId: string; kind: RunKind; base: string; config: Config; stateDir: string },
): Promise<Created> {
  if (!validBase.test(base)) throw new PolicyError("invalid_base", "the worktree base is not a commit");
  const topLevel = await rev(source, ["rev-parse", "--show-toplevel"]);
  const commonDir = await rev(source, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!topLevel || !commonDir) throw new PolicyError("linked_worktree_required", "worktree requires cwd inside a git repository");
  const [top, common] = await Promise.all([realpath(topLevel), realpath(commonDir)]);
  const base_commit = await rev(source, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]);
  if (!base_commit) throw new PolicyError("invalid_base", "the worktree base is not a commit");
  const named = base === "HEAD"
    ? await rev(source, ["symbolic-ref", "--quiet", "HEAD"])
    // Without --verify, rev-parse echoes --end-of-options as its own line: the ref is the last one.
    : (await rev(source, ["rev-parse", "--symbolic-full-name", "--end-of-options", base]))?.split("\n").at(-1);
  const base_ref = named && /^refs\/(heads|remotes)\//.test(named) ? named : undefined;

  const repoName = basename(dirname(common)).replace(/[^A-Za-z0-9._-]/g, "");
  const repo = ["", ".", ".."].includes(repoName) ? "repo" : repoName;
  const leaf = `${kind}-${runId.slice(0, 8)}`;
  const branch = `agent/${leaf}`;
  const planned = join(config.worktrees.root ?? worktreeRoot(), repo, "agent", leaf);
  const { base: existing, missing } = await place(planned, config);
  if (missing.length === 0) throw failed(); // the path exists already
  if (await rev(source, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]) !== undefined) throw failed();
  await mkdirs(existing, missing.slice(0, -1), 0o700);
  const target = join(existing, ...missing);

  let record: string | undefined;
  let path = target;
  const rollback = async () => {
    try {
      // Undo only what this attempt made, and only while the branch still sits at the base.
      const tip = await rev(source, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (tip !== undefined && tip !== base_commit) {
        process.stderr.write("agent-mcp: a created worktree was kept because its branch moved\n");
        return;
      }
      if (await exists(path)) await git(top, ["worktree", "remove", "--force", "--", path]);
      if (tip !== undefined) await git(top, ["branch", "-D", "--", branch]);
      if (record) await rm(record, { force: true });
    } catch {
      process.stderr.write("agent-mcp: a created worktree could not be removed\n");
    }
  };
  try {
    await git(top, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "worktree", "add", "-b", branch, "--", target, base_commit]);
  } catch {
    await rollback();
    throw failed();
  }
  try {
    path = await realpath(target);
    record = await writeRecord(stateDir, {
      run_id: runId, path, branch, common_dir: common, base_commit, ...(base_ref && { base_ref }), created_at: Date.now(),
    });
    for (const entry of config.worktrees.copy) await copyInto(top, common, path, entry, "copy", config);
    for (const entry of config.worktrees.symlink) await copyInto(top, common, path, entry, "symlink", config);
  } catch (error) {
    await rollback();
    throw error instanceof PolicyError ? error : failed();
  }
  return { path, branch, rollback };
}
