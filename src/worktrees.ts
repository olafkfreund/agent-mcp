import { constants, existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { RunKind } from "./backends/types.ts";
import { putBackFile } from "./cleanup.ts";
import { safeRelative, worktreeRoot, type Config } from "./config.ts";
import { acquireLock, checkProtected, git, gitLimits, OFFLINE, OWN_GIT_DIR, PolicyError } from "./policy.ts";
import { lockHeld, ownerState, selfOwner } from "./owner.ts";
import { scanTree, scanTrees, type ScanTreeResult } from "./process-scan.ts";
import { capture, compare, digest, fsyncDir, fsyncPublish, hiddenIndexEdits, populatedSubmodules, readRestoreHead, returnLinks, takeLinks, refusals, resolvedParent, savedIndexMatches, untouched, writeRestoreMd, type Placed } from "./worktree-patches.ts";
import { validId } from "./states.ts";
import { terminalSafe } from "./terminal.ts";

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
  /** What agent-mcp copied or linked in, as it was then. Older records lack it. */
  placed?: Placed[];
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
/** Patches and confirm journals for dirty removals (#182). `runs prune` never touches it. */
const patchesDir = (stateDir: string) => join(stateDir, "worktree-patches");
const journalName = /^confirm-[0-9a-f-]{36}$/;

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

/** Undefined only when git exited with a code: a git that was stopped, or never started, said nothing (#245). */
async function rev(cwd: string, args: string[], extra?: Record<string, string>): Promise<string | undefined> {
  return git(cwd, args, undefined, extra).catch((error) => {
    if (typeof (error as { code?: unknown }).code !== "number") throw error;
    return undefined;
  });
}

/** Whether git's answer is yes. Exit code 1 is no; any other failure throws. */
const says = (cwd: string, args: string[], extra?: Record<string, string>) => git(cwd, args, undefined, extra).then(() => true, (error) => {
  if ((error as { code?: unknown }).code !== 1) throw error;
  return false;
});

/** A command that changes a worktree or branch has no time limit: stopped halfway is worse than a wait (#245). */
const change = (cwd: string, args: string[]) => git(cwd, args, undefined, undefined, 0);

/** An error as the refusal of a creation: its own reason if it has one. */
const refusal = (error: unknown) => error instanceof PolicyError ? error : failed();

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
  // An unignored copy would be staged by the run's snapshot, so the secret would still reach the run's diff.
  await git(worktree, ["check-ignore", "-q", "--", entry]).catch((error) => { throw refusal(error); });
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
  // Not guessed: without its base, work that is only in another branch would count as merged (#245).
  const named = await (base === "HEAD"
    ? git(source, ["symbolic-ref", "--quiet", "HEAD"]).catch((error) => {
      if ((error as { code?: unknown }).code !== 1) throw error; // 1: detached
      return undefined;
    })
    // Without --verify, rev-parse echoes --end-of-options as its own line: the ref is the last one.
    : git(source, ["rev-parse", "--symbolic-full-name", "--end-of-options", base]).then((out) => out.split("\n").at(-1))
  ).catch((error) => { throw refusal(error); });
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
  if (await says(source, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).catch((error) => { throw refusal(error); })) throw failed();
  // A failed add made nothing this attempt can prove is its own: leave whatever is there.
  await git(top, ["worktree", "add", "-b", branch, "--", target, base_commit], undefined, undefined, gitLimits.slow)
    .catch((error) => { throw refusal(error); });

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
      await change(top, ["worktree", "remove", "--force", "--", path]);
      await change(top, ["branch", "-D", "--", branch]);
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
    // The list stays empty until everything is there: after a crash in between, the files count as foreign.
    const made: WorktreeRecord = {
      run_id: runId, path, branch, common_dir: common, base_commit, ...(base_ref && { base_ref }), marker, created_at: Date.now(), placed: [],
    };
    record = await writeRecord(stateDir, made);
    for (const entry of config.worktrees.copy) await copyInto(top, common, path, entry, "copy", config, placed);
    for (const entry of config.worktrees.symlink) await copyInto(top, common, path, entry, "symlink", config, placed);
    if (placed.length) {
      const recorded = await Promise.all(placed.map(async (entry): Promise<Placed> => {
        const at = join(path, entry);
        return (await lstat(at)).isSymbolicLink() ? { path: entry, link: await readlink(at) } : { path: entry, sha256: await digest(at) };
      }));
      await writeRecord(stateDir, { ...made, placed: recorded });
    }
  } catch (error) {
    await rollback();
    throw refusal(error);
  }
  return { path, branch, placed, rollback };
}

export type CleanEntry = {
  path: string;
  outcome: "removed" | "would remove" | "would remove (dirty)" | "would recover" | "kept" | "dropped" | "would drop";
  why?: string;
  run_id?: string;
  branch?: string;
  created_at?: number;
};

const removeItemSchema = z.strictObject({
  kind: z.literal("remove"),
  run_id: z.string().refine((id) => validId.test(id)),
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  head: z.string().regex(/^[0-9a-f]{40,64}$/),
  reason: z.enum(["merged", "abandoned"]),
});

const dropItemSchema = z.strictObject({
  kind: z.literal("drop"),
  run_id: z.string().refine((id) => validId.test(id)),
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const removeDirtyItemSchema = removeItemSchema.extend({
  kind: z.literal("remove-dirty"),
  staged_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  worktree_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const recoverItemSchema = z.strictObject({
  kind: z.literal("recover"),
  journal: z.string().regex(journalName),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  deleteRunIds: z.array(z.string().regex(validId)),
  unregisterRunIds: z.array(z.string().regex(validId)),
});

const worktreeCleanItemSchema = z.discriminatedUnion("kind", [
  removeItemSchema, dropItemSchema, removeDirtyItemSchema, recoverItemSchema,
]);
export type WorktreeCleanItem = z.infer<typeof worktreeCleanItemSchema>;

export type CleanPreviewResult = {
  entries: CleanEntry[];
  items: WorktreeCleanItem[];
};

type ConfirmHook = (runId: string) => Promise<void> | void;

export type CleanConfirmHooks = {
  afterJournal?: ConfirmHook;
  afterClaim?: ConfirmHook;
  afterMove?: ConfirmHook;
  duringMoveBack?: ConfirmHook;
  afterRemoving?: ConfirmHook;
  afterRemove?: ConfirmHook;
  beforeTake?: ConfirmHook;
  afterTake?: ConfirmHook;
  afterVerify?: ConfirmHook;
  afterUnlink?: ConfirmHook;
  afterRecoveryLease?: ConfirmHook;

  afterCheck?: () => Promise<void> | void;
};

export type CleanConfirmResult = {
  recovered?: string[];
  recoveryNotes?: string[];
  refused?: string;
  removed: { path: string; branchKept: boolean; patches?: string }[];
  dropped: string[];
  failures: { path: string; reason: string }[];
  leftClaims: string[];
  /** Lock files this confirm took and could not remove: release them by hand once nothing runs there. */
  leftLocks: string[];
};

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function validPlaced(placed: unknown): boolean {
  return Array.isArray(placed) && placed.every((entry: Placed | null) => typeof entry?.path === "string"
    && safeRelative(entry.path) && !entry.path.includes("\0")
    && (entry.link === undefined
      ? typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/.test(entry.sha256)
      : entry.sha256 === undefined && typeof entry.link === "string" && isAbsolute(entry.link) && !entry.link.includes("\0")));
}

function parseRecordBytes(id: string, bytes: Buffer): WorktreeRecord | undefined {
  try {
    const record = JSON.parse(bytes.toString("utf8")) as WorktreeRecord;
    const text = (value: unknown) => typeof value === "string" && value.length > 0 && !value.includes("\0");
    if (record?.run_id !== id || ![record.path, record.common_dir].every((path) => text(path) && isAbsolute(path))
      || !text(record.branch) || !record.branch.startsWith("agent/") || !/^[0-9a-f]{40,64}$/.test(record.base_commit)
      || (record.base_ref !== undefined && !/^refs\/(heads|remotes)\//.test(record.base_ref))
      || typeof record.marker !== "string" || !/^[0-9a-f-]{36}$/.test(record.marker)
      || typeof record.created_at !== "number" || !Number.isFinite(record.created_at)
      || (record.placed !== undefined && !validPlaced(record.placed))) return;
    return record;
  } catch {
    return;
  }
}

async function readRecordFile(file: string, id: string): Promise<{ record: WorktreeRecord; sha256: string } | undefined> {
  try {
    if (!(await lstat(file)).isFile()) return;
    const bytes = await readFile(file);
    const record = parseRecordBytes(id, bytes);
    if (!record) return;
    return { record, sha256: sha256(bytes) };
  } catch {
    return;
  }
}

async function readRecord(dir: string, name: string): Promise<{ record: WorktreeRecord; sha256: string } | undefined> {
  const id = name.slice(0, -".json".length);
  if (!name.endsWith(".json") || !validId.test(id)) return;
  return readRecordFile(join(dir, name), id);
}

const succeeds = (cwd: string, args: string[]) => change(cwd, args).then(() => true, () => false);
// Cleanup probes never fetch missing objects from a promisor remote: a preview must not change the repository.
const probe = (cwd: string, args: string[]) => git(cwd, args, undefined, OFFLINE);

/**
 * Verifies that `record.path` is still the exact worktree described by `record`: same git dir, common dir, branch,
 * creation marker, and optional expected gitDir / HEAD.
 */
async function checkWorktreeIdentity(
  record: Pick<WorktreeRecord, "path" | "branch" | "common_dir" | "marker">,
  expected?: { gitDir?: string; head?: string },
): Promise<{ ok: true; gitDir: string; head: string } | { ok: false; reason: string }> {
  const { path, branch, common_dir } = record;
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) return { ok: false, reason: "no longer matches its record" };
    const gitDir = await probe(path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    if (expected?.gitDir !== undefined && gitDir !== expected.gitDir) {
      return { ok: false, reason: "no longer matches its record" };
    }
    const [common, current, marker, head] = await Promise.all([
      probe(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((value) => realpath(value)),
      probe(path, ["branch", "--show-current"]),
      readFile(join(gitDir, MARKER), "utf8").catch(() => undefined),
      probe(path, ["rev-parse", "--verify", "--quiet", "HEAD"]),
    ]);
    if (common !== common_dir || current !== branch || gitDir === common || marker !== record.marker) {
      return { ok: false, reason: "no longer matches its record" };
    }
    if (expected?.head !== undefined && head !== expected.head) {
      return { ok: false, reason: "HEAD changed" };
    }
    return { ok: true, gitDir, head };
  } catch {
    return { ok: false, reason: "no longer matches its record" };
  }
}

const showUntracked = ["-c", "status.showUntrackedFiles=normal"];

/**
 * Undefined for a worktree with uncommitted work. Otherwise the untouched links from `placed` that git shows as
 * untracked, because no ignore pattern matches a link: they are not work, but must go before git removes the tree.
 */
async function placedLinks(path: string, placed: Placed[] = []): Promise<Placed[] | undefined> {
  const recorded = placed.filter((entry) => entry.link !== undefined);
  if (!recorded.length) return (await probe(path, [...showUntracked, "status", "--porcelain"])) === "" ? [] : undefined;
  let lines: string[];
  try {
    lines = (await probe(path, ["status", "--porcelain", "-z", "--untracked-files=all"])).split("\0").filter(Boolean);
  } catch (error) {
    // More names than the buffer holds: far more than the links.
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return undefined;
    throw error;
  }
  const same = await untouched(path, recorded);
  const links = recorded.filter((entry) => same.includes(entry.path) && lines.includes(`?? ${entry.path}`));
  return lines.every((line) => links.some((entry) => line === `?? ${entry.path}`)) ? links : undefined;
}

/** Taking such links out safely needs Linux (inFolderOf), so elsewhere their worktree is kept (#246). */
const cannotTake = (links: Placed[]) => links.length > 0 && process.platform !== "linux"
  ? "links git shows as untracked; ignore them or remove them by hand" : undefined;

/** The path with the folders above it resolved. Identity check and link changes both use it, so they mean the same folder. */
const settled = async (path: string) => join(await realpath(dirname(path)), basename(path));

/** Where a confirm puts the links it takes out of a worktree, on the same file system. */
const heldDir = (path: string, run_id: string, uuid: string) => join(dirname(path), `.agent-mcp-links-${run_id}-${uuid}`);

/** The real path, or for one that cannot be looked up, its name below the nearest folder that can. */
async function nearestReal(path: string): Promise<string> {
  return realpath(path).catch(async () =>
    dirname(path) === path ? path : join(await nearestReal(dirname(path)), basename(path)));
}

/**
 * Whether another worktree of the repository lies in this one: in an ignored folder git does not count it as
 * work, and would delete it with the tree. An error from git is thrown, so that the caller keeps the worktree.
 */
async function holdsWorktree(path: string, commonDir: string): Promise<boolean> {
  const root = await realpath(path);
  for (const line of (await probe(commonDir, [...OWN_GIT_DIR, "worktree", "list", "--porcelain", "-z"])).split("\0")) {
    if (!line.startsWith("worktree ")) continue;
    const other = line.slice("worktree ".length);
    const gone = await realpath(other).then(() => false, (error) => ["ENOENT", "ENOTDIR"].includes(error.code));
    // Gone, unless git could not give the name as UTF-8: then it can't be looked up, and counts as there.
    if (gone && !other.includes("\uFFFD")) continue;
    // One that can't be read counts as there too, but only for the worktree it lies in.
    if (inside(path, other) || inside(root, await nearestReal(other))) return true;
  }
  return false;
}

async function recheck(
  record: Pick<WorktreeRecord, "path" | "branch" | "common_dir" | "marker" | "placed">,
  expected: { gitDir: string; head: string },
  compareContent?: (gitDir: string) => ReturnType<typeof compare>,
): Promise<string | undefined> {
  const { path, common_dir } = record;
  try {
    const identity = await checkWorktreeIdentity(record, expected);
    if (!identity.ok) return identity.reason;
    const scan = await scanTree(path);
    if ("refuse" in scan) return scan.refuse;
    if (compareContent) {
      const reason = await refusals(path, identity.gitDir, common_dir, record.placed);
      if (reason) return reason;
      const compared = await compareContent(identity.gitDir);
      if (!compared.ok) return compared.reason;
    } else {
      if (hiddenIndexEdits(path, identity.gitDir, common_dir)) return "index flags";
      if (!await placedLinks(path, record.placed)) return "uncommitted changes";
      if (await holdsWorktree(path, common_dir)) return "nested repository";
    }
  } catch {
    return "could not recheck worktree";
  }
}

/** Whether a branch that no agent made holds `head`. A symbolic ref counts by its target too, say `origin/HEAD`. */
async function mergedElsewhere(path: string, head: string): Promise<boolean> {
  const refs = await probe(path, ["for-each-ref", "--format=%(refname) %(symref)", "--contains", head, "refs/heads", "refs/remotes"]);
  return refs.split("\n").some((line) => line !== "" && !/(^| )refs\/(heads|remotes.*)\/agent\//.test(line));
}

async function removalReason(
  record: WorktreeRecord, config: Config, now: number,
): Promise<{ reason: "merged" | "abandoned" } | { kept: string }> {
  const head = `refs/heads/${record.branch}`;
  const commits = Number(await probe(record.path, ["rev-list", "--count", `${record.base_commit}..${head}`]));
  const base = record.base_ref !== undefined
    && await probe(record.path, ["rev-parse", "--verify", "--quiet", record.base_ref]).catch((error) => {
      // 1: no such ref. Any other failure does not prove that the base is gone.
      if ((error as { code?: unknown }).code !== 1) throw error;
      return "";
    });
  const merged = commits > 0 && (base
    ? await says(record.path, ["merge-base", "--is-ancestor", head, base], OFFLINE)
    : await mergedElsewhere(record.path, head));
  const days = config.worktrees.retain_days;
  const abandoned = commits === 0 && days > 0 && now - record.created_at > days * 86_400_000;
  if (!merged && !abandoned) {
    return { kept: commits > 0 ? "unmerged commits" : "recent" };
  }
  return { reason: merged ? "merged" : "abandoned" };
}

/** What makes `git worktree remove` refuse a worktree that otherwise qualifies. */
function gitRefuses(path: string, gitDir: string, commonDir: string): "locked" | "submodules" | undefined {
  if (existsSync(join(gitDir, "locked"))) return "locked";
  if (existsSync(join(gitDir, "modules")) || populatedSubmodules(path, gitDir, commonDir)) return "submodules";
}

async function dropEligible(path: string, commonDir: string): Promise<boolean> {
  if (await exists(path)) return false;
  const listed = await probe(commonDir, [...OWN_GIT_DIR, "worktree", "list", "--porcelain", "-z"])
    .then((list) => list.split("\0").includes(`worktree ${path}`), () => !existsSync(commonDir) ? false : undefined);
  return listed === false;
}

/**
 * Worktrees at `<root>/<repo>/agent/<name>` that no record names, say after a run was killed before writing one.
 * They are listed only, never made an item.
 */
async function unrecorded(stateDir: string, config: Config, entries: CleanEntry[]): Promise<CleanEntry[]> {
  const listed: CleanEntry[] = [];
  const failed = (path: string) => (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") listed.push({ path, outcome: "kept", why: "path unreadable" });
    return undefined;
  };
  // Real folders only: a symlink is not a directory to readdir.
  const folders = async (dir: string) => ((await readdir(dir, { withFileTypes: true }).catch(failed(dir))) ?? [])
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const configured = config.worktrees.root ?? worktreeRoot();
  const root = await realpath(configured).catch(failed(configured));
  const found = new Map<string, string>();
  for (const repo of root === undefined ? [] : await folders(root)) {
    if (!(await folders(join(root!, repo))).includes("agent")) continue;
    const agent = join(root!, repo, "agent");
    for (const name of await folders(agent)) {
      if (name.startsWith(".")) continue;
      const path = join(agent, name);
      // A linked worktree has a `.git` file; a folder there is somebody's own repository.
      const why = await lstat(join(path, ".git")).then(
        (info) => info.isFile() ? "no record; check it and remove it by hand" : undefined,
        (error) => error.code !== "ENOENT" ? "path unreadable" : undefined);
      if (why) found.set(path, why);
    }
  }
  // Read after the walk, so that a record written in the meantime counts.
  const dir = recordsDir(stateDir);
  // The found paths are real; a record's is not once the root became a symlink.
  const known = new Set(await Promise.all(entries.map((entry) => nearestReal(entry.path))));
  const stranded = new Map<string, string>();
  for (const name of found.size ? await readdir(dir).catch(() => [] as string[]) : []) {
    const [, id, uuid] = /^\.pruning-(.+)-([0-9a-f-]{36})\.json$/.exec(name) ?? [];
    if (id === undefined) {
      const loaded = await readRecord(dir, name);
      if (loaded) known.add(await nearestReal(loaded.record.path));
      continue;
    }
    const claim = join(dir, name);
    const loaded = validId.test(id) ? await readRecordFile(claim, id) : undefined;
    if (!loaded) continue;
    const path = await nearestReal(loaded.record.path);
    if (await exists(join(patchesDir(stateDir), `confirm-${uuid}`))) known.add(path);
    else stranded.set(path, terminalSafe(
      `cleanup was interrupted; if none is running, move ${claim} back to ${id}.json and preview again`));
  }
  for (const [path, why] of found) {
    if (!known.has(path)) listed.push({ path, outcome: "kept", why: stranded.get(path) ?? why });
  }
  return listed;
}

/**
 * Previews worktree cleanup without modifying worktrees or records (#34, #178).
 * Returns display entries and bound items for `--confirm`.
 */
export async function cleanWorktrees(
  { stateDir, config, now = Date.now(), includeDirty = false, detail = false, scan = scanTrees }:
  { stateDir: string; config: Config; now?: number; includeDirty?: boolean; detail?: boolean; scan?: typeof scanTrees },
): Promise<CleanPreviewResult> {
  const { entries, items, journalRuns } = await previewRecoveries(stateDir, await openJournals(stateDir));
  const dir = recordsDir(stateDir);
  const names = await readdir(dir).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
    throw new Error("the worktree records could not be read");
  });
  const loaded = (await Promise.all(names.map((name) => readRecord(dir, name))))
    .filter((item): item is { record: WorktreeRecord; sha256: string } => item !== undefined && !journalRuns.has(item.record.run_id))
    .sort((a, b) => a.record.created_at - b.record.created_at);
  // The patch and scratch folders must resolve outside every tree in the batch, not only the one captured (#182).
  // The journal needs the same of a clean tree, which is kept only when it holds the folder itself.
  const holdsState = new Set<string>();
  const targets = [await resolvedParent(stateDir), await resolvedParent(patchesDir(stateDir))];
  for (const { record } of loaded) {
    const real = await realpath(record.path).catch(() => undefined);
    if (real !== undefined && targets.some((at) => at === real || at.startsWith(real + sep))) holdsState.add(record.run_id);
  }
  // One walk of /proc answers for every tree; the confirm scans again before each removal.
  let scanned: ReturnType<typeof scanTrees> | undefined;
  const scanOnce = async (path: string) => (await (scanned ??= scan(loaded.map(({ record }) => record.path)))).get(path)!;
  for (const { record, sha256: hash } of loaded) {
    const dirtyState = !includeDirty ? undefined : holdsState.size ? false : stateDir;
    const preview = await previewOne(record, hash, config, now, holdsState.has(record.run_id), scanOnce, dirtyState);
    const { run_id, branch, created_at } = record;
    entries.push({ ...preview.entry, ...(detail && { run_id, branch, created_at }) });
    if (preview.item) items.push(preview.item);
  }
  entries.push(...await unrecorded(stateDir, config, entries));
  return { entries, items };
}

/** Confirm journals without a `done` marker, oldest name first. */
async function openJournals(stateDir: string) {
  const dir = patchesDir(stateDir);
  const names = await readdir(dir).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
    throw error;
  });
  const open: { journal: string; path: string; bytes?: Buffer }[] = [];
  for (const journal of names.filter((name) => journalName.test(name)).sort()) {
    const path = join(dir, journal);
    try {
      if (!(await lstat(path)).isDirectory()) throw new Error("invalid journal folder");
      if (await exists(join(path, "done"))) continue;
      const file = join(path, "journal.json");
      if (!await exists(file)) continue;
      if (!(await lstat(file)).isFile()) throw new Error("invalid journal file");
      open.push({ journal, path, bytes: await readFile(file) });
    } catch {
      open.push({ journal, path });
    }
  }
  return open;
}

/** Refusals, the process scan, then a capture and comparison in a scratch folder that is deleted afterwards (#182). */
async function previewDirty(
  path: string, gitDir: string, commonDir: string, stateDir: string,
  scanOnce: (path: string) => Promise<ScanTreeResult>, placed?: Placed[],
): Promise<{ kept: string } | { counts: { staged: number; unstaged: number; untracked: number }; staged: string; worktree: string }> {
  const refused = await refusals(path, gitDir, commonDir, placed);
  if (refused) return { kept: refused };
  const scan = await scanOnce(path);
  if ("refuse" in scan) return { kept: scan.refuse };
  const out = join(patchesDir(stateDir), `.preview-${randomUUID()}`);
  try {
    const saved = await capture(path, gitDir, commonDir, out);
    const compared = await compare(path, gitDir, commonDir, out, undefined, placed);
    if (!compared.ok) return { kept: compared.reason };
    return { counts: saved.counts, staged: saved.stagedSha256, worktree: saved.worktreeSha256 };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { kept: ["too large to save", "state directory inside a worktree"].includes(message) ? message : "work can't be saved exactly" };
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/**
 * What a removal would delete beyond git's view (#190): the tree's ignored entries, less the `placed` copies
 * and links, which come from the source checkout. Removal never depends on it: a failed listing says so instead.
 */
async function ignoredWhy(path: string, placed: string[]): Promise<string | undefined> {
  const wanted = placed.map((entry) => entry.replace(/\/+$/, ""));
  // git collapses a folder only when nothing in it is tracked, so everything below such a folder is ignored.
  const keep = async (name: string): Promise<string[]> => {
    const bare = name.replace(/\/$/, "");
    // A name git could not give as UTF-8 never matches a placed path, so it is shown, not hidden.
    if (wanted.includes(bare) && !bare.includes("\uFFFD")) return [];
    if (!name.endsWith("/") || !wanted.some((entry) => entry.startsWith(name))) return [name];
    // Read only a real folder of the tree, the same one before and after: a swap for a link fails the listing.
    const dir = join(path, bare);
    const before = await lstat(dir);
    const children = before.isDirectory() ? await readdir(dir, { withFileTypes: true }) : undefined;
    const after = await lstat(dir);
    if (!children || !after.isDirectory() || after.ino !== before.ino || after.dev !== before.dev) throw new Error("changed");
    return (await Promise.all(children.map((child) => keep(`${bare}/${child.name}${child.isDirectory() ? "/" : ""}`)))).flat();
  };
  let names: string[];
  try {
    const listed = (await probe(path, ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"])).split("\0").filter(Boolean);
    names = (await Promise.all(listed.map(keep))).flat();
  } catch (error) {
    // Any other failure leaves the tree removable, with this warning (#190).
    if (error instanceof PolicyError) throw error;
    return "ignored files not listed";
  }
  if (!names.length) return undefined;
  return `${names.length} ignored: ${names.slice(0, 3).map(terminalSafe).join(", ")}${names.length > 3 ? ", …" : ""}`;
}

async function previewOne(
  record: WorktreeRecord, hash: string, config: Config, now: number, holdsState: boolean,
  scanOnce: (path: string) => Promise<ScanTreeResult>, dirtyStateDir?: string | false,
): Promise<{ entry: CleanEntry; item?: WorktreeCleanItem }> {
  const { path, common_dir } = record;
  const kept = (why: string): { entry: CleanEntry } => ({ entry: { path, outcome: "kept", why } });
  let gone: boolean;
  let drop = false;
  try {
    gone = !(await exists(path));
    if (gone) drop = await dropEligible(path, common_dir);
  } catch {
    return kept("path unreadable");
  }
  if (gone) {
    // Gone: drop the record once git no longer lists the worktree, or the repository itself is gone. The branch stays.
    if (!drop) return kept("missing, still known to git");
    return {
      entry: { path, outcome: "would drop" },
      item: { kind: "drop", run_id: record.run_id, path, sha256: hash },
    };
  }
  let gitDir: string;
  try {
    gitDir = await probe(path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  } catch {
    return kept("no longer matches its record");
  }
  let held: boolean;
  try {
    held = lockHeld(gitDir);
  } catch {
    held = true;
  }
  if (held) return kept("in use");
  try {
    const idCheck = await checkWorktreeIdentity(record, { gitDir });
    if (!idCheck.ok) return kept(idCheck.reason);
    if (hiddenIndexEdits(path, gitDir, common_dir)) return kept("index flags");
    const links = await placedLinks(path, record.placed);
    if (!links) {
      // The default path never captures (#182 O1).
      if (dirtyStateDir === undefined) return kept("uncommitted changes");
      const reason = await removalReason(record, config, now);
      if ("kept" in reason) return kept(reason.kept);
      if (dirtyStateDir === false) return kept("state directory inside a worktree");
      // Submodules are previewDirty()'s own refusal.
      if (gitRefuses(path, gitDir, common_dir) === "locked") return kept("locked");
      const dirty = await previewDirty(path, gitDir, common_dir, dirtyStateDir, scanOnce, record.placed);
      if ("kept" in dirty) return kept(dirty.kept);
      const { staged, unstaged, untracked } = dirty.counts;
      return {
        entry: { path, outcome: "would remove (dirty)", why: `${staged} staged, ${unstaged} unstaged, ${untracked} untracked` },
        item: {
          kind: "remove-dirty", run_id: record.run_id, path, sha256: hash, head: idCheck.head, reason: reason.reason,
          staged_sha256: dirty.staged, worktree_sha256: dirty.worktree,
        },
      };
    }
    const reason = await removalReason(record, config, now);
    if ("kept" in reason) return kept(reason.kept);
    if (holdsState) return kept("state directory inside a worktree");
    const refused = gitRefuses(path, gitDir, common_dir) ?? cannotTake(links);
    if (refused) return kept(refused);
    if (await holdsWorktree(path, common_dir)) return kept("nested repository");
    const why = await ignoredWhy(path, record.placed
      ? await untouched(path, record.placed) : [...config.worktrees.copy, ...config.worktrees.symlink]);
    return {
      entry: { path, outcome: "would remove", ...(why && { why }) },
      item: {
        kind: "remove",
        run_id: record.run_id,
        path,
        sha256: hash,
        head: idCheck.head,
        reason: reason.reason,
      },
    };
  } catch {
    return kept("git error");
  }
}

const journalBase = z.object({
  run_id: z.string().regex(validId), path: z.string().refine(isAbsolute),
  recordPath: z.string(), claimPath: z.string(),
});
const journalRemoval = journalBase.extend({
  common_dir: z.string().refine(isAbsolute), gitDir: z.string().refine(isAbsolute),
  branch: z.string().startsWith("agent/"), marker: z.string().regex(/^[0-9a-f-]{36}$/),
  placed: z.custom<Placed[]>(validPlaced).optional(),
});
const journalItem = z.discriminatedUnion("kind", [
  journalBase.extend({ kind: z.literal("drop") }),
  journalRemoval.extend({ kind: z.literal("remove") }),
  journalRemoval.extend({ kind: z.literal("remove-dirty"), to: z.string() }),
]);
const journalSchema = z.object({
  owner: z.object({
    pid: z.number(), start_time: z.string().nullable(),
    boot: z.string().optional(), ns: z.string().optional(), machine: z.string().optional(),
  }),
  items: z.array(journalItem),
});
type JournalItem = z.infer<typeof journalItem>;
type DirtyJournalItem = Extract<JournalItem, { kind: "remove-dirty" }>;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function validateJournalPaths(stateDir: string, journal: string, item: JournalItem) {
  const uuid = journal.slice("confirm-".length);
  if (item.recordPath !== join(recordsDir(stateDir), item.run_id + ".json")
    || item.claimPath !== join(recordsDir(stateDir), `.pruning-${item.run_id}-${uuid}.json`)
    || (item.kind !== "drop" && dirname(item.gitDir) !== join(item.common_dir, "worktrees"))
    || (item.kind === "remove-dirty" && item.to !== join(dirname(item.path), `.agent-mcp-removing-${item.run_id}-${uuid}`))) {
    throw new Error("invalid journal paths; inspect the journal manually");
  }
}

async function recoveryAction(folder: string, item: JournalItem): Promise<"done" | "discard" | "restore" | "move" | "remove" | "unregister"> {
  const { path, recordPath, claimPath } = item;
  if (!await exists(claimPath) && await exists(recordPath)) {
    if (item.kind !== "remove-dirty" || !await exists(item.to)) return "done";
    throw new Error("record already present; inspect the journal manually");
  }
  // Never discarded: the worktree may be back, and the next preview offers the drop again if it still applies.
  if (item.kind === "drop") return await exists(claimPath) ? "restore" : "done";
  const valid = async (at: string) => (await lstat(join(at, ".git")).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }))?.isFile() && (await checkWorktreeIdentity({ ...item, path: at }, { gitDir: item.gitDir })).ok;
  if (item.kind === "remove") {
    if (await valid(path)) return "restore";
    if (await dropEligible(path, item.common_dir)) return "discard";
    throw new Error("worktree no longer matches journal; inspect the worktree manually");
  }
  const { to } = item;
  if (!await exists(to)) {
    if (await valid(path)) return "restore";
    if (await exists(path)) throw new Error("invalid original worktree; preserve the folder and recover its files manually");
    if (await exists(item.gitDir)) {
      await checkRegistration(folder, item);
      return "unregister";
    }
    if (await dropEligible(path, item.common_dir) && await dropEligible(to, item.common_dir)) return "discard";
    throw new Error("worktree missing or invalid; inspect the registration and saved patches manually");
  }
  if (await exists(path)) throw new Error("original path taken; free it and preview again");
  if (await exists(recordPath)) throw new Error("record path taken; preserve the claim and resolve it manually");
  const patches = join(folder, item.run_id);
  if (!await valid(to)) throw new Error(`invalid worktree or missing .git; copy out its files and see the saved patches at ${patches}`);
  if (!await exists(join(folder, `removing-${item.run_id}`))) return "move";
  const head = await readRestoreHead(patches).catch(() => undefined);
  if (!head) throw new Error(`saved HEAD unavailable; inspect ${join(patches, "restore.md")} and preserve the folder manually`);
  const reason = await recheck({ ...item, path: to }, { gitDir: item.gitDir, head },
    gitDir => compare(to, gitDir, item.common_dir, patches, head, item.placed));
  if (!reason) return "remove";
  if (["HEAD changed", "index flags", "ignored files", "work can't be saved exactly", "unmerged entries", "submodules", "nested repository", "special file"].includes(reason)) return "move";
  throw new Error(`${reason}; resolve it and preview again`);
}

async function previewRecoveries(stateDir: string, journals: Awaited<ReturnType<typeof openJournals>>) {
  const entries: CleanEntry[] = [];
  const items: WorktreeCleanItem[] = [];
  const journalRuns = new Set<string>();
  for (const { journal, path: folder, bytes } of journals) {
    const before = entries.length;
    try {
      if (!bytes) throw new Error("unreadable journal");
      const parsed = journalSchema.parse(JSON.parse(bytes.toString("utf8")));
      const deleteRunIds: string[] = [];
      const unregisterRunIds: string[] = [];
      for (const item of parsed.items) {
        journalRuns.add(item.run_id);
        const path = item.kind === "remove-dirty" ? item.to : item.path;
        const original = item.kind === "remove-dirty" ? `original path ${item.path}; ` : "";
        try {
          validateJournalPaths(stateDir, journal, item);
          if (ownerState(parsed.owner) !== "gone") throw new Error("journal owner is live or unknown; wait for it to exit");
          if (item.kind !== "drop" && await exists(item.gitDir) && lockHeld(item.gitDir)) throw new Error("worktree in use; wait for its lock to be released");
          const action = await recoveryAction(folder, item);
          if (action === "remove") deleteRunIds.push(item.run_id);
          if (action === "unregister") unregisterRunIds.push(item.run_id);
          const why = { done: "finish journal", discard: "drop claim", restore: "restore record", move: "restore worktree and record",
            remove: "remove worktree with saved patches", unregister: `remove registration and claim; patches at ${join(folder, item.run_id)}` }[action];
          entries.push({ path, outcome: "would recover", why: terminalSafe(original + why) });
        } catch (error) {
          entries.push({ path, outcome: "kept", why: terminalSafe(original + errorMessage(error)) });
        }
      }
      if (!parsed.items.length) entries.push({ path: folder, outcome: "would recover", why: "finish journal" });
      items.push({ kind: "recover", journal, sha256: (await recoveryState(folder, bytes, parsed.items)).sha256, deleteRunIds, unregisterRunIds });
    } catch {
      entries.length = before; // No token, so nothing it listed can be confirmed.
      entries.push({ path: folder, outcome: "kept", why: "invalid journal; inspect journal.json manually" });
    }
  }
  return { entries, items, journalRuns };
}

async function withRecoveryLock(dir: string, act: () => Promise<void>) {
  const lock = await acquireLock(dir);
  const handle = await open(lock, "r");
  try {
    await act();
  } finally {
    // Removing the registration also removes its lock. A replacement belongs to another owner.
    try {
      const held = await handle.stat();
      const current = await lstat(lock).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      if (current && held.ino === current.ino && held.dev === current.dev) await unlink(lock);
    } finally {
      await handle.close();
    }
  }
}

async function checkLostRegistration(item: DirtyJournalItem) {
  const { gitDir, to, path } = item;
  if (await exists(to) || await exists(path)) throw new Error("worktree path reappeared; run a new preview");
  if (!(await lstat(gitDir)).isDirectory() || await exists(join(gitDir, "locked"))) {
    throw new Error("registration is invalid or locked; inspect it before retrying");
  }
  const pointer = (await readFile(join(gitDir, "gitdir"), "utf8")).replace(/\n$/, "");
  if (![path, to].some(at => resolve(gitDir, pointer) === join(at, ".git"))
    || await readFile(join(gitDir, MARKER), "utf8") !== item.marker) throw new Error("registration changed; inspect it manually");
}

async function checkRegistration(folder: string, item: DirtyJournalItem) {
  await checkLostRegistration(item);
  const patches = join(folder, item.run_id);
  const head = await readRestoreHead(patches).catch(() => undefined);
  const matches = head && await savedIndexMatches(item.gitDir, item.common_dir, patches, head).catch(() => false);
  if (!matches) {
    const dir = "'" + item.gitDir.replaceAll("'", "'\\''") + "'";
    throw new Error(`staged state changed or could not be verified; recover staged work with GIT_DIR=${dir} git diff --cached --binary HEAD; saved patches at ${patches}`);
  }
}

async function verifyUnregistered(item: DirtyJournalItem) {
  const listed = await probe(item.common_dir, [...OWN_GIT_DIR, "worktree", "list", "--porcelain", "-z"]);
  if (listed.split("\0").some(line => line.startsWith("worktree ")
    && [item.path, item.to].includes(resolve(item.common_dir, line.slice("worktree ".length))))) {
    throw new Error("git still lists the worktree; inspect its registration manually");
  }
}

async function removeRegistration(item: DirtyJournalItem) {
  await checkLostRegistration(item);
  await rm(item.gitDir, { recursive: true });
  await verifyUnregistered(item);
}

/**
 * What a recovery acts on, as one digest for its token: the journal, and per clean worktree the saved list of links and
 * the entries taken out. `lists` is what was read for it.
 */
async function recoveryState(folder: string, bytes: Buffer, items: JournalItem[]) {
  const lists = new Map<string, Buffer>();
  const parts: unknown[] = [];
  for (const item of items) {
    if (item.kind !== "remove") continue;
    const saved = join(folder, `links-${item.run_id}`);
    // In a journal of 0.3.0, the patch folder of a dirty worktree can have this name.
    const list = await exists(saved) && (await lstat(saved)).isFile() ? await readFile(saved) : undefined;
    if (list) lists.set(item.run_id, list);
    const held = heldOf(folder, item);
    const taken = await exists(held) ? await Promise.all((await readdir(held)).sort().map(async (name) => {
      const at = join(held, name);
      const { ino, size, mtimeMs, mode } = await lstat(at);
      return [name, mode, ino, size, mtimeMs, await readlink(at, "base64").catch(() => null)];
    })) : undefined;
    if (list || taken) parts.push([item.run_id, list?.toString("base64") ?? null, taken ?? null]);
  }
  return { sha256: parts.length ? sha256(Buffer.from(JSON.stringify([sha256(bytes), parts]))) : sha256(bytes), lists };
}

const heldOf = (folder: string, item: { path: string; run_id: string }) =>
  heldDir(item.path, item.run_id, basename(folder).slice("confirm-".length));

/** After a confirm that died between removing the placed links and the worktree. What stands in a link's place stays. */
async function putLinksBack(folder: string, item: JournalItem, root: string | undefined, list: Buffer | undefined) {
  const held = heldOf(folder, item);
  const saved = join(folder, `links-${item.run_id}`);
  if (!list) {
    if (await exists(held)) throw new Error(`the list of links is missing; see ${held}`);
    return;
  }
  let links: unknown;
  try { links = JSON.parse(list.toString("utf8")); } catch { /* reported below */ }
  if (!validPlaced(links) || !root) throw new Error(`invalid list of links; inspect ${saved}`);
  const left = await returnLinks(root, links as Placed[], held);
  if (left.length) throw new Error(`links not put back: ${left.join(", ")}; put them back or repair their folders, then run \`worktree clean\` again`);
  await rm(saved, { force: true });
}

async function recoverItem(folder: string, item: JournalItem, lists: Map<string, Buffer>, result: CleanConfirmResult, token: z.infer<typeof recoverItemSchema>, hooks?: CleanConfirmHooks, lockedDir?: string) {
  const { path, recordPath, claimPath } = item;
  const root = await settled(path).catch(() => undefined);
  const action = await recoveryAction(folder, item.kind === "remove" && root ? { ...item, path: root } : item);
  if (action === "done") return;
  if (action === "discard") {
    const held = heldOf(folder, item);
    if (item.kind === "remove" && await exists(held)) {
      await rmdir(held).catch(() => result.recoveryNotes?.push(`worktree gone; entries taken out of it are at ${held}`));
    }
    await rm(claimPath, { force: true });
    if (item.kind === "remove-dirty") result.recoveryNotes?.push(`worktree gone; saved patches at ${join(folder, item.run_id)}`);
    return;
  }
  const restore = async () => {
    const put = await putBackFile(claimPath, recordPath);
    if ("left" in put) {
      result.leftClaims.push(put.left);
      throw new Error("could not restore claim");
    }
    if (!await exists(recordPath)) throw new Error("record and claim missing");
  };
  if (item.kind === "drop") return restore();
  if (lockedDir !== item.gitDir) throw new Error("worktree registration not locked; inspect it manually");
  if (action === "restore") {
    if (item.kind === "remove") await putLinksBack(folder, item, root, lists.get(item.run_id));
    return restore();
  }
  if (item.kind !== "remove-dirty") throw new Error("invalid recovery action");
  if (action === "remove" || action === "unregister") {
    const confirmed = action === "remove" ? token.deleteRunIds : token.unregisterRunIds;
    if (!confirmed.includes(item.run_id)) throw new Error("removal was not confirmed; run a new preview");
    if (action === "unregister") await removeRegistration(item);
    else {
      if (await exists(path)) throw new Error("original path taken; free it and preview again");
      if (!(await lstat(join(item.to, ".git"))).isFile()) throw new Error("missing or invalid .git; preserve the folder and preview again");
      await change(item.common_dir, [...OWN_GIT_DIR, "worktree", "remove", "--force", "--", item.to]);
      await verifyUnregistered(item);
    }
    await rm(claimPath, { force: true });
    result.recoveryNotes?.push(`saved patches at ${join(folder, item.run_id)}`);
    return;
  }
  if (await exists(recordPath)) throw new Error("record path taken; preserve the claim and resolve it manually");
  await change(item.common_dir, [...OWN_GIT_DIR, "worktree", "move", "--", item.to, path]);
  await hooks?.duringMoveBack?.(item.run_id);
  if (!(await checkWorktreeIdentity(item, { gitDir: item.gitDir })).ok) throw new Error(`inspect the moved-back worktree at ${path}`);
  await restore();
}

async function recoverJournals(stateDir: string, tokens: z.infer<typeof recoverItemSchema>[], hooks?: CleanConfirmHooks): Promise<CleanConfirmResult> {
  const recovered: string[] = [];
  const result: CleanConfirmResult = { recovered, recoveryNotes: [], removed: [], dropped: [], failures: [], leftClaims: [], leftLocks: [] };
  const fail = (path: string, error: unknown) => result.failures.push({ path, reason: errorMessage(error) });
  for (const token of tokens) {
    const { journal, sha256: expected } = token;
    const folder = join(patchesDir(stateDir), journal);
    try {
      if (!(await lstat(folder)).isDirectory()) throw new Error("invalid journal folder");
      await withRecoveryLock(folder, async () => {
        await hooks?.afterRecoveryLease?.(journal);
        if (await exists(join(folder, "done"))) throw new Error("already recovered");
        const file = join(folder, "journal.json");
        if (!(await lstat(file)).isFile()) throw new Error("invalid journal file");
        const bytes = await readFile(file);
        const { owner, items } = journalSchema.parse(JSON.parse(bytes.toString("utf8")));
        const state = await recoveryState(folder, bytes, items);
        if (state.sha256 !== expected) throw new Error("journal changed");
        if (ownerState(owner) !== "gone") throw new Error("journal owner is live or unknown");
        const before = result.failures.length;
        for (const item of items) {
          try {
            validateJournalPaths(stateDir, journal, item);
            if (item.kind !== "drop" && await exists(item.gitDir)) {
              if (!(await lstat(item.gitDir)).isDirectory()) throw new Error("invalid registration; inspect it manually");
              await withRecoveryLock(item.gitDir, () => recoverItem(folder, item, state.lists, result, token, hooks, item.gitDir));
            } else await recoverItem(folder, item, state.lists, result, token, hooks);
          } catch (error) {
            fail(item.kind === "remove-dirty" ? `${item.to} (original path ${item.path})` : item.path, error);
          }
        }
        if (result.failures.length === before) {
          await fsyncPublish(join(folder, "done"), "");
          recovered.push(journal);
        }
      });
    } catch (error) {
      fail(journal, error);
    }
  }
  return result;
}

/**
 * Confirms and executes worktree cleanup for bound items from a preview token (#178).
 * Phase 1 takes locks in path order, re-checks bindings, and claims records; any failure rolls back.
 * A journal written before the first claim makes an interrupted confirm recoverable.
 * Dirty removals also persist their patches, then move and verify the trees before forced removal.
 * Phase 3 deletes claimed stale records. Every held lock is released before returning.
 */
export async function cleanConfirmed(
  { token, stateDir, config, now = Date.now(), hooks }:
  { token: unknown[]; stateDir: string; config: Config; now?: number; hooks?: CleanConfirmHooks },
): Promise<CleanConfirmResult> {
  const parsed = z.array(worktreeCleanItemSchema).safeParse(token);
  if (!parsed.success) {
    return { refused: "invalid cleanup token items", removed: [], dropped: [], failures: [], leftClaims: [], leftLocks: [] };
  }
  const items = parsed.data;
  const recover = items.filter(item => item.kind === "recover");
  if (recover.length) {
    const result = await recoverJournals(stateDir, recover, hooks);
    if (recover.length === items.length) return result;
    const ordinary = await cleanConfirmed({ token: items.filter(item => item.kind !== "recover"), stateDir, config, now, hooks });
    result.removed.push(...ordinary.removed);
    result.dropped.push(...ordinary.dropped);
    result.failures.push(...ordinary.failures);
    result.leftClaims.push(...ordinary.leftClaims);
    result.leftLocks.push(...ordinary.leftLocks);
    if (ordinary.refused) result.failures.push({ path: "worktree cleanup", reason: ordinary.refused });
    return result;
  }
  const removals = items.filter((item) => item.kind === "remove" || item.kind === "remove-dirty");
  const drops = items.filter((item): item is z.infer<typeof dropItemSchema> => item.kind === "drop");

  const dir = recordsDir(stateDir);
  const heldLocks = new Map<string, string>();
  const gitDirByRunId = new Map<string, string>();
  const recordsByRunId = new Map<string, WorktreeRecord>();
  const claims: {
    recordPath: string;
    claimPath: string;
    item: WorktreeCleanItem;
    record?: WorktreeRecord;
    gitDir?: string;
  }[] = [];
  const leftClaims: string[] = [];
  const leftLocks: string[] = [];
  const removed: CleanConfirmResult["removed"] = [];
  const dropped: string[] = [];
  const failures: { path: string; reason: string }[] = [];

  const uuid = randomUUID();
  const journal = join(patchesDir(stateDir), `confirm-${uuid}`);
  const dirty = removals.filter(item => item.kind === "remove-dirty");
  const paths = (item: typeof dirty[number]) => ({
    to: join(dirname(item.path), `.agent-mcp-removing-${item.run_id}-${uuid}`),
    patches: join(journal, item.run_id),
  });
  const claimPaths = (id: string) => ({
    recordPath: join(dir, `${id}.json`),
    claimPath: join(dir, `.pruning-${id}-${uuid}.json`),
  });
  let created = false;
  let phaseOne = true;
  const checkDirty = async (path: string, gitDir: string, common: string, placed?: Placed[]) => {
    const reason = await refusals(path, gitDir, common, placed);
    if (reason) throw new Error(reason);
    const scan = await scanTree(path);
    if ("refuse" in scan) throw new Error(scan.refuse);
  };
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const releaseLocks = async () => {
    for (const lockPath of heldLocks.values()) {
      // force: an already-absent lock is fine; any other failure leaves the lock, and is reported.
      await rm(lockPath, { force: true }).catch(() => leftLocks.push(lockPath));
    }
    heldLocks.clear();
  };

  const restoreClaim = async ({ claimPath, recordPath }: { claimPath: string; recordPath: string }) => {
    const put = await putBackFile(claimPath, recordPath);
    if ("left" in put) leftClaims.push(put.left);
  };

  const rollbackClaims = async (stranded = new Set<string>()) => {
    for (const claim of claims) {
      // A tree that didn't move back keeps its claim, so the open journal still owns it (#182 diff review).
      if ("run_id" in claim.item && stranded.has(claim.item.run_id)) {
        leftClaims.push(claim.claimPath);
        continue;
      }
      await restoreClaim(claim);
    }
  };

  const refuse = async (reason: string): Promise<CleanConfirmResult> => {
    await rollbackClaims();
    await releaseLocks();
    if (created && !leftClaims.length) await rm(journal, { recursive: true });
    return { refused: reason, removed: [], dropped: [], failures: [], leftClaims, leftLocks };
  };

  try {
    const markers = new Set(["done", ...dirty.map(item => `removing-${item.run_id}`), ...removals.map(item => `links-${item.run_id}`)]);
    if (dirty.some(item => markers.has(item.run_id))) return await refuse("patch folder conflicts with journal marker");
    if (removals.length) {
      const base = patchesDir(stateDir);
      const store = await realpath(stateDir);
      const dest = await exists(base) ? await realpath(base) : join(store, basename(base));
      for (const item of removals) {
        if (!(await exists(item.path))) return await refuse(`${item.path}: worktree is gone`);
        const tree = await realpath(item.path);
        if ([store, dest].some((at) => tree === at || inside(tree, at))) return await refuse("state directory inside a worktree");
      }
    }
    // Phase 1: acquire locks in path order.
    const sortedRemovals = [...removals].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const item of sortedRemovals) {
      if (!(await exists(item.path))) return await refuse(`${item.path}: worktree is gone`);
      let gitDir: string;
      try {
        gitDir = await probe(item.path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
      } catch {
        return await refuse(`${item.path}: no longer matches its record`);
      }
      try {
        const lockPath = await acquireLock(gitDir);
        heldLocks.set(item.run_id, lockPath);
        gitDirByRunId.set(item.run_id, gitDir);
      } catch {
        return await refuse(`${item.path}: in use`);
      }
    }

    // Under locks, check every removal item against its binding.
    for (const item of removals) {
      const loaded = await readRecordFile(join(dir, `${item.run_id}.json`), item.run_id);
      if (!loaded || loaded.sha256 !== item.sha256 || loaded.record.path !== item.path) {
        return await refuse(`${item.path}: record changed or missing`);
      }
      const idCheck = await checkWorktreeIdentity(loaded.record, { gitDir: gitDirByRunId.get(item.run_id), head: item.head });
      if (!idCheck.ok) return await refuse(`${item.path}: ${idCheck.reason}`);
      try {
        if (item.kind === "remove") {
          const links = await placedLinks(item.path, loaded.record.placed);
          const why = links ? cannotTake(links) : "uncommitted changes";
          if (why) return await refuse(`${item.path}: ${why}`);
        }
        const reason = await removalReason(loaded.record, config, now);
        if ("kept" in reason || reason.reason !== item.reason) return await refuse(`${item.path}: reason no longer holds`);
      } catch {
        return await refuse(`${item.path}: git error`);
      }
      recordsByRunId.set(item.run_id, loaded.record);
    }

    // Check every drop item against its binding.
    for (const item of drops) {
      const loaded = await readRecordFile(join(dir, `${item.run_id}.json`), item.run_id);
      if (!loaded || loaded.sha256 !== item.sha256 || loaded.record.path !== item.path) {
        return await refuse(`${item.path}: record changed or missing`);
      }
      if (!(await dropEligible(item.path, loaded.record.common_dir))) {
        return await refuse(`${item.path}: no longer eligible to drop`);
      }
      recordsByRunId.set(item.run_id, loaded.record);
    }

    if (removals.length || drops.length) {
      const base = patchesDir(stateDir);
      await mkdir(base, { recursive: true, mode: 0o700 });
      await fsyncDir(stateDir);
      await mkdir(journal, { mode: 0o700 });
      created = true;
      await fsyncDir(base);
      for (const item of dirty) {
        const record = recordsByRunId.get(item.run_id)!;
        const gitDir = gitDirByRunId.get(item.run_id)!;
        const { patches } = paths(item);
        await checkDirty(item.path, gitDir, record.common_dir, record.placed);
        const saved = await capture(item.path, gitDir, record.common_dir, patches);
        if (saved.stagedSha256 !== item.staged_sha256 || saved.worktreeSha256 !== item.worktree_sha256) {
          return await refuse(`${item.path}: patch digest changed`);
        }
        const checked = await compare(item.path, gitDir, record.common_dir, patches, undefined, record.placed);
        if (!checked.ok) return await refuse(`${item.path}: ${checked.reason}`);
        await writeRestoreMd(patches, { ...record, head: item.head });
      }
      const entries = [...removals, ...drops].map(item => {
        const { common_dir, branch, marker, placed } = recordsByRunId.get(item.run_id)!;
        return { kind: item.kind, run_id: item.run_id, path: item.path, ...claimPaths(item.run_id),
          ...(item.kind !== "drop" && { common_dir, gitDir: gitDirByRunId.get(item.run_id), branch, marker, placed }),
          ...(item.kind === "remove-dirty" && paths(item)) };
      });
      await fsyncPublish(join(journal, "journal.json"), JSON.stringify({ owner: selfOwner(), items: entries }));
      await hooks?.afterJournal?.((dirty[0] ?? removals[0] ?? drops[0]).run_id);
    }

    // Claim every listed record and recheck its bytes (and drop rule).
    for (const item of [...removals, ...drops]) {
      const { recordPath, claimPath } = claimPaths(item.run_id);
      try {
        await rename(recordPath, claimPath);
      } catch {
        return await refuse(`${item.path}: record missing or could not be claimed`);
      }
      claims.push({
        recordPath,
        claimPath,
        item,
        record: recordsByRunId.get(item.run_id),
        gitDir: gitDirByRunId.get(item.run_id),
      });
      await hooks?.afterClaim?.(item.run_id);
      const claimed = await readRecordFile(claimPath, item.run_id);
      if (!claimed || claimed.sha256 !== item.sha256) {
        return await refuse(`${item.path}: record changed`);
      }
      if (item.kind === "drop" && !(await dropEligible(item.path, claimed.record.common_dir))) {
        return await refuse(`${item.path}: no longer eligible to drop`);
      }
    }

    if (hooks?.afterCheck) await hooks.afterCheck();

    phaseOne = false;
    const moved: typeof dirty = [];
    const recheckMoved = (item: typeof dirty[number]) => {
      const record = recordsByRunId.get(item.run_id)!;
      const { to, patches } = paths(item);
      return recheck({ ...record, path: to }, { gitDir: gitDirByRunId.get(item.run_id)!, head: item.head },
        gitDir => compare(to, gitDir, record.common_dir, patches, undefined, record.placed));
    };
    const moveBack = async (item: typeof dirty[number]) => {
      const { to } = paths(item);
      const record = recordsByRunId.get(item.run_id)!;
      // A HEAD change is a reason to roll back, never a reason to leave the tree at `to`.
      const expected = { gitDir: gitDirByRunId.get(item.run_id)! };
      if (await exists(item.path)) throw new Error(`original path taken; worktree kept at ${to}`);
      const check = await checkWorktreeIdentity({ ...record, path: to }, expected);
      if (!check.ok) throw new Error(check.reason);
      await change(record.common_dir, [...OWN_GIT_DIR, "worktree", "move", "--", to, item.path]);
      const back = await checkWorktreeIdentity(record, expected);
      if (!back.ok) throw new Error(back.reason);
    };
    try {
      for (const item of dirty) {
        const record = recordsByRunId.get(item.run_id)!;
        const { to } = paths(item);
        if (await exists(to)) throw new Error(`destination exists: ${to}`);
        await change(record.common_dir, [...OWN_GIT_DIR, "worktree", "move", "--", item.path, to]);
        moved.push(item);
        await hooks?.afterMove?.(item.run_id);
        const reason = await recheckMoved(item);
        if (reason) throw new Error(reason);
      }
    } catch (error) {
      const stranded = new Set<string>();
      for (const item of moved.reverse()) {
        const { to } = paths(item);
        try {
          await moveBack(item);
          if (item === moved[0]) await hooks?.duringMoveBack?.(item.run_id);
        } catch (failure) {
          failures.push({ path: to, reason: message(failure) });
          stranded.add(item.run_id);
        }
      }
      await rollbackClaims(stranded);
      await releaseLocks();
      if (!failures.length && !leftClaims.length && !leftLocks.length) await fsyncPublish(join(journal, "done"), "");
      return { refused: [message(error), ...failures.map(f => `${f.path}: ${f.reason}`)].join("\n"),
        failures, leftClaims, leftLocks, removed, dropped };
    }

    for (const item of dirty) {
      const { to, patches } = paths(item);
      const record = recordsByRunId.get(item.run_id)!;
      const claim = claimPaths(item.run_id);
      const reason = await recheckMoved(item);
      if (reason) {
        const changed = `changed during cleanup: ${reason}`;
        try {
          await moveBack(item);
          await hooks?.duringMoveBack?.(item.run_id);
          await restoreClaim(claim);
          failures.push({ path: item.path, reason: changed });
        } catch (error) {
          leftClaims.push(claim.claimPath);
          failures.push({ path: to, reason: `${changed}; could not restore worktree at ${item.path}: ${message(error)}` });
        }
        continue;
      }
      try {
        await fsyncPublish(join(journal, `removing-${item.run_id}`), "");
        await hooks?.afterRemoving?.(item.run_id);
        await change(record.common_dir, [...OWN_GIT_DIR, "worktree", "remove", "--force", "--", to]);
        heldLocks.delete(item.run_id);
        await hooks?.afterRemove?.(item.run_id);
        const branchGone = await succeeds(record.common_dir, [...OWN_GIT_DIR, "branch", "-d", "--", record.branch]);
        removed.push({ path: item.path, branchKept: !branchGone, patches });
        await unlink(claim.claimPath);
      } catch (error) {
        failures.push({ path: to, reason: message(error) });
        leftClaims.push(claim.claimPath);
      }
    }
    for (const claim of claims) {
      if (claim.item.kind !== "remove") continue;
      const record = claim.record!;
      const root = await settled(record.path).catch(() => record.path);
      const reason = await recheck({ ...record, path: root }, { gitDir: claim.gitDir!, head: claim.item.head });
      const links = reason ? undefined : await placedLinks(root, record.placed).catch(() => undefined);
      if (!links) {
        await restoreClaim(claim);
        failures.push({ path: claim.item.path, reason: reason ?? "could not recheck worktree" });
        continue;
      }
      const saved = join(journal, `links-${claim.item.run_id}`);
      const held = heldDir(record.path, claim.item.run_id, uuid);
      const { run_id } = claim.item;
      const hook = (name: "beforeTake" | "afterTake" | "afterVerify") => () => hooks?.[name]?.(run_id);
      let taking = false;
      let taken = false;
      try {
        if (links.length) {
          // For a recovery: exactly the links that go now, on disk before the first one does.
          await fsyncPublish(saved, JSON.stringify(links));
          taking = true;
          await takeLinks(root, links, held, { beforeTake: hook("beforeTake"), afterTake: hook("afterTake"), afterVerify: hook("afterVerify") });
        }
        taken = true;
        await hooks?.afterUnlink?.(claim.item.run_id);
        // No --force and no -D: git itself still refuses a dirty tree or an unmerged branch.
        await change(record.common_dir, [...OWN_GIT_DIR, ...showUntracked, "worktree", "remove", "--", claim.item.path]);
      } catch (error) {
        const lost = taking ? await returnLinks(root, links, held) : [];
        if (lost.length) leftClaims.push(claim.claimPath); // The list stays too: the next clean offers the recovery.
        else {
          await rm(saved, { force: true }).catch(() => {});
          await restoreClaim(claim);
        }
        // The first line only, made safe: git can quote a lock reason, which the child chooses.
        const [line = ""] = ((error as { stderr?: string }).stderr ?? "").split("\n");
        const why = terminalSafe(line).slice(0, 200);
        const what = taken ? "git worktree remove failed" : "could not remove a placed link";
        const missing = lost.length ? `; links not put back: ${lost.map(terminalSafe).join(", ")}; put them back or repair their folders, then run \`worktree clean\` again` : "";
        failures.push({ path: claim.item.path, reason: `${what}${why && `: ${why}`}${missing}` });
        continue;
      }
      heldLocks.delete(claim.item.run_id); // removed with the worktree's git dir
      if (links.length) await rmdir(held).catch(() => {});
      await rm(saved, { force: true }).catch(() => {});
      const branchGone = await succeeds(record.common_dir, [...OWN_GIT_DIR, "branch", "-d", "--", record.branch]);
      try {
        await unlink(claim.claimPath);
      } catch {
        leftClaims.push(claim.claimPath);
      }
      removed.push({ path: claim.item.path, branchKept: !branchGone });
    }

    // Phase 3: drop claimed records for stale entries.
    for (const claim of claims) {
      if (claim.item.kind !== "drop") continue;
      try {
        await unlink(claim.claimPath);
      } catch {
        leftClaims.push(claim.claimPath);
      }
      dropped.push(claim.item.path);
    }

    await releaseLocks();
    if (created && !leftClaims.length && !leftLocks.length) {
      if (dirty.length) await fsyncPublish(join(journal, "done"), "");
      // Without patches nothing in it is worth keeping. After an error here, recovery finishes the journal.
      else await unlink(join(journal, "journal.json")).then(() => rmdir(journal)).catch(() => {});
    }
    return { removed, dropped, failures, leftClaims, leftLocks };
  } catch (error) {
    if (phaseOne) return await refuse(message(error));
    throw error;
  } finally {
    await releaseLocks();
  }
}
