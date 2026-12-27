import { readdirSync, readFileSync } from "node:fs";
import { processIdentity } from "./owner.ts";
import { processTable, stopGroup } from "./process-group.ts";

/** The sessions of the processes that carry this run's id, each with its leader's start time, "0" when that one is gone. */
function taggedSessions(runId: string): Map<number, string> {
  const sessions = new Map<number, string>();
  for (const name of readdirSync("/proc")) {
    const pid = Number(name);
    if (!/^\d+$/.test(name) || pid === process.pid) continue;
    // Before the environment: read after it, a pid reused in between would name the session of a stranger.
    const identity = processIdentity(pid);
    if (!identity) continue;
    try {
      if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`AGENT_MCP_RUN_ID=${runId}`)) continue;
    } catch (error) {
      // Gone, or hidden by the kernel: not seen, as in the process check of `worktree clean` (#182).
      if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    const leader = processIdentity(identity.session)?.start_time ?? "0";
    // Only one and the same process before and after proves that this environment, session and leader belong together.
    // Otherwise nothing is stopped now, and the next reconcile scans again.
    const after = processIdentity(pid);
    if (after?.start_time !== identity.start_time || after?.session !== identity.session) {
      // Gone as well: it may have left a helper that this scan started too early to list.
      throw new Error("a tagged process changed during the scan");
    }
    sessions.set(identity.session, leader);
  }
  return sessions;
}

/**
 * Stops the processes of a run whose process group was never recorded, found by AGENT_MCP_RUN_ID in their environment.
 * Only a child that leads its own session gets the id (launch()), so every process of such a session descends from it: a
 * helper that carried it in the server's session would bring down the user's terminal. True only when none is known to be left.
 */
export async function stopTagged(runId: string, grace: number): Promise<boolean> {
  try {
    const sessions = taggedSessions(runId);
    if (!sessions.size) return true;
    const own = processIdentity(process.pid)?.session;
    // A server that runs inside the agent's session would stop itself.
    if (own === undefined || sessions.has(own)) return false;
    const stopped = await Promise.all([...sessions].map(([session, leader]) =>
      stopGroup(session, leader, grace, true).catch(() => false)));
    // A process in another group of its session was not signalled.
    return stopped.every(Boolean) && !(await processTable()).some(({ session, state }) =>
      session !== undefined && sessions.has(session) && state !== "Z");
  } catch {
    return false;
  }
}
