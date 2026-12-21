import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claudeTestedVersion } from "../src/backends/claude.ts";
import { codexTestedVersion } from "../src/backends/codex.ts";
import pins from "./offline/pins.json" with { type: "json" };

test("offline pins track the tested Codex release", () => {
  assert.equal(pins.codex.version, codexTestedVersion);
  assert.ok(pins.codex.url.includes(`codex-${pins.codex.version}-linux-x64.tgz`));
  assert.match(pins.codex.sha256, /^[0-9a-f]{64}$/);
  assert.match(pins.image, /@sha256:[0-9a-f]{64}$/);
});

test("offline pins track the tested Claude release", () => {
  assert.equal(pins.claude.version, claudeTestedVersion);
  assert.ok(pins.claude.url.endsWith(`/claude-code-linux-x64-${pins.claude.version}.tgz`));
  assert.match(pins.claude.sha256, /^[0-9a-f]{64}$/);
});

const fetchScript = fileURLToPath(new URL("../scripts/offline-fetch.sh", import.meta.url));

test("offline fetch refuses an unknown backend", () => {
  const result = spawnSync(fetchScript, [fileURLToPath(new URL("./offline/pins.json", import.meta.url)), tmpdir(), "agy"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown backend: agy/);
});

for (const backend of ["codex", "claude"] as const) test(`offline fetch extracts ${backend} only after the archive digest matches`, (t) => {
  // Without curl every fetch fails, which would let the wrong-digest case pass for the wrong reason (#192).
  if (spawnSync("curl", ["--version"], { stdio: "ignore" }).status !== 0) assert.fail("offline-fetch.sh needs curl");
  const dir = mkdtempSync(join(tmpdir(), "offline-pins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { binary } = pins[backend];
  mkdirSync(dirname(join(dir, binary)), { recursive: true });
  writeFileSync(join(dir, binary), "fixture");
  const archive = join(dir, "fixture.tgz");
  execFileSync("tar", ["-czf", archive, "-C", dir, binary]);
  const dest = join(dir, "dest");
  const localPins = join(dir, "pins.json");
  function fetchArchive(sha256: string) {
    writeFileSync(localPins, JSON.stringify({ ...pins, [backend]: { ...pins[backend], url: pathToFileURL(archive).href, sha256 } }));
    const result = spawnSync(fetchScript, [localPins, dest, backend], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }); // the stderr check reads sha256sum's English text
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }
  const wrong = fetchArchive("0".repeat(64));
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /did NOT match/);
  assert.equal(existsSync(dest), false);
  const result = fetchArchive(createHash("sha256").update(readFileSync(archive)).digest("hex"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dest, binary), "utf8"), "fixture");
});
