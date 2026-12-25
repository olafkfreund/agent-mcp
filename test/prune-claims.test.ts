import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { processIdentity, selfOwner } from "../src/policy.ts";
import { PRUNE_CLAIM_STORES, publishOwner, readOwner, sweepClaims } from "../src/prune-claims.ts";

async function makeStateDir() {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-prune-claims-"));
  for (const store of PRUNE_CLAIM_STORES) {
    await mkdir(join(dir, store), { recursive: true });
  }
  return dir;
}

async function seedOwner(
  stateDir: string,
  uuid: string,
  owner: { pid: number; start_time: string | null; created_at?: string },
  opts: { committed?: boolean; abandoned?: boolean } = {},
) {
  const dir = join(stateDir, "prune-owners", uuid);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "owner.json"),
    JSON.stringify({ created_at: new Date().toISOString(), ...owner }),
    { mode: 0o600 },
  );
  if (opts.committed) await writeFile(join(dir, "committed"), "", { mode: 0o600 });
  if (opts.abandoned) await writeFile(join(dir, "abandoned"), "", { mode: 0o600 });
  return dir;
}

function goneOwner() {
  const id = processIdentity(process.pid);
  const start = id?.start_time ? String(BigInt(id.start_time) + 1n) : "999999999";
  return { pid: process.pid, start_time: start };
}

function aliveOwner() {
  const id = processIdentity(process.pid);
  return { pid: process.pid, start_time: id?.start_time ?? "1" };
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

test("publishOwner and readOwner lifecycle", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const pub = await publishOwner(stateDir);
  const initial = await readOwner(stateDir, pub.uuid);
  assert.notEqual(initial, "absent");
  assert.notEqual(initial, "unreadable");
  if (typeof initial === "object") {
    assert.equal(initial.owner.pid, process.pid);
    assert.deepEqual(initial.owner, { ...selfOwner(), created_at: initial.owner.created_at });
    assert.equal(initial.committed, false);
    assert.equal(initial.abandoned, false);
  }

  await pub.commit();
  await pub.abandon();
  const updated = await readOwner(stateDir, pub.uuid);
  if (typeof updated === "object") {
    assert.equal(updated.committed, true);
    assert.equal(updated.abandoned, true);
  }

  await pub.release();
  assert.equal(await readOwner(stateDir, pub.uuid), "absent");
});

test("sweepClaims handles every table row", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  // 1. Absent owner record -> report and keep
  const absentUuid = randomUUID();
  const absentClaim = join(stateDir, "runs", `.pruning-old-${absentUuid}`);
  await mkdir(absentClaim);

  // 2. Malformed owner.json -> report and keep
  const malformedUuid = randomUUID();
  await mkdir(join(stateDir, "prune-owners", malformedUuid), { recursive: true });
  await writeFile(join(stateDir, "prune-owners", malformedUuid, "owner.json"), "{not-json");
  const malformedClaim = join(stateDir, "runs", `.pruning-bad-${malformedUuid}`);
  await mkdir(malformedClaim);

  // 3. Alive, not abandoned -> skip, silent
  const aliveUuid = randomUUID();
  await seedOwner(stateDir, aliveUuid, aliveOwner());
  const aliveClaim = join(stateDir, "runs", `.pruning-live-${aliveUuid}`);
  await mkdir(aliveClaim);

  // 4. Unknown, not abandoned -> report and keep
  const unknownUuid = randomUUID();
  await seedOwner(stateDir, unknownUuid, { pid: process.pid, start_time: null });
  const unknownClaim = join(stateDir, "runs", `.pruning-unk-${unknownUuid}`);
  await mkdir(unknownClaim);

  // 5. Gone + committed -> delete claim
  const goneCommittedUuid = randomUUID();
  await seedOwner(stateDir, goneCommittedUuid, goneOwner(), { committed: true });
  const goneCommittedClaim = join(stateDir, "runs", `.pruning-del-${goneCommittedUuid}`);
  await mkdir(goneCommittedClaim);

  // 6. Gone + uncommitted in runs/ -> put back; and taken path -> report and keep
  const putBackUuid = randomUUID();
  await seedOwner(stateDir, putBackUuid, goneOwner());
  const putBackClaim = join(stateDir, "runs", `.pruning-free-${putBackUuid}`);
  await mkdir(putBackClaim);
  const takenClaim = join(stateDir, "runs", `.pruning-taken-${putBackUuid}`);
  await mkdir(takenClaim);
  await mkdir(join(stateDir, "runs", "taken"));

  // 7. Single-use store (config-previews/ and cleanup-previews/):
  //    same inode at path -> unlink claim; otherwise -> report and keep
  const singleUseUuid = randomUUID();
  await seedOwner(stateDir, singleUseUuid, goneOwner());
  const sameInodeOrig = join(stateDir, "config-previews", "tok1.json");
  const sameInodeClaim = join(stateDir, "config-previews", `.pruning-tok1-${singleUseUuid}.json`);
  await writeFile(sameInodeOrig, "{}");
  await link(sameInodeOrig, sameInodeClaim);

  const diffOrig = join(stateDir, "cleanup-previews", "tok2.json");
  const diffClaim = join(stateDir, "cleanup-previews", `.pruning-tok2-${singleUseUuid}.json`);
  await writeFile(diffOrig, "{}");
  await writeFile(diffClaim, "{}");

  const res = await sweepClaims(stateDir);

  assert.equal(await exists(absentClaim), true);
  assert.equal(await exists(malformedClaim), true);
  assert.equal(await exists(aliveClaim), true);
  assert.equal(await exists(unknownClaim), true);
  assert.equal(await exists(goneCommittedClaim), false);
  assert.equal(await exists(putBackClaim), false);
  assert.equal(await exists(join(stateDir, "runs", "free")), true);
  assert.equal(await exists(takenClaim), true);
  assert.equal(await exists(sameInodeClaim), false);
  assert.equal(await exists(sameInodeOrig), true);
  assert.equal(await exists(diffClaim), true);
  assert.equal(await exists(diffOrig), true);

  const leftPaths = res.left.map((l) => l.path).sort((a, b) => a.localeCompare(b));
  assert.deepEqual(
    leftPaths,
    [absentClaim, malformedClaim, unknownClaim, takenClaim, diffClaim].sort((a, b) => a.localeCompare(b)),
  );
  assert.equal(res.resolved, 3);
});

test("unreadable owner.json (mode 0000 and symlink)", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const symUuid = randomUUID();
  const symDir = join(stateDir, "prune-owners", symUuid);
  await mkdir(symDir, { recursive: true });
  const target = join(stateDir, "outside-owner.json");
  await writeFile(target, JSON.stringify(goneOwner()));
  await symlink(target, join(symDir, "owner.json"));
  assert.equal(await readOwner(stateDir, symUuid), "unreadable");

  if (process.getuid?.() !== 0) {
    const modeUuid = randomUUID();
    const modeDir = join(stateDir, "prune-owners", modeUuid);
    await mkdir(modeDir, { recursive: true });
    const ownerPath = join(modeDir, "owner.json");
    await writeFile(ownerPath, JSON.stringify(goneOwner()));
    await chmod(ownerPath, 0o000);
    t.after(() => chmod(ownerPath, 0o600).catch(() => {}));
    assert.equal(await readOwner(stateDir, modeUuid), "unreadable");
  }
});

test("absent record where claim vanishes during afterObserve is silent", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  const claim = join(stateDir, "runs", `.pruning-vanish-${uuid}`);
  await mkdir(claim);

  const res = await sweepClaims(stateDir, {
    hooks: {
      afterObserve: async () => {
        await rm(claim, { recursive: true, force: true });
      },
    },
  });

  assert.equal(res.resolved, 0);
  assert.deepEqual(res.left, []);
});

test("two sweeps interleaved through afterObserve resolve each claim once without errors", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner(), { committed: true });
  const claim = join(stateDir, "runs", `.pruning-race-${uuid}`);
  await mkdir(claim);

  let secondResult: Awaited<ReturnType<typeof sweepClaims>> | undefined;
  const firstResult = await sweepClaims(stateDir, {
    hooks: {
      afterObserve: async () => {
        secondResult = await sweepClaims(stateDir);
      },
    },
  });

  assert.ok(secondResult);
  assert.equal(firstResult.resolved + secondResult.resolved, 1);
  assert.deepEqual(firstResult.left, []);
  assert.deepEqual(secondResult.left, []);
  assert.equal(await exists(claim), false);
});

test("a claim another sweep finishes between the owner read and the action is silent", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner(), { committed: true });
  const claim = join(stateDir, "runs", `.pruning-race2-${uuid}`);
  await mkdir(claim);

  let secondResult: Awaited<ReturnType<typeof sweepClaims>> | undefined;
  const firstResult = await sweepClaims(stateDir, {
    hooks: {
      afterOwnerRead: async () => {
        secondResult ??= await sweepClaims(stateDir);
      },
    },
  });

  assert.ok(secondResult);
  assert.equal(firstResult.resolved + secondResult.resolved, 1);
  assert.deepEqual(firstResult.left, []);
  assert.deepEqual(secondResult.left, []);
  assert.equal(await exists(claim), false);
  assert.equal(await readOwner(stateDir, uuid), "absent");
});

test("a commit made after the sweep's first owner read is honoured: the claim is deleted, not put back", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner());
  const claim = join(stateDir, "runs", `.pruning-late-commit-${uuid}`);
  await mkdir(claim);
  const res = await sweepClaims(stateDir, {
    hooks: {
      afterOwnerRead: async () => {
        await writeFile(join(stateDir, "prune-owners", uuid, "committed"), "");
      },
    },
  });
  assert.equal(res.resolved, 1);
  assert.deepEqual(res.left, []);
  assert.equal(await exists(claim), false);
  assert.equal(await exists(join(stateDir, "runs", "late-commit")), false);
});

test("a dry run reports a dead owner's claim whose path is taken, as the real sweep does", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner());
  const claim = join(stateDir, "runs", `.pruning-taken-${uuid}`);
  await mkdir(claim);
  await mkdir(join(stateDir, "runs", "taken"));
  await writeFile(join(stateDir, "runs", "taken", "meta.json"), "{}");
  const expected = [{ path: claim, reason: "put-back path taken" }];
  assert.deepEqual((await sweepClaims(stateDir, { dryRun: true })).left, expected);
  assert.equal(await exists(claim), true);
  assert.deepEqual((await sweepClaims(stateDir)).left, expected);
});

test("publishing refuses a symlinked owners folder", async (t) => {
  const stateDir = await makeStateDir();
  const outsideDir = await mkdtemp(join(tmpdir(), "agent-mcp-outside-"));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });
  await rm(join(stateDir, "prune-owners"), { recursive: true, force: true });
  await symlink(outsideDir, join(stateDir, "prune-owners"));
  await assert.rejects(publishOwner(stateDir));
  assert.deepEqual(await readdir(outsideDir), []);
});

test("committed uuid shared by three items with one already gone deletes the other two and collects record", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner(), { committed: true });
  const c1 = join(stateDir, "runs", `.pruning-item1-${uuid}`);
  const c2 = join(stateDir, "batches", `.pruning-item2-${uuid}.json`);
  await mkdir(c1);
  await writeFile(c2, "{}");

  const res = await sweepClaims(stateDir);
  assert.equal(res.resolved, 2);
  assert.deepEqual(res.left, []);
  assert.equal(await exists(c1), false);
  assert.equal(await exists(c2), false);
  assert.equal(await readOwner(stateDir, uuid), "absent");
});

test("symlinked store folder and symlinked uuid folder do not touch outside targets", async (t) => {
  const stateDir = await makeStateDir();
  const outsideDir = await mkdtemp(join(tmpdir(), "agent-mcp-outside-"));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  const outsideStore = join(outsideDir, "store");
  await mkdir(outsideStore, { recursive: true });
  const uuid = randomUUID();
  const outsideClaim = join(outsideStore, `.pruning-out-${uuid}`);
  await mkdir(outsideClaim);

  await rm(join(stateDir, "runs"), { recursive: true, force: true });
  await symlink(outsideStore, join(stateDir, "runs"));

  const outsideOwner = join(outsideDir, "owner");
  await mkdir(outsideOwner, { recursive: true });
  await writeFile(join(outsideOwner, "owner.json"), JSON.stringify(goneOwner()));
  await writeFile(join(outsideOwner, "committed"), "");
  await mkdir(join(stateDir, "prune-owners"), { recursive: true });
  await symlink(outsideOwner, join(stateDir, "prune-owners", uuid));

  const res = await sweepClaims(stateDir);
  assert.equal(await exists(outsideClaim), true);
  assert.equal(await exists(join(outsideOwner, "owner.json")), true);
  assert.ok(res.left.some((l) => l.path === join(stateDir, "runs")));
});

test("GC keeps record when a claim appears between store scan and record scan", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner(), { abandoned: true });

  await sweepClaims(stateDir, {
    hooks: {
      afterObserve: async () => {
        await mkdir(join(stateDir, "runs", `.pruning-late-${uuid}`));
      },
    },
  });

  assert.notEqual(await readOwner(stateDir, uuid), "absent");
});

test(".gone- and old .new- folders are removed, fresh .new- folder is kept", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const ownersDir = join(stateDir, "prune-owners");
  await mkdir(ownersDir, { recursive: true });
  const goneDir = join(ownersDir, `.gone-${randomUUID()}`);
  const oldNewDir = join(ownersDir, `.new-${randomUUID()}`);
  const freshNewDir = join(ownersDir, `.new-${randomUUID()}`);
  await mkdir(goneDir);
  await mkdir(oldNewDir);
  await mkdir(freshNewDir);

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(oldNewDir, twoHoursAgo, twoHoursAgo);

  await sweepClaims(stateDir);
  assert.equal(await exists(goneDir), false);
  assert.equal(await exists(oldNewDir), false);
  assert.equal(await exists(freshNewDir), true);
});

test("consumed cleanup token whose claim is left stays consumed", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner());
  const claim = join(stateDir, "cleanup-previews", `.pruning-consumed-${uuid}.json`);
  await writeFile(claim, "{}");

  const res = await sweepClaims(stateDir);
  assert.equal(res.resolved, 0);
  assert.equal(res.left.length, 1);
  assert.equal(res.left[0].path, claim);
  assert.equal(await exists(claim), true);
  assert.equal(await exists(join(stateDir, "cleanup-previews", "consumed.json")), false);
});

test("dryRun changes nothing", async (t) => {
  const stateDir = await makeStateDir();
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const uuid = randomUUID();
  await seedOwner(stateDir, uuid, goneOwner(), { committed: true });
  const claim = join(stateDir, "runs", `.pruning-dry-${uuid}`);
  await mkdir(claim);
  const goneDir = join(stateDir, "prune-owners", `.gone-${randomUUID()}`);
  await mkdir(goneDir);

  await sweepClaims(stateDir, { dryRun: true });
  assert.equal(await exists(claim), true);
  assert.equal(await exists(goneDir), true);
  assert.notEqual(await readOwner(stateDir, uuid), "absent");
});
