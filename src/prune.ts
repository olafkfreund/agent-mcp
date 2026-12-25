import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cleanupTokenExpired, previewSchema, putBackDir, putBackFile, type CleanupToken } from "./cleanup.ts";
import { CLAIM_NAME_RE, publishOwner, sweepClaims } from "./prune-claims.ts";
import type { BatchRecord, Meta } from "./run-schemas.ts";
import { missingFile, READ_CONCURRENCY, readJson } from "./run-store.ts";
import { FINAL_STATES, validId } from "./states.ts";

export type PruneItem =
  | { kind: "run"; id: string; dev: number; ino: number; finished_at: number }
  | { kind: "batch" | "preview"; id: string; sha256: string };

export type PruneResult = {
  runs: number;
  batches: number;
  previews: number;
  total: number;
  reason?: string;
  left: { id: string; path: string }[];
};

const pruneFolders = { run: "runs", batch: "batches", preview: "config-previews" } as const;

type PruneHook = (id: string, path: string) => void | Promise<void>;
export type PruneHooks = { afterClaim?: PruneHook; afterCheck?: PruneHook; afterCommit?: () => void | Promise<void> };

/** `retainDays` is a function: the owner's config can change while the server runs. */
export type PruneStore = { stateDir: string; now: () => number; retainDays: () => number };

/** Reads the bindings for eligible items without creating or reconciling the store. */
export async function previewPrune(store: PruneStore): Promise<PruneItem[]> {
  const items: PruneItem[] = [];
  const days = store.retainDays();
  const cutoff = store.now() - days * 86_400_000;
  for (const kind of ["run", "batch", "preview"] as const) {
    if (!days && kind !== "preview") continue;
    const dir = join(store.stateDir, pruneFolders[kind]);
    if (!(await lstat(dir).catch(missingFile))?.isDirectory()) continue;
    const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => missingFile(error) ?? []);
    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      if (kind !== "run" && !name.endsWith(".json")) continue;
      const id = kind === "run" ? name : name.slice(0, -".json".length);
      if (!validId.test(id)) continue;
      const path = join(dir, name);
      if (kind === "run") {
        const run = await expired(path, id, cutoff);
        if (run) items.push({ kind, id, ...run });
        continue;
      }
      const bytes = await pruneFileBytes(path).catch(() => undefined);
      if (!bytes) continue;
      let record: unknown;
      try {
        record = JSON.parse(bytes.toString("utf8"));
      } catch {
        continue;
      }
      if (kind === "batch") {
        if (!(await batchExpired(store, record, id, cutoff).catch(() => false))) continue;
      } else {
        const preview = previewSchema.safeParse(record);
        if (!preview.success || store.now() - Date.parse(preview.data.created_at) <= 3_600_000) continue;
      }
      items.push({ kind, id, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
  }
  return items;
}

/** Checks the consumed token, claims its items, then deletes only after every claim passes its recheck. */
export async function pruneConfirmed(
  store: PruneStore,
  token: CleanupToken,
  hooks?: PruneHooks,
): Promise<PruneResult> {
  const result: PruneResult = { runs: 0, batches: 0, previews: 0, total: token.items.length, left: [] };
  if (token.kind !== "runs-prune") return { ...result, reason: `token is for ${token.kind}; nothing was removed` };
  const planned: { id: string; kind: PruneItem["kind"]; path: string; item: CleanupToken["items"][number] }[] = [];
  const claimedRuns = new Map<string, string>();
  for (const item of token.items) {
    const { id, kind } = item;
    if (typeof id !== "string" || !validId.test(id) || (kind !== "run" && kind !== "batch" && kind !== "preview")) {
      return { ...result, reason: "invalid prune item; nothing was removed" };
    }
    const dir = join(store.stateDir, pruneFolders[kind]);
    const ext = kind === "run" ? "" : ".json";
    const path = join(dir, id + ext);
    const reason = await checkPruneItem(store, item, kind, id, path, claimedRuns);
    if (reason) return { ...result, reason: `${id}: ${reason}; nothing was removed` };
    planned.push({ id, kind, path, item });
  }
  if (!planned.length) return result;

  const owner = await publishOwner(store.stateDir).catch(() => undefined);
  if (!owner) return { ...result, reason: "could not publish prune owner; nothing was removed" };
  const claimed: ((typeof planned)[number] & { claim: string })[] = [];
  const rollback = async (reason: string) => {
    for (const previous of claimed.reverse()) {
      const putBack = previous.kind === "run" ? putBackDir : putBackFile;
      const restored = await putBack(previous.claim, previous.path);
      if ("left" in restored) result.left.push({ id: previous.id, path: restored.left });
    }
    if (result.left.length) await owner.abandon();
    else await owner.release();
    result.reason = `${reason}${result.left.length ? "" : "; nothing was removed"}`;
    return result;
  };
  for (const entry of planned) {
    const { id, kind, path, item } = entry;
    const claim = join(dirname(path), `.pruning-${id}-${owner.uuid}${kind === "run" ? "" : ".json"}`);
    let reason: string | undefined;
    try {
      await rename(path, claim);
      claimed.push({ ...entry, claim });
      if (kind === "run") claimedRuns.set(id, claim);
    } catch (error) {
      reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "item vanished before it could be claimed" : "could not claim item";
    }
    if (!reason) {
      try {
        await hooks?.afterClaim?.(id, claim);
        reason = await checkPruneItem(store, item, kind, id, claim, claimedRuns);
        if (!reason) await hooks?.afterCheck?.(id, claim);
      } catch {
        reason = "could not recheck claim";
      }
    }
    if (reason) return rollback(`${id}: ${reason}`);
  }
  try {
    await owner.commit();
  } catch {
    return rollback("could not commit prune claims");
  }

  try {
    await hooks?.afterCommit?.();
  } catch (error) {
    await owner.abandon();
    throw error;
  }
  for (const { id, kind, claim } of claimed) {
    try {
      if (kind === "run") {
        await rm(claim, { recursive: true });
        result.runs++;
      } else {
        await unlink(claim);
        result[kind === "batch" ? "batches" : "previews"]++;
      }
    } catch {
      result.left.push({ id, path: claim });
    }
  }
  if (result.left.length) await owner.abandon();
  else await owner.release();
  return result;
}

async function checkPruneItem(
  store: PruneStore, item: CleanupToken["items"][number], kind: PruneItem["kind"], id: string, path: string,
  claimedRuns: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  const days = store.retainDays();
  const cutoff = store.now() - days * 86_400_000;
  try {
    if (!(await lstat(dirname(path))).isDirectory()) return "invalid store directory";
    if (kind === "run") {
      const run = days ? await expired(path, id, cutoff) : undefined;
      if (!run) return "run is missing or no longer eligible";
      if (run.dev !== item.dev || run.ino !== item.ino) return "run directory changed";
      if (run.finished_at !== item.finished_at) return "run timestamp changed";
    } else {
      const bytes = await pruneFileBytes(path);
      if (!bytes) return "item is not a regular file";
      if (createHash("sha256").update(bytes).digest("hex") !== item.sha256) return "file contents changed";
      if (kind === "batch" && (!days || !(await batchExpired(store, JSON.parse(bytes.toString("utf8")), id, cutoff, claimedRuns)))) {
        return "batch is no longer eligible";
      }
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "item is missing" : "could not check item";
  }
}

async function pruneFileBytes(path: string): Promise<Buffer | undefined> {
  if (!(await lstat(path)).isFile()) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if ((await file.stat()).isFile()) return await file.readFile();
  } finally {
    await file.close();
  }
}

async function batchExpired(
  store: PruneStore, record: unknown, id: string, cutoff: number, claimedRuns?: ReadonlyMap<string, string>,
): Promise<boolean> {
  if (typeof record !== "object" || record === null) return false;
  const { batch_id, created_at, members } = record as Partial<BatchRecord>;
  if (batch_id !== id || typeof created_at !== "number" || created_at >= cutoff || !Array.isArray(members)) return false;
  const directory = join(store.stateDir, "runs");
  const missing = new Set<string>();
  const ids = new Set<string>();
  for (const member of members) {
    if (member?.run_id === undefined) continue;
    if (typeof member.run_id !== "string" || !validId.test(member.run_id)) return false;
    ids.add(member.run_id);
    const meta = await readJson<Meta>(join(directory, member.run_id, "meta.json"));
    if (meta && !FINAL_STATES.has(meta.state)) return false;
    if (!meta) missing.add(member.run_id);
    // The original path no longer holds this member after its run has been claimed.
    const claim = claimedRuns?.get(member.run_id);
    if (claim) {
      const claimedMeta = await readJson<Meta>(join(claim, "meta.json"));
      if (!claimedMeta || !FINAL_STATES.has(claimedMeta.state)) return false;
    }
  }
  if (!ids.size) return true;
  // Read after the metas (#183): another pass's claim hides a member, and a put-back in between shows it again.
  const names = await readdir(directory).catch(() => undefined);
  if (!names) return false;
  for (const name of names) {
    if (!CLAIM_NAME_RE.test(name)) continue;
    const member = name.slice(".pruning-".length, -37);
    if (ids.has(member) && join(directory, name) !== claimedRuns?.get(member)) return false;
  }
  for (const member of missing) {
    if (!names.includes(member)) continue;
    const meta = await readJson<Meta>(join(directory, member, "meta.json"));
    if (!meta || !FINAL_STATES.has(meta.state)) return false;
  }
  return true;
}

/**
 * Removes finished runs and batches older than policy.retain_days, and config previews past their one hour, and
 * returns how many of each this call removed (#33, #59).
 * Keeps anything it can't prove is an old, finished run of this store: symlinks, bad names, odd metadata.
 */
export async function prune(
  store: PruneStore, at: number, options: { dryRun?: boolean; hooks?: PruneHooks },
): Promise<{ runs: number; batches: number; previews: number }> {
  const { left } = await sweepClaims(store.stateDir, { dryRun: options.dryRun, deadline: at });
  for (const { path, reason } of left) process.stderr.write(`agent-mcp: prune left ${path} in place (${reason})\n`);
  // A preview is refused after an hour whatever retain_days says, so it goes even when that is 0.
  // Only files that are agent-mcp previews, by the preview reader's own schema.
  const previews = await pruneFiles(store, "config-previews", at, options.dryRun, async (record) => {
    const preview = previewSchema.safeParse(record);
    return preview.success && store.now() - Date.parse(preview.data.created_at) > 3_600_000;
  }, options.hooks);
  const days = store.retainDays();
  const cutoff = store.now() - days * 86_400_000;
  const runs = days ? await pruneRuns(store, cutoff, at, options.dryRun, options.hooks) : 0;
  // After the runs: a batch goes once it is old and none of its members is still unfinished.
  const batches = days
    ? await pruneFiles(store, "batches", at, options.dryRun, (record, id) => batchExpired(store, record, id, cutoff), options.hooks)
    : 0;
  await pruneFiles(
    store, "cleanup-previews", at, options.dryRun, async (record) => cleanupTokenExpired(record, store.now()), options.hooks,
  );
  return { runs, batches, previews };
}

/**
 * Removes the `<id>.json` regular files of a state subdirectory whose JSON passes `expired`; counts them.
 * Only a file that looks expired is claimed, under an owner record, and it is deleted only if the claim passes again (#183).
 */
async function pruneFiles(
  store: PruneStore, name: string, at: number, dryRun: boolean | undefined,
  expired: (record: Record<string, unknown>, id: string) => Promise<boolean>,
  hooks?: PruneHooks,
): Promise<number> {
  const dir = join(store.stateDir, name);
  // Never follow a symlinked directory out of the store (#59).
  const found = await lstat(dir).catch(() => undefined);
  if (!found?.isDirectory()) return 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("the run store could not be read");
  });
  // Never follows a symlink: a regular file's JSON object, or nothing.
  const read = async (path: string): Promise<Record<string, unknown> | undefined> => {
    const bytes = await pruneFileBytes(path).catch(() => undefined);
    if (!bytes) return;
    try {
      const record: unknown = JSON.parse(bytes.toString("utf8"));
      return record && typeof record === "object" ? record as Record<string, unknown> : undefined;
    } catch {
      return;
    }
  };
  const isExpired = async (path: string, id: string) => {
    const record = await read(path);
    return !!record && await expired(record, id).catch(() => false);
  };
  let count = 0;
  for (const entry of entries) {
    if (store.now() >= at) break;
    const id = entry.name.slice(0, -".json".length);
    if (!entry.isFile() || !entry.name.endsWith(".json") || !validId.test(id)) continue;
    const path = join(dir, entry.name);
    if (!(await isExpired(path, id))) continue;
    if (dryRun) {
      count++;
      continue;
    }
    const owner = await publishOwner(store.stateDir).catch(() => undefined);
    if (!owner) {
      process.stderr.write("agent-mcp: could not publish prune owner\n");
      break;
    }
    const claim = join(dir, `.pruning-${id}-${owner.uuid}.json`);
    try {
      await rename(path, claim);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write("agent-mcp: could not claim a file to prune\n");
      await owner.release();
      continue;
    }
    let committed = false;
    try {
      await hooks?.afterClaim?.(id, claim);
      if (await isExpired(claim, id)) {
        await hooks?.afterCheck?.(id, claim);
        await owner.commit();
        committed = true;
      }
    } catch {
      process.stderr.write("agent-mcp: could not recheck or commit file prune claim\n");
    }
    if (!committed) {
      const restored = await putBackFile(claim, path);
      if ("left" in restored) {
        process.stderr.write(`agent-mcp: prune left ${restored.left} in place (failed to put back claim)\n`);
        await owner.abandon();
      } else {
        await owner.release();
      }
      continue;
    }
    try {
      await hooks?.afterCommit?.();
      await unlink(claim);
      count++;
    } catch {
      process.stderr.write(`agent-mcp: prune left ${claim} in place (failed to delete committed claim)\n`);
      await owner.abandon();
      continue;
    }
    await owner.release();
  }
  return count;
}

async function pruneRuns(
  store: PruneStore, cutoff: number, at: number, dryRun: boolean | undefined, hooks?: PruneHooks,
): Promise<number> {
  const directory = join(store.stateDir, "runs");
  // Never follow a symlinked directory out of the store, as in pruneFiles().
  const found = await lstat(directory).catch(() => undefined);
  if (!found?.isDirectory()) return 0;
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("the run store could not be read");
  });
  const valid = entries.filter((entry) => entry.isDirectory() && validId.test(entry.name));
  let group: Awaited<ReturnType<typeof expired>>[] = [];
  let count = 0;
  for (const [i, entry] of valid.entries()) {
    if (store.now() >= at) break;
    // Read in groups, not all runs first: a slow store would use up the deadline before the first removal.
    if (i % READ_CONCURRENCY === 0) {
      group = await Promise.all(valid.slice(i, i + READ_CONCURRENCY)
        .map(({ name }) => expired(join(directory, name), name, cutoff)));
    }
    const dir = join(directory, entry.name);
    const seen = group[i % READ_CONCURRENCY];
    if (!seen) continue;
    if (dryRun) {
      count++;
      continue;
    }
    const owner = await publishOwner(store.stateDir).catch(() => undefined);
    if (!owner) {
      process.stderr.write("agent-mcp: could not publish prune owner\n");
      break;
    }
    // The rename is the claim: when two servers prune at once, only one of them gets it.
    const claimed = join(directory, `.pruning-${entry.name}-${owner.uuid}`);
    try {
      await rename(dir, claimed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write("agent-mcp: could not claim a run to prune\n");
      await owner.release();
      continue;
    }
    let committed = false;
    try {
      await hooks?.afterClaim?.(entry.name, claimed);
      // Remove only what was checked: same directory (device and inode) and still an expired, finished run.
      const now = await expired(claimed, entry.name, cutoff);
      if (now && now.dev === seen.dev && now.ino === seen.ino) {
        await hooks?.afterCheck?.(entry.name, claimed);
        await owner.commit();
        committed = true;
      }
    } catch {
      process.stderr.write("agent-mcp: could not recheck or commit run prune claim\n");
    }
    if (!committed) {
      const restored = await putBackDir(claimed, dir);
      if ("left" in restored) {
        process.stderr.write(`agent-mcp: prune left ${restored.left} in place (failed to put back claim)\n`);
        await owner.abandon();
      } else {
        await owner.release();
      }
      continue;
    }
    try {
      await hooks?.afterCommit?.();
      await rm(claimed, { recursive: true });
      count++;
    } catch {
      process.stderr.write(`agent-mcp: prune left ${claimed} in place (failed to delete committed claim)\n`);
      await owner.abandon();
      continue;
    }
    await owner.release();
  }
  return count;
}

/** The directory's identity when it holds an expired, finished run with this id; undefined otherwise. */
async function expired(dir: string, id: string, cutoff: number): Promise<{ dev: number; ino: number; finished_at: number } | undefined> {
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || !(await lstat(join(dir, "meta.json"))).isFile()) return;
    const meta = await readJson<Meta>(join(dir, "meta.json"));
    if (meta?.run_id !== id || !FINAL_STATES.has(meta.state)) return;
    // Fall back to created_at only when finished_at is absent, not when it is null or malformed.
    const time = meta.finished_at === undefined ? meta.created_at : meta.finished_at;
    if (typeof time !== "number" || !Number.isFinite(time) || time >= cutoff) return;
    return { dev: info.dev, ino: info.ino, finished_at: time };
  } catch {
    return;
  }
}
