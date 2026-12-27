import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BatchRecord, Meta } from "./run-schemas.ts";

/** How many run records one pass reads at once. */
export const READ_CONCURRENCY = 16;

/** Waits for every task to settle, then rethrows the first failure: no reap or read is left running behind an error. */
export async function settleAll(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}

export async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R | undefined>): Promise<R[]> {
  const results = Array.from<R | undefined>({ length: items.length });
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await settleAll(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results.filter((item): item is R => item !== undefined);
}

/** No file at that path: nothing there, or a file where one of its folders should be. */
export function isMissing(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function missingFile(error: unknown): undefined {
  if (!isMissing(error)) throw error;
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/** `flush`: on the disk before the rename, so a power loss cannot leave an empty record. One disk sync per call. */
export async function atomicMeta(dir: string, meta: Meta | BatchRecord, filename = "meta.json", flush = false): Promise<void> {
  const temp = join(dir, `${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(meta), { mode: 0o600, flush });
    await rename(temp, join(dir, filename));
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

/**
 * The index of active runs (#37): one empty file per accepted run, so a status line reads only these. A full
 * reconcile scans `runs/` and still finds an unmarked run; the indexed pass reads only marked runs, and nothing
 * re-creates a lost marker. Markers are named by run id and removed by name, so they assume ids are never reused (#185).
 */
export async function markActive(stateDir: string, id: string): Promise<void> {
  const dir = join(stateDir, "active");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, id), "", { flag: "wx", mode: 0o600 });
}

/** Removes the marker by name: it cannot tell an old run's marker from a new one with the same id (#185). */
export async function clearActive(stateDir: string, id: string): Promise<void> {
  await unlink(join(stateDir, "active", id)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

export async function readNewLines(
  path: string, cursor: { offset: number; partial: Buffer }, onLine: (raw: string) => void, signal?: AbortSignal, limit?: number,
): Promise<void> {
  const file = await open(path, "r");
  try {
    const size = limit ?? (await file.stat()).size;
    const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(0, size - cursor.offset)));
    let partial = cursor.partial.length ? [cursor.partial] : [];
    while (cursor.offset < size && !signal?.aborted) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - cursor.offset), cursor.offset);
      if (!bytesRead || signal?.aborted) break;
      cursor.offset += bytesRead;
      const bytes = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        const fragment = bytes.subarray(start, end);
        onLine((partial.length ? Buffer.concat([...partial, fragment]) : fragment).toString("utf8"));
        partial = [];
        start = end + 1;
      }
      if (start < bytesRead) partial.push(Buffer.from(bytes.subarray(start)));
    }
    cursor.partial = partial.length === 1 ? partial[0] : Buffer.concat(partial);
  } finally {
    await file.close();
  }
}
