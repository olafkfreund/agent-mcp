// Who owns a run or a lock, and whether that process still lives. The status line, `follow` and the stop paths load this
// file without the policy and its config, so it may import `node:` modules only.
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** The three optional values say where the pid means something; records of 0.2.0 and unreadable values lack them. */
export type ProcessOwner = { pid: number; start_time: string | null; boot?: string; ns?: string; machine?: string };
export type LockOwner = ProcessOwner & { run_id: string };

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

export function readLockOwner(lock: string): { data: Buffer; owner: LockOwner } | undefined {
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
export type KeptRuns = ReadonlySet<string | null>;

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
