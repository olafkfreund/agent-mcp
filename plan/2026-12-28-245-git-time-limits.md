---
status: draft
issue: 245
spec: spec/2026-12-28-245-git-time-limits.md
# coders: none. The steps build on each other and the manager has the code at hand.
tiers:
  1: "heavy — the shared git call behind admission and the read-only check"
  2: "standard — two diff functions with tests of their own"
  3: "heavy — code that creates and deletes worktrees"
  4: "heavy — decides whether a project's policy applies"
  5: "light — docs and changelog"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - intent/2026-12-28-245-git-time-limits.md
  - spec/2026-12-28-245-git-time-limits.md
  - plan/2026-12-28-245-git-time-limits.md
  - src/policy.ts
  - src/diff.ts
  - src/worktrees.ts
  - src/worktree-patches.ts
  - src/project.ts
  - src/backends/codex.ts
  - test/**
  - docs/**
  - CHANGELOG.md
dependencies: []
---

# Plan: a git command that hangs cannot hold agent-mcp, and is never read as an answer

Git calls get a time limit. A git that was stopped, or could not answer, is a failure and never a "no".

**Limits.** `gitLimits = { read: 60_000, slow: 600_000 }`, exported from `src/policy.ts`; not a config setting. `0` means
none. `slow` is for the snapshot's `add -A` and `write-tree`, for `worktree add` and for all of the patch code. `worktree
remove`, `worktree move` and `branch -d`/`-D` have no limit: a half-removed worktree is worse than a wait.

**Refinements of the spec, approved with this plan:**

- **P1 (D6).** The spec compares the time taken with the limit. The plan uses our own timer and flag for the asynchronous
  calls, as D7 already does for `captureDiff()`. Node may count a timer from a clock reading a little older than ours, so
  a comparison could just miss a real timeout. A flag cannot. The result for the user is the same.
- **P2 (D6).** `run()` in the patch code needs no comparison: `spawnSync` reports `ETIMEDOUT` also when git itself exited
  with 0 (tested on Node 24), and `run()` already throws on any `error`.
- **P3 (D5).** `git_timeout` joins `LAUNCH_REFUSALS`. Without it, a timeout in the check right before a launch would end the
  run as `exit_nonzero` or `backend_failed`.
- **P4 (D5).** A `worktree add` that times out is refused with `git_timeout`, not `worktree_create_failed`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a git that hangs during a run, an admission check or a diff ends in a fixed time with a clear failure | tests of steps 1 and 2: admission, first snapshot, last snapshot, diff | pre-merge |
| O2 while git hangs in a cleanup, the server still answers, and the worktree is kept | tests of step 3; the server never runs that code (`src/commands.ts:746`, `:770`) | pre-merge |
| O3 a failed or stopped git is never read as "merged", "no policy", "unchanged", "not ignored" or "not a repository" | one test per lookup in steps 1, 3 and 4, and the late answer with exit code 0 | pre-merge |
| O4 a diff stopped by the limit is never stored | tests of step 2 | pre-merge |
| O5 a healthy but slow repository still works | tests of steps 1 and 3: work slower than `read` and faster than `slow` succeeds | pre-merge |

## Steps

1. `src/policy.ts`: the limits, `git()` and the snapshot → verify by new tests in `test/policy.test.ts` and `test/runs.test.ts`
   - Add `gitLimits` and one exported helper that runs `execFile("git", …)` with our own timer. When the timer fires it sets
     a flag, kills the child with SIGKILL and destroys its stdout and stderr, so a descendant that holds them cannot keep
     the call open. With the flag set, success and failure alike become `PolicyError("git_timeout")` with `killed: true`.
     Clear the timer in every case.
   - `git()` (:230) uses the helper; its last parameter defaults to `gitLimits.read`, read at call time.
   - `snapshot()` (:362): `slow` for `add -A` and both `write-tree`. `check-ignore` (:391): exit codes 1 and 128 mean "not
     ignored", anything else throws.
   - Export `insideWorktree()` (:242) with an optional limit.
   - Add `git_timeout` to `LAUNCH_REFUSALS` (:755).
   - Tests: a hang and a late answer with exit code 0 in `git()`; a hang in admission (`git_timeout`), in the first
     snapshot (run `failed`, `git_timeout`), in `check-ignore`, and in the last snapshot (`modified_workspace`); a slow
     `add -A` that succeeds.
   Deps: none
   Traps: `src/backends/claude.ts:177` reads `killed`; its test must stay green. Callers that test `code === 1` must not match a
   timeout, so the error has no numeric `code`. `src/backends/agy-acp.ts:505` only warns and needs no change. Tests lower
   `gitLimits` in their own process and restore it in `t.after`; a CLI child process does not see that. Never run two
   copies of `runs.test.ts` at once.
   Skills: none
2. `src/diff.ts`: `changedFiles()` (:122) and `diffSize()` (:141) use the helper with `read`; `captureDiff()` (:87) gets its own
   timer and its own flag, apart from `cut` → verify by new tests in `test/diff.test.ts`
   - When the timer fires: kill the child, destroy its stdout, store nothing, whatever the exit code and also when the
     output was already cut.
   - Tests: a hang; a late answer with exit code 0; a diff over 1 MiB is still stored and marked as cut; a list that times
     out gives the warning `changed_files_unavailable`, not "no changes".
   Deps: 1
   Traps: keep `maxBuffer` 64 MiB in `changedFiles()`. `close` waits for the pipe, so destroy the stream or the promise hangs.
   Skills: none
3. `src/worktrees.ts` and `src/worktree-patches.ts` → verify by new tests in `test/worktrees.test.ts` and
   `test/worktree-patches.test.ts`
   - `rev()` (:87): `undefined` only when the error has a numeric `code`; otherwise throw. The rollback (:226) then says "git
     error" and keeps the worktree.
   - Base name (:203): call `git()` directly. For `HEAD`, exit code 1 means detached. Any other failure of either lookup
     refuses the creation; a `PolicyError` keeps its reason, anything else is `worktree_create_failed`.
   - `worktree add` (:222): `slow`; let a `PolicyError` through.
   - No limit for `worktree remove`/`move` and `branch -d`/`-D` (:238, :239, :1009, :1017, :1300, :1309, :1355, :1358, :1387,
     :1403). `succeeds()` (:391) is only used for `branch -d`, so it gets no limit itself.
   - `run()` (`src/worktree-patches.ts:13`): `timeout: gitLimits.slow`, `killSignal: "SIGKILL"`. It stays synchronous.
   - Tests: a hang in each base-name lookup and in `show-ref`; the rollback with a hang keeps the worktree; the case of
     `test/worktrees.test.ts:404` with a failing name lookup creates nothing; `clean` with a hang in `status`, in
     `merge-base`, in `ls-files` and in the restore check keeps the worktree; a late empty `status` is not a clean
     worktree; a slow `worktree add` succeeds; a `worktree remove` slower than both limits still finishes.
   Deps: 1
   Traps: a plain commit as base exits 0 with no name and must still work. `rev-parse` prints `--end-of-options` as its own
   line. The clean tests must call `cleanWorktrees()` and `cleanConfirmed()` in the test's process, or the lowered limit is
   not seen. Check that kept worktrees still hold their files, not only the reported outcome.
   Skills: none
4. `src/project.ts:88` and `src/backends/codex.ts:812` → verify by new tests in `test/project.test.ts`, `test/cli.test.ts` and
   `test/codex.test.ts`
   - `inspectProject()`: "no repository" only for exit code 128 with git's own message: `not a git repository`, `cannot use
     bare repository` or `this operation must be run in a work tree`. Any other failure returns `invalid` with `cwd` as `top`
     and `key`, and the problem "/: git could not tell whether this is a repository".
   - The Codex adapter asks `insideWorktree(cwd, 5_000)`. `true` means inside; `false` and `"bare"` add
     `--skip-git-repo-check` as today; an error ends the launch.
   - Tests: a hang, a git that exits 1 and an "unsafe repository" message give an invalid policy, and `project check` exits
     non-zero; a plain folder, a bare repository and a `.git` folder still have no policy. The present test "Codex exec starts
     although git does not answer" (`test/codex.test.ts:2412`) is turned round: the launch fails within 15 seconds.
   Deps: 1
   Traps: `git()` sets `LC_ALL=C`, so the messages are English. `GIT_*` from the caller is dropped, so a fake git must
   print the "unsafe repository" message.
   Skills: none
5. `docs/tools.md` (:528 refusals, :552 checks before a launch, :616 verdicts), `docs/security.md:92`, `CHANGELOG.md` → verify by
   `node --test test/package.test.ts`
   Deps: 1, 2, 3, 4
   Traps: `test/package.test.ts` checks the docs, line counts included. Say plainly that a repository git refuses to read
   is now refused with `project_policy_invalid`.
   Skills: none

## Post-merge

None. It ships with the next release.

## Tests

Each new test fails on the old code first. `npm run lint`, both type checks and the full suite, in two parallel parts with
TMPDIR in `/dev/shm`: no failures.

## Rollback

Revert the merge commit. No stored format changes.

## Deviations

None yet.

## Evidence

None yet.

## Review triage

None yet.
