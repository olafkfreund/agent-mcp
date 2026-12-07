// A backend binary is pinned to one real file, so the version that is checked is the program that runs.
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

function executable(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    if (!statSync(real).isFile()) return;
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    return;
  }
}

/** Which file is at `path` now: a file replaced at the same path (an in-place update) is another program (#59). */
export function fileIdentity(path: string): string | undefined {
  try {
    const { dev, ino, size, mtimeMs } = statSync(path);
    return `${dev}:${ino}:${size}:${mtimeMs}`;
  } catch {
    return;
  }
}

/** A bare name looked up on `env.PATH`, as its real path. */
export function resolveOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let found: string | undefined;
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (isAbsolute(directory)) found ??= executable(join(directory, name));
  }
  return found;
}

/**
 * Resolves a configured binary: an absolute path to its real file, or a bare name on the server's PATH. Both are looked
 * up again at most every 5 s, so a self-updated backend or a repointed symlink is followed (#59, #63). A relative path
 * is refused: it would depend on the cwd.
 */
export function pinnedBinary(
  configured: string, env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now,
): () => string {
  const bare = !isAbsolute(configured) && !configured.includes("/");
  let pinned: string | undefined;
  let lookedUpAt = 0;
  return () => {
    // A pinned file that was deleted (e.g. an upgrade) is looked up again.
    if (pinned && !existsSync(pinned)) pinned = undefined;
    if (pinned && now() - lookedUpAt < 5_000) return pinned;
    if (isAbsolute(configured)) {
      pinned = executable(configured);
      lookedUpAt = now();
    } else if (bare) {
      pinned = resolveOnPath(configured, env);
      lookedUpAt = now();
    }
    if (!pinned) throw new Error("backend binary not found");
    return pinned;
  };
}
