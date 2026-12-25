import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * Preview tokens for `runs prune` and `worktree clean` (#178): a preview lists what it would remove and writes a
 * token bound to that list; `--confirm <token>` uses the token once and removes only those items.
 */

export const CLEANUP_TOKEN_MS = 600_000;
const SKEW_MS = 60_000;
const DIR = "cleanup-previews";
const UNKNOWN = "token unknown, used or expired";

export type CleanupKind = "runs-prune" | "worktree-clean";

const json = z.json();
export const cleanupTokenSchema = z.strictObject({
  kind: z.enum(["runs-prune", "worktree-clean"]),
  created_at: z.iso.datetime(),
  items: z.array(z.record(z.string(), json)).min(1),
});
export type CleanupToken = z.infer<typeof cleanupTokenSchema>;

/** A saved config preview, as configure.ts writes it and the prune reads it. */
export const previewSchema = z.strictObject({
  // Keep the exact JSON patch, including keys Zod strips when parsing a record.
  patch: z.unknown().refine((value) => json.safeParse(value).success, "expected a JSON value"),
  sha256_of_base_bytes: z.string().regex(/^[0-9a-f]{64}$/),
  loosening: z.array(z.string()),
  created_at: z.iso.datetime(),
});

/** Writes a token for these items and returns its id. */
export async function saveCleanupToken(
  stateDir: string, kind: CleanupKind, items: Record<string, unknown>[], now = Date.now(),
): Promise<string> {
  const token = cleanupTokenSchema.parse({ kind, created_at: new Date(now).toISOString(), items });
  const directory = join(stateDir, DIR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("invalid cleanup preview directory");
  await chmod(directory, 0o700);
  const id = randomUUID();
  await writeFile(join(directory, `${id}.json`), JSON.stringify(token), { mode: 0o600, flag: "wx" });
  return id;
}

/**
 * Uses a token once. The file is opened without following a symlink and unlinked before it is read: only the
 * caller whose unlink succeeds gets the token, so two confirms at once can't both act on it. A refused use
 * (wrong kind, expired) has still used the token.
 */
export async function useCleanupToken(
  stateDir: string, id: string, kind: CleanupKind, now = Date.now(),
): Promise<{ token: CleanupToken } | { reason: string }> {
  if (!z.uuidv4().safeParse(id).success) return { reason: UNKNOWN };
  const directory = join(stateDir, DIR);
  const path = join(directory, `${id}.json`);
  try {
    if (!(await lstat(directory)).isDirectory()) return { reason: UNKNOWN };
  } catch {
    return { reason: UNKNOWN };
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { reason: UNKNOWN };
  }
  try {
    const opened = await handle.stat();
    const named = await lstat(path);
    if (!opened.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) return { reason: UNKNOWN };
    await unlink(path);
    const parsed = cleanupTokenSchema.safeParse(JSON.parse(await handle.readFile("utf8")));
    if (!parsed.success) return { reason: UNKNOWN };
    const age = now - Date.parse(parsed.data.created_at);
    if (age < -SKEW_MS || age > CLEANUP_TOKEN_MS) return { reason: UNKNOWN };
    if (parsed.data.kind !== kind) return { reason: `token is for ${parsed.data.kind}` };
    return { token: parsed.data };
  } catch {
    // Lost the unlink race, or an unreadable file: the same answer as a missing token.
    return { reason: UNKNOWN };
  } finally {
    await handle.close();
  }
}

/** Whether a token file's record is past its lifetime, for the prune pass. */
export function cleanupTokenExpired(record: unknown, now = Date.now()): boolean {
  const parsed = cleanupTokenSchema.safeParse(record);
  return parsed.success && now - Date.parse(parsed.data.created_at) > CLEANUP_TOKEN_MS;
}

export type PutBack = { ok: true } | { left: string };

async function leftIfPresent(claim: string): Promise<PutBack> {
  try {
    await lstat(claim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
  }
  return { left: claim };
}

/** Moves a claimed file back to its path without replacing anything there. */
export async function putBackFile(claim: string, path: string): Promise<PutBack> {
  try {
    try {
      await link(claim, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const claimed = await lstat(claim);
      const named = await lstat(path);
      if (claimed.dev !== named.dev || claimed.ino !== named.ino) return { left: claim };
    }
    await unlink(claim);
    return { ok: true };
  } catch {
    return leftIfPresent(claim);
  }
}

/** Moves a claimed folder back when the path is free. */
export async function putBackDir(claim: string, path: string): Promise<PutBack> {
  // The claim holds what was renamed, which may not be a folder: never rename a file over a path.
  const claimed = await lstat(claim).catch(() => undefined);
  if (!claimed) return leftIfPresent(claim);
  if (!claimed.isDirectory()) return putBackFile(claim, path);
  try {
    await lstat(path);
    return leftIfPresent(claim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return leftIfPresent(claim);
  }
  try {
    // shortcut: an empty folder created after lstat can be replaced, until Node fs exposes RENAME_NOREPLACE.
    await rename(claim, path);
    return { ok: true };
  } catch {
    return leftIfPresent(claim);
  }
}
