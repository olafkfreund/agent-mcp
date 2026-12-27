import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { mapPool, READ_CONCURRENCY, readJson } from "./run-store.ts";
import { inside } from "./worktrees.ts";

type Tree = { path?: unknown; common_dir?: unknown };

/**
 * Whether a run belongs to `dir`: it ran inside it, or in a worktree agent-mcp made of the repository at it, for this
 * run or another. Undefined when the run's own worktree record cannot be read and nothing else matched.
 */
export async function inProject(stateDir: string, dir: string) {
  const root = await realpath(dir).catch(() => resolve(dir));
  const records = join(stateDir, "worktrees");
  let listed = true;
  const names = (await readdir(records).catch((error: NodeJS.ErrnoException) => {
    listed = error.code === "ENOENT";
    return [] as string[];
  })).filter((name) => name.endsWith(".json"));
  // By run id: null for a record that cannot be read, undefined for one that went away since the listing.
  const trees = new Map(await mapPool(names, READ_CONCURRENCY, async (name) =>
    [name.slice(0, -".json".length), await readJson<Tree | null>(join(records, name)).catch(() => null)] as const));
  const made = (tree: Tree | null | undefined) => tree?.common_dir === join(root, ".git");
  // By path too: a chained review and a resumed run work in a worktree another run created.
  const roots = [root, ...[...trees.values()].flatMap((tree) => made(tree) && typeof tree?.path === "string" ? [tree.path] : [])];
  return ({ run_id, worktree, request }: { run_id: string; worktree?: unknown; request?: { cwd?: unknown } }): boolean | undefined => {
    const cwd = request?.cwd;
    if (typeof cwd === "string" && isAbsolute(cwd) && roots.some((path) => resolve(cwd) === path || inside(path, cwd))) return true;
    if (!worktree) return false;
    const own = trees.get(run_id);
    return made(own) || (own === null || !listed ? undefined : false);
  };
}
