import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BatchRecord, Meta } from "./run-schemas.ts";

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function atomicMeta(dir: string, meta: Meta | BatchRecord, filename = "meta.json"): Promise<void> {
  const temp = join(dir, `${randomUUID()}.tmp`);
  await writeFile(temp, JSON.stringify(meta), { mode: 0o600 });
  await rename(temp, join(dir, filename));
}

/** The index of active runs (#37): one empty file per accepted run, so a status line reads only these. */
export async function markActive(stateDir: string, id: string): Promise<void> {
  const dir = join(stateDir, "active");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, id), "", { flag: "wx", mode: 0o600 });
}

export async function clearActive(stateDir: string, id: string): Promise<void> {
  await unlink(join(stateDir, "active", id)).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}
