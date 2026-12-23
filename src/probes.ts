// What doctor learnt about this machine, in <stateDir>/probes.json. Nothing identifying goes in it.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, rmdirSync } from "node:fs";
import { mkdir, rename, rmdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withReapLock } from "./policy.ts";

export type BackendProbe = {
  version: string;
  /** The one-turn probe passed for this exact version. */
  ok?: boolean;
  at: number;
  guard?: GuardResult & { version: string };
  /** One entry per version (#59), the 8 most recently written; the fields above are for older readers. */
  versions?: Record<string, VersionProbe>;
};
type GuardResult = { passed: boolean; command_hash?: string };
type VersionProbe = { ok?: boolean; at: number; guard?: GuardResult };
export type HerdrProbe = { depth_checked: true; wrapper: string; at: number; labels: Record<string, boolean> };
export type Probes = { herdr?: HerdrProbe; [backend: string]: BackendProbe | HerdrProbe | undefined };

/** The ACP probe of the isolated launch (#126). Older releases write `${backend}-acp`, so they cannot change this result. */
export const ACP_PROBE_KEY = (backend: string) => `${backend}-acp-isolated`;

const STALE_MS = 60_000;
const KEPT_VERSIONS = 8;

export class ProbesError extends Error {
  override name = "ProbesError";
  /** The content is damaged (not JSON, not an object), as opposed to a read that failed (#62). */
  readonly corrupt: boolean;
  constructor(message: string, corrupt = false) {
    super(message);
    this.corrupt = corrupt;
  }
}

export function readProbes(stateDir: string): Probes {
  let text: string;
  try {
    text = readFileSync(join(stateDir, "probes.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ProbesError("the probes file is invalid or unreadable");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // A parser's message would quote the file.
    throw new ProbesError("the probes file is invalid or unreadable", true);
  }
  if (!isRecord(value)) throw new ProbesError("the probes file is invalid or unreadable", true);
  return clean(value);
}

/** The file, or nothing when it is unreadable: a corrupt file verifies nothing and blocks nothing (#62). */
export function readProbesOrEmpty(stateDir: string): Probes {
  try {
    return readProbes(stateDir);
  } catch (error) {
    if (error instanceof ProbesError) return {};
    throw error;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Drops malformed entries, so a hand-edited or damaged record is read as absent rather than throwing later (#62). */
function clean(value: Record<string, unknown>): Probes {
  // No prototype, and no "__proto__" key: a file's keys never become inherited records (#62).
  const probes = Object.create(null) as Probes;
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry) || key === "__proto__") continue;
    if (key === "herdr") {
      if (entry.depth_checked === true && typeof entry.wrapper === "string" && isRecord(entry.labels)) probes.herdr = entry as HerdrProbe;
      continue;
    }
    const record = { ...entry } as BackendProbe;
    if (record.versions !== undefined) {
      // A damaged map stays a map, so a lost entry reads as unverified rather than falling back to the top level.
      const versions = Object.create(null) as NonNullable<BackendProbe["versions"]>;
      if (isRecord(record.versions)) {
        for (const [version, item] of Object.entries(record.versions)) {
          if (isRecord(item) && version !== "__proto__") versions[version] = item as NonNullable<BackendProbe["versions"]>[string];
        }
      }
      record.versions = versions;
    }
    probes[key] = record;
  }
  return probes;
}

/** What was recorded for exactly this version: its own entry, or the top level of a file without one. */
export function probeFor(record: BackendProbe | undefined, version: string | undefined): BackendProbe | undefined {
  if (version === undefined || !record) return;
  // Only a file from before per-version entries falls back to its top level (#62).
  if (record.versions) {
    if (!Object.hasOwn(record.versions, version)) return;
    const { ok, at, guard } = record.versions[version]!;
    return { version, ok, at, guard: guard && { ...guard, version } };
  }
  return record.version === version ? record : undefined;
}

export function guardHash(command: string[]): string {
  return createHash("sha256").update(JSON.stringify(command)).digest("hex");
}

export function guardFor(record: BackendProbe | undefined, version: string | undefined, command: string[] | undefined): BackendProbe["guard"] {
  const guard = probeFor(record, version)?.guard;
  return guard && guard.version === version && command && guard.command_hash === guardHash(command) ? guard : undefined;
}

/** Whether runs may use this backend version. */
export function gateState(
  version: string | undefined, testedVersion: string, record: BackendProbe | undefined,
): "verified" | "failed" | "unverified" {
  if (version === undefined) return "unverified";
  if (version === testedVersion) return "verified";
  const found = probeFor(record, version);
  return found?.ok === true ? "verified" : found?.ok === false ? "failed" : "unverified";
}

function staleDirectory(path: string) {
  try {
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found?.isDirectory() && Date.now() - found.mtimeMs > STALE_MS) return found;
  } catch {
    return;
  }
}

const take = (path: string) => mkdir(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code !== "EEXIST") throw error;
  return false;
});

/** Removes a lock left by a killed process. Only the holder of the reaper may, so a fresh lock is never removed. */
function reapStale(lock: string): boolean {
  const found = staleDirectory(lock);
  if (!found) return false;
  return withReapLock(lock, () => {
    const current = staleDirectory(lock);
    if (current?.dev !== found.dev || current.ino !== found.ino || current.ctimeMs !== found.ctimeMs) return false;
    rmdirSync(lock);
    return true;
  });
}

/**
 * One probe of a backend at a time, across processes (#124): `undefined` when another holds it, so a second caller
 * spends no turn. Held through the probe, so the record is read and written under it; touched while held, since a
 * turn outlasts the stale expiry.
 */
export async function tryProbeLock(stateDir: string, backend: string): Promise<(() => Promise<void>) | undefined> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lock = join(stateDir, `probe-${encodeURIComponent(backend)}.lock`);
  if (!(await take(lock)) && !(reapStale(lock) && (await take(lock)))) return undefined;
  const touch = setInterval(() => {
    const now = new Date();
    void utimes(lock, now, now).catch(() => {});
  }, STALE_MS / 3);
  touch.unref();
  return async () => {
    clearInterval(touch);
    await rmdir(lock).catch(() => {});
  };
}

/** One writer at a time, across processes. A lock left by a killed process expires. */
async function locked<T>(stateDir: string, task: () => Promise<T>): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lock = join(stateDir, "probes.json.lock");
  const giveUpAt = Date.now() + STALE_MS + 5_000;
  while (!(await take(lock))) {
    if (Date.now() > giveUpAt) throw new ProbesError("the probes file is locked");
    if (reapStale(lock)) continue;
    await sleep(20);
  }
  try {
    return await task();
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

/** Reads, changes and atomically replaces the file while holding the lock. */
function update(stateDir: string, change: (probes: Probes) => void): Promise<void> {
  return locked(stateDir, async () => {
    // Damaged content holds nothing worth keeping: replace it (#62). A read that failed (EACCES and the like) and
    // the lock above still fail loudly, so valid records are never overwritten blind.
    let probes: Probes;
    try {
      probes = readProbes(stateDir);
    } catch (error) {
      if (!(error instanceof ProbesError && error.corrupt)) throw error;
      probes = {};
    }
    change(probes);
    const temp = join(stateDir, `${randomUUID()}.tmp`);
    await writeFile(temp, `${JSON.stringify(probes, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, join(stateDir, "probes.json"));
  });
}

/** Rewrites damaged content as an empty file, so `doctor --probe` repairs it even when nothing needs probing (#62). */
export function repairProbes(stateDir: string): Promise<void> {
  return update(stateDir, () => {});
}

export function recordProbe(
  stateDir: string, backend: string, version: string, changes: Pick<BackendProbe, "ok" | "guard">,
): Promise<void> {
  return update(stateDir, (probes) => {
    const previous = probes[backend] as BackendProbe | undefined;
    const versions: Record<string, VersionProbe> = { ...previous?.versions };
    // A file from before per-version entries keeps its result; a guard for another version says nothing about it.
    if (previous?.version && !previous.versions) {
      const { ok, at, guard } = previous;
      versions[previous.version] = { ok, at, guard: guard?.version === previous.version ? { passed: guard.passed, command_hash: guard.command_hash } : undefined };
    }
    const seen = Object.hasOwn(versions, version);
    const { guard, ...rest } = changes;
    const entry: VersionProbe = { ...versions[version], ...rest, ...(guard && { guard: { passed: guard.passed, command_hash: guard.command_hash } }), at: Date.now() };
    versions[version] = entry;
    const others = Object.keys(versions).filter((key) => key !== version).sort((a, b) => versions[a]!.at - versions[b]!.at);
    for (const key of others.slice(0, Math.max(0, others.length - KEPT_VERSIONS + 1))) delete versions[key];
    // Older readers see the newest version seen: updating an older version's entry leaves the top level alone.
    const top = previous?.version && previous.version !== version && seen
      ? { version: previous.version, ok: previous.ok, at: previous.at, guard: previous.guard }
      : { version, ok: entry.ok, at: entry.at, guard: entry.guard && { ...entry.guard, version } };
    probes[backend] = { ...top, versions };
  });
}

export function recordHerdr(stateDir: string, wrapper: string, label: string, ok: boolean): Promise<void> {
  return update(stateDir, (probes) => {
    const labels = probes.herdr?.wrapper === wrapper ? probes.herdr.labels : {};
    probes.herdr = { depth_checked: true, wrapper, at: Date.now(), labels: { ...labels, [label]: ok } };
  });
}
