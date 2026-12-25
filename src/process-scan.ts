// Sync on purpose: a host can have millions of fds to read, and one await each made a scan take a minute.
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";

export type ScanTreeResult =
  | { ok: true }
  | { refuse: "in use by a process" | "cannot check processes" };

const IN_USE: ScanTreeResult = { refuse: "in use by a process" };
const CANNOT_CHECK: ScanTreeResult = { refuse: "cannot check processes" };

function isVanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

// The kernel won't let us inspect this process (non-dumpable, extra capabilities, another user namespace):
// it is not seen, by owner decision (#182 spec, process check).
function isHidden(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

function stripDeleted(rawPath: string): string {
  return rawPath.endsWith(" (deleted)") ? rawPath.slice(0, -" (deleted)".length) : rawPath;
}

function pathInTree(rawPath: string, treePath: string, treePrefix: string): boolean {
  const p = stripDeleted(rawPath);
  return p === treePath || p.startsWith(treePrefix);
}

function checkMountinfo(content: string, procRoot: string): boolean {
  const target = procRoot === "/" ? "/" : procRoot.replace(/\/+$/, "");
  let mount: { fsType: string; mountOptions: string; superOptions: string } | undefined;

  for (const line of content.split("\n")) {
    const sepIdx = line.indexOf(" - ");
    if (sepIdx === -1) continue;
    const before = line.slice(0, sepIdx).split(" ");
    const after = line.slice(sepIdx + 3).split(" ");
    if (before.length < 6 || after.length < 3) continue;
    if (unescapeMountPath(before[4]) !== target) continue;
    mount = { fsType: after[0], mountOptions: before[5], superOptions: after[2] };
  }

  if (!mount || mount.fsType !== "proc") return false;

  const options = [...mount.mountOptions.split(","), ...mount.superOptions.split(",")];
  for (const opt of options) {
    if (opt === "subset=pid") return false;
    if (opt.startsWith("hidepid=")) {
      const val = opt.slice("hidepid=".length);
      if (val !== "0" && val !== "off") return false;
    }
  }
  return true;
}

/**
 * Scan the other same-uid processes we may inspect in procfs, once, for any holder of each path
 * (cwd, root, open fd, or writable memory mapping). An error in the walk leaves every path not yet found
 * in use as "cannot check processes".
 */
export async function scanTrees(
  paths: string[],
  opts?: { procRoot?: string; uid?: number },
): Promise<Map<string, ScanTreeResult>> {
  const results = new Map<string, ScanTreeResult>(paths.map((path) => [path, CANNOT_CHECK]));
  if (process.platform !== "linux") return results;
  const currentUid = process.getuid?.();
  if (currentUid === undefined) return results;
  const uid = opts?.uid ?? currentUid;
  const procRoot = opts?.procRoot ?? "/proc";

  const undecided = new Map<string, { treePath: string; treePrefix: string }>();
  for (const path of results.keys()) {
    try {
      const treePath = realpathSync(path);
      undecided.set(path, { treePath, treePrefix: treePath === "/" ? "/" : `${treePath}/` });
    } catch { /* This path alone cannot be checked. */ }
  }
  if (!undecided.size) return results;
  /** Marks the paths that `target` lies in as in use; true once every path is decided. */
  const allDecided = (target: string): boolean => {
    for (const [path, { treePath, treePrefix }] of undecided) {
      if (!pathInTree(target, treePath, treePrefix)) continue;
      results.set(path, IN_USE);
      undecided.delete(path);
    }
    return !undecided.size;
  };

  let mountinfo: string;
  try {
    mountinfo = readFileSync(join(procRoot, "self", "mountinfo"), "utf8");
  } catch {
    return results;
  }
  if (!checkMountinfo(mountinfo, procRoot)) return results;

  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return results;
  }

  pids: for (const entry of entries) {
    if (!/^\d+$/.test(entry) || entry === String(process.pid)) continue;
    const pidDir = join(procRoot, entry);

    let st;
    try {
      st = lstatSync(pidDir);
    } catch (error) {
      if (isVanished(error)) continue;
      return results;
    }
    if (!st.isDirectory() || st.uid !== uid) continue;

    for (const link of ["cwd", "root"]) {
      let target: string;
      try {
        target = readlinkSync(join(pidDir, link));
      } catch (error) {
        if (isVanished(error)) continue;
        if (isHidden(error)) continue pids;
        return results;
      }
      if (allDecided(target)) return results;
    }

    let fds: string[] | undefined;
    try {
      fds = readdirSync(join(pidDir, "fd"));
    } catch (error) {
      if (isHidden(error)) continue;
      if (!isVanished(error)) return results;
    }
    if (fds) {
      for (const fd of fds) {
        let target: string;
        try {
          target = readlinkSync(join(pidDir, "fd", fd));
        } catch (error) {
          if (isVanished(error)) continue;
          if (isHidden(error)) continue pids;
          return results;
        }
        if (allDecided(target)) return results;
      }
    }

    let maps: string | undefined;
    try {
      maps = readFileSync(join(pidDir, "maps"), "utf8");
    } catch (error) {
      if (isHidden(error)) continue;
      if (!isVanished(error)) return results;
    }
    if (maps) {
      for (const line of maps.split("\n")) {
        const match = /^\S+\s+(\S+)\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line);
        // The kernel writes a newline in a mapped path as "\012": check the decoded form too (#182 diff review).
        if (match && match[1].includes("w") && (allDecided(match[2])
          || allDecided(match[2].replaceAll("\\012", "\n")))) {
          return results;
        }
      }
    }
  }

  for (const path of undecided.keys()) results.set(path, { ok: true });
  return results;
}

/** `scanTrees()` for one path. */
export async function scanTree(path: string, opts?: { procRoot?: string; uid?: number }): Promise<ScanTreeResult> {
  return (await scanTrees([path], opts)).get(path)!;
}
