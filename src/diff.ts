import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import type { ReviewTarget } from "./backends/types.ts";
import { gitEnv } from "./git-env.ts";
import { execGit, GIT_SAFE, gitLimits, type Snapshot } from "./policy.ts";
import type { DiffSize, ResultFields } from "./run-schemas.ts";

const DIFF_CAP = 1_048_576;

export const REVIEW_DIFF_CAP = 200_000;
type ReviewStep = "rev-parse" | "merge-base" | "diff" | "show" | "ls-files";

function reviewGit(cwd: string, step: ReviewStep, args: string[], cap = REVIEW_DIFF_CAP) {
  return new Promise<{ text: string; length: number }>((resolve, reject) => {
    const fail = (status: string | number) => reject(new Error(`review_diff_failed: ${step} ${status}`));
    let child;
    try {
      child = spawn("git", ["-C", cwd, ...GIT_SAFE, step, ...args], {
        env: { ...gitEnv(), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      fail(1);
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      fail("timeout");
    }, 60_000);
    let text = "";
    let length = 0;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (length < cap) text += chunk.slice(0, cap - length);
      length += chunk.length;
    });
    child.once("error", () => { clearTimeout(timer); fail(1); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ text, length });
      else fail(signal ?? code ?? 1);
    });
  });
}

export async function reviewDiff(cwd: string, target: ReviewTarget): Promise<string> {
  const ref = target === "uncommitted" ? "HEAD" : target.slice(target.indexOf(":") + 1);
  if (ref.startsWith("-")) throw new Error("review_diff_failed: ref 1");
  const resolved = await reviewGit(cwd, "rev-parse", ["--verify", "--quiet", "--end-of-options", ref + "^{commit}"]);
  let sha = resolved.text.trimEnd();
  if (target.startsWith("base:")) {
    sha = (await reviewGit(cwd, "merge-base", ["HEAD", sha])).text.trimEnd();
  }
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color", "-M"];
  let { text, length } = target.startsWith("commit:")
    ? await reviewGit(cwd, "show", ["--format=medium", "--no-notes", "--no-show-signature", ...flags, sha, "--", "."])
    : await reviewGit(cwd, "diff", [...flags, sha, "--", "."]);
  if (!target.startsWith("commit:")) {
    const heading = "Untracked files (content not included):\n";
    const remaining = REVIEW_DIFF_CAP - text.length;
    const names = await reviewGit(cwd, "ls-files", ["--others", "--exclude-standard", "-z", "--", "."],
      Math.max(0, remaining - heading.length));
    if (names.length) {
      text += heading.slice(0, remaining) + names.text.replaceAll("\0", "\n");
      length += heading.length + names.length;
    }
  }
  if (length > REVIEW_DIFF_CAP) {
    const end = text.lastIndexOf("\n") + 1;
    return text.slice(0, end) + `agent-mcp: diff cut at 200,000 of ${length} characters`;
  }
  return text || `agent-mcp: the diff for ${target} is empty`;
}

/** Two trees are compared whole, whatever `diff.relative` or `diff.ignoreSubmodules` the user has set (#222). */
export const WHOLE_TREE = ["--no-relative", "--ignore-submodules=none"];

/**
 * Runs argv and publishes at most DIFF_CAP bytes of its stdout to `file` (0600, via a temp file and rename).
 * Cutting the output kills the child and still counts as success; any other failure leaves no file (#33), and so does
 * an end after the time limit, whatever the exit code (#245).
 */
export async function captureDiff(argv: string[], file: string, env: NodeJS.ProcessEnv = gitEnv()): Promise<boolean> {
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    const limit = gitLimits.read;
    const began = performance.now();
    let late = false;
    const child = spawn(argv[0]!, argv.slice(1), { env, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
      child.stdout.destroy();
    }, limit);
    const closed = (once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>).finally(() => clearTimeout(timer));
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
    if (late || performance.now() - began >= limit) return false;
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

/** `objects`: the environment both snapshots were taken with (scratchObjects). */
export async function changedFiles(
  cwd: string, before: Snapshot, after: Snapshot, objects?: Record<string, string>,
): Promise<ResultFields["changed_files"]> {
  if (before.workspace_unverified || after.workspace_unverified || before.tree === after.tree) return [];
  const env = { ...gitEnv(), ...objects };
  const stdout = await execGit([
    "-C", cwd, ...GIT_SAFE, "diff", "--name-status", "-z", "--no-ext-diff", ...WHOLE_TREE, "-M", before.tree, after.tree, "--",
  ], { env, maxBuffer: 64 * 1024 ** 2 });
  const fields = stdout.split("\0");
  const files: ResultFields["changed_files"] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    const path = fields[i++];
    files.push(/^[RC]/.test(status) ? { status, from: path, path: fields[i++] } : { status, path });
  }
  return files;
}

/** The line counts of the whole change and the size of the stored diff; undefined on any failure (features-caller:7). */
export async function diffSize(
  cwd: string, before: Snapshot, after: Snapshot, file: string, objects?: Record<string, string>,
): Promise<DiffSize | undefined> {
  if (before.workspace_unverified || after.workspace_unverified) return;
  try {
    const stdout = await execGit([
      "-C", cwd, ...GIT_SAFE, "diff", "--shortstat", "--no-ext-diff", ...WHOLE_TREE, "-M", before.tree, after.tree, "--",
    ], { env: { ...gitEnv(), ...objects, LC_ALL: "C" } });
    const { size } = await stat(file);
    // git leaves out a part that is zero.
    const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(stdout)?.[1] ?? 0);
    return { added: count("insertion"), deleted: count("deletion"), bytes: size, ...(size > DIFF_CAP && { cut: true as const }) };
  } catch {
    return;
  }
}
