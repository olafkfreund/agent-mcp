import { readdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { processIdentity } from "./policy.ts";

type ProcessTable = ({ pid: number } & Partial<NonNullable<ReturnType<typeof processIdentity>>>)[];

/** Every process in /proc with its identity, read once. */
export async function processTable(): Promise<ProcessTable> {
  const pids = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry)).map(Number);
  return pids.map((pid) => ({ pid, ...processIdentity(pid) }));
}

// If TERM takes out the leader, verify surviving members before sending KILL. null: another process leads this ID.
async function groupMembers(pgid: number, leader: string, table = processTable) {
  const identity = processIdentity(pgid);
  if (identity && (identity.start_time !== leader || identity.pgid !== pgid || identity.session !== pgid)) return null;
  const members: { pid: number; start_time: string }[] = [];
  for (const { pid, start_time, ...member } of await table()) {
    if (!start_time) continue;
    // The leader read again during the walk: a reused ID shows up here, not only in the check above.
    if (pid === pgid && start_time !== leader) return null;
    if (member.pgid === pgid && member.session === pgid && member.state !== "Z") members.push({ pid, start_time });
  }
  return members;
}

function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

/**
 * TERM, then KILL, the group's members. With `confirm` (#159), resolves true only once no process of the group is
 * left, zombies included: a scan of /proc can miss a member forked during the stop. Otherwise resolves false.
 * `table` answers the first scan, so that stops made together can share one.
 */
export async function stopGroup(
  pgid: number | undefined, startTime: string | undefined, grace: number, confirm = false, table?: typeof processTable,
): Promise<boolean> {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 1) return false;
  const linux = process.platform === "linux";
  if (linux && !startTime) return false;
  const leader = linux ? processIdentity(pgid) : undefined;
  // Another process owns this ID: its group is not ours, now or after that leader exits (#159 review).
  const foreign = leader !== undefined && (leader.start_time !== startTime || leader.pgid !== pgid || leader.session !== pgid);
  // Before any scan: that leader may exit before the scan reads it, leaving its group's members looking like ours.
  if (confirm && foreign) return false;
  if (linux) {
    try {
      process.kill(-pgid, 0);
    } catch (error) {
      // No process is left in the group. Any other error says nothing about that: the scan decides.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return confirm;
    }
  }
  const members = linux ? await groupMembers(pgid, startTime!, table) : undefined;
  // A mismatch seen by either scan ends a confirmed stop: that leader's later exit must not make its group look ours.
  if (confirm && members === null) return false;
  await round(pgid, members === null ? [] : members, grace);
  if (!confirm || !linux) return false;
  if (await gone(pgid, grace)) return true;
  // Read anew: these members were born during the stop.
  const late = await groupMembers(pgid, startTime!);
  if (late === null) return false;
  await round(pgid, late, grace);
  return gone(pgid, grace);
}

async function round(pgid: number, members: { pid: number; start_time: string }[] | undefined, grace: number) {
  const sameGroup = () => members ? members.some(({ pid, start_time }) => {
    const identity = processIdentity(pid);
    return identity?.start_time === start_time && identity.pgid === pgid && identity.session === pgid
      && identity.state !== "Z";
  }) : signalGroup(pgid, 0);
  if (!sameGroup() || !signalGroup(pgid, "SIGTERM")) return;
  const killAt = Date.now() + grace;
  while (Date.now() < killAt) {
    if (!sameGroup()) return;
    await sleep(Math.min(50, Math.max(0, killAt - Date.now())), undefined, { ref: false });
  }
  if (!sameGroup() || !signalGroup(pgid, "SIGKILL")) return;
  // Bounded: a member stuck in uninterruptible sleep must not hold the worktree lock forever.
  const giveUpAt = Date.now() + grace;
  while (sameGroup() && Date.now() < giveUpAt) await sleep(25, undefined, { ref: false });
}

/** Polls until kill(-pgid, 0) fails with ESRCH, for at least 200 ms. */
async function gone(pgid: number, grace: number): Promise<boolean> {
  const until = Date.now() + Math.max(grace, 200);
  while (signalGroup(pgid, 0)) {
    if (Date.now() >= until) return false;
    await sleep(25, undefined, { ref: false });
  }
  return true;
}
