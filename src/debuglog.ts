import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

export const DEBUG_LOG_LIMIT = 1024 * 1024;
export const DEBUG_ENTRY_LIMIT = 4096;

export type DebugEntry = {
  t: number;
  site: string;
  run_id?: string;
  error: string;
};

const LOG_NAME = "debug.log";
const ROTATED_NAME = "debug.log.1";

/** A prompt this long is replaced wherever it appears, as for structured output (#59); a shorter one is common text. */
const SECRET_MIN = 32;

function formatError(error: unknown, secret?: string): string {
  let text = error instanceof Error
    ? `${error.constructor?.name || "Error"}: ${error.message}`
    : `non-Error ${typeof error}`;
  if (secret && secret.length >= SECRET_MIN) text = text.replaceAll(secret, "[redacted]");
  if (text.length <= DEBUG_ENTRY_LIMIT) return text;
  let end = DEBUG_ENTRY_LIMIT - 1;
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

async function writeAll(handle: FileHandle, buf: Buffer): Promise<void> {
  for (let offset = 0; offset < buf.length; ) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    if (!bytesWritten) break;
    offset += bytesWritten;
  }
}

export async function debugLog(
  stateDir: string,
  site: string,
  error: unknown,
  run_id?: string,
  /** The run's prompt, replaced in the message when it is long enough to be told from common text. */
  secret?: string,
): Promise<void> {
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const logPath = join(stateDir, LOG_NAME);
    const rotatedPath = join(stateDir, ROTATED_NAME);
    const entry: DebugEntry = {
      t: Date.now(),
      site,
      ...(run_id === undefined ? {} : { run_id }),
      error: formatError(error, secret),
    };
    const buf = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");

    try {
      const st = await lstat(logPath);
      if (st.isFile() && st.size > 0 && st.size + buf.length > DEBUG_LOG_LIMIT) {
        // The archived generation keeps owner-only access too.
        if ((st.mode & 0o7777) !== 0o600) await chmod(logPath, 0o600);
        await rename(logPath, rotatedPath);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
    }

    const flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK;
    const handle = await open(logPath, flags, 0o600);
    try {
      const st = await handle.stat();
      if (!st.isFile()) return;
      if ((st.mode & 0o7777) !== 0o600) {
        await handle.chmod(0o600);
      }
      await writeAll(handle, buf);
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort: debugLog never throws.
  }
}

function parseEntry(line: string): DebugEntry | undefined {
  if (!line.trim()) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    !Object.hasOwn(obj, "t") || typeof obj.t !== "number" || !Number.isFinite(new Date(obj.t).getTime()) ||
    !Object.hasOwn(obj, "site") || typeof obj.site !== "string" ||
    !Object.hasOwn(obj, "error") || typeof obj.error !== "string"
  ) {
    return undefined;
  }
  if (Object.hasOwn(obj, "run_id") && obj.run_id !== undefined) {
    if (typeof obj.run_id !== "string") return undefined;
    return { t: obj.t, site: obj.site, run_id: obj.run_id, error: obj.error };
  }
  return { t: obj.t, site: obj.site, error: obj.error };
}

async function readLogFile(path: string): Promise<DebugEntry[]> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return [];
  }
  let content: string;
  try {
    if (!(await handle.stat()).isFile()) return [];
    content = await handle.readFile("utf8");
  } catch {
    return [];
  } finally {
    await handle.close();
  }
  const entries: DebugEntry[] = [];
  for (const line of content.split("\n")) {
    const parsed = parseEntry(line);
    if (parsed) entries.push(parsed);
  }
  return entries;
}

export async function readDebugLog(stateDir: string): Promise<DebugEntry[]> {
  const older = await readLogFile(join(stateDir, ROTATED_NAME));
  const current = await readLogFile(join(stateDir, LOG_NAME));
  return [...older, ...current];
}
