import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readJson } from "./run-store.ts";
import { inside } from "./worktrees.ts";

/** Whether a record belongs to `dir`: it ran inside it, or in a worktree of the repository at it. */
export async function inProject(stateDir: string, dir: string) {
  const root = await realpath(dir).catch(() => resolve(dir));
  const git = join(root, ".git");
  return async ({ run_id, request }: { run_id: string; request: { cwd: string } }) => {
    if (request.cwd === root || inside(root, request.cwd)) return true;
    const worktree = await readJson<{ common_dir?: unknown }>(join(stateDir, "worktrees", `${run_id}.json`)).catch(() => undefined);
    return worktree?.common_dir === git;
  };
}
