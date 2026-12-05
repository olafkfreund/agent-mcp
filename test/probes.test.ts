import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { configSchema } from "../src/config.ts";
import { checkGuards } from "../src/policy.ts";
import { gateState, probeFor, readProbes, recordProbe, type BackendProbe } from "../src/probes.ts";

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

  await recordProbe(dir, "agy", "1.0.0", { guard: { version: "1.0.0", passed: true } });
  const record = read(dir);
  assert.equal(gateState("1.0.0", "0.0.0", record), "verified", "a guard-only update keeps ok");
  assert.deepEqual(probeFor(record, "1.0.0")?.guard, { version: "1.0.0", passed: true });
  assert.equal(probeFor(record, "1.1.0")?.guard, undefined);
  // Older readers see the newest version.
  assert.deepEqual([record.version, record.ok, record.guard], ["1.1.0", false, undefined]);

  await recordProbe(dir, "agy", "1.0.0", { ok: true });
  assert.deepEqual(probeFor(read(dir), "1.0.0")?.guard, { version: "1.0.0", passed: true }, "an ok update keeps the guard");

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
