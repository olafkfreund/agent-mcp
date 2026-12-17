import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { processIdentity } from "../src/policy.ts";
import { stopGroup } from "../src/process-group.ts";

const linux = process.platform === "linux";
const gone = (pid: number) => {
  const identity = processIdentity(pid);
  return !identity || identity.state === "Z";
};

async function until(check: () => boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

/** A new session and process group whose leader, on TERM, starts a new member and exits (#159). */
async function forkOnTerm(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-pg-"));
  const ready = join(dir, "ready");
  const late = join(dir, "late");
  const child = spawn("sh", ["-c", `trap 'sleep 30 & echo $! > "$2"; exit 0' TERM; : > "$1"; while :; do sleep 0.05; done`,
    "sh", ready, late], { detached: true, stdio: "ignore" });
  const pid = child.pid!;
  t.after(async () => {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
    if (existsSync(late)) try { process.kill(Number(readFileSync(late, "utf8")), "SIGKILL"); } catch { /* gone */ }
    await rm(dir, { recursive: true, force: true });
  });
  await until(() => existsSync(ready));
  return { pid, start: processIdentity(pid)!.start_time, late };
}

test("#159 stopGroup with confirm stops a member forked during the stop and confirms the group is gone",
  { skip: !linux, timeout: 20_000 }, async (t) => {
    const group = await forkOnTerm(t);
    assert.equal(await stopGroup(group.pid, group.start, 500, true), true);
    const late = Number(readFileSync(group.late, "utf8"));
    assert.ok(gone(late), "the member forked on TERM is stopped");
  });

test("#159 stopGroup without confirm keeps today's single round and reports nothing",
  { skip: !linux, timeout: 20_000 }, async (t) => {
    const group = await forkOnTerm(t);
    assert.equal(await stopGroup(group.pid, group.start, 500), false);
    await until(() => existsSync(group.late));
    const late = Number(readFileSync(group.late, "utf8"));
    assert.ok(!gone(late), "today's stop does not see the late member");
  });

test("#159 stopGroup with confirm cannot confirm without the leader's start time, or with a different one",
  { skip: !linux, timeout: 20_000 }, async (t) => {
    const group = await forkOnTerm(t);
    assert.equal(await stopGroup(group.pid, undefined, 200, true), false);
    assert.equal(await stopGroup(group.pid, "0", 200, true), false);
    assert.ok(!gone(group.pid), "a mismatched start time signals nothing");
  });

test("#159 stopGroup with confirm never signals a group whose leader did not match, even after that leader exits",
  { skip: !linux, timeout: 20_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-pg-"));
    const childFile = join(dir, "child");
    const leader = spawn("sh", ["-c", `sleep 30 & echo $! > "$1"; sleep 0.3`, "sh", childFile], { detached: true, stdio: "ignore" });
    t.after(async () => {
      try { process.kill(-leader.pid!, "SIGKILL"); } catch { /* gone */ }
      await rm(dir, { recursive: true, force: true });
    });
    await until(() => existsSync(childFile) && readFileSync(childFile, "utf8").trim() !== "");
    assert.equal(await stopGroup(leader.pid, "0", 1_000, true), false);
    await sleep(500);
    assert.ok(!gone(Number(readFileSync(childFile, "utf8"))), "a member of a group that is not ours is left alone");
  });

test("#159 stopGroup with confirm reports an already-gone group as gone", { skip: !linux, timeout: 20_000 }, async () => {
  const child = spawn("true", [], { detached: true, stdio: "ignore" });
  const start = await new Promise<string>((resolve) => {
    const identity = processIdentity(child.pid!);
    resolve(identity?.start_time ?? "1");
  });
  await new Promise((resolve) => child.once("exit", resolve));
  await until(() => gone(child.pid!));
  assert.equal(await stopGroup(child.pid, start, 200, true), true);
});
