import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Usage } from "./backends/types.ts";
import { parsed } from "./report.ts";
import { tokenFields } from "./run-schemas.ts";

/** The sum per field; a field neither side observed stays absent, so nothing becomes a false zero. */
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a && !b) return undefined;
  const sum: Usage = {};
  for (const key of tokenFields) {
    const seen = [a?.[key], b?.[key]].filter((value): value is number => Number.isFinite(value));
    if (seen.length) sum[key] = seen.reduce((total, value) => total + value);
  }
  return sum;
}

// shortcut: only the log's last 256 KiB is read; read it in chunks if a dead run's usage is found further back.
const TAIL = 256 * 1024;

/** The newest usage an events log reported, for a run no outcome arrived for. Never fails. */
export async function loggedUsage(path: string): Promise<Usage | undefined> {
  try {
    // Not blocking, as a pipe would, and not through a link.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) return;
      const { size } = info;
      const start = Math.max(0, size - TAIL);
      const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
      const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
      // A tail that starts inside the file starts with a fragment.
      if (start) lines.shift();
      for (const line of lines.reverse()) {
        const event = parsed(line);
        if (event?.type === "usage") return addUsage(event.usage as Usage | undefined, undefined);
      }
    } finally {
      await file.close();
    }
  } catch {
    // Accounting must not stop a reap.
  }
}
