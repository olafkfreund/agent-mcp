import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { followCommand, waitCommand } from "../src/active.ts";
import { processIdentity } from "../src/owner.ts";

process.env.TZ = "UTC";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const exec = promisify(execFile);
const owner = { pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? null };
const created_at = Date.parse("2026-12-04T14:00:00Z");
const started_at = created_at + 20_000;
const finished_at = started_at + 118_000;
const tick = "15:00:00 ";
const eventTime = created_at + 30_000;
const timeout = 5_000;

async function store(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-follow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state", "agent-mcp");
  const index = join(stateDir, "active");
  await mkdir(index, { recursive: true });
  const dir = (id: string) => join(stateDir, "runs", id);
  const events = (id: string) => join(dir(id), "events.ndjson");
  const meta = async (id: string, fields: Record<string, unknown>) => {
    const path = join(dir(id), "meta.json");
    await writeFile(path + ".tmp", JSON.stringify({
      run_id: id, owner, created_at, request: { backend: "claude", kind: "implement" }, model: "claude-sonnet", ...fields,
    }));
    await rename(path + ".tmp", path);
  };
  const plant = async (id: string, fields: Record<string, unknown>, { indexed = true, log = true } = {}) => {
    await mkdir(dir(id), { recursive: true });
    if (log) await writeFile(events(id), "");
    await meta(id, fields);
    if (indexed) await writeFile(join(index, id), "");
  };
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") };
  const run = (args: string[], nodeArgs: string[] = []) => exec(process.execPath, [...nodeArgs, cli, "runs", ...args], { env, timeout });
  const follow = (...args: string[]) => {
    const lines: string[] = [];
    const done = followCommand(["--follow", ...args], {
      stateDir, tickMs: 20, now: () => Date.parse("2026-12-04T15:00:00Z"), out: (line) => lines.push(line.trimEnd()),
    });
    const until = async (line: string) => {
      const deadline = performance.now() + timeout;
      while (!lines.includes(line) && performance.now() < deadline) await sleep(5);
      assert.ok(lines.includes(line), "missing output: " + line + "\n" + lines.join("\n"));
    };
    return { lines, done, until };
  };
  return { env, index, stateDir, dir, events, meta, plant, run, follow };
}

/** A preload that fails any import of zod, Ajv, the config, the policy or the run manager. */
async function importGuard(dir: string) {
  const hook = join(dir, "preload.mjs");
  await mkdir(dir, { recursive: true });
  await writeFile(hook, [
    'import { registerHooks } from "node:module";',
    'registerHooks({ resolve(specifier, context, next) {',
    '  const result = next(specifier, context);',
    '  if (specifier === "zod" || result.url.includes("/node_modules/zod/") || /\\/(config|policy|runs)\\.[jt]s$/.test(result.url)) {',
    '    throw new Error("unexpected import");',
    '  }',
    '  return result;',
    '}, load(url, context, next) {',
    '  if (url.includes("/node_modules/ajv/")) throw new Error("unexpected import");',
    '  return next(url, context);',
    '} });',
  ].join("\n"));
  return hook;
}

const event = (type: string, fields: Record<string, unknown> = {}, t = eventTime) =>
  JSON.stringify({ t, type, ...fields }) + "\n";

test("follow prints transitions, safe events, and drains the final tick before its summary", { timeout: 2 * timeout }, async (t) => {
  const { plant, events, meta, follow } = await store(t);
  const id = "abcdefgh-more";
  const prefix = tick + "abcdefgh ";
  const queued = prefix + "queued claude implement (model claude-sonnet)";
  await plant(id, { state: "queued" });
  const view = follow(id);
  await view.until(queued);
  await meta(id, { state: "running", started_at });
  await view.until(prefix + "running");
  await appendFile(events(id), event("tool_call", { name: "Edit" })
    + event("message_delta", { text: "SECRET-TEXT" }, eventTime + 1000)
    + event("message_delta", { text: "SECRET-TEXT" }, eventTime + 2000)
    + event("message_delta", { text: "SECRET-TEXT" }, eventTime + 3000));
  const message = "14:00:31 abcdefgh message";
  await view.until(message);
  await appendFile(events(id), event("tool_result", { name: "Edit", output: "SECRET-TEXT" }, eventTime + 4000));
  await meta(id, {
    state: "succeeded", started_at, finished_at, result: { usage: { total_tokens: 114505 } },
    review: { backend: "codex", state: "succeeded", final_text: "SECRET-TEXT" },
  });
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, [
    queued, prefix + "running", "14:00:30 abcdefgh tool_call Edit", message,
    "14:00:34 abcdefgh tool_result Edit", prefix + "succeeded in 1m58s, 114505 tokens, review codex succeeded",
  ]);
});

test("all-active follow discovers a new run and keeps following a run after its marker disappears", { timeout: 2 * timeout }, async (t) => {
  const { plant, meta, index, follow } = await store(t);
  await plant("first", { state: "running", started_at });
  const view = follow();
  await view.until(tick + "first running");
  await rm(join(index, "first"));
  await plant("second", { state: "queued" });
  const second = tick + "second queued claude implement (model claude-sonnet)";
  await view.until(second);
  await rm(join(index, "second"));
  await meta("first", { state: "reviewing", started_at });
  await view.until(tick + "first reviewing");
  await meta("first", { state: "succeeded", started_at, finished_at });
  await view.until(tick + "first succeeded in 1m58s");
  await meta("second", { state: "cancelled", finished_at: created_at + 1000 });
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, [
    tick + "first running", second, tick + "first reviewing", tick + "first succeeded in 1m58s",
    tick + "second cancelled in 1s (queued)",
  ]);
});

test("follow an empty index exits immediately", { timeout }, async (t) => {
  const { follow } = await store(t);
  const view = follow();
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, []);
});

test("follow reports a pruned run once even when its marker remains", { timeout }, async (t) => {
  const { dir, plant, follow } = await store(t);
  await plant("pruned", { state: "running" });
  const view = follow();
  await view.until(tick + "pruned running");
  await rm(dir("pruned"), { recursive: true });
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, [tick + "pruned running", tick + "pruned gone"]);
});

test("follow drops a running record after its owner dies", { timeout, skip: process.platform !== "linux" }, async (t) => {
  const { plant, follow } = await store(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => child.kill());
  const exited = once(child, "close", { signal: AbortSignal.timeout(timeout) });
  const pid = child.pid!;
  const identity = processIdentity(pid);
  assert.ok(identity);
  await plant("orphan", { state: "running", owner: { pid, start_time: identity.start_time } });
  const view = follow();
  await view.until(tick + "orphan running");
  child.kill();
  await exited;
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, [tick + "orphan running", tick + "orphan gone"]);
});

test("follow holds an incomplete event across a split multibyte character without replaying bytes", { timeout }, async (t) => {
  const { plant, events, meta, follow } = await store(t);
  const id = "split";
  await plant(id, { state: "running", started_at });
  const partial = Buffer.from(event("tool_result", { name: "Edit", output: "café" }, eventTime + 1000));
  const split = partial.indexOf(Buffer.from("é")) + 1;
  await appendFile(events(id), Buffer.concat([Buffer.from(event("tool_call", { name: "Edit" })), partial.subarray(0, split)]));
  const view = follow(id);
  const first = "14:00:30 split tool_call Edit";
  await view.until(first);
  await meta(id, { state: "reviewing", started_at });
  await view.until(tick + "split reviewing");
  assert.deepEqual(view.lines, [tick + "split running", first, tick + "split reviewing"]);
  await appendFile(events(id), Buffer.concat([partial.subarray(split), Buffer.from(event("message", {}, eventTime + 2000))]));
  await view.until("14:00:32 split message");
  await meta(id, { state: "failed", started_at, finished_at });
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, [
    tick + "split running", first, tick + "split reviewing", "14:00:31 split tool_result Edit",
    "14:00:32 split message", tick + "split failed in 1m58s",
  ]);
});

test("follow prints only the summary for a named final run, including a refusal without a log", { timeout }, async (t) => {
  const { plant, events, follow } = await store(t);
  await plant("final", {
    state: "succeeded", started_at, finished_at, result: { usage: { total_tokens: 0 } },
    review: { state: "skipped" },
  });
  await appendFile(events("final"), event("tool_call", { name: "Edit" }));
  const final = follow("final");
  assert.equal(await final.done, 0);
  assert.deepEqual(final.lines, [tick + "final succeeded in 1m58s, 0 tokens, review skipped"]);
  await plant("refused", {
    state: "failed", refused: true, finished_at: created_at, result: { usage: { total_tokens: "120" } },
    review: { backend: "sentinel", state: "sentinel" },
  }, { indexed: false, log: false });
  const refused = follow("refused");
  assert.equal(await refused.done, 0);
  assert.deepEqual(refused.lines, [tick + "refused failed in 0s (queued), review ? ?"]);
});

test("follow validates metadata and events, and malformed NDJSON cannot leak input", { timeout }, async (t) => {
  const { plant, events, meta, run, follow } = await store(t);
  await plant("guard", {
    state: "queued", request: { backend: "sentinel", kind: "sentinel" }, model: "sentinel with spaces",
  });
  await appendFile(events("guard"), event("tool_call", { name: "sentinel with spaces", text: "SECRET-TEXT" })
    + event("sentinel\n", { text: "SECRET-TEXT" }, eventTime + 1000) + "{sentinel\n" + event("tool_result", { name: "Read" }, eventTime + 2000));
  const view = follow("guard");
  await view.until("14:00:32 guard tool_result Read");
  await meta("guard", { state: "succeeded", request: { backend: "sentinel", kind: "sentinel" }, model: "sentinel with spaces" });
  assert.equal(await view.done, 0);
  assert.doesNotMatch(view.lines.join("\n"), /sentinel|SECRET-TEXT/);
  assert.deepEqual(view.lines.map((line) => line.slice(9)), [
    "guard queued ? ? (model ?)", "guard tool_call", "guard ?", "guard tool_result Read", "guard succeeded in ?",
  ]);
  const { stdout, stderr } = await run(["--follow", "guard"]);
  assert.doesNotMatch(stdout + stderr, /sentinel|SECRET-TEXT/);
  assert.equal(stderr, "");
});

test("follow reports unknown IDs, invalid arguments, and discovery errors with fixed stderr", { timeout: 2 * timeout }, async (t) => {
  const { index, run } = await store(t);
  const failed = (code: number) => (error: { code: number; stdout: string; stderr: string }) => {
    assert.doesNotMatch(error.stdout + error.stderr, /sentinel/);
    assert.equal(error.stdout, "");
    assert.equal(error.stderr, "agent-mcp runs: follow failed\n");
    assert.equal(error.code, code);
    return true;
  };
  await assert.rejects(run(["--follow", "unknown"]), failed(1));
  await assert.rejects(run(["--follow", "unknown", "sentinel"]), failed(2));
  await assert.rejects(run(["--follow", "../sentinel"]), failed(2));
  await assert.rejects(run(["--active", "--follow"]), failed(2));
  await assert.rejects(run(["--follow", "--short"]), failed(2));
  await assert.rejects(run(["--follow", "-sentinel"]), failed(2));
  await rm(index, { recursive: true });
  await writeFile(index, "sentinel");
  await assert.rejects(run(["--follow"]), failed(1));
});

test("the follow CLI skips config and the run manager and leaves all state bytes intact", { timeout, skip: process.platform !== "linux" }, async (t) => {
  const { stateDir, env, plant, run } = await store(t);
  const configDir = join(env.XDG_CONFIG_HOME, "agent-mcp");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.json"), "{ invalid JSON");
  const hook = await importGuard(env.XDG_CONFIG_HOME);
  await plant("orphan", { state: "running", owner: { pid: process.pid, start_time: "0" } });
  const snapshot = async () => {
    const entries = await readdir(stateDir, { recursive: true, withFileTypes: true });
    return Promise.all(entries.sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return { path, data: entry.isDirectory() ? undefined : await readFile(path) };
      }));
  };
  const before = await snapshot();
  const { stdout, stderr } = await run(["--follow"], ["--import", hook]);
  assert.match(stdout, /^\d\d:\d\d:\d\d orphan gone\n$/);
  assert.equal(stderr, "");
  assert.deepEqual(await snapshot(), before);
});

test("Ctrl-C exits the follow CLI with status zero after its first line", { timeout }, async (t) => {
  const { env, plant } = await store(t);
  await plant("live", { state: "running", started_at });
  const child = spawn(process.execPath, [cli, "runs", "--follow"], { env, timeout });
  t.after(() => child.kill());
  const closed = once(child, "close", { signal: AbortSignal.timeout(timeout) });
  const [first] = await once(child.stdout, "data", { signal: AbortSignal.timeout(timeout) });
  assert.match(String(first), /^\d\d:\d\d:\d\d live running\n$/);
  assert.equal(child.kill("SIGINT"), true);
  assert.deepEqual(await closed, [0, null]);
});

test("follow drops a run whose server died in any active state, and one with an unknown state", { timeout }, async (t) => {
  const { plant, follow } = await store(t);
  const dead = { pid: 2 ** 22 - 3, start_time: "1" };
  await plant("reviewing", { state: "reviewing", owner: dead, review: { run_id: "x", state: "queued" } });
  await plant("queued", { state: "queued", owner: dead });
  await plant("odd", { state: "something-new" });
  const view = follow();
  assert.equal(await view.done, 0, "exits instead of following them forever");
  assert.deepEqual([...view.lines].sort(), [tick + "odd gone", tick + "queued gone", tick + "reviewin gone"]);
});

test("follow prints a review's backend only from the closed set", { timeout }, async (t) => {
  const { plant, follow } = await store(t);
  await plant("done", {
    state: "succeeded", started_at, finished_at, review: { run_id: "x", backend: "ignoreall", state: "succeeded" },
  });
  const view = follow("done");
  assert.equal(await view.done, 0);
  assert.equal(view.lines.length, 1);
  assert.match(view.lines[0]!, /review \? succeeded/);
  assert.doesNotMatch(view.lines.join("\n"), /ignoreall/);
});


test("follow shows what a queued run waits on (#66)", { timeout: 2 * timeout }, async (t) => {
  const { plant, meta, follow } = await store(t);
  const line = (id: string, suffix = "") => `${tick}${id} queued claude implement (model claude-sonnet)${suffix}`;
  await plant("waiting", { state: "queued", waiting_on: "global" });
  await plant("unknown", { state: "queued", waiting_on: "SENTINEL" });
  const view = follow();
  await view.until(line("waiting", ", waiting on global"));
  await view.until(line("unknown"));
  await meta("waiting", { state: "queued", waiting_on: "backend" });
  await view.until(line("waiting", ", waiting on backend"));
  await meta("waiting", { state: "cancelled", finished_at: created_at + 1000 });
  await meta("unknown", { state: "cancelled", finished_at: created_at + 1000 });
  assert.equal(await view.done, 0);
  assert.ok(!view.lines.some((text) => text.includes("SENTINEL")), view.lines.join("\n"));
});

test("follow prints one message line per 10 s of event time, across ticks, and restarts after another event", { timeout: 2 * timeout }, async (t) => {
  const { plant, events, meta, follow } = await store(t);
  const id = "stream";
  await plant(id, { state: "running", started_at });
  const view = follow(id);
  await view.until(tick + "stream running");
  const deltas = (from: number, count: number, step: number) =>
    Array.from({ length: count }, (_, i) => event("message_delta", {}, eventTime + from + i * step)).join("");
  // The state line proves a tick has read what was appended before it.
  const read = async (text: string, state: string) => {
    await appendFile(events(id), text);
    await meta(id, { state, started_at });
    await view.until(tick + "stream " + state);
  };
  await read(deltas(0, 10, 100), "reviewing");
  await read(deltas(1000, 10, 100), "cancelling");
  assert.deepEqual(view.lines.filter((line) => line.endsWith(" message")), ["14:00:30 stream message"]);
  await appendFile(events(id), deltas(2000, 24, 1000) + event("tool_call", { name: "Edit" }, eventTime + 26_000)
    + deltas(27_000, 2, 100));
  await meta(id, { state: "succeeded", started_at, finished_at });
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines.filter((line) => !line.startsWith(tick)), [
    "14:00:30 stream message", "14:00:40 stream message", "14:00:50 stream message",
    "14:00:56 stream tool_call Edit", "14:00:57 stream message",
  ]);
});

test("--replay prints a finished run's events then its summary, with or without a log", { timeout }, async (t) => {
  const { plant, events, follow, run } = await store(t);
  const summary = tick + "logged succeeded in 1m58s";
  await plant("logged", { state: "succeeded", started_at, finished_at }, { indexed: false });
  await appendFile(events("logged"), event("tool_call", { name: "Edit" }));
  const logged = follow("logged", "--replay");
  assert.equal(await logged.done, 0);
  assert.deepEqual(logged.lines, ["14:00:30 logged tool_call Edit", summary]);
  await plant("bare", { state: "succeeded", started_at, finished_at }, { indexed: false, log: false });
  const bare = follow("bare", "--replay");
  assert.equal(await bare.done, 0);
  assert.deepEqual(bare.lines, [tick + "bare succeeded in 1m58s"]);
  await assert.rejects(run(["--follow", "--replay"]), (error: { code: number }) => error.code === 2);
});

function waiting(stateDir: string, args: string[]) {
  const lines: string[] = [];
  const done = waitCommand(args, { stateDir, tickMs: 20, out: (line) => lines.push(line.trimEnd().replace(/^\d\d:\d\d:\d\d /, "")) });
  return { lines, done };
}
const dead = { pid: process.pid, start_time: "0" };

test("wait returns once every run has ended: 0 for success, 1 for another end", { timeout }, async (t) => {
  const { stateDir, plant, meta } = await store(t);
  await plant("first", { state: "succeeded", started_at, finished_at }, { indexed: false });
  await plant("later", { state: "running", started_at });
  const view = waiting(stateDir, ["first", "later"]);
  assert.equal(await Promise.race([view.done, sleep(100, "waiting")]), "waiting");
  await meta("later", { state: "succeeded", started_at, finished_at });
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, ["first succeeded in 1m58s", "later succeeded in 1m58s"]);
  for (const state of ["failed", "cancelled", "timed_out"]) {
    await plant("other", { state, started_at, finished_at });
    assert.equal(await waiting(stateDir, ["first", "other"]).done, 1, state);
  }
});

test("wait --any returns after the first run that ends", { timeout }, async (t) => {
  const { stateDir, plant, meta } = await store(t);
  await plant("slow", { state: "running", started_at });
  await plant("quick", { state: "queued" });
  const view = waiting(stateDir, ["slow", "quick", "--any"]);
  assert.equal(await Promise.race([view.done, sleep(100, "waiting")]), "waiting");
  await meta("quick", { state: "failed", started_at, finished_at });
  assert.equal(await view.done, 1);
  assert.deepEqual(view.lines, ["quick failed in 1m58s"]);
});

test("wait gives 3 for an unknown id, an unknown state and a dead owner, over any 1", { timeout }, async (t) => {
  const { stateDir, plant } = await store(t);
  await plant("failed", { state: "failed", started_at, finished_at });
  await plant("orphan", { state: "running", owner: dead });
  await plant("newer", { state: "paused" });
  for (const id of ["nowhere", "orphan", "newer"]) {
    const view = waiting(stateDir, [id, "failed"]);
    assert.equal(await view.done, 3, id);
    assert.deepEqual(view.lines, [`${id} gone`, "failed failed in 1m58s"]);
  }
});

test("wait reads a record again before it calls the run gone", { timeout }, async (t) => {
  const { stateDir, dir, plant } = await store(t);
  await plant("late", { state: "running", owner: dead });
  const path = join(dir("late"), "meta.json");
  const final = await readFile(path, "utf8").then((text) => JSON.stringify({ ...JSON.parse(text), state: "succeeded", started_at, finished_at }));
  // A pipe holds the first read open while the final record takes its place.
  await rm(path);
  await exec("mkfifo", [path]);
  const view = waiting(stateDir, ["late"]);
  const pipe = await open(path, "w");
  await writeFile(path + ".final", final);
  await rename(path + ".final", path);
  await pipe.writeFile(JSON.stringify({ run_id: "late", state: "running", owner: dead, created_at }));
  await pipe.close();
  assert.equal(await view.done, 0);
  assert.deepEqual(view.lines, ["late succeeded in 1m58s"]);
});

test("the wait CLI takes ids and --any, refuses anything else, and loads no config", { timeout: 2 * timeout }, async (t) => {
  const { env, plant, run } = await store(t);
  const hook = await importGuard(env.XDG_CONFIG_HOME);
  await plant("done", { state: "succeeded", started_at, finished_at });
  const { stdout, stderr } = await run(["wait", "done", "--any"], ["--import", hook]);
  assert.match(stdout, /^\d\d:\d\d:\d\d done succeeded in 1m58s\n$/);
  assert.equal(stderr, "");
  await assert.rejects(run(["wait", "nowhere"]), { code: 3 });
  for (const args of [[], ["--any"], ["../escape"], ["done", "--all"], ["-x"]]) {
    await assert.rejects(run(["wait", ...args]), { code: 2, stdout: "", stderr: "agent-mcp runs wait: usage: runs wait <id>... [--any]\n" }, args.join(" "));
  }
});
