import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { RunKind } from "./backends/types.ts";
import { worktreeRoot, type Config } from "./config.ts";
import { acquireLock, checkProtected, git, OFFLINE, PolicyError } from "./policy.ts";

/** What agent-mcp remembers about a worktree it created; `clean` acts only on these (#34). */
export type WorktreeRecord = {
  run_id: string;
  path: string;
  branch: string;
  common_dir: string;
  base_commit: string;
  base_ref?: string;
  /** Written to the worktree's git dir at creation: a worktree re-added at the same path lacks it. */
  marker: string;
  created_at: number;
};

/** `placed`: the entries agent-mcp copied or linked in. */
export type Created = { path: string; branch: string; placed: string[]; rollback(): Promise<void> };

const MARKER = "agent-mcp-created";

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

async function rev(cwd: string, args: string[], extra?: Record<string, string>): Promise<string | undefined> {
  return git(cwd, args, undefined, extra).catch(() => undefined);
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

/** Copies or links one configured entry, adding it to `placed` before it writes anything there. */
async function copyInto(
  top: string, common: string, worktree: string, entry: string, kind: "copy" | "symlink", config: Config, placed: string[],
): Promise<void> {
  let source: string;
  try {
    source = await realpath(join(top, entry));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
  const allowed = (path: string) => inside(top, path) && path !== common && !inside(common, path);
  // A committed symlink must not make agent-mcp read or link anything outside the checkout.
  if (!allowed(source)) throw failed();
  const dest = join(worktree, entry);
  const parts = entry.split("/");
  await mkdirs(worktree, parts.slice(0, -1));
  if (await exists(dest)) return; // a tracked file wins
  if (kind === "symlink") {
    await checkProtected(source, config);
    placed.push(entry);
    await symlink(source, dest);
    return;
  }
  // Bind the checks to the opened file: no symlink, a regular file.
  // O_NONBLOCK: a FIFO must be refused, not wait for a writer.
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile()) throw failed();
    // A directory swapped for a symlink after the realpath check shows up here.
    if (process.platform === "linux" && !allowed(await realpath(`/proc/self/fd/${input.fd}`))) throw failed();
    placed.push(entry);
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

/** The lock's owner run, "" when there is no lock, undefined when it can't be read. */
async function lockOwner(gitDir: string): Promise<string | null | undefined> {
  try {
    return (JSON.parse(await readFile(join(gitDir, "agent-mcp.lock"), "utf8")) as { run_id?: string | null }).run_id ?? null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
}

/**
 * The checks before a worktree is created, read-only (#65): the base, the source repository and the placement under
 * the root. It does not predict a collision on the run's own path or branch, `git worktree add`, or the configured
 * copies and links, which are checked once the worktree exists.
 */
export async function checkWorktreeBase(
  { source, base, config, offline }: { source: string; base: string; config: Config; offline?: boolean },
) {
  // A dry run never fetches (#65): in a partial clone, a base that isn't local yet is refused instead.
  const extra = offline ? OFFLINE : undefined;
  if (!validBase.test(base)) throw new PolicyError("invalid_base", "the worktree base is not a commit");
  const topLevel = await rev(source, ["rev-parse", "--show-toplevel"], extra);
  const commonDir = await rev(source, ["rev-parse", "--path-format=absolute", "--git-common-dir"], extra);
  if (!topLevel || !commonDir) throw new PolicyError("linked_worktree_required", "worktree requires cwd inside a git repository");
  const [top, common] = await Promise.all([realpath(topLevel), realpath(commonDir)]);
  const base_commit = await rev(source, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`], extra);
  if (!base_commit) throw new PolicyError("invalid_base", "the worktree base is not a commit");
  const repoName = basename(dirname(common)).replace(/[^A-Za-z0-9._-]/g, "");
  const repo = ["", ".", ".."].includes(repoName) ? "repo" : repoName;
  // What createWorktree checks while it makes the directories, without making them: the parts it would create are
  // new directories, and an existing part must be a real one. Other errors (ENOTDIR) surface as they would there.
  const root = config.worktrees.root ?? worktreeRoot();
  const planned = await place(root, config);
  let parent = join(planned.base, ...planned.missing);
  if (planned.missing.length === 0) {
    parent = await realpath(root);
    await checkProtected(parent, config);
    for (const part of [repo, "agent"]) {
      parent = join(parent, part);
      const info = await lstat(parent).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (!info) break;
      if (!info.isDirectory() || info.isSymbolicLink()) throw failed();
    }
  }
  await checkProtected(parent, config);
  return { top, common, base_commit, repo };
}

export async function createWorktree(
  { source, runId, kind, base, config, stateDir }:
  { source: string; runId: string; kind: RunKind; base: string; config: Config; stateDir: string },
): Promise<Created> {
  const { top, common, base_commit, repo } = await checkWorktreeBase({ source, base, config });
  const named = base === "HEAD"
    ? await rev(source, ["symbolic-ref", "--quiet", "HEAD"])
    // Without --verify, rev-parse echoes --end-of-options as its own line: the ref is the last one.
    : (await rev(source, ["rev-parse", "--symbolic-full-name", "--end-of-options", base]))?.split("\n").at(-1);
  const base_ref = named && /^refs\/(heads|remotes)\//.test(named) ? named : undefined;

  const leaf = `${kind}-${runId.slice(0, 8)}`;
  const branch = `agent/${leaf}`;
  // The root is checked before it is created; below it, every directory must be a real one, never a symlink.
  const root = config.worktrees.root ?? worktreeRoot();
  const planned = await place(root, config);
  await mkdirs(planned.base, planned.missing, 0o700);
  const rootReal = await realpath(root);
  await checkProtected(rootReal, config);
  await mkdirs(rootReal, [repo, "agent"], 0o700);
  const target = join(rootReal, repo, "agent", leaf);
  await checkProtected(target, config);
  if (await exists(target)) throw failed();
  if (await rev(source, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]) !== undefined) throw failed();
  // A failed add made nothing this attempt can prove is its own: leave whatever is there.
  await git(top, ["worktree", "add", "-b", branch, "--", target, base_commit]).catch(() => { throw failed(); });

  let record: string | undefined;
  let path = target;
  const placed: string[] = [];
  const keep = (why: string) => { process.stderr.write(`agent-mcp: a created worktree was kept (${why})\n`); };
  const rollback = async () => {
    try {
      // Undo only an untouched worktree of this run: branch at the base, no lock of another run,
      // and nothing in the tree but what agent-mcp placed there.
      if (await rev(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) !== base_commit) return keep("branch moved");
      const gitDir = await rev(path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
      const owner = gitDir && await lockOwner(gitDir);
      if (!gitDir || (owner !== "" && owner !== runId)) return keep("in use");
      const status = (await git(path, ["status", "--porcelain", "-z", "--untracked-files=all"])).split("\0").filter(Boolean);
      if (!status.every((line) => placed.some((entry) => line === `?? ${entry}`))) return keep("changed");
      await git(top, ["worktree", "remove", "--force", "--", path]);
      await git(top, ["branch", "-D", "--", branch]);
      if (record) await rm(record, { force: true });
    } catch {
      keep("git error");
    }
  };
  try {
    path = await realpath(target);
    const marker = randomUUID();
    const gitDir = await git(path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    await writeFile(join(gitDir, MARKER), marker, { mode: 0o600, flag: "wx" });
    record = await writeRecord(stateDir, {
      run_id: runId, path, branch, common_dir: common, base_commit, ...(base_ref && { base_ref }), marker, created_at: Date.now(),
    });
    for (const entry of config.worktrees.copy) await copyInto(top, common, path, entry, "copy", config, placed);
    for (const entry of config.worktrees.symlink) await copyInto(top, common, path, entry, "symlink", config, placed);
  } catch (error) {
    await rollback();
    throw error instanceof PolicyError ? error : failed();
  }
  return { path, branch, placed, rollback };
}

export type CleanEntry = {
  path: string;
  outcome: "removed" | "would remove" | "kept" | "dropped" | "would drop";
  why?: string;
};

const validId = /^[A-Za-z0-9_-]{1,128}$/;

async function readRecord(dir: string, name: string): Promise<WorktreeRecord | undefined> {
  const id = name.slice(0, -".json".length);
  if (!name.endsWith(".json") || !validId.test(id)) return;
  try {
    if (!(await lstat(join(dir, name))).isFile()) return;
    const record = JSON.parse(await readFile(join(dir, name), "utf8")) as WorktreeRecord;
    const text = (value: unknown) => typeof value === "string" && value.length > 0 && !value.includes("\0");
    if (record?.run_id !== id || ![record.path, record.common_dir].every((path) => text(path) && isAbsolute(path))
      || !text(record.branch) || !record.branch.startsWith("agent/") || !/^[0-9a-f]{40,64}$/.test(record.base_commit)
      || (record.base_ref !== undefined && !/^refs\/(heads|remotes)\//.test(record.base_ref))
      || typeof record.marker !== "string" || !/^[0-9a-f-]{36}$/.test(record.marker)
      || typeof record.created_at !== "number" || !Number.isFinite(record.created_at)) return;
    return record;
  } catch {
    return;
  }
}

const succeeds = (cwd: string, args: string[]) => git(cwd, args).then(() => true, () => false);

/**
 * Removes worktrees agent-mcp created once they are merged into their base, or old with no commits (#34).
 * Never one with uncommitted or untracked work, in use by a run, or that no longer matches its record.
 */
export async function cleanWorktrees(
  { stateDir, config, dryRun = false, now = Date.now() }: { stateDir: string; config: Config; dryRun?: boolean; now?: number },
): Promise<CleanEntry[]> {
  const dir = recordsDir(stateDir);
  const names = await readdir(dir).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
    throw new Error("the worktree records could not be read");
  });
  const records = (await Promise.all(names.map((name) => readRecord(dir, name))))
    .filter((record): record is WorktreeRecord => record !== undefined)
    .sort((a, b) => a.created_at - b.created_at);
  const entries: CleanEntry[] = [];
  for (const record of records) entries.push(await cleanOne(record, join(dir, `${record.run_id}.json`), config, dryRun, now));
  return entries;
}

async function cleanOne(record: WorktreeRecord, file: string, config: Config, dryRun: boolean, now: number): Promise<CleanEntry> {
  const { path, branch, common_dir, base_commit, base_ref } = record;
  const kept = (why: string): CleanEntry => ({ path, outcome: "kept", why });
  if (!(await exists(path))) {
    // Gone: drop the record once git no longer lists the worktree, or the repository itself is gone. The branch stays.
    const listed = await git(common_dir, ["worktree", "list", "--porcelain", "-z"])
      .then((list) => list.split("\0").includes(`worktree ${path}`), () => !existsSync(common_dir) ? false : undefined);
    if (listed !== false) return kept("missing, still known to git");
    if (dryRun) return { path, outcome: "would drop" };
    await rm(file, { force: true });
    return { path, outcome: "dropped" };
  }
  let gitDir: string;
  try {
    gitDir = await git(path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  } catch {
    return kept("no longer matches its record");
  }
  let lock: string | undefined;
  if (dryRun) {
    // shortcut: a dry run takes no lock, so any lock file (even a stale one) reads as in use.
    if (await exists(join(gitDir, "agent-mcp.lock"))) return kept("in use");
  } else {
    try {
      lock = await acquireLock(gitDir);
    } catch {
      return kept("in use");
    }
  }
  const release = async () => { if (lock) await rm(lock, { force: true }); };
  try {
    // Identity under the lock: same repository, branch and creation marker, so a worktree re-added at this path
    // or switched to another branch is never removed.
    const [info, common, current, marker] = await Promise.all([
      lstat(path),
      git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((value) => realpath(value)),
      git(path, ["branch", "--show-current"]),
      readFile(join(gitDir, MARKER), "utf8").catch(() => undefined),
    ]);
    if (!info.isDirectory() || common !== common_dir || current !== branch || gitDir === common || marker !== record.marker) {
      await release();
      return kept("no longer matches its record");
    }
    if (await git(path, ["status", "--porcelain", "--untracked-files=all"]) !== "") {
      await release();
      return kept("uncommitted changes");
    }
    const head = `refs/heads/${branch}`;
    const commits = Number(await git(path, ["rev-list", "--count", `${base_commit}..${head}`]));
    const merged = commits > 0 && base_ref !== undefined
      && await succeeds(path, ["rev-parse", "--verify", "--quiet", base_ref])
      && await succeeds(path, ["merge-base", "--is-ancestor", head, base_ref]);
    const days = config.worktrees.retain_days;
    const abandoned = commits === 0 && days > 0 && now - record.created_at > days * 86_400_000;
    if (!merged && !abandoned) {
      await release();
      return kept(commits > 0 ? "unmerged commits" : "recent");
    }
    if (dryRun) return { path, outcome: "would remove" };
    // No --force and no -D: git itself still refuses a dirty tree or an unmerged branch.
    await git(common_dir, ["worktree", "remove", "--", path]);
    lock = undefined; // removed with the worktree's git dir
    const branchGone = await succeeds(common_dir, ["branch", "-d", "--", branch]);
    await rm(file, { force: true });
    return { path, outcome: "removed", ...(!branchGone && { why: "branch kept" }) };
  } catch {
    await release();
    return kept("git error");
  }
}
