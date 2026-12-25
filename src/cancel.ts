// `agent-mcp runs cancel` (cli:7): a request file in the run's folder. Only the server that owns the run acts on it.
import { lstat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const requestPath = (stateDir: string, id: string) => join(stateDir, "runs", id, "cancel");
const isRequest = async (path: string) => (await lstat(path)).isFile();

/** False when the request cannot be made, or something other than an earlier request has its name. */
export async function requestCancel(stateDir: string, id: string): Promise<boolean> {
  const path = requestPath(stateDir, id);
  return writeFile(path, "", { flag: "wx", mode: 0o600 }).then(() => true, () => isRequest(path).catch(() => false));
}

/** True when there was a request and this call removed it, so one request acts once. */
export async function takeCancel(stateDir: string, id: string): Promise<boolean> {
  const path = requestPath(stateDir, id);
  try {
    if (!await isRequest(path)) return false;
    await unlink(path);
    return true;
  } catch {
    return false;
  }
}
