import { readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readJson } from "./run-store.ts";
import { inside } from "./worktrees.ts";

/** Whether a record belongs to `dir`: it ran inside it, or in a worktree agent-mcp made of the repository at it. */
export async function inProject(stateDir: string, dir: string) {
  const root = await realpath(dir).catch(() => resolve(dir));
  const records = join(stateDir, "worktrees");
  const names = (await readdir(records).catch(() => [])).filter((name) => name.endsWith(".json"));
  const made = await Promise.all(names.map((name) =>
    readJson<{ path?: unknown; common_dir?: unknown } | null>(join(records, name)).catch(() => undefined)));
  // By path, not by run id: a chained review and a resumed run work in a worktree another run created.
  const roots = [root, ...made.flatMap((tree) =>
    tree?.common_dir === join(root, ".git") && typeof tree.path === "string" ? [tree.path] : [])];
  return ({ request }: { request?: { cwd?: unknown } }) => {
    const cwd = request?.cwd;
    return typeof cwd === "string" && roots.some((path) => cwd === path || inside(path, cwd));
  };
}
