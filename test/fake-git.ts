import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { gitLimits } from "../src/policy.ts";

/** What the fake git does in place of a call: never answer, or exit 0 while a child still holds the output. */
export const HANG = "exec sleep 8";
export const LATE = "sleep 5 & exit 0";

/**
 * Puts a git first in PATH that runs the shell `action` on each call whose arguments hold `words`, and is git otherwise.
 * Returns how to put the real one back; the end of the test does so too.
 */
export function fakeGit(t: TestContext, words: string, action: string): () => void {
  const bin = mkdtempSync(join(tmpdir(), "agent-mcp-fake-git-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const path = process.env.PATH;
  const restore = () => { process.env.PATH = path; };
  t.after(() => { restore(); rmSync(bin, { recursive: true, force: true }); });
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${words} "*) ${action};; esac\nexec '${real}' "$@"\n`, { mode: 0o700 });
  process.env.PATH = `${bin}:${path}`;
  return restore;
}

const defaults = { ...gitLimits };

/** Lowers the limits for one test, also in several calls. `read` stays far above a healthy git on a busy machine. */
export function lowLimits(t: TestContext, limits: Partial<typeof gitLimits>): void {
  t.after(() => { Object.assign(gitLimits, defaults); });
  Object.assign(gitLimits, limits);
}
