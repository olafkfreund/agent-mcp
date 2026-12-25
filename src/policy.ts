import type { Ajv2020 } from "ajv/dist/2020.js";
import { execFile } from "node:child_process";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { access, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, stat, statfs, unlink, utimes, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import type { BackendOutcome, Capabilities, RunImage, RunKind, RunSpec } from "./backends/types.ts";
import type { Config } from "./config.ts";
import { guardHash, type BackendProbe } from "./probes.ts";
import { gitEnv } from "./git-env.ts";

type Role = NonNullable<Config["roles"][keyof Config["roles"]]>;
type PermissionSettings = Pick<RunSpec, "mode" | "sandbox" | "permission_mode">;
type ModelRequest = Partial<Pick<RunSpec, "model" | "effort">>;
type Env = NodeJS.ProcessEnv;
type Unverified = { workspace_unverified: true };
type Workspace = Unverified | { workspace_unverified: false; lock?: string; release?: () => Promise<void> };
/** The three optional values say where the pid means something; records of 0.2.0 and unreadable values lack them. */
export type ProcessOwner = { pid: number; start_time: string | null; boot?: string; ns?: string; machine?: string };
type LockOwner = ProcessOwner & { run_id: string };

export function processIdentity(pid: number) {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0], pgid: Number(fields[2]), session: Number(fields[3]), start_time: fields[19] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function readable(read: () => string | undefined): string | undefined {
  try {
    return read()?.trim() || undefined;
  } catch {
    return undefined;
  }
}

let ownRecord: ProcessOwner | undefined;

/** This process as the owner of a run or a lock, read once. */
export function selfOwner(): ProcessOwner {
  if (ownRecord) return ownRecord;
  const boot = readable(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8"));
  const ns = readable(() => readlinkSync("/proc/self/ns/pid"));
  // Hashed: the raw machine id must not leave the machine.
  const machine = readable(() => readFileSync("/etc/machine-id", "utf8"));
  return ownRecord = {
    pid: process.pid, start_time: readable(() => processIdentity(process.pid)?.start_time) ?? null,
    ...(boot && { boot }), ...(ns && { ns }),
    ...(machine && { machine: createHash("sha256").update(`agent-mcp:${machine}`).digest("hex").slice(0, 32) }),
  };
}

export function ownerGone(owner: ProcessOwner): boolean {
  return ownerState(owner) === "gone";
}

export function ownerState(owner: ProcessOwner, self: ProcessOwner = selfOwner()): "alive" | "gone" | "unknown" {
  if (process.platform !== "linux" || !owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
    || typeof owner.start_time !== "string" || !/^\d+$/.test(owner.start_time)) return "unknown";
  // A pid means something only in its own PID namespace of one running kernel.
  if (owner.boot !== undefined || owner.ns !== undefined) {
    if (owner.boot === self.boot) {
      if (owner.ns !== self.ns) return "unknown";
    } else if (owner.boot === undefined || self.boot === undefined || owner.machine !== self.machine) {
      return "unknown";
    } else if (owner.machine !== undefined) {
      return "gone"; // This machine has restarted since.
    }
  }
  try {
    const identity = processIdentity(owner.pid);
    if (!identity) {
      if (!processIdentity(process.pid)) return "unknown";
      // A restricted procfs can hide a live PID with ENOENT.
      try {
        process.kill(owner.pid, 0);
        return "unknown";
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
      }
    }
    if (!identity.state || !/^\d+$/.test(identity.start_time ?? "")) return "unknown";
    return identity.start_time !== owner.start_time || identity.state === "Z" ? "gone" : "alive";
  } catch {
    return "unknown";
  }
}

const REAP_OWNER = /^(\d+)-(\d+)-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}(?:\.([\da-f-]+)\.(\d+|-)\.([\da-f]+|-))?$/;

/** The marker's owner, from its name: `<pid>-<start>-<uuid>`, after 0.2.0 with `.<boot>.<ns digits>.<machine>`. */
function markerOwner(name: string): ProcessOwner | undefined {
  const found = REAP_OWNER.exec(name);
  if (!found) return;
  const [boot, ns, machine] = found.slice(3).map((value) => value === "-" ? undefined : value);
  return { pid: Number(found[1]), start_time: found[2]!, boot, ns: ns && `pid:[${ns}]`, machine };
}

/** null when absent, the marker to take over when its owner is gone, undefined when held. */
function reapOwner(recovery: string): string | null | undefined {
  try {
    const dir = lstatSync(recovery, { throwIfNoEntry: false });
    if (!dir) return null;
    if (!dir.isDirectory()) return;
    const names = readdirSync(recovery);
    // An older server may still be reaping under an empty directory, regardless of its age.
    if (names.length !== 1) return;
    const name = names[0]!;
    const owner = markerOwner(name);
    if (!owner) return;
    const marker = lstatSync(join(recovery, name));
    if (marker.isFile() && marker.size === 0 && ownerGone(owner)) return name;
  } catch {
    return;
  }
}

export function withReapLock(lock: string, task: () => boolean): boolean {
  const recovery = `${lock}.reap`;
  const id = randomUUID();
  try {
    const { pid, start_time, boot = "-", ns, machine = "-" } = selfOwner();
    const marker = join(recovery, `${pid}-${start_time ?? "unknown"}-${id}.${boot}.${ns?.replace(/\D/g, "") || "-"}.${machine}`);
    let previous: string | null | undefined;
    try {
      mkdirSync(recovery, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      previous = reapOwner(recovery);
      if (!previous) return false;
    }
    if (previous) renameSync(join(recovery, previous), marker);
    else {
      try {
        writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        // The folder this call made would hold the worktree for good. Empty, it counts as held, so it is still ours.
        rmdirSync(recovery);
        throw error;
      }
    }
  } catch {
    return false;
  }
  try {
    return task();
  } finally {
    const released = `${recovery}-${id}`;
    renameSync(recovery, released);
    rmSync(released, { recursive: true });
  }
}

function readLockOwner(lock: string): { data: Buffer; owner: LockOwner } | undefined {
  try {
    const fd = openSync(lock, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const data = Buffer.alloc(1024);
      const size = readSync(fd, data);
      if (size === data.length) return undefined;
      const bytes = data.subarray(0, size);
      const owner = JSON.parse(bytes.toString("utf8")) as LockOwner | null;
      if (owner) return { data: bytes, owner };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof SyntaxError || ["ENOENT", "ELOOP", "EISDIR", "EAGAIN", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The inode of a lock file of zero bytes. Locks are linked in with their content, so only a power loss empties one, and
 * its owner died with it. Any other damage counts as held.
 */
function emptyLock(lock: string): bigint | undefined {
  const found = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
  return found?.isFile() && found.size === 0n ? found.ino : undefined;
}

/** Runs whose lock counts as held although their owner is gone: their processes or review may still be at work (#224). */
type KeptRuns = ReadonlySet<string | null>;

/** Whether acquireLock would refuse this worktree's lock now, read-only (#65). */
export function lockHeld(gitDir: string, kept?: KeptRuns): boolean {
  // acquireLock writes a temporary file here first: an unwritable git dir fails it whatever the lock says.
  accessSync(gitDir, constants.W_OK | constants.X_OK);
  const lock = join(gitDir, "agent-mcp.lock");
  try {
    lstatSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const found = readLockOwner(lock);
  const held = found ? !ownerGone(found.owner) || !!kept?.has(found.owner.run_id) : emptyLock(lock) === undefined;
  return held || reapOwner(`${lock}.reap`) === undefined;
}

export function removeStaleLock(lock: string, runId?: string): boolean {
  const found = readLockOwner(lock);
  const empty = found || runId !== undefined ? undefined : emptyLock(lock);
  if (empty !== undefined) {
    return withReapLock(lock, () => {
      if (emptyLock(lock) !== empty) return false;
      unlinkSync(lock);
      return true;
    });
  }
  if (!found || (runId !== undefined && found.owner.run_id !== runId) || !ownerGone(found.owner)) return false;
  return withReapLock(lock, () => {
    const current = readLockOwner(lock);
    if (!current || !current.data.equals(found.data) || !ownerGone(current.owner)) return false;
    unlinkSync(lock);
    return true;
  });
}
export type Snapshot = Unverified | {
  workspace_unverified: false;
  branch: string | null;
  head: string | null;
  tree: string;
  indexTree: string;
  indexEmpty: boolean;
};

export class PolicyError extends Error {
  readonly reason: string;
  /** Structured context for the refusal, such as a routing floor (#118), or the input a rule refused. */
  readonly detail?: { floor?: { rung: string; reasons: string[] }; field?: "fork" | "compact" | "images" | "read_dirs" };

  constructor(reason: string, message: string, detail?: PolicyError["detail"]) {
    super(message);
    this.name = "PolicyError";
    this.reason = reason;
    if (detail) this.detail = detail;
  }
}

function worktreeLocked(): PolicyError {
  return new PolicyError("worktree_locked", "this worktree already has an implement lock. If agent-mcp.lock.reap is empty, remove it by hand only after confirming no server is using it");
}

export async function resolveCwd(path: string, config: Config): Promise<string> {
  if (!isAbsolute(path)) throw new PolicyError("invalid_cwd", "cwd must be absolute");
  const cwd = await realpath(path).catch(() => {
    throw new PolicyError("invalid_cwd", "cwd does not exist");
  });
  await checkProtected(cwd, config);
  return cwd;
}

/** Refuses a resolved path at or under a configured protected path. */
export async function checkProtected(cwd: string, config: Config): Promise<void> {
  for (const entry of config.policy.protected_paths) {
    const protectedPath = await realpath(entry).catch(() => {
      throw new PolicyError("protected_path_unresolved", "a configured protected path could not be resolved");
    });
    const fromProtected = relative(protectedPath, cwd);
    if (fromProtected !== ".." && !fromProtected.startsWith(`..${sep}`) && !isAbsolute(fromProtected)) {
      throw new PolicyError("protected_path", "cwd is inside a protected path");
    }
  }
}

function atOrUnder(folder: string, path: string): boolean {
  const rest = relative(folder, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

// Preserve the missing suffix when a credential's nearest existing parent is a symlink.
async function credentialLocation(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) {
      throw new PolicyError("invalid_request", "could not resolve a credential location");
    }
    return join(await credentialLocation(parent), basename(path));
  }
}

async function credentialLocations(config: Config): Promise<string[]> {
  // config.ts loads run-schemas.ts, which imports this module.
  const { credentialPath } = await import("./config.ts");
  const locations: string[] = [];
  for (const entry of [...config.policy.credential_paths, ...config.policy.extra_credential_paths]) {
    const path = credentialPath(entry);
    locations.push(path, await credentialLocation(path));
  }
  return locations;
}

/** The file opened must still be the one checked: Linux names it in /proc, elsewhere its identity must match. */
export async function openedIs(handle: FileHandle, opened: Stats, real: string): Promise<boolean> {
  const fdPath = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
  return fdPath === undefined
    ? stat(real).then((now) => now.dev === opened.dev && now.ino === opened.ino, () => false)
    : fdPath === real;
}

/** Reads up to `limit` bytes; a full result means the file may hold more. */
export async function readUpTo(handle: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

const IMAGE_LIMIT = 5 * 1024 * 1024;
export const IMAGES_LIMIT = 10 * 1024 * 1024;

function imageMime(data: Buffer): RunImage["mime"] | undefined {
  const head = data.toString("latin1", 0, 12);
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(head)) return "image/gif";
  if (/^RIFF[^]{4}WEBP/.test(head)) return "image/webp";
}

/**
 * Reads the image files a caller named (#207). The bytes returned are the ones checked, so nothing can be swapped before
 * the run sends them. The signature stops a mistake, not a crafted file.
 */
export async function resolveImages(paths: string[], config: Config): Promise<RunImage[]> {
  const bad = (text: string) => new PolicyError("invalid_request", `images entries must ${text}`, { field: "images" });
  const locations = await credentialLocations(config);
  const images: RunImage[] = [];
  let total = 0;
  for (const path of paths) {
    if (!isAbsolute(path)) throw bad("be absolute");
    const real = await realpath(path).catch(() => { throw bad("resolve"); });
    const handle = await open(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      .catch(() => { throw bad("be readable"); });
    try {
      const opened = await handle.stat();
      // A second hard link could be a protected file under another name.
      if (!opened.isFile() || opened.nlink !== 1) throw bad("be regular files with one hard link");
      // First that this name, with no link left in it, is the open file; only then whether that name may be sent.
      if (!await openedIs(handle, opened, real) || await realpath(real).catch(() => undefined) !== real) {
        throw bad("not change while they are read");
      }
      for (const file of [path, real]) {
        await checkProtected(file, config);
        if (locations.some((location) => atOrUnder(location, file))) throw bad("not be in a credential location");
      }
      if (opened.size > IMAGE_LIMIT) throw bad("be at most 5 MB");
      const data = await readUpTo(handle, IMAGE_LIMIT + 1);
      total += data.length;
      if (data.length > IMAGE_LIMIT || total > IMAGES_LIMIT) throw bad("be at most 5 MB, and 10 MB together");
      const mime = imageMime(data);
      if (!mime) throw bad("be PNG, JPEG, GIF or WebP");
      images.push({ mime, data: data.toString("base64") });
    } finally {
      await handle.close();
    }
  }
  return images;
}

export async function resolveReadDirs(dirs: string[], cwd: string, config: Config,
  filesystem: (path: string) => Promise<{ type: number }> = statfs): Promise<string[]> {
  const folders = new Set<string>();
  let locations: string[] | undefined;
  const home = homedir();
  const bad = (text: string) => new PolicyError("invalid_request", `read_dirs ${text}`, { field: "read_dirs" });
  for (const dir of dirs) {
    if (!isAbsolute(dir)) throw bad("entries must be absolute");
    const resolved = await realpath(dir).catch(() => {
      throw bad("entries must resolve");
    });
    if (!await stat(resolved).then(info => info.isDirectory(), () => false)) {
      throw bad("entries must be directories");
    }
    if ([dir, resolved].some(path => atOrUnder("/proc", path) || atOrUnder("/sys", path))
      || [0x9fa0, 0x62656572].includes((await filesystem(resolved)).type)) {
      throw bad("must not grant procfs or sysfs directories");
    }
    await checkProtected(resolved, config);
    locations ??= await credentialLocations(config);
    if (locations.some(path => [dir, resolved].some(folder => atOrUnder(folder, path) || atOrUnder(path, folder)))) {
      throw bad("must not overlap credential paths");
    }
    const homeResolved = await credentialLocation(home);
    // The home folder or any parent of it (e.g. /home) would grant every user's home.
    if (dirname(resolved) === resolved || [home, homeResolved].some(path => atOrUnder(dir, path) || atOrUnder(resolved, path))) {
      throw bad("must not grant the filesystem root or home directory");
    }
    for (const entry of config.policy.protected_paths) {
      const target = await realpath(entry).catch(() => entry);
      // A folder holding a protected path would grant it (e.g. /srv with /srv/secrets protected).
      if ([dir, resolved].some(folder => atOrUnder(folder, target) || atOrUnder(folder, entry))) {
        throw new PolicyError("protected_path", "read_dirs must not contain a protected path");
      }
    }
    if (!atOrUnder(cwd, resolved)) folders.add(resolved);
  }
  return [...folders];
}

const exec = promisify(execFile);

/**
 * Hooks and fsmonitor off for every git command: a repository can point core.hooksPath at committed files (#34).
 * No bare repository found by looking: a committed folder with HEAD, objects and refs would give git its config.
 */
export const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit"];

/** First in the arguments of a call that runs in a git directory agent-mcp recorded, which may be a bare repository. */
export const OWN_GIT_DIR = ["-c", "safe.bareRepository=all"];

/** For a dry run (#65): a partial clone must not fetch a missing object, which writes a pack. Older git ignores it. */
export const OFFLINE = { GIT_NO_LAZY_FETCH: "1" } as const;

/** Every git command agent-mcp runs: no GIT_* from the caller, no API keys, C locale. */
export async function git(cwd: string, args: string[], index?: string, extra?: Record<string, string>, timeout?: number): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...gitEnv(),
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    ...(index !== undefined && { GIT_INDEX_FILE: index }),
    ...extra,
  };
  const { stdout } = await exec("git", ["-C", cwd, ...GIT_SAFE, ...args], { env, timeout, killSignal: "SIGKILL" });
  return stdout.replace(/\n$/, "");
}

async function insideWorktree(cwd: string): Promise<boolean | "bare"> {
  try {
    return (await git(cwd, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch (error) {
    const { code, stderr } = error as { code?: number; stderr?: string };
    if (code === 128 && stderr?.startsWith("fatal: not a git repository ")) return false;
    if (code === 128 && stderr?.startsWith("fatal: cannot use bare repository ")) return "bare";
    throw error;
  }
}

async function indexEmpty(cwd: string, extra?: Record<string, string>): Promise<boolean> {
  try {
    await git(cwd, ["diff", "--cached", "--quiet", "--ignore-submodules=none"], undefined, extra);
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

/** Asked at admission and again before every launch, because the worktree can change while a run waits (#224). */
export async function checkBranchAndIndex(cwd: string, config: Config, extra?: Record<string, string>): Promise<void> {
  const branch = await git(cwd, ["branch", "--show-current"], undefined, extra);
  if (!branch) throw new PolicyError("detached_head", "implement requires a branch");
  if (config.policy.protected_branches.includes(branch)) {
    throw new PolicyError("protected_branch", "implement is forbidden on a protected branch");
  }
  if (!(await indexEmpty(cwd, extra))) throw new PolicyError("staged_changes", "implement requires an empty index");
}

/** `probe` (#65): the same checks, but the lock is only read (lockHeld), never taken. */
export async function checkWorkspace(
  kind: RunKind, path: string, config: Config, owner?: LockOwner, options?: { probe?: boolean; kept?: KeptRuns },
): Promise<Workspace> {
  const cwd = await resolveCwd(path, config);
  if (!(await stat(cwd)).isDirectory()) throw new PolicyError("invalid_cwd", "cwd must be a directory");
  await access(cwd, constants.R_OK | constants.X_OK);
  const inGit = await insideWorktree(cwd);
  if (inGit === "bare") throw new PolicyError("invalid_cwd", "cwd is inside a bare git repository, or a folder shaped like one");
  if (kind !== "implement") {
    return inGit ? { workspace_unverified: false } : { workspace_unverified: true };
  }
  if (!inGit) throw new PolicyError("linked_worktree_required", "implement requires a linked git worktree");
  const [gitDir, commonDir] = await Promise.all([
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  if (gitDir === commonDir) {
    throw new PolicyError("linked_worktree_required", "implement requires a linked git worktree");
  }
  if (options?.probe) {
    if (lockHeld(gitDir, options.kept)) throw worktreeLocked();
    await checkBranchAndIndex(cwd, config, OFFLINE);
    return { workspace_unverified: false };
  }
  const holder = owner ?? { ...selfOwner(), run_id: null };
  const lock = await acquireLock(gitDir, holder, options?.kept);
  let release: Promise<void> | undefined;
  // The lock goes away with a created worktree that was rolled back first.
  const releaseLock = () => release ??= (async () => {
    // Removed by hand and taken again, the lock belongs to another run. No blocking on a pipe in its place.
    const found = await readFile(lock, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
    if (found.equals(Buffer.from(JSON.stringify(holder)))) await unlink(lock);
  })().catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  try {
    await checkBranchAndIndex(cwd, config);
    return { workspace_unverified: false, lock, release: releaseLock };
  } catch (error) {
    await releaseLock();
    throw error;
  }
}

/** Takes a worktree's implement lock (replacing a stale one) and returns its path; worktree_locked when held. */
export async function acquireLock(
  gitDir: string, owner?: LockOwner | (ProcessOwner & { run_id: null }), kept?: KeptRuns,
): Promise<string> {
  const lock = join(gitDir, "agent-mcp.lock");
  const temp = await mkdtemp(join(gitDir, "agent-mcp-lock-"));
  try {
    const prepared = join(temp, "lock");
    await writeFile(prepared, JSON.stringify(owner ?? { ...selfOwner(), run_id: null }), { mode: 0o600, flush: true });
    while (true) {
      try {
        await link(prepared, lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const found = readLockOwner(lock);
        if ((found && kept?.has(found.owner.run_id)) || !removeStaleLock(lock)) throw worktreeLocked();
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return lock;
}

/**
 * Creates `dir` and returns the environment that makes git write new objects there and still read the repository's.
 * Undefined, with nothing created, outside a git work tree and for a store whose path git cannot read from the environment.
 */
export async function scratchObjects(cwd: string, dir: string): Promise<Record<string, string> | undefined> {
  if ((await insideWorktree(cwd)) !== true) return undefined;
  const store = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  // JSON.stringify writes a control character as \u00XX, which git's unquoting does not know.
  if (store.split("").some((char) => char < " ")) return undefined;
  await mkdir(dir, { mode: 0o700 });
  return { GIT_OBJECT_DIRECTORY: dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(store) };
}

/**
 * `exclude`: paths agent-mcp copied or linked into a created worktree, never part of the run's tree (#34).
 * `objects`: from scratchObjects(); without it the trees are written to the repository's object store.
 */
export async function snapshot(cwd: string, exclude: string[] = [], objects?: Record<string, string>): Promise<Snapshot> {
  if ((await insideWorktree(cwd)) !== true) return { workspace_unverified: true };

  const [branch, head, realIndex, empty] = await Promise.all([
    git(cwd, ["branch", "--show-current"]),
    git(cwd, ["rev-parse", "--quiet", "--verify", "HEAD"]).catch((error) => {
      if ((error as { code?: number }).code === 1) return null;
      throw error;
    }),
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
    indexEmpty(cwd),
  ]);
  const temp = await mkdtemp(join(tmpdir(), "agent-mcp-index-"));
  try {
    const index = join(temp, "index");
    try {
      await copyFile(realIndex, index);
      // Keep the index mtime: git trusts cached stat data for files older than the index ("racy git"),
      // so a fresh mtime would hide a same-size edit made in the same second.
      const { atime, mtime } = await stat(realIndex);
      await utimes(index, atime, mtime);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // The staged state, so a read-only run that stages files is caught even when content is unchanged.
    const indexTree = await git(cwd, ["write-tree"], index, objects);
    // Only unignored entries need excluding; git add refuses (exit 1) a pathspec naming an ignored path, even an exclusion.
    const visible = [];
    for (const path of exclude) {
      if (!(await git(cwd, ["check-ignore", "-q", "--", path]).then(() => true, () => false))) visible.push(path);
    }
    const paths = visible.length ? ["--", ":/", ...visible.map((path) => `:(top,exclude,literal)${path}`)] : [];
    // Scratch objects are deleted soon, so compressing them is wasted time.
    await git(cwd, [...(objects ? ["-c", "core.looseCompression=0"] : []), "add", "-A", ...paths], index, objects);
    const tree = await git(cwd, ["write-tree"], index, objects);
    return { workspace_unverified: false, branch: branch || null, head, tree, indexTree, indexEmpty: empty };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const codexSandboxes: readonly string[] = ["read-only", "workspace-write", "danger-full-access"];

export function capFor(
  kind: RunKind,
  backend: string,
  roleSettings: PermissionSettings,
  request: PermissionSettings = {},
): PermissionSettings {
  if (backend === "codex") {
    if (kind !== "implement") return { sandbox: "read-only" };
    const configured = roleSettings.sandbox ?? "workspace-write";
    const ceiling = codexSandboxes.indexOf(String(configured));
    if (ceiling === -1) throw new PolicyError("invalid_permissions", "unknown Codex sandbox");
    const requested = [request.mode, request.sandbox]
      .map((value) => codexSandboxes.indexOf(String(value)))
      .filter((rank) => rank >= 0);
    return { sandbox: codexSandboxes[Math.min(ceiling, ...requested)] };
  }
  if (backend === "agy") {
    if (kind !== "implement") {
      return { mode: "plan", ...((request.sandbox === true || roleSettings.sandbox === true) && { sandbox: true }) };
    }
    const mode = request.mode === "plan" ? "plan" : roleSettings.mode ?? "accept-edits";
    const sandbox = request.sandbox === true ? true : roleSettings.sandbox;
    return { mode, sandbox };
  }
  if (backend === "claude") {
    if (kind !== "implement") return { permission_mode: "plan" };
    // Headless "default" mode can't ask, so it denies every edit: an implement run needs acceptEdits.
    const configured = roleSettings.permission_mode ?? "acceptEdits";
    if (request.permission_mode === "plan" || request.mode === "plan") return { permission_mode: "plan" };
    const requested = request.permission_mode ?? request.mode;
    // Only lower to modes with a known permission relationship.
    const lower = (requested === "default" && configured === "acceptEdits")
      || (configured === "bypassPermissions" && ["default", "acceptEdits", "dontAsk"].includes(requested ?? ""));
    return { permission_mode: lower ? requested : configured };
  }
  throw new PolicyError("invalid_permissions", "no permission cap is defined for this backend");
}

export function resolveModel(
  config: Config,
  role: keyof Config["roles"],
  backend: string,
  request: ModelRequest = {},
): Pick<RunSpec, "model" | "effort"> {
  const settings = config.roles[role];
  const entry = settings && Object.hasOwn(settings, backend) ? settings[backend] : undefined;
  if (!settings || !entry || typeof entry !== "object" || !("model" in entry)) {
    throw new PolicyError("role_backend_missing", "the role has no settings for this backend");
  }
  if (request.model !== undefined && settings.allowed_models && !settings.allowed_models.includes(request.model)) {
    throw new PolicyError("model_not_allowed", "the requested model is outside the role's allowlist");
  }
  return { model: request.model ?? entry.model, effort: request.effort ?? entry.effort };
}

export const SKILL_TEXT_LIMIT = 65_536;
export type SkillRecord = { name: string; path: string; bytes: number; sha256: string };
const SKILL_INTRO = "The lead assigned these skills for this run. Follow the parts that apply to your task. Skip steps that need an\n"
  + "interactive user, a manager gate or tools you do not have; your role contract above wins over a skill.";
const inside = (folder: string, path: string) => {
  const rest = relative(folder, path);
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
};

/**
 * The skills a run gets (#110), from `folders` (skillFolders in config.ts, in search order): each name must be in the role's list, found in the first trusted folder that has
 * it, and resolve inside a trusted folder or the Nix store (where home-manager links the owner's skills).
 */
export async function resolveSkills(config: Config, role: keyof Config["roles"], names: string[], folders: string[]):
  Promise<{ text: string; dirs: string[]; record: SkillRecord[] }> {
  const allowed = config.roles[role]?.skills ?? [];
  for (const name of names) {
    if (!allowed.includes("*") && !allowed.includes(name)) {
      throw new PolicyError("skill_not_allowed", "a requested skill is outside the role's skills");
    }
  }
  const roots = (await Promise.all(folders.map((folder) => realpath(folder).catch(() => undefined)))).filter((root) => root !== undefined);
  const credentials = [...config.policy.credential_paths, ...config.policy.extra_credential_paths];
  // A path the owner trusts for skills: under a trusted folder or in the Nix store, and never a credential path.
  const trusted = (...paths: string[]) => paths.every((path) =>
    (roots.some((root) => inside(root, path)) || path.startsWith("/nix/store/"))
    && !credentials.some((credential) => path === credential || inside(credential, path)));
  const unknown = (message: string) => new PolicyError("skill_unknown", message);
  const untrusted = (message: string) => new PolicyError("skill_untrusted", message);
  const sections: string[] = [];
  const dirs: string[] = [];
  const record: SkillRecord[] = [];
  let total = 0;
  for (const name of names) {
    let folder: string | undefined;
    for (const candidate of folders) {
      const found = await lstat(join(candidate, name)).then(() => true, (error: NodeJS.ErrnoException) => {
        // Only a proven absence moves on: an unreadable folder must not hand the name to a later one.
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw unknown("a trusted skill folder cannot be searched");
      });
      if (found) { folder = candidate; break; }
    }
    if (!folder) throw unknown("a requested skill is in no trusted folder");
    const dir = join(folder, name);
    const path = join(dir, "SKILL.md");
    const realDir = await realpath(dir).catch(() => undefined);
    const real = await realpath(path).catch(() => undefined);
    if (!realDir || !real) throw unknown("a requested skill has no readable SKILL.md");
    if (!trusted(dir, realDir, path, real)) throw untrusted("a requested skill resolves outside the trusted folders");
    // Open once and read with a bound, so the file checked is the file delivered and a huge one is never loaded.
    const handle = await open(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
      .catch(() => { throw unknown("a requested skill has no readable SKILL.md"); });
    let bytes: Buffer;
    let text: string;
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) throw untrusted("a requested skill's SKILL.md is not a regular file");
      if (!await openedIs(handle, opened, real)) throw untrusted("a requested skill changed while it was read");
      const room = SKILL_TEXT_LIMIT - total + 1;
      bytes = await readUpTo(handle, room);
      if (bytes.length === room) throw new PolicyError("skills_too_large", "the requested skills exceed 65536 bytes");
      // Malformed bytes would be replaced on decoding, so the text delivered would not be the bytes hashed and counted.
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw unknown("a requested skill's SKILL.md is not valid UTF-8"); }
    } finally {
      await handle.close();
    }
    total += bytes.length;
    sections.push(`### Skill: ${name}\nFolder: ${dir}. Read any other file this skill names from there.\n\n${text}`);
    // Claude may read the skill's folder and, for a home-manager link into a store copy of that folder, the copy.
    const copy = dirname(real);
    dirs.push(dir, ...(realDir === dir ? [] : [realDir]), ...(copy !== realDir && basename(copy) === name ? [copy] : []));
    record.push({ name, path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return { text: ["## Assigned skills", SKILL_INTRO, ...sections].join("\n\n"), dirs, record };
}

const baseEnv = /^(?:PATH|HOME|USER|LOGNAME|LANG|LC_.*|TERM|TZ|XDG_.*|SHELL|TMPDIR|NIX_.*|SSH_AUTH_SOCK)$/;
// NIX_CONFIG can carry `access-tokens = github.com=<token>` from a login shell; children read nix.conf instead.
const strippedEnv = /(?:_API_KEY(?:_FILE)?$|^ANTHROPIC_AUTH_TOKEN$|^NIX_CONFIG$)/;
// A relocated config directory holds the backend's login and MCP servers, so the child must see the same one.
const configDirEnv: Record<string, string> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

export function childEnv(
  processEnv: Env,
  backend: string,
  config: Config,
  depth: number,
  kind: RunKind = "ask",
): RunSpec["env"] {
  const extra = config.backends[backend]?.extra_env ?? [];
  const env: RunSpec["env"] = {};
  for (const [name, value] of Object.entries(processEnv)) {
    if (value !== undefined && (baseEnv.test(name) || extra.includes(name) || configDirEnv[backend] === name)) {
      env[name] = value;
    }
  }
  const overlay = processEnv.AGENT_MCP_CONFIG;
  // The rule of configFiles() in config.ts, which this module cannot import: a child starts in another folder.
  if (overlay) env.AGENT_MCP_CONFIG = resolve(overlay.replace(/^~(?=\/|$)/, () => processEnv.HOME || homedir()));
  if (kind === "implement") Object.assign(env, config.policy.coder_markers[backend]);
  env.AGENT_MCP_DEPTH = String(depth + 1);
  return stripSecrets(env);
}

/** Removes API keys, which must never reach a child, whatever put them in the environment. */
export function stripSecrets(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !strippedEnv.test(name)));
}

export type ToolRules = NonNullable<Role["child_mcp_tools"]>;

/**
 * Whether `pattern` matches the whole of `name`, where `*` is any run of characters, line terminators included (#114).
 * Linear backtracking over the last `*` only, so a pattern with many `*` can't stall the manager.
 */
function globMatch(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (pattern[p] === "*") {
      star = p++;
      mark = n;
    } else if (p < pattern.length && pattern[p] === name[n]) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++mark;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether a role's tool rules let a run call `tool` on `server` (#114). A server without a rule allows every tool. */
export function toolAllowed(rules: ToolRules | undefined, server: string, tool: string): boolean {
  const rule = rules && Object.hasOwn(rules, server) ? rules[server] : undefined;
  if (!rule) return true;
  return "allow" in rule ? rule.allow.some((pattern) => globMatch(pattern, tool))
    : !rule.block.some((pattern) => globMatch(pattern, tool));
}

/**
 * The tool rules a run gets (#114): only those for servers that survive childMcp()'s filtering, so a rule for a
 * dropped server (agent-mcp without allow_delegate) never refuses a run. Undefined when none remain.
 */
export function effectiveRules(role: Pick<Role, "child_mcp" | "allow_delegate" | "child_mcp_tools">): ToolRules | undefined {
  if (!role.child_mcp_tools) return undefined;
  const servers = role.child_mcp;
  const kept = Object.entries(role.child_mcp_tools).filter(([server]) => servers === "inherit"
    || (servers.includes(server) && (role.allow_delegate || !/^agent[-_]mcp$/.test(server))));
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** Whether dotted numeric version `installed` is at least `minimum`; an unreadable version is not. */
export function versionAtLeast(installed: string | undefined, minimum: string): boolean {
  const parts = (version: string) => version.split(".").map(Number);
  if (!installed || !/^\d+(\.\d+)*$/.test(installed)) return false;
  const [a, b] = [parts(installed), parts(minimum)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

export function childMcp(
  role: Pick<Role, "child_mcp" | "allow_delegate">,
  _kind: RunKind,
  capability: Capabilities["mcp_allowlist"] = "enforced",
  rules?: ToolRules,
): RunSpec["child_mcp"] {
  // Before the inherit path too: rules a backend cannot enforce refuse the run either way (#114).
  if (rules && capability === "unenforced") {
    throw new PolicyError("tool_rules_unenforced", "the backend cannot enforce these tool rules");
  }
  if (role.child_mcp === "inherit") {
    if (!role.allow_delegate) {
      throw new PolicyError("delegation_unenforced", "MCP inheritance requires delegation to be allowed");
    }
    return "inherit";
  }
  if (capability === "unenforced") {
    throw new PolicyError("mcp_allowlist_unenforced", "the backend cannot enforce this MCP allowlist");
  }
  return role.child_mcp.filter((name) => role.allow_delegate || !/^agent[-_]mcp$/.test(name));
}

export function checkDepth(env: Env, config: Config): number {
  const raw = env.AGENT_MCP_DEPTH ?? "0";
  const depth = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(depth)) {
    throw new PolicyError("invalid_depth", "AGENT_MCP_DEPTH must be a nonnegative integer");
  }
  if (depth >= config.policy.max_depth) throw new PolicyError("max_depth", "maximum delegation depth reached");
  return depth;
}

export interface GuardProbes {
  version?: string;
  guard?: BackendProbe["guard"];
}

export async function checkGuards(backend: string, kind: RunKind, config: Config, probes: GuardProbes): Promise<void> {
  if (kind !== "implement") return;
  for (const guard of config.policy.required_guards[backend] ?? []) {
    try {
      if (!(await stat(guard.path)).isFile()) throw new Error("guard is not a file");
      if (guard.kind === "executable") await access(guard.path, constants.X_OK);
    } catch {
      throw new PolicyError("guard_missing", "a required guard is missing or unusable");
    }
  }
  const command = config.policy.guard_probe[backend];
  if (command
    && (!probes.version || probes.guard?.passed !== true || probes.guard.version !== probes.version || probes.guard.command_hash !== guardHash(command))) {
    throw new PolicyError("guard_unprobed", "the guard probe has not passed for the current backend version");
  }
}

/** A check for a caller's JSON Schema, or undefined when it doesn't compile (#64). */
export function schemaCheck(schema: Record<string, unknown>): ((value: unknown) => boolean) | undefined {
  // ajv can't enforce a `__proto__` property (it accepts any value for it), so such a schema is refused.
  if (JSON.stringify(schema).includes('"__proto__"')) return undefined;
  let validate: ((value: unknown) => unknown) & { $async?: true };
  // Loaded on first use (most commands check no schema), outside the try: a broken install is no "schema refused".
  const ajv = createRequire(import.meta.url)(ajvPath) as { Ajv2020: typeof Ajv2020 };
  try {
    // ownProperties: an inherited name such as `constructor` must not satisfy `required`.
    validate = new ajv.Ajv2020({ strict: false, validateFormats: false, ownProperties: true }).compile(schema);
  } catch {
    return undefined;
  }
  // An `$async` schema returns a Promise, whose rejection no try/catch here would catch.
  if (validate.$async) return undefined;
  return (value) => {
    try {
      return value !== undefined && validate(value) === true;
    } catch {
      return false;
    }
  };
}

export const SCHEMA_LIMIT_MS = 5_000;
export type SchemaMatch = "match" | "mismatch" | "timeout";

const ajvPath = createRequire(import.meta.url).resolve("ajv/dist/2020.js");
// schemaCheck's rules, in a worker: it posts only a boolean, never the schema or the value.
const matchCode = `
const { parentPort, workerData } = require("node:worker_threads");
// Outside the try: a failure to load ajv is the worker's error ("timeout"), never a schema mismatch.
const { Ajv2020 } = require(workerData.ajv);
let ok = false;
try {
  if (!JSON.stringify(workerData.schema).includes('"__proto__"')) {
    const validate = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true }).compile(workerData.schema);
    ok = !validate.$async && validate(workerData.value) === true;
  }
} catch {}
parentPort.postMessage(ok);`;

/**
 * Checks a value against a caller's schema in a worker thread, so a slow `pattern` can't block the server (#82).
 * The limit, a worker error or an exit without an answer is "timeout"; the worker is gone before this resolves.
 */
export function schemaMatch(schema: Record<string, unknown>, value: unknown, limitMs = SCHEMA_LIMIT_MS): Promise<SchemaMatch> {
  if (value === undefined) return Promise.resolve("mismatch");
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(matchCode, {
        // execArgv: []: an inherited flag such as --input-type=module would break this CommonJS code.
        eval: true, execArgv: [], workerData: { ajv: ajvPath, schema, value }, resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
    } catch {
      resolve("timeout");
      return;
    }
    let settled = false;
    const done = (answer: SchemaMatch) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {}).then(() => resolve(answer));
    };
    const timer = setTimeout(() => done("timeout"), limitMs);
    worker.once("message", (ok) => done(ok === true ? "match" : "mismatch"));
    worker.once("error", () => done("timeout"));
    worker.once("exit", () => done("timeout"));
  });
}

/** Errors of agent-mcp's own checks before a launch: each is also the run's reason. */
export const LAUNCH_REFUSALS: readonly (string | undefined)[] =
  ["backend_unavailable", "backend_unverified", "detached_head", "preflight_failed", "protected_branch", "protected_path",
    "protected_path_unresolved", "staged_changes"];

export function verdict(
  before: Snapshot, after: Snapshot, outcome: BackendOutcome, kind: RunKind, schema?: SchemaMatch,
) {
  const workspace_unverified = before.workspace_unverified || after.workspace_unverified;
  const failed = (reason: string) => ({ status: "failed" as const, reason, workspace_unverified });
  if (outcome.status === "cancelled" || outcome.status === "timed_out") {
    // The run keeps its stopped state; a settings change agy made before the stop is its reason (#159).
    return { status: outcome.status, reason: outcome.error === "agy_settings_changed" ? outcome.error : outcome.status,
      workspace_unverified };
  }
  if (outcome.error?.startsWith("unsupported:")) return failed("unsupported");
  if (LAUNCH_REFUSALS.includes(outcome.error)) return failed(outcome.error!);
  if (outcome.error === "agy_settings_changed") return failed("agy_settings_changed");
  if (outcome.exit_code !== 0) return failed("exit_nonzero");
  if (outcome.status !== "succeeded") return failed("backend_failed");
  if (outcome.denied_actions.length) return failed("denied_actions");
  if (!outcome.final_text.trim()) return failed("empty_response");
  if (!before.workspace_unverified) {
    if (after.workspace_unverified) return failed("modified_workspace");
    if (before.branch !== after.branch) return failed("branch_changed");
    if (before.head !== after.head) return failed("head_moved");
    if (kind === "implement") {
      if (!after.indexEmpty) return failed("staged_changes");
      if (before.tree === after.tree) return failed("empty_diff");
    } else if (before.tree !== after.tree || before.indexTree !== after.indexTree) {
      return failed("modified_workspace");
    }
  }
  if (schema === "mismatch") return failed("schema_mismatch");
  if (schema === "timeout") return failed("schema_timeout");
  return { status: "succeeded" as const, workspace_unverified };
}
