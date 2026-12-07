import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pinnedBinary } from "../src/binary.ts";

// A temporary directory holding an executable named `name`.
function dirWith(t: TestContext, name: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "agent-mcp-binary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  return { dir, file };
}

test("a pinned binary is re-resolved after its file is deleted", (t) => {
  const first = dirWith(t, "agent-test-binary");
  const second = dirWith(t, "agent-test-binary");
  const resolve = pinnedBinary("agent-test-binary", { PATH: `${first.dir}:${second.dir}` });
  assert.equal(resolve(), realpathSync(first.file));
  assert.equal(resolve(), realpathSync(first.file), "a pin that still exists is kept");

  unlinkSync(first.file);
  assert.equal(resolve(), realpathSync(second.file));
});

test("a pinned binary that is gone everywhere throws", (t) => {
  const first = dirWith(t, "agent-test-binary");
  const empty = mkdtempSync(join(tmpdir(), "agent-mcp-binary-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const resolve = pinnedBinary("agent-test-binary", { PATH: first.dir });
  assert.equal(resolve(), realpathSync(first.file));

  unlinkSync(first.file);
  const gone = pinnedBinary("agent-test-binary", { PATH: empty });
  assert.throws(() => gone(), /backend binary not found/);
  assert.throws(() => resolve(), /backend binary not found/);
});

test("a bare name follows a PATH change after the 5 s step (#59)", (t) => {
  const first = dirWith(t, "agent-test-binary");
  const second = dirWith(t, "agent-test-binary");
  const env = { PATH: first.dir };
  let now = 1_000_000;
  const resolve = pinnedBinary("agent-test-binary", env, () => now);
  assert.equal(resolve(), realpathSync(first.file));
  env.PATH = second.dir;
  now += 4_999;
  assert.equal(resolve(), realpathSync(first.file), "no lookup within 5 s");
  now += 1;
  assert.equal(resolve(), realpathSync(second.file));
  // An absolute path whose target is unchanged stays the same.
  const absolute = pinnedBinary(first.file, env, () => now);
  assert.equal(absolute(), realpathSync(first.file));
  now += 10_000;
  assert.equal(absolute(), realpathSync(first.file));
});

test("an absolute path that is a symlink follows a repointed link after the 5 s step (#63)", (t) => {
  const first = dirWith(t, "agent-test-binary");
  const second = dirWith(t, "agent-test-binary");
  const link = join(first.dir, "agent-test-link");
  symlinkSync(first.file, link);
  let now = 1_000_000;
  const resolve = pinnedBinary(link, {}, () => now);
  assert.equal(resolve(), realpathSync(first.file));
  unlinkSync(link);
  symlinkSync(second.file, link);
  now += 4_999;
  assert.equal(resolve(), realpathSync(first.file), "no lookup within 5 s");
  now += 1;
  assert.equal(resolve(), realpathSync(second.file));
});
