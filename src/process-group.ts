import { readdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { processIdentity } from "./policy.ts";

// If TERM takes out the leader, verify surviving members before sending KILL.
async function groupMembers(pgid: number, leader: string) {
  const identity = processIdentity(pgid);
  if (identity && (identity.start_time !== leader || identity.pgid !== pgid || identity.session !== pgid)) return [];
  const members: { pid: number; start_time: string }[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const member = processIdentity(pid);
    if (member?.pgid === pgid && member.session === pgid && member.state !== "Z" && member.start_time) {
      members.push({ pid, start_time: member.start_time });
    }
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

export async function stopGroup(pgid: number | undefined, startTime: string | undefined, grace: number): Promise<void> {
  if (!pgid || !Number.isSafeInteger(pgid) || pgid <= 1) return;
  const linux = process.platform === "linux";
  if (linux && !startTime) return;
  const members = linux ? await groupMembers(pgid, startTime!) : [];
  const sameGroup = () => linux ? members.some(({ pid, start_time }) => {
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
