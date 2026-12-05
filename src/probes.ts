// What doctor learnt about this machine, in <stateDir>/probes.json. Nothing identifying goes in it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export type BackendProbe = {
  version: string;
  /** The one-turn probe passed for this exact version. */
  ok?: boolean;
  at: number;
  guard?: { version: string; passed: boolean };
  /** One entry per version (#59), the 8 most recently written; the fields above are for older readers. */
  versions?: Record<string, VersionProbe>;
};
type VersionProbe = { ok?: boolean; at: number; guard?: { passed: boolean } };
export type HerdrProbe = { wrapper: string; at: number; labels: Record<string, boolean> };
export type Probes = { herdr?: HerdrProbe; [backend: string]: BackendProbe | HerdrProbe | undefined };

const STALE_MS = 60_000;
const KEPT_VERSIONS = 8;

export class ProbesError extends Error {
  override name = "ProbesError";
}

export function readProbes(stateDir: string): Probes {
  try {
    const value: unknown = JSON.parse(readFileSync(join(stateDir, "probes.json"), "utf8"));
    if (!isRecord(value)) throw new Error("not an object");
    return clean(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // A parser's message would quote the file.
    throw new ProbesError("the probes file is invalid or unreadable");
  }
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
  const probes: Probes = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    if (key === "herdr") {
      if (typeof entry.wrapper === "string" && isRecord(entry.labels)) probes.herdr = entry as HerdrProbe;
      continue;
    }
    const record = { ...entry } as BackendProbe;
    if (record.versions !== undefined) {
      record.versions = isRecord(record.versions)
        ? Object.fromEntries(Object.entries(record.versions).filter(([, item]) => isRecord(item))) as BackendProbe["versions"]
        : undefined;
      if (!record.versions) delete record.versions;
    }
    probes[key] = record;
  }
  return probes;
}

/** What was recorded for exactly this version: its own entry, or the top level of a file without one. */
export function probeFor(record: BackendProbe | undefined, version: string | undefined): BackendProbe | undefined {
  if (version === undefined || !record) return;
  if (record.versions && Object.hasOwn(record.versions, version)) {
    const { ok, at, guard } = record.versions[version]!;
    return { version, ok, at, guard: guard && { version, passed: guard.passed } };
  }
  return record.version === version ? record : undefined;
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

async function staleDirectory(path: string): Promise<boolean> {
  return stat(path).then((found) => Date.now() - found.mtimeMs > STALE_MS, () => false);
}

/** One writer at a time, across processes. A lock left by a killed process expires. */
async function locked<T>(stateDir: string, task: () => Promise<T>): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lock = join(stateDir, "probes.json.lock");
  const reaper = `${lock}.reap`;
  const take = (path: string) => mkdir(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    return false;
  });
  const giveUpAt = Date.now() + STALE_MS + 5_000;
  while (!(await take(lock))) {
    if (Date.now() > giveUpAt) throw new ProbesError("the probes file is locked");
    // Only the holder of the reaper may remove a stale lock, so a fresh one is never removed.
    if (await staleDirectory(lock)) {
      if (await take(reaper)) {
        try {
          if (await staleDirectory(lock)) await rmdir(lock);
        } finally {
          await rmdir(reaper);
        }
        continue;
      }
      if (await staleDirectory(reaper)) await rmdir(reaper).catch(() => {});
    }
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
    // A corrupt file holds nothing worth keeping: replace it (#62). The lock above still fails loudly.
    const probes = readProbesOrEmpty(stateDir);
    change(probes);
    const temp = join(stateDir, `${randomUUID()}.tmp`);
    await writeFile(temp, `${JSON.stringify(probes, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, join(stateDir, "probes.json"));
  });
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
      versions[previous.version] = { ok, at, guard: guard?.version === previous.version ? { passed: guard.passed } : undefined };
    }
    const seen = Object.hasOwn(versions, version);
    const { guard, ...rest } = changes;
    const entry: VersionProbe = { ...versions[version], ...rest, ...(guard && { guard: { passed: guard.passed } }), at: Date.now() };
    versions[version] = entry;
    const others = Object.keys(versions).filter((key) => key !== version).sort((a, b) => versions[a]!.at - versions[b]!.at);
    for (const key of others.slice(0, Math.max(0, others.length - KEPT_VERSIONS + 1))) delete versions[key];
    // Older readers see the newest version seen: updating an older version's entry leaves the top level alone.
    const top = previous?.version && previous.version !== version && seen
      ? { version: previous.version, ok: previous.ok, at: previous.at, guard: previous.guard }
      : { version, ok: entry.ok, at: entry.at, guard: entry.guard && { version, passed: entry.guard.passed } };
    probes[backend] = { ...top, versions };
  });
}

export function recordHerdr(stateDir: string, wrapper: string, label: string, ok: boolean): Promise<void> {
  return update(stateDir, (probes) => {
    const labels = probes.herdr?.wrapper === wrapper ? probes.herdr.labels : {};
    probes.herdr = { wrapper, at: Date.now(), labels: { ...labels, [label]: ok } };
  });
}
