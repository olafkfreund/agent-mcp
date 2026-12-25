import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { stopTagged } from "../src/orphans.ts";
import { processIdentity } from "../src/policy.ts";

const skip = process.platform !== "linux";
const live = (pid: number) => {
  const identity = processIdentity(pid);
  return !!identity && identity.state !== "Z";
};

/** A shell that leads a new session and prints the pid of the process it starts. */
async function session(t: TestContext, script: string, env: Record<string, string>) {
  const shell = spawn("/bin/sh", ["-c", script], {
    env: { PATH: process.env.PATH, ...env }, detached: true, stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = once(shell, "exit");
  const [line] = await once(createInterface({ input: shell.stdout }), "line") as [string];
  const pid = Number(line);
  t.after(() => {
    for (const group of [shell.pid!, pid]) {
      try { process.kill(-group, "SIGKILL"); } catch { /* gone */ }
    }
  });
  return { leader: shell.pid!, pid, exited };
}

test("a member that outlived its leader is found by the run id and stopped", { skip }, async (t) => {
  const id = randomUUID();
  const { leader, pid, exited } = await session(t, "sleep 300 >/dev/null & echo $!", { AGENT_MCP_RUN_ID: id });
  await exited;
  assert.deepEqual([live(leader), live(pid)], [false, true]);
  assert.equal(await stopTagged(id, 500), true);
  assert.equal(live(pid), false);
});

test("a process in another group of the run's session is not confirmed as gone", { skip }, async (t) => {
  const id = randomUUID();
  const { leader, pid } = await session(t, "set -m; sleep 300 >/dev/null & echo $!; wait", { AGENT_MCP_RUN_ID: id });
  const identity = processIdentity(pid)!;
  assert.deepEqual([identity.pgid, identity.session], [pid, leader]);
  assert.equal(await stopTagged(id, 500), false);
  assert.equal(live(pid), true);
  // Its leader is gone by now: the next pass finds the session all the same.
  assert.equal(await stopTagged(id, 500), false);
  process.kill(pid, "SIGKILL");
  while (live(pid)) await sleep(20);
  assert.equal(await stopTagged(id, 500), true);
});

test("a process without the run's own variable is left alone", { skip }, async (t) => {
  const id = randomUUID();
  const others: Record<string, string>[] = [{}, { AGENT_MCP_RUN_ID: `${id}0` }, { MY_AGENT_MCP_RUN_ID: id }, { NOTE: `AGENT_MCP_RUN_ID=${id}` }];
  const pids = await Promise.all(others.map(async (env) => (await session(t, "echo $$; exec sleep 300 >/dev/null", env)).pid));
  assert.equal(await stopTagged(id, 500), true);
  assert.deepEqual(pids.map(live), pids.map(() => true));
});

test("a server inside the run's own session stops nothing", { skip }, async () => {
  const id = randomUUID();
  const { stdout } = await promisify(execFile)("setsid", ["--wait", process.execPath, "--input-type=module", "-e", `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { stopTagged } from ${JSON.stringify(new URL("../src/orphans.ts", import.meta.url).href)};
    const child = spawn("sleep", ["300"], { env: { PATH: process.env.PATH, AGENT_MCP_RUN_ID: ${JSON.stringify(id)} }, stdio: "ignore" });
    await once(child, "spawn");
    const stopped = await stopTagged(${JSON.stringify(id)}, 200);
    console.log(JSON.stringify([stopped, child.exitCode, child.signalCode]));
    child.kill("SIGKILL");
  `], { timeout: 20_000 });
  assert.deepEqual(JSON.parse(stdout), [false, null, null]);
});
