import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEBUG_ENTRY_LIMIT, DEBUG_LOG_LIMIT, debugLog, readDebugLog, type DebugEntry } from "../src/debuglog.ts";

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "debuglog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("logs an Error entry with exact shape and never includes a stack", async (t) => {
  const dir = await makeTempDir(t);
  const before = Date.now();
  await debugLog(dir, "admission", new TypeError("boom"), "run-1");
  await debugLog(dir, "meta_write", new Error("disk full"));
  const after = Date.now();

  const raw = await readFile(join(dir, "debug.log"), "utf8");
  const lines = raw.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(!raw.includes("debuglog.test.ts"));
  assert.ok(!raw.includes("    at "));

  const first = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.deepEqual(Object.keys(first).sort(), ["error", "run_id", "site", "t"]);
  assert.equal(typeof first.t, "number");
  assert.ok((first.t as number) >= before && (first.t as number) <= after);
  assert.equal(first.site, "admission");
  assert.equal(first.run_id, "run-1");
  assert.equal(first.error, "TypeError: boom");

  const second = JSON.parse(lines[1]) as Record<string, unknown>;
  assert.deepEqual(Object.keys(second).sort(), ["error", "site", "t"]);
  assert.equal(typeof second.t, "number");
  assert.ok((second.t as number) >= before && (second.t as number) <= after);
  assert.equal(second.site, "meta_write");
  assert.equal(second.error, "Error: disk full");
  assert.ok(!("run_id" in second));
});

test("logs non-Error thrown values by typeof only and never their text", async (t) => {
  const dir = await makeTempDir(t);
  const secret = "SECRET-PROMPT-CONTENT-991";
  await debugLog(dir, "adapter", secret, "run-str");
  await debugLog(dir, "adapter", { secret }, "run-obj");
  await debugLog(dir, "adapter", 42, "run-num");
  await debugLog(dir, "adapter", null, "run-null");

  const raw = await readFile(join(dir, "debug.log"), "utf8");
  assert.ok(!raw.includes(secret));

  const entries = await readDebugLog(dir);
  assert.deepEqual(
    entries.map((e) => [e.run_id, e.error]),
    [
      ["run-str", "non-Error string"],
      ["run-obj", "non-Error object"],
      ["run-num", "non-Error number"],
      ["run-null", "non-Error object"],
    ],
  );
});

test("cuts messages over DEBUG_ENTRY_LIMIT to the limit ending in ellipsis", async (t) => {
  const dir = await makeTempDir(t);
  await debugLog(dir, "adapter", new Error("a".repeat(10_000)), "run-long");
  const entries = await readDebugLog(dir);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].error.length, DEBUG_ENTRY_LIMIT);
  assert.ok(entries[0].error.startsWith("Error: aaa"));
  assert.ok(entries[0].error.endsWith("…"));
});

test("creates a missing state directory on first write", async (t) => {
  const base = await makeTempDir(t);
  const stateDir = join(base, "nested", "state");
  await debugLog(stateDir, "admission", new Error("first"));
  const entries = await readDebugLog(stateDir);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].error, "Error: first");
});

test("creates debug.log with mode 0600 and tightens existing 0644 to 0600", async (t) => {
  const dir1 = await makeTempDir(t);
  const log1 = join(dir1, "debug.log");
  await debugLog(dir1, "admission", new Error("fresh"));
  assert.equal((await stat(log1)).mode & 0o777, 0o600);

  const dir2 = await makeTempDir(t);
  const log2 = join(dir2, "debug.log");
  await writeFile(log2, "", { mode: 0o644 });
  await chmod(log2, 0o644);
  assert.equal((await stat(log2)).mode & 0o777, 0o644);
  await debugLog(dir2, "admission", new Error("tightened"));
  assert.equal((await stat(log2)).mode & 0o777, 0o600);
  const entries = await readDebugLog(dir2);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].error, "Error: tightened");
});

test("does not follow or rename a symlinked debug.log", async (t) => {
  const dir = await makeTempDir(t);
  const target = join(dir, "target.txt");
  const original = "x".repeat(DEBUG_LOG_LIMIT + 100);
  await writeFile(target, original);
  const logPath = join(dir, "debug.log");
  await symlink(target, logPath);

  await debugLog(dir, "admission", new Error("must not write"));

  assert.ok((await lstat(logPath)).isSymbolicLink());
  await assert.rejects(lstat(join(dir, "debug.log.1")), { code: "ENOENT" });
  assert.equal(await readFile(target, "utf8"), original);
  assert.deepEqual(await readDebugLog(dir), []);
});

test("does not block, throw, or write when debug.log is a FIFO", { timeout: 5000 }, async (t) => {
  const dir = await makeTempDir(t);
  const logPath = join(dir, "debug.log");
  execFileSync("mkfifo", [logPath]);

  // No reader open: O_WRONLY | O_NONBLOCK must not block or throw.
  await debugLog(dir, "admission", new Error("no reader"));
  assert.deepEqual(await readDebugLog(dir), []);

  // Reader open: open(O_WRONLY | O_NONBLOCK) succeeds, fstat must stop any write.
  const reader = await open(logPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    await debugLog(dir, "admission", new Error("with reader"));
    const buf = Buffer.alloc(64);
    let readBytes = 0;
    try {
      const res = await reader.read(buf, 0, buf.length, null);
      readBytes = res.bytesRead;
    } catch (err) {
      assert.equal((err as NodeJS.ErrnoException).code, "EAGAIN");
    }
    assert.equal(readBytes, 0);
  } finally {
    await reader.close();
  }
});

test("does not throw when debug.log is a directory", async (t) => {
  const dir = await makeTempDir(t);
  const logPath = join(dir, "debug.log");
  await mkdir(logPath);

  await debugLog(dir, "admission", new Error("dir collision"));
  assert.ok((await lstat(logPath)).isDirectory());
  assert.deepEqual(await readdir(logPath), []);
  assert.deepEqual(await readDebugLog(dir), []);
});

test("rotates twice, replacing populated debug.log.1 and staying under 2 MiB + 4 KiB", async (t) => {
  const dir = await makeTempDir(t);
  const logPath = join(dir, "debug.log");
  const rotatedPath = join(dir, "debug.log.1");
  const pad = "z".repeat(4000);

  let i = 0;
  let firstRotationAt = -1;
  let secondRotationAt = -1;
  let firstRotatedIno: bigint | number | undefined;

  // Write until two rotations occur, then keep writing a bit more.
  while (secondRotationAt === -1) {
    await debugLog(dir, "adapter", new Error(`seq-${i}-${pad}`), `r-${i}`);
    try {
      const st = await stat(rotatedPath);
      const cur = await stat(logPath);
      assert.ok(
        cur.size + st.size < 2 * DEBUG_LOG_LIMIT + DEBUG_ENTRY_LIMIT,
        `expected total size < ${2 * DEBUG_LOG_LIMIT + DEBUG_ENTRY_LIMIT}, got ${cur.size + st.size}`,
      );
      if (firstRotationAt === -1) {
        firstRotationAt = i;
        firstRotatedIno = st.ino;
        const firstRotatedContent = await readFile(rotatedPath, "utf8");
        assert.ok(firstRotatedContent.includes("seq-0-"));
      } else if (st.ino !== firstRotatedIno) {
        secondRotationAt = i;
      }
    } catch (err) {
      assert.equal((err as NodeJS.ErrnoException).code, "ENOENT");
    }
    i += 1;
    assert.ok(i < 1000, "expected two rotations within 1000 entries");
  }

  // Write a few more entries after the second rotation.
  for (let extra = 0; extra < 5; extra += 1) {
    await debugLog(dir, "adapter", new Error(`seq-${i}-${pad}`), `r-${i}`);
    i += 1;
  }

  const currentStat = await stat(logPath);
  const rotatedStat = await stat(rotatedPath);
  assert.ok(rotatedStat.size > 0);
  assert.ok(currentStat.size > 0);
  assert.ok(
    currentStat.size + rotatedStat.size < 2 * DEBUG_LOG_LIMIT + DEBUG_ENTRY_LIMIT,
    `expected total size < ${2 * DEBUG_LOG_LIMIT + DEBUG_ENTRY_LIMIT}, got ${currentStat.size + rotatedStat.size}`,
  );

  const rotatedContent = await readFile(rotatedPath, "utf8");
  assert.ok(!rotatedContent.includes("seq-0-"), "second rotation must replace first debug.log.1");
  assert.ok(rotatedContent.includes(`seq-${firstRotationAt}-`));

  const entries = await readDebugLog(dir);
  assert.equal(entries[0].run_id, `r-${firstRotationAt}`);
  assert.equal(entries.at(-1)?.run_id, `r-${i - 1}`);
  assert.equal(entries.length, i - firstRotationAt);
});

test("readDebugLog orders rotated before current, filters invalid lines, and returns [] when absent", async (t) => {
  const dir = await makeTempDir(t);
  const missing = join(dir, "does-not-exist");
  assert.deepEqual(await readDebugLog(missing), []);
  await assert.rejects(lstat(missing), { code: "ENOENT" });
  assert.deepEqual(await readDebugLog(dir), []);

  const e1: DebugEntry = { t: 100, site: "admission", run_id: "r1", error: "Error: old1" };
  const e2: DebugEntry = { t: 200, site: "meta_write", error: "Error: old2" };
  const e3: DebugEntry = { t: 300, site: "adapter", run_id: "r2", error: "Error: cur1" };

  await writeFile(
    join(dir, "debug.log.1"),
    [
      JSON.stringify(e1),
      "{not valid json",
      "",
      "null",
      "[]",
      JSON.stringify({ t: "100", site: "a", error: "b" }),
      JSON.stringify({ t: 100, site: 123, error: "b" }),
      JSON.stringify({ t: 100, site: "a", error: 456 }),
      JSON.stringify({ t: 100, site: "a", run_id: 99, error: "b" }),
      JSON.stringify({ t: 100, site: "a", run_id: null, error: "b" }),
      JSON.stringify(e2),
    ].join("\n") + "\n",
  );
  await writeFile(
    join(dir, "debug.log"),
    [
      JSON.stringify({ site: "missing-t", error: "x" }),
      JSON.stringify(e3),
    ].join("\n") + "\n",
  );

  assert.deepEqual(await readDebugLog(dir), [e1, e2, e3]);
});

test("a rotated 0644 log is made owner-only before it is archived (#67 review)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "debuglog-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "debug.log"), "x".repeat(DEBUG_LOG_LIMIT), { mode: 0o644 });
  await chmod(join(dir, "debug.log"), 0o644);
  await debugLog(dir, "adapter", new Error("rotate"));
  assert.equal((await stat(join(dir, "debug.log.1"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "debug.log"))).mode & 0o777, 0o600);
});

test("a prompt of 32 characters or more is redacted from the message; a shorter one is kept (#67 review)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "debuglog-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const long = "p".repeat(32);
  await debugLog(dir, "adapter", new Error(`a ${long} b ${long}`), "r1", long);
  await debugLog(dir, "adapter", new Error("short ok"), "r2", "ok");
  assert.deepEqual((await readDebugLog(dir)).map(({ error }) => error), ["Error: a [redacted] b [redacted]", "Error: short ok"]);
});

test("readDebugLog skips an entry whose time is not a valid date (#67 review)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "debuglog-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "debug.log"), [
    JSON.stringify({ t: 1e20, site: "adapter", error: "bad time" }),
    JSON.stringify({ t: 1, site: "adapter", error: "good" }),
  ].join("\n") + "\n", { mode: 0o600 });
  assert.deepEqual((await readDebugLog(dir)).map(({ error }) => error), ["good"]);
});
