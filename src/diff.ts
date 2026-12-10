import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rename, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { gitEnv } from "./git-env.ts";
import { GIT_SAFE, type Snapshot } from "./policy.ts";
import type { ResultFields } from "./run-schemas.ts";

const exec = promisify(execFile);

const DIFF_CAP = 1_048_576;

/**
 * Runs argv and publishes at most DIFF_CAP bytes of its stdout to `file` (0600, via a temp file and rename).
 * Cutting the output kills the child and still counts as success; any other failure leaves no file (#33).
 */
export async function captureDiff(argv: string[], file: string, env: NodeJS.ProcessEnv = gitEnv()): Promise<boolean> {
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    const child = spawn(argv[0]!, argv.slice(1), { env, stdio: ["ignore", "pipe", "ignore"] });
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
    child.stdout.on("data", (chunk: Buffer) => {
      if (cut) return;
      // Overflow shows on the first extra byte, so exactly DIFF_CAP bytes is kept whole.
      if (chunk.length > DIFF_CAP - size) {
        chunks.push(chunk.subarray(0, DIFF_CAP - size));
        cut = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    const [code, signal] = await closed;
    // Publish only a clean exit, or the kill this function sent after cutting the output.
    const clean = code === 0 && signal === null;
    if (!clean && !(cut && signal === "SIGKILL")) return false;
    const body = Buffer.concat(cut ? [...chunks, Buffer.from("\n# agent-mcp: diff truncated at 1 MiB\n")] : chunks);
    await writeFile(temp, body, { mode: 0o600, flag: "wx" });
    await rename(temp, file);
    return true;
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    return false;
  }
}

export async function changedFiles(cwd: string, before: Snapshot, after: Snapshot): Promise<ResultFields["changed_files"]> {
  if (before.workspace_unverified || after.workspace_unverified || before.tree === after.tree) return [];
  const env = gitEnv();
  const { stdout } = await exec("git", [
    "-C", cwd, ...GIT_SAFE, "diff", "--name-status", "-z", "--no-ext-diff", "-M", before.tree, after.tree, "--",
  ], { env });
  const fields = stdout.split("\0");
  const files: ResultFields["changed_files"] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    const path = fields[i++];
    files.push(/^[RC]/.test(status) ? { status, from: path, path: fields[i++] } : { status, path });
  }
  return files;
}
