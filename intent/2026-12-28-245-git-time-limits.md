---
status: approved
issue: 245
author: olafkfreund
---

# Intent: a git command that hangs cannot hold agent-mcp, and is never read as an answer

Line numbers are at bab8e1e. The items under Problem were checked in the code; items 2 to 5 come from Codex's review of an earlier plan.

## Problem

1. **Most git commands have no time limit.** The shared helper can take one (`src/policy.ts:230`), but almost no caller
   passes it. A hung filesystem or a stuck filter then holds a run, its queue slot or a cleanup forever. So do the diffs
   in `src/diff.ts:93`, `:127` and `:146`.
2. **Cleanup's patch code blocks the whole process.** It calls git synchronously (`src/worktree-patches.ts:14`). While
   that hangs, the server answers nothing, for any run.
3. **Some callers read any failure as an answer.** That is wrong today for a git that fails for another reason, and a time
   limit would make it more common:
   - Creating a worktree ignores a failed lookup of the base branch's name (`src/worktrees.ts:87`, `:203`). The record
     then has no base, so cleanup accepts a merge into any other branch as proof (`:514`), and can remove a worktree whose
     work never reached its base.
   - A failed lookup of the repository's top folder means "no project policy" (`src/project.ts:91`), so a restrictive
     `.agent-mcp.json` is not applied.
   - The snapshot reads a failed `check-ignore` as "not ignored" (`src/policy.ts:391`).
   - The Codex adapter reads a failed repository check as "not a repository" (`src/backends/codex.ts:812`).
4. **A stopped diff can look complete.** If git has ended but a program it started still holds the output, stopping the
   wait leaves exit code 0, and part of a diff would be stored as the whole one (`src/diff.ts:109`).
5. **Not every command may be killed.** `worktree remove`, `worktree move` and branch deletion can leave a half-removed
   worktree when stopped halfway.

## Proposed outcome

- **O1.** A git command that hangs during a run, an admission check or a diff ends within a fixed time, and the caller gets a
  clear failure.
- **O2.** While git hangs in a cleanup, the server still answers other calls, and the worktree is kept.
- **O3.** A git command that failed or was stopped is never read as "merged", "no policy", "unchanged", "not ignored" or
  "not a repository".
- **O4.** A diff that was stopped by the time limit is never stored.
- **O5.** A healthy but slow repository still works: large snapshots and new worktrees get enough time.

## Affected users and systems

Everyone who runs agent-mcp, on Linux and macOS. The code for admission, project policy, snapshots, diffs, the Codex
adapter, and creating and cleaning worktrees.

## Constraints

- Must not remove or change a worktree on less proof than today.
- Must not kill a command that changes a worktree or deletes a branch halfway.
- Records and journals already on disk must keep working, a worktree record without a base included.
- No new dependency.

## Open questions

1. **How long?** Suggested: 60 seconds for reads and diffs, 10 minutes for snapshots and creating a worktree.
2. **Should the limits be a config setting?** Suggested: no, until someone needs it.
3. **What about worktrees already recorded without a base?** Suggested: leave them as they are. A base chosen as a plain commit has none either, so the two
   cannot be told apart.
