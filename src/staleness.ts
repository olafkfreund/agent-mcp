// Detects that the launcher on PATH now resolves elsewhere: agent-mcp was upgraded under a running server.
import { resolveOnPath } from "./binary.ts";

export function staleness(
  { name, env = process.env, ttlMs = 30_000, now = Date.now }:
    { name: string; env?: NodeJS.ProcessEnv; ttlMs?: number; now?: () => number },
): { stale(): boolean } {
  const first = resolveOnPath(name, env);
  let checked = now();
  let stale = false;
  return {
    stale() {
      if (!first || stale) return stale;
      if (now() - checked >= ttlMs) {
        checked = now();
        const current = resolveOnPath(name, env);
        // A launcher that vanished mid-upgrade is not evidence of a new one.
        stale = current !== undefined && current !== first;
      }
      return stale;
    },
  };
}
