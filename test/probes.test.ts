import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { configSchema, stateDir as stateDirOf } from "../src/config.ts";
import { herdrWrap, probeHerdr } from "../src/herdr.ts";
import { checkGuards } from "../src/policy.ts";
import { processIdentity } from "../src/owner.ts";
import { gateState, guardFor, guardHash, probeFor, ProbesError, readProbes, readProbesOrEmpty, recordHerdr, recordProbe, tryProbeLock, type BackendProbe } from "../src/probes.ts";

async function stateDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-probes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const read = (dir: string) => readProbes(dir).agy as BackendProbe;

test("probes are kept per version, and the top level stays for older readers (#59)", async (t) => {
  const dir = await stateDir(t);
  // A file written before per-version records.
  await writeFile(join(dir, "probes.json"), JSON.stringify({ agy: { version: "1.0.0", ok: true, at: 1 } }));
  await recordProbe(dir, "agy", "1.1.0", { ok: false });
  assert.equal(gateState("1.0.0", "0.0.0", read(dir)), "verified");
  assert.equal(gateState("1.1.0", "0.0.0", read(dir)), "failed");

  const guard = { version: "1.0.0", passed: true, command_hash: guardHash(["/bin/true"]) };
  await recordProbe(dir, "agy", "1.0.0", { guard });
  const record = read(dir);
  assert.equal(gateState("1.0.0", "0.0.0", record), "verified", "a guard-only update keeps ok");
  assert.deepEqual(probeFor(record, "1.0.0")?.guard, guard);
  assert.equal(probeFor(record, "1.1.0")?.guard, undefined);
  // Older readers see the newest version.
  assert.deepEqual([record.version, record.ok, record.guard], ["1.1.0", false, undefined]);

  await recordProbe(dir, "agy", "1.0.0", { ok: true });
  assert.deepEqual(probeFor(read(dir), "1.0.0")?.guard, guard, "an ok update keeps the guard");

  const config = configSchema.parse({ policy: { guard_probe: { agy: ["/bin/true"] } } });
  await checkGuards("agy", "implement", config, { version: "1.0.0", guard: probeFor(read(dir), "1.0.0")?.guard });
  await assert.rejects(checkGuards("agy", "implement", config, { version: "1.1.0", guard: probeFor(read(dir), "1.1.0")?.guard }),
    { reason: "guard_unprobed" });
});

test("a ninth version evicts the oldest (#59)", async (t) => {
  const dir = await stateDir(t);
  let now = 1_000;
  t.mock.method(Date, "now", () => now++);
  for (let i = 1; i <= 9; i++) await recordProbe(dir, "agy", `1.0.${i}`, { ok: true });
  const record = read(dir);
  assert.deepEqual(Object.keys(record.versions ?? {}).sort(), Array.from({ length: 8 }, (_, i) => `1.0.${i + 2}`));
  assert.equal(gateState("1.0.1", "0.0.0", record), "unverified");
  assert.equal(gateState("1.0.9", "0.0.0", record), "verified");
  assert.equal(record.version, "1.0.9");
  assert.ok(!(await readFile(join(dir, "probes.json"), "utf8")).includes("undefined"));
});

test("a top-level-only file gates as before", async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, "probes.json"), JSON.stringify({
    agy: { version: "2.0.0", ok: true, at: 0, guard: { version: "1.0.0", passed: true } },
  }));
  const record = read(dir);
  assert.equal(gateState("2.0.0", "0.0.0", record), "verified");
  assert.equal(gateState("1.0.0", "0.0.0", record), "unverified");
  assert.equal(gateState(undefined, "0.0.0", record), "unverified");
  assert.equal(gateState("0.0.0", "0.0.0", undefined), "verified");
  // A guard recorded for another version still does not count.
  const config = configSchema.parse({ policy: { guard_probe: { agy: ["/bin/true"] } } });
  await assert.rejects(checkGuards("agy", "implement", config, { version: "2.0.0", guard: probeFor(record, "2.0.0")?.guard }),
    { reason: "guard_unprobed" });
});

test("a corrupt probes file is replaced by the next record, and malformed entries read as absent (#62)", async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, "probes.json"), "{ not json");
  assert.throws(() => readProbes(dir), /invalid or unreadable/);
  assert.deepEqual(readProbesOrEmpty(dir), {});
  await recordProbe(dir, "agy", "2.0.0", { ok: true });
  assert.equal(gateState("2.0.0", "0.0.0", read(dir)), "verified");

  // Valid JSON with damaged entries: a null version entry, a herdr record without labels, a non-object backend.
  await writeFile(join(dir, "probes.json"), JSON.stringify({
    agy: { version: "2.0.0", ok: true, at: 1, versions: { "2.0.0": null, "1.0.0": { ok: true, at: 1 } } },
    herdr: { wrapper: "w", at: 1 }, codex: "broken",
  }));
  const probes = readProbes(dir);
  assert.equal(probes.herdr, undefined);
  assert.equal(probes.codex, undefined);
  assert.equal(gateState("1.0.0", "0.0.0", probes.agy as BackendProbe), "verified");
  // The damaged entry is lost, and the top level's ok: true must not stand in for it.
  assert.equal(gateState("2.0.0", "0.0.0", probes.agy as BackendProbe), "unverified");

  // A "__proto__" key never becomes an inherited record for another backend.
  await writeFile(join(dir, "probes.json"), '{"__proto__":{"version":"3.0.0","ok":true,"at":1,"guard":{"version":"3.0.0","passed":true}}}');
  const poisoned = readProbes(dir);
  assert.equal(poisoned.codex, undefined);
  assert.equal(gateState("3.0.0", "0.0.0", poisoned.codex as BackendProbe | undefined), "unverified");
  assert.equal(Object.getPrototypeOf(poisoned), null);
});

test("a probes file that can't be read is never overwritten blind (#62)", { skip: process.getuid?.() === 0 }, async (t) => {
  const dir = await stateDir(t);
  const file = join(dir, "probes.json");
  await writeFile(file, JSON.stringify({ agy: { version: "1.0.0", ok: true, at: 1 } }));
  await chmod(file, 0o000);
  t.after(() => chmod(file, 0o600).catch(() => {}));
  assert.deepEqual(readProbesOrEmpty(dir), {}, "the run path tolerates it");
  await assert.rejects(recordProbe(dir, "agy", "2.0.0", { ok: true }), (error) => error instanceof ProbesError && !error.corrupt);
  await chmod(file, 0o600);
  assert.equal(JSON.parse(await readFile(file, "utf8")).agy.version, "1.0.0", "the valid record survived");
});

test("herdr falls back to a direct spawn when the probes file is corrupt (#62)", async (t) => {
  const home = await stateDir(t);
  const env = { HERDR_ENV: "1", XDG_STATE_HOME: home };
  const dir = stateDirOf(env);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "probes.json"), "{ not json");
  const warnings = t.mock.method(process.stderr, "write", () => true);
  const config = configSchema.parse({ herdr: { enabled: true, wrapper: "herdr-run" } });
  assert.equal(herdrWrap(config, "probe-62", env), undefined);
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("probe has not passed")));
});

test("a bare wrapper name is never looked up in a relative PATH entry", async (t) => {
  const home = await realpath(await stateDir(t));
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(home);
  const ran = join(home, "relative-ran");
  for (const [dir, body] of [["relative", `: > '${ran}'\nshift\nexec "$@"`], ["absolute", 'shift\nexec "$@"']] as const) {
    await mkdir(join(home, dir));
    await writeFile(join(home, dir, "herdr-run"), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }
  const system = process.env.PATH ?? "";
  const env = { HERDR_ENV: "1", XDG_STATE_HOME: home, PATH: `./relative:${join(home, "absolute")}:${system}` };
  await recordHerdr(stateDirOf(env), "herdr-run", "probe-path", true);
  const config = configSchema.parse({ herdr: { enabled: true, wrapper: "herdr-run" } });
  assert.equal(herdrWrap(config, "probe-path", env)?.command, join(home, "absolute", "herdr-run"));
  assert.equal(await probeHerdr("herdr-run", "probe-path", env), true);

  const only = { ...env, PATH: "./relative" };
  const warnings = t.mock.method(process.stderr, "write", () => true);
  assert.equal(herdrWrap(config, "probe-path", only), undefined);
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("the wrapper was not found")));
  warnings.mock.restore();
  assert.equal(await probeHerdr("herdr-run", "probe-path", only), false);
  assert.equal(existsSync(ran), false, "the relative wrapper ran");
});

test("a new wrapper probe discards all labels recorded before depth was checked", async (t) => {
  const dir = await stateDir(t);
  await writeFile(join(dir, "probes.json"), JSON.stringify({ herdr: { wrapper: "w", at: 1, labels: { a: true, b: true } } }));
  assert.equal(readProbes(dir).herdr, undefined);
  await recordHerdr(dir, "w", "a", true);
  assert.deepEqual(readProbes(dir).herdr?.labels, { a: true });
});

test("tryProbeLock admits one holder at a time and takes over a stale lock (#124)", async (t) => {
  const dir = await stateDir(t);
  const first = await tryProbeLock(dir, "agy");
  assert.ok(first);
  assert.equal(await tryProbeLock(dir, "agy"), undefined);
  // Another backend has its own lock.
  const other = await tryProbeLock(dir, "codex");
  assert.ok(other);
  await other();
  await first();
  const again = await tryProbeLock(dir, "agy");
  assert.ok(again);
  // A lock left by a killed process expires.
  const old = new Date(Date.now() - 120_000);
  await utimes(join(dir, "probe-agy.lock"), old, old);
  const taken = await tryProbeLock(dir, "agy");
  assert.ok(taken);
  await taken();
  await again();
});

test("stale probe recovery takes over only a reaper with a gone owner", { skip: process.platform !== "linux" }, async (t) => {
  const dir = await stateDir(t);
  const lock = join(dir, "probe-agy.lock");
  const reap = `${lock}.reap`;
  const old = new Date(Date.now() - 120_000);
  await mkdir(lock);
  await utimes(lock, old, old);
  await mkdir(reap);
  await utimes(reap, old, old);
  assert.equal(await tryProbeLock(dir, "agy"), undefined);
  assert.deepEqual(await readdir(reap), []);

  const live = `${process.pid}-${processIdentity(process.pid)!.start_time}-${randomUUID()}`;
  await writeFile(join(reap, live), "");
  assert.equal(await tryProbeLock(dir, "agy"), undefined);
  assert.deepEqual(await readdir(reap), [live]);

  await rm(join(reap, live));
  await writeFile(join(reap, `${process.pid}-0-${randomUUID()}`), "");
  const acquired = await tryProbeLock(dir, "agy");
  assert.ok(acquired);
  await acquired();
  assert.deepEqual(await readdir(dir), []);
});

test("guardFor returns a guard result only when it names this version (#124)", () => {
  const legacy: BackendProbe = { version: "1.0.0", ok: true, at: 1, guard: { version: "0.9.0", passed: true } };
  const command = ["guard"];
  const command_hash = guardHash(command);
  assert.equal(guardFor(legacy, "1.0.0", command), undefined);
  const guard = { version: "1.0.0", passed: false, command_hash };
  assert.deepEqual(guardFor({ ...legacy, guard }, "1.0.0", command), guard);
  const current: BackendProbe = { version: "1.0.0", at: 1, versions: { "1.0.0": { at: 1, guard: { passed: true, command_hash } }, "0.9.0": { at: 1 } } };
  assert.deepEqual(guardFor(current, "1.0.0", command), { version: "1.0.0", passed: true, command_hash });
  assert.equal(guardFor(current, "0.9.0", command), undefined);
  assert.equal(guardFor(current, undefined, command), undefined);
});
