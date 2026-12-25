import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { putBackDir, putBackFile } from "./cleanup.ts";
import { ownerState, selfOwner, type ProcessOwner } from "./policy.ts";

export const PRUNE_CLAIM_STORES = ["runs", "batches", "config-previews", "cleanup-previews"] as const;
export type PruneClaimStore = (typeof PRUNE_CLAIM_STORES)[number];

export const CLAIM_NAME_RE = /^\.pruning-[A-Za-z0-9_-]{1,128}-[0-9a-f-]{36}(\.json)?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NEW_LEFTOVER_MAX_AGE_MS = 60 * 60 * 1000;

export type PruneOwner = ProcessOwner & {
  created_at: string;
};

export type OwnerRecord = {
  owner: PruneOwner;
  committed: boolean;
  abandoned: boolean;
};

export type PublishedOwner = {
  uuid: string;
  commit: () => Promise<void>;
  abandon: () => Promise<void>;
  release: () => Promise<void>;
};

export type SweepHooks = {
  /** Once, after the stores are scanned and before any owner is read. */
  afterObserve?: () => Promise<void> | void;
  /** Per claim, after its owner record and state are read and before the sweep acts on it. */
  afterOwnerRead?: (claimPath: string) => Promise<void> | void;
};

export type SweepOptions = {
  dryRun?: boolean;
  hooks?: SweepHooks;
  deadline?: number;
};

export type LeftClaim = {
  path: string;
  reason: string;
};

export type SweepResult = {
  resolved: number;
  left: LeftClaim[];
};

type ObservedClaim = {
  store: PruneClaimStore;
  storeDir: string;
  name: string;
  claimPath: string;
  uuid: string;
  originalPath: string;
};

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function parseClaimName(name: string): { uuid: string; originalName: string } | null {
  if (!CLAIM_NAME_RE.test(name)) return null;
  const isJson = name.endsWith(".json");
  const base = isJson ? name.slice(0, -5) : name;
  const uuid = base.slice(-36);
  const id = base.slice(".pruning-".length, -37);
  return { uuid, originalName: isJson ? `${id}.json` : id };
}

async function writeMarkerOnce(path: string): Promise<void> {
  try {
    await writeFile(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw error;
  }
}

export async function publishOwner(stateDir: string): Promise<PublishedOwner> {
  const ownersDir = join(stateDir, "prune-owners");
  await mkdir(ownersDir, { recursive: true, mode: 0o700 });
  // Never publish through a symlinked or replaced owners folder.
  if (!(await lstat(ownersDir)).isDirectory()) throw new Error("prune-owners is not a folder");
  const uuid = randomUUID();
  const newDir = join(ownersDir, `.new-${uuid}`);
  const finalDir = join(ownersDir, uuid);
  const owner: PruneOwner = {
    ...selfOwner(),
    created_at: new Date().toISOString(),
  };

  await mkdir(newDir, { mode: 0o700 });
  try {
    await writeFile(join(newDir, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    await rename(newDir, finalDir);
  } catch (error) {
    await rm(newDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  return {
    uuid,
    commit: () => writeMarkerOnce(join(finalDir, "committed")),
    abandon: () => writeMarkerOnce(join(finalDir, "abandoned")),
    release: async () => {
      const goneDir = join(ownersDir, `.gone-${uuid}`);
      try {
        await rename(finalDir, goneDir);
      } catch (error) {
        if (isEnoent(error)) return;
        throw error;
      }
      await rm(goneDir, { recursive: true, force: true });
    },
  };
}

async function readRegularNoFollow(path: string): Promise<{ status: "ok"; content: string } | { status: "absent" | "unreadable" }> {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return { status: "unreadable" };
  } catch (error) {
    return isEnoent(error) ? { status: "absent" } : { status: "unreadable" };
  }

  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await handle.stat();
    if (!st.isFile()) return { status: "unreadable" };
    const content = await handle.readFile({ encoding: "utf8" });
    return { status: "ok", content };
  } catch (error) {
    return isEnoent(error) ? { status: "absent" } : { status: "unreadable" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function hasRegularMarkerNoFollow(path: string): Promise<boolean | "unreadable"> {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return "unreadable";
  } catch (error) {
    return isEnoent(error) ? false : "unreadable";
  }

  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await handle.stat();
    return st.isFile() ? true : "unreadable";
  } catch (error) {
    return isEnoent(error) ? false : "unreadable";
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function readOwner(stateDir: string, uuid: string): Promise<"absent" | "unreadable" | OwnerRecord> {
  const ownersDir = join(stateDir, "prune-owners");
  try {
    const ownersStat = await lstat(ownersDir);
    if (!ownersStat.isDirectory()) return "unreadable";
  } catch (error) {
    return isEnoent(error) ? "absent" : "unreadable";
  }

  const recordDir = join(ownersDir, uuid);
  try {
    const recordStat = await lstat(recordDir);
    if (!recordStat.isDirectory()) return "unreadable";
  } catch (error) {
    return isEnoent(error) ? "absent" : "unreadable";
  }

  const ownerRes = await readRegularNoFollow(join(recordDir, "owner.json"));
  if (ownerRes.status !== "ok") return ownerRes.status;

  let parsed: unknown;
  try {
    parsed = JSON.parse(ownerRes.content);
  } catch {
    return "unreadable";
  }
  if (!parsed || typeof parsed !== "object") return "unreadable";
  const record = parsed as Record<string, unknown>;
  if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) return "unreadable";
  if (record.start_time !== null && typeof record.start_time !== "string") return "unreadable";

  const committed = await hasRegularMarkerNoFollow(join(recordDir, "committed"));
  if (committed === "unreadable") return "unreadable";
  const abandoned = await hasRegularMarkerNoFollow(join(recordDir, "abandoned"));
  if (abandoned === "unreadable") return "unreadable";

  return {
    owner: {
      pid: record.pid,
      start_time: record.start_time,
      ...(typeof record.boot === "string" && { boot: record.boot }),
      ...(typeof record.ns === "string" && { ns: record.ns }),
      ...(typeof record.machine === "string" && { machine: record.machine }),
      created_at: typeof record.created_at === "string" ? record.created_at : "",
    },
    committed,
    abandoned,
  };
}

async function scanStores(stateDir: string): Promise<{ claims: ObservedClaim[]; skippedStores: LeftClaim[]; scanOk: boolean }> {
  const claims: ObservedClaim[] = [];
  const skippedStores: LeftClaim[] = [];
  let scanOk = true;

  for (const store of PRUNE_CLAIM_STORES) {
    const storeDir = join(stateDir, store);
    try {
      const st = await lstat(storeDir);
      if (!st.isDirectory()) {
        skippedStores.push({ path: storeDir, reason: "symlink or non-directory store" });
        scanOk = false;
        continue;
      }
    } catch (error) {
      if (isEnoent(error)) continue;
      skippedStores.push({ path: storeDir, reason: "unreadable store" });
      scanOk = false;
      continue;
    }

    let entries;
    try {
      entries = await readdir(storeDir, { withFileTypes: true });
    } catch {
      skippedStores.push({ path: storeDir, reason: "unreadable store" });
      scanOk = false;
      continue;
    }

    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const parsed = parseClaimName(entry.name);
      if (!parsed) continue;
      claims.push({
        store,
        storeDir,
        name: entry.name,
        claimPath: join(storeDir, entry.name),
        uuid: parsed.uuid,
        originalPath: join(storeDir, parsed.originalName),
      });
    }
  }

  return { claims, skippedStores, scanOk };
}

async function deleteClaim(claimPath: string): Promise<"deleted" | "absent" | "error"> {
  let st;
  try {
    st = await lstat(claimPath);
  } catch (error) {
    return isEnoent(error) ? "absent" : "error";
  }

  try {
    if (st.isDirectory()) {
      // force: another sweep may be removing the same committed claim.
      await rm(claimPath, { recursive: true, force: true });
    } else {
      await unlink(claimPath);
    }
    return "deleted";
  } catch (error) {
    return isEnoent(error) ? "absent" : "error";
  }
}

async function resolveSingleUseClaim(claim: ObservedClaim, dryRun: boolean): Promise<"resolved" | "absent" | "left"> {
  let claimedStat;
  try {
    claimedStat = await lstat(claim.claimPath);
  } catch (error) {
    return isEnoent(error) ? "absent" : "left";
  }

  let origStat;
  try {
    origStat = await lstat(claim.originalPath);
  } catch {
    return "left";
  }

  if (claimedStat.dev !== origStat.dev || claimedStat.ino !== origStat.ino) {
    return "left";
  }

  if (!dryRun) {
    try {
      await unlink(claim.claimPath);
    } catch (error) {
      return isEnoent(error) ? "absent" : "left";
    }
  }
  return "resolved";
}

async function pathTaken(claim: ObservedClaim): Promise<boolean> {
  const [claimed, original] = await Promise.all([lstat(claim.claimPath), lstat(claim.originalPath)].map((p) => p.catch(() => undefined)));
  return !!claimed && !!original && (claimed.dev !== original.dev || claimed.ino !== original.ino);
}

function deadlinePassed(deadline: number | undefined): boolean {
  return deadline !== undefined && Date.now() >= deadline;
}

async function collectOwnersAndLeftovers(stateDir: string, deadline: number | undefined, left: LeftClaim[]): Promise<void> {
  const ownersDir = join(stateDir, "prune-owners");
  try {
    const st = await lstat(ownersDir);
    if (!st.isDirectory()) {
      left.push({ path: ownersDir, reason: "symlink or non-directory prune-owners" });
      return;
    }
  } catch (error) {
    if (!isEnoent(error)) {
      left.push({ path: ownersDir, reason: "unreadable prune-owners" });
    }
    return;
  }

  let entries;
  try {
    entries = await readdir(ownersDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (deadlinePassed(deadline)) return;
    const entryPath = join(ownersDir, entry.name);

    if (entry.name.startsWith(".gone-")) {
      await rm(entryPath, { recursive: true, force: true }).catch(() => {});
      continue;
    }

    if (entry.name.startsWith(".new-")) {
      try {
        const st = await lstat(entryPath);
        if (Date.now() - st.mtimeMs > NEW_LEFTOVER_MAX_AGE_MS) {
          await rm(entryPath, { recursive: true, force: true }).catch(() => {});
        }
      } catch {
        // Ignore vanished or unreadable leftover.
      }
      continue;
    }

    if (!UUID_RE.test(entry.name)) continue;

    const rec = await readOwner(stateDir, entry.name);
    if (rec === "absent" || rec === "unreadable") continue;
    if (ownerState(rec.owner) !== "gone" && !rec.abandoned) continue;

    const freshScan = await scanStores(stateDir);
    if (!freshScan.scanOk || deadlinePassed(deadline)) continue;
    if (freshScan.claims.some((c) => c.uuid === entry.name)) continue;

    const goneDir = join(ownersDir, `.gone-${entry.name}`);
    try {
      await rename(entryPath, goneDir);
      await rm(goneDir, { recursive: true, force: true });
    } catch {
      // Keep record if rename/rm fails.
    }
  }
}

export async function sweepClaims(stateDir: string, options: SweepOptions = {}): Promise<SweepResult> {
  const dryRun = options.dryRun ?? false;
  const { claims, skippedStores } = await scanStores(stateDir);
  const left: LeftClaim[] = [...skippedStores];
  let resolved = 0;

  if (options.hooks?.afterObserve) {
    await options.hooks.afterObserve();
  }

  for (const claim of claims) {
    if (deadlinePassed(options.deadline)) break;
    const rec = await readOwner(stateDir, claim.uuid);

    if (rec === "absent") {
      try {
        await lstat(claim.claimPath);
        left.push({ path: claim.claimPath, reason: "older claim without owner record" });
      } catch (error) {
        if (!isEnoent(error)) {
          left.push({ path: claim.claimPath, reason: "unreadable claim" });
        }
      }
      continue;
    }

    if (rec === "unreadable") {
      left.push({ path: claim.claimPath, reason: "unreadable owner record" });
      continue;
    }

    const state = ownerState(rec.owner);
    await options.hooks?.afterOwnerRead?.(claim.claimPath);
    if (state === "alive" && !rec.abandoned) {
      continue;
    }
    if (state === "unknown" && !rec.abandoned) {
      left.push({ path: claim.claimPath, reason: "unknown owner state" });
      continue;
    }
    // Read the commit marker only now: a gone or abandoned owner never changes it again, but the first read may
    // predate a commit the owner made before it died or gave up.
    const settled = await readOwner(stateDir, claim.uuid);
    if (settled === "absent") continue;
    if (settled === "unreadable") {
      left.push({ path: claim.claimPath, reason: "unreadable owner record" });
      continue;
    }

    if (settled.committed) {
      if (dryRun) {
        resolved++;
        continue;
      }
      const del = await deleteClaim(claim.claimPath);
      if (del === "deleted") resolved++;
      else if (del === "error") left.push({ path: claim.claimPath, reason: "failed to delete committed claim" });
      continue;
    }

    if (claim.store === "runs" || claim.store === "batches") {
      if (dryRun) {
        // Read-only: report what the real sweep would refuse, a taken path.
        if (await pathTaken(claim)) left.push({ path: claim.claimPath, reason: "put-back path taken" });
        else resolved++;
        continue;
      }
      let st;
      try {
        st = await lstat(claim.claimPath);
      } catch (error) {
        if (!isEnoent(error)) {
          left.push({ path: claim.claimPath, reason: "unreadable claim" });
        }
        continue;
      }
      const putBack = st.isDirectory()
        ? await putBackDir(claim.claimPath, claim.originalPath)
        : await putBackFile(claim.claimPath, claim.originalPath);
      if ("left" in putBack) {
        left.push({ path: claim.claimPath, reason: "put-back path taken" });
      } else {
        resolved++;
      }
      continue;
    }

    const singleUse = await resolveSingleUseClaim(claim, dryRun);
    if (singleUse === "resolved") resolved++;
    else if (singleUse === "left") left.push({ path: claim.claimPath, reason: "uncommitted single-use claim" });
  }

  if (!dryRun && !deadlinePassed(options.deadline)) {
    await collectOwnersAndLeftovers(stateDir, options.deadline, left);
  }

  return { resolved, left };
}
