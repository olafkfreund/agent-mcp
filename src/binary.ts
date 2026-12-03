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

/** A bare name looked up on `env.PATH`, as its real path. */
export function resolveOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let found: string | undefined;
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (isAbsolute(directory)) found ??= executable(join(directory, name));
  }
  return found;
}

/**
 * Resolves a configured binary once: an absolute path, or a bare name looked up on the server's PATH.
 * A relative path is refused, because it would depend on the working directory.
 */
export function pinnedBinary(configured: string, env: NodeJS.ProcessEnv = process.env): () => string {
  let pinned: string | undefined;
  return () => {
    // A pinned file that was deleted (e.g. an upgrade) is looked up again.
    if (pinned && !existsSync(pinned)) pinned = undefined;
    if (pinned) return pinned;
    if (isAbsolute(configured)) {
      pinned = executable(configured);
    } else if (!configured.includes("/")) {
      pinned = resolveOnPath(configured, env);
    }
    if (!pinned) throw new Error("backend binary not found");
    return pinned;
  };
}
