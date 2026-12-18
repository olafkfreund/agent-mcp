import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  CLEANUP_TOKEN_MS, cleanupTokenSchema, putBackDir, putBackFile, saveCleanupToken, useCleanupToken,
} from "../src/cleanup.ts";

const linux = process.platform === "linux";
const items = [{ run_id: "r1" }];

async function store(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a saved token is used once, with its kind and items", async (t) => {
  const state = await store(t);
  const id = await saveCleanupToken(state, "runs-prune", items);
  const used = await useCleanupToken(state, id, "runs-prune");
  assert.ok("token" in used);
  assert.equal(used.token.kind, "runs-prune");
  assert.deepEqual(used.token.items, items);
  assert.deepEqual(await useCleanupToken(state, id, "runs-prune"), { reason: "token unknown, used or expired" });
});

test("of two concurrent uses exactly one wins", async (t) => {
  const state = await store(t);
  for (let round = 0; round < 20; round++) {
    const id = await saveCleanupToken(state, "worktree-clean", items);
    const results = await Promise.all([useCleanupToken(state, id, "worktree-clean"), useCleanupToken(state, id, "worktree-clean")]);
    assert.equal(results.filter((result) => "token" in result).length, 1);
  }
});

test("a wrong-kind use is refused and still uses up the token", async (t) => {
  const state = await store(t);
  const id = await saveCleanupToken(state, "runs-prune", items);
  assert.deepEqual(await useCleanupToken(state, id, "worktree-clean"), { reason: "token is for runs-prune" });
  assert.deepEqual(await useCleanupToken(state, id, "runs-prune"), { reason: "token unknown, used or expired" });
});

test("a token expires after 10 minutes and allows 60 s of clock skew", async (t) => {
  const state = await store(t);
  const now = Date.parse("2026-12-17T12:00:00Z");
  const fresh = await saveCleanupToken(state, "runs-prune", items, now);
  assert.ok("token" in await useCleanupToken(state, fresh, "runs-prune", now + CLEANUP_TOKEN_MS));
  const old = await saveCleanupToken(state, "runs-prune", items, now);
  assert.deepEqual(await useCleanupToken(state, old, "runs-prune", now + CLEANUP_TOKEN_MS + 1), { reason: "token unknown, used or expired" });
  const future = await saveCleanupToken(state, "runs-prune", items, now + 60_000);
  assert.ok("token" in await useCleanupToken(state, future, "runs-prune", now));
  const tooFuture = await saveCleanupToken(state, "runs-prune", items, now + 60_001);
  assert.ok("reason" in await useCleanupToken(state, tooFuture, "runs-prune", now));
});

test("malformed ids, symlinked tokens and a symlinked folder are refused", { skip: !linux }, async (t) => {
  const state = await store(t);
  const unknown = { reason: "token unknown, used or expired" };
  assert.deepEqual(await useCleanupToken(state, "../x", "runs-prune"), unknown);
  assert.deepEqual(await useCleanupToken(state, randomUUID(), "runs-prune"), unknown);

  const id = await saveCleanupToken(state, "runs-prune", items);
  const dir = join(state, "cleanup-previews");
  const real = join(state, "real.json");
  await rename(join(dir, `${id}.json`), real);
  await symlink(real, join(dir, `${id}.json`));
  assert.deepEqual(await useCleanupToken(state, id, "runs-prune"), unknown);
  assert.ok(existsSync(real), "the symlink's target is never touched");

  const other = await store(t);
  const elsewhere = join(other, "previews");
  await mkdir(elsewhere);
  const linked = join(other, "state");
  await mkdir(linked);
  await symlink(elsewhere, join(linked, "cleanup-previews"));
  const outside = randomUUID();
  await writeFile(join(elsewhere, `${outside}.json`), JSON.stringify({ kind: "runs-prune", created_at: new Date().toISOString(), items }));
  assert.deepEqual(await useCleanupToken(linked, outside, "runs-prune"), unknown);
  assert.ok(existsSync(join(elsewhere, `${outside}.json`)));
  await assert.rejects(saveCleanupToken(linked, "runs-prune", items));
});

test("a FIFO at a token path is refused without blocking", { skip: !linux }, async (t) => {
  const state = await store(t);
  const id = await saveCleanupToken(state, "runs-prune", items);
  const file = join(state, "cleanup-previews", `${id}.json`);
  await rm(file);
  await promisify(execFile)("mkfifo", [file]);
  assert.deepEqual(await useCleanupToken(state, id, "runs-prune"), { reason: "token unknown, used or expired" });
});

test("the token file is 0600 in a 0700 folder, and holds only the schema's fields", { skip: !linux }, async (t) => {
  const state = await store(t);
  const id = await saveCleanupToken(state, "runs-prune", items);
  assert.equal((await stat(join(state, "cleanup-previews"))).mode & 0o777, 0o700);
  const file = join(state, "cleanup-previews", `${id}.json`);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.ok(cleanupTokenSchema.safeParse(JSON.parse(await readFile(file, "utf8"))).success);
  await assert.rejects(saveCleanupToken(state, "runs-prune", []), "a token lists at least one item");
});

test("putting a file back never replaces what is at its path", async (t) => {
  const state = await store(t);
  const path = join(state, "batch.json");
  const claim = join(state, ".pruning-batch-x.json");
  await writeFile(claim, "old");
  assert.deepEqual(await putBackFile(claim, path), { ok: true });
  assert.equal(await readFile(path, "utf8"), "old");
  assert.ok(!existsSync(claim));

  await rename(path, claim);
  await writeFile(path, "new");
  assert.deepEqual(await putBackFile(claim, path), { left: claim });
  assert.equal(await readFile(path, "utf8"), "new");
  assert.equal(await readFile(claim, "utf8"), "old");
});

test("putting a file back removes a second link to the same inode", async (t) => {
  const state = await store(t);
  const path = join(state, "batch.json");
  const claim = join(state, ".pruning-batch-x.json");
  await writeFile(path, "old");
  await link(path, claim);
  assert.deepEqual(await putBackFile(claim, path), { ok: true });
  assert.equal(await readFile(path, "utf8"), "old");
  assert.ok(!existsSync(claim));
});

test("putting a file back succeeds when the claim is missing", async (t) => {
  const state = await store(t);
  const path = join(state, "batch.json");
  const claim = join(state, ".pruning-batch-x.json");
  assert.deepEqual(await putBackFile(claim, path), { ok: true });
  await writeFile(path, "new");
  assert.deepEqual(await putBackFile(claim, path), { ok: true });
  assert.equal(await readFile(path, "utf8"), "new");
});

test("putting a folder back moves a file claim back as a file and never over a path", async (t) => {
  const state = await store(t);
  const path = join(state, "run");
  const claim = join(state, ".pruning-run-x");
  await writeFile(claim, "swapped");
  await writeFile(path, "new");
  assert.deepEqual(await putBackDir(claim, path), { left: claim });
  assert.equal(await readFile(path, "utf8"), "new");
  await rm(path);
  assert.deepEqual(await putBackDir(claim, path), { ok: true });
  assert.equal(await readFile(path, "utf8"), "swapped");
  assert.ok(!existsSync(claim));
});

test("putting a folder back never replaces an empty folder already at the path", async (t) => {
  const state = await store(t);
  const path = join(state, "run");
  const claim = join(state, ".pruning-run-x");
  await mkdir(path);
  await mkdir(claim);
  await writeFile(join(claim, "meta.json"), "old");
  assert.deepEqual(await putBackDir(claim, path), { left: claim });
  assert.deepEqual(await readdir(path), []);
  assert.equal(await readFile(join(claim, "meta.json"), "utf8"), "old");
});

test("putting a folder back never replaces a non-empty folder", async (t) => {
  const state = await store(t);
  const path = join(state, "run");
  const claim = join(state, ".pruning-run-x");
  await mkdir(claim);
  await writeFile(join(claim, "meta.json"), "old");
  assert.deepEqual(await putBackDir(claim, path), { ok: true });
  assert.equal(await readFile(join(path, "meta.json"), "utf8"), "old");

  await rename(path, claim);
  await mkdir(path);
  await writeFile(join(path, "meta.json"), "new");
  assert.deepEqual(await putBackDir(claim, path), { left: claim });
  assert.equal(await readFile(join(path, "meta.json"), "utf8"), "new");
  assert.equal(await readFile(join(claim, "meta.json"), "utf8"), "old");
});
