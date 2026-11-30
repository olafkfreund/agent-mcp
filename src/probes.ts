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
};
export type HerdrProbe = { wrapper: string; at: number; labels: Record<string, boolean> };
export type Probes = { herdr?: HerdrProbe; [backend: string]: BackendProbe | HerdrProbe | undefined };

const STALE_MS = 60_000;

export class ProbesError extends Error {
  override name = "ProbesError";
}

export function readProbes(stateDir: string): Probes {
  try {
    const value: unknown = JSON.parse(readFileSync(join(stateDir, "probes.json"), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Probes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // A parser's message would quote the file.
    throw new ProbesError("the probes file is invalid or unreadable");
  }
}

/** Whether runs may use this backend version. */
export function gateState(
  version: string | undefined, testedVersion: string, record: BackendProbe | undefined,
): "verified" | "failed" | "unverified" {
  if (version === undefined) return "unverified";
  if (version === testedVersion) return "verified";
  if (record?.version !== version) return "unverified";
  return record.ok === true ? "verified" : record.ok === false ? "failed" : "unverified";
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
    const probes = readProbes(stateDir);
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
    // Results for another version say nothing about this one.
    const kept = previous?.version === version ? previous : undefined;
    probes[backend] = { ...kept, ...changes, version, at: Date.now() };
  });
}

export function recordHerdr(stateDir: string, wrapper: string, label: string, ok: boolean): Promise<void> {
  return update(stateDir, (probes) => {
    const labels = probes.herdr?.wrapper === wrapper ? probes.herdr.labels : {};
    probes.herdr = { wrapper, at: Date.now(), labels: { ...labels, [label]: ok } };
  });
}
