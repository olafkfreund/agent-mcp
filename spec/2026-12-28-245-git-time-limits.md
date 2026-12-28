---
status: approved
issue: 245
intent: intent/2026-12-28-245-git-time-limits.md
---

# Spec: a git command that hangs cannot hold agent-mcp, and is never read as an answer

**Correction to the intent.** Its problem 2 says a hang in the patch code stops the server. It does not: only
`agent-mcp worktree clean` runs that code, in its own process (`src/commands.ts:746`, `:770`). The first half of O2 is
therefore true today. What is missing is that the command itself ends. The outcomes stay as approved.

## Design

**Limits**

- **D1.** One exported object, `gitLimits = { read: 60_000, slow: 600_000 }` in `src/policy.ts`. Tests can lower it. It is
  not a config setting. `git()` uses `read` unless its caller names another limit; `0` means none.
- **D2.** `slow` is for work that grows with the repository: the snapshot's `add -A` and `write-tree`, `worktree add`, and
  every call of the patch code (`run()` in `src/worktree-patches.ts`).
- **D3.** No limit for `worktree remove`, `worktree move` and `branch -d`/`-D`. `succeeds()` has to pass that on.
- **D4.** The patch code stays synchronous. A timeout and SIGKILL on `spawnSync` are enough, because nothing else runs in
  that process.

**A stopped git is a failure**

- **D5.** `git()` turns a timeout into `PolicyError("git_timeout")`, so a refused run says why. The error keeps
  `killed: true`, which `src/backends/claude.ts:177` reads before it refuses to guess.
- **D6.** An answer that arrives after the limit is a timeout too, also with exit code 0. Tested: when git has ended but a
  program it started still holds the output, Node reports success with the output so far. An empty `status` would then
  read as a clean worktree. `git()`, the two `exec` calls in `src/diff.ts` and `run()` compare the time taken with the
  limit.
- **D7.** `captureDiff()` gets its own timer with its own flag. When it fires, the child is killed, its output is closed and
  no file is stored, whatever the exit code. The flag for a diff cut at 1 MiB stays separate.

**Only git's own "no" is a no**

- **D8.** `rev()` returns `undefined` only when git exited with a code. A timeout, or a git that could not start, throws.
  The undo of a failed creation treats that as "keep the worktree", as it does any error.
- **D9.** The name of the base branch is not guessed. For `HEAD`, exit code 1 means detached. Any other failure of either
  lookup refuses the creation. A base that is a plain commit exits 0 with no name (tested), so it still works.
- **D10.** `inspectProject()` answers "no repository" only for git's messages that say so: not a git repository, a bare one,
  or a folder outside the work tree. Any other failure is an invalid project policy, which refuses the run and makes
  `project check` fail.
- **D11.** The snapshot reads exit codes 1 and 128 of `check-ignore` as "not ignored", as today, and fails otherwise. After
  128 the path is excluded by name, and `add -A` refuses that when it is wrong.
- **D12.** The Codex adapter asks `insideWorktree()`, which already tells "not a repository" from a failure, with its
  present 5 seconds. A failure ends the launch instead of adding `--skip-git-repo-check`.

## Alternatives rejected

- **A config setting:** nobody needs one yet.
- **The same limit for commands that change a worktree:** a half-removed worktree is worse than a wait.
- **Making the patch code asynchronous:** a large change to code that deletes worktrees, for a process that does nothing else.
- **Repairing old records without a base:** a plain-commit base has none either, so the two cannot be told apart.
- **Trusting Node's own timeout alone:** it misses the case in D6.

## Risks

- A healthy repository that needs over a minute for one read is refused, with `git_timeout` as the reason.
- A `worktree add` stopped after 10 minutes can leave a partial folder and branch, as any failed add does today.
- D10 refuses runs that today go ahead without the project policy, for example in a repository owned by another user.
- Other tests stub git: a stub that fails without an exit code now refuses the run.

## Verification

Each test fails on today's code first. A fake `git` sleeps on one chosen command, with `gitLimits` lowered.

- O1: a hang in admission gives `git_timeout`; one in a diff ends the run without a stored diff; one in the last snapshot
  ends it `modified_workspace`.
- O2: `worktree clean` with a hang in `ls-files`, and one in the restore check, ends and keeps the worktree.
- O3: a hang in each lookup of D8 to D12, one at a time. The worktree of `test/worktrees.test.ts:404`, whose work is only in
  another branch, is not created without its base. `project check` exits non-zero.
- O3, D6: a fake git that exits 0 while a background child holds its output is a timeout, not a clean worktree.
- O4: the same fake git during `captureDiff`, and a diff over 1 MiB, which must still be stored.
- O5: a snapshot and a `worktree add` that take longer than `read` but less than `slow` succeed.
- The full suite, lint and both type checks.
