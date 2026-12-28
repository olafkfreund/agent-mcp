---
status: approved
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
  - src/backends/claude.ts
  - src/runs.ts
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

- **P1 (D6).** The asynchronous calls get our own timer as well as the comparison with the limit; either one makes a timeout.
  The timer kills git and closes its output. The comparison catches an answer that is handled after the limit but before a
  late timer runs (reproduced: a 50 ms timer had not fired at 108 ms). A comparison alone would depend on Node's timer.
- **P2 (D6).** `run()` in the patch code needs no comparison: `spawnSync` reports `ETIMEDOUT` also when git itself exited
  with 0 (tested on Node 24), and `run()` already throws on any `error`.
- **P3 (D5).** `git_timeout` joins `LAUNCH_REFUSALS`. Without it, a timeout in the check right before a launch would end the
  run as `exit_nonzero` or `backend_failed`.
- **P4 (D5).** A `worktree add` that times out is refused with `git_timeout`, not `worktree_create_failed`. The same goes for the
  check that a copied file is ignored.
- **P5 (D8).** For `show-ref`, only exit code 1 means "no such branch". Any other failure refuses the creation.
- **P6 (new).** `clean` offers no removal when the listing of ignored files timed out. Another failure of that listing keeps
  the tree removable with a warning, as decided in #190 (O3).
- **P7 (new).** `merge-base` answers "not merged" only with exit code 1. Today every failure reads as "unmerged commits".
- **P8 (new).** Claude's checkout lookup falls back to the `cwd` only for git's own "no repository" messages, the same ones as
  in D10. The note about the repository for a resumed run (`repoNote`) uses the helper with its present 2 seconds, so a
  partial answer is left out instead of read as zero changes.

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
     the call open. With the flag set, or with the limit passed on a monotonic clock, success and failure
     alike become `PolicyError("git_timeout")` with `killed: true`.
     Clear the timer in every case. The limit `0` skips both.
   - `git()` (:230) uses the helper; its last parameter defaults to `gitLimits.read`, read at call time.
   - `snapshot()` (:362): `slow` for `add -A` and both `write-tree`. `check-ignore` (:391): exit codes 1 and 128 mean "not
     ignored", anything else throws. 128 is safe: the path is then left out by name, which is right for an unignored path,
     and `add -A` refuses it for an ignored one.
   - Export `insideWorktree()` (:242) with an optional limit, and one predicate for git's "no repository" answers, used by
     step 4 as well: exit code 128 and a message that starts with `fatal: not a git repository ` (with the space: a colon
     there means a broken link to a git directory), `fatal: cannot use bare repository ` or `fatal: this operation must be
     run in a work tree`.
   - `repoNote()` (`src/runs.ts:311`): its three reads use the helper.
   - Add `git_timeout` to `LAUNCH_REFUSALS` (:755).
   - Tests: a hang and a late answer with exit code 0 in `git()`; a hang in admission (`git_timeout`), in the first
     snapshot (run `failed`, `git_timeout`), in `check-ignore`, and in the last snapshot (`modified_workspace`); a slow
     `add -A` that succeeds; an answer handled late because the event loop was busy; a late `status` in `repoNote()` leaves the
     note out.
   Deps: none
   Traps: `src/backends/claude.ts:177` reads `killed`; its test must stay green. Callers that test `code === 1` must not match a
   timeout, so the error has no numeric `code`. `src/backends/agy-acp.ts:505` only warns and needs no change. Tests lower
   `gitLimits` in their own process and restore it in `t.after`; a CLI child process does not see that. Never run two
   copies of `runs.test.ts` at once.
   Skills: none
2. `src/diff.ts`: `changedFiles()` (:122) and `diffSize()` (:141) use the helper with `read`; `captureDiff()` (:87) gets its own
   timer, flag and clock check as in step 1, apart from `cut` → verify by new tests in `test/diff.test.ts`
   - When the timer fires: kill the child, destroy its stdout, store nothing, whatever the exit code and also when the
     output was already cut.
   - Tests: a hang; a late answer with exit code 0; a diff over 1 MiB is still stored and marked as cut; a timeout after the
     output was cut stores nothing; a hang in `--shortstat` gives no `diff_size`; a list that times out gives the warning
     `changed_files_unavailable` in a real run, not "no changes".
   Deps: 1
   Traps: keep `maxBuffer` 64 MiB in `changedFiles()`. `close` waits for the pipe, so destroy the stream or the promise hangs.
   Skills: none
3. `src/worktrees.ts` and `src/worktree-patches.ts` → verify by new tests in `test/worktrees.test.ts` and
   `test/worktree-patches.test.ts`
   - `rev()` (:87): `undefined` only when the error has a numeric `code`; otherwise throw. The rollback (:226) then says "git
     error" and keeps the worktree.
   - Base name (:203): call `git()` directly. For `HEAD`, exit code 1 means detached. Any other failure of either lookup
     refuses the creation; a `PolicyError` keeps its reason, anything else is `worktree_create_failed`.
   - `show-ref` (:220): exit code 1 means free; success or any other failure refuses.
   - `worktree add` (:222): `slow`; let a `PolicyError` through. The same for `check-ignore` in `copyInto()` (:144).
   - `ignoredWhy()` (:708): rethrow `git_timeout`; `previewOne()` then answers "kept" and issues no item.
   - `merge-base` (:520): exit code 1 is "not merged", any other failure throws, and the tree is kept as not checked.
     `probeSucceeds()` goes away if nothing else uses it.
   - No limit for `worktree remove`/`move` and `branch -d`/`-D` (:238, :239, :1009, :1017, :1300, :1309, :1355, :1358, :1387,
     :1403). `succeeds()` (:391) is only used for `branch -d`, so it gets no limit itself.
   - `run()` (`src/worktree-patches.ts:13`): `timeout: gitLimits.slow`, `killSignal: "SIGKILL"`. It stays synchronous.
   - Tests: a hang in each base-name lookup and in `show-ref`; the rollback with a hang keeps the worktree; the case of
     `test/worktrees.test.ts:404` with a failing name lookup creates nothing; `clean` with a hang in `status`, in
     `merge-base`, in `ls-files` and in the restore check keeps the worktree; a late empty `status` is not a clean
     worktree; a hang in the listing of ignored files gives "kept", no item and the
     file still there, while exit code 1 keeps today's warning; a hang in `merge-base` is not reported as "unmerged commits";
     an expired `worktree add` gives `git_timeout`; a slow one succeeds; a `worktree remove` slower than both limits still
     finishes.
   Deps: 1
   Traps: a plain commit as base exits 0 with no name and must still work. `rev-parse` prints `--end-of-options` as its own
   line. The clean tests must call `cleanWorktrees()` and `cleanConfirmed()` in the test's process, or the lowered limit is
   not seen. Check that kept worktrees still hold their files, not only the reported outcome.
   Skills: none
4. `src/project.ts:88`, `src/backends/codex.ts:812` and `src/backends/claude.ts:174` → verify by new tests in `test/project.test.ts`, `test/cli.test.ts`,
   `test/codex.test.ts` and `test/claude.test.ts`
   - `inspectProject()`: "no repository" only when step 1's predicate says so. Any other failure returns `invalid` with `cwd`
     as `top` and `key`, and the problem "/: git could not tell whether this is a repository".
   - Claude's `checkout()`: the fallback only with the same predicate; any other failure refuses, as a timeout does today.
   - The Codex adapter asks `insideWorktree(cwd, 5_000)`. `true` means inside; `false` and `"bare"` add
     `--skip-git-repo-check` as today; an error ends the launch.
   - Tests: a hang, a git that exits 1 and an "unsafe repository" message give an invalid policy, and `project check` exits
     non-zero; a plain folder, a bare repository and a `.git` folder still have no policy; a `.git` file
     that names a missing git directory gives an invalid policy; a git that cannot start refuses Claude's lookup. The present test "Codex exec starts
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

Each test of a changed behaviour fails on the old code first. Three only guard what works today, so they pass on both: a
slow `worktree add`, a slow `add -A`, a slow `worktree remove`. They are shown to fail with the wrong limit instead. `npm run lint`, both type checks and the full suite, in two parallel parts with
TMPDIR in `/dev/shm`: no failures.

## Rollback

Revert the merge commit. No stored format changes.

## Deviations

- Step 1: a path behind a link makes `check-ignore` exit with 128, and `add -A` then refuses the exclusion too, also before
  this change. The test checks that refusal.
- Step 1: the `repoNote()` test passes on the old code as well, because the caller's own 2-second limit usually wins there.
  It guards the behaviour; the shared helper's own tests show the difference.
- Step 4: the timeout message of Claude's lookup is unchanged. Another failure says "could not name the checkout".
- Steps 1 and 2, after the diff review: the timer answers the caller itself instead of waiting for git to end, because a git
  blocked in the kernel outlives SIGKILL. `execGit()` and `captureDiff()` share this in `inTime()`. The patch code cannot do
  so: `spawnSync` waits for the process, so `worktree clean` can still wait for such a git, and deletes nothing meanwhile.
- Step 4, after the diff review: `src/runs.ts` also keeps the reason of a refusal that an adapter finds at its launch.

## Evidence

The old code is the approval commit with the new tests and only the names they import.

- 1: `node --test --test-name-pattern='#245' test/policy.test.ts test/runs.test.ts` → all pass
- 1 red: `the same on the old code` → 5 of 6 fail: no `git_timeout`, `check-ignore` hangs; the repository note passes
- 2: `node --test --test-name-pattern='#245' test/diff.test.ts` → 2 pass; `test/runs.test.ts` "time out are unavailable" → pass
- 2 red: `the same on the old code` → 3 of 3 fail
- 3: `node --test --test-name-pattern='#245' test/worktrees.test.ts` → 6 pass
- 3 red: `the same on the old code` → 5 of 6 fail; the undo of a creation deleted a worktree with unsaved work. The slow add and remove pass, as planned
- 4: `node --test --test-name-pattern='#245|project check explains|guessed checkout'` on the project, cli, codex and claude tests → all pass
- 4 red: `the same on the old code` → 4 fail
- 5: `node --test test/package.test.ts` → 10 pass
- O1: `test/policy.test.ts`, `test/runs.test.ts` and `test/diff.test.ts` with '#245' → pass
- O2: `test/worktrees.test.ts` "clean keeps a worktree when git does not answer" and "a restore check that hangs" → pass
- O3: the '#245' tests of steps 1, 3 and 4 → pass
- O4: `test/diff.test.ts` "a diff stopped by the time limit is never stored" → pass
- O5: "has time for a slow add" and "a slow worktree add gets its time" → pass
- All: full suite in three parts, after the review fixes → 1545 pass, 0 fail, 1 skipped; lint and both type checks → clean

## Review triage

Model not reported. The outcomes name the plan section that changed; the commit is the one that adds these lines.

- codex-plan r1: 7 findings
- codex-plan r1 F1 [blocker] a timeout in the listing of ignored files still issues a removal => fixed (P6, step 3), for timeouts only: other failures follow #190
- codex-plan r1 F2 [blocker] a flag alone can accept an answer after the limit => fixed (P1); reproduced
- codex-plan r1 F3 [blocker] `check-ignore` 128 and any `show-ref` failure are read as answers => fixed (P5) for `show-ref`; rejected for `check-ignore`: the path is left out by name either way
- codex-plan r1 F4 copy, `merge-base` and Claude's lookup still turn errors into answers => fixed (P4, P7, P8)
- codex-plan r1 F5 the "no repository" phrase also matches a broken git link => fixed (step 1 predicate)
- codex-plan r1 F6 tests that cannot fail on old code, and missing negative tests => fixed (steps 2 and 3, Tests)
- codex-plan r1 F7 `repoNote()` reads a partial status as zero => fixed (P8, step 1)

The diff review's fixes are in the commit that adds these lines. Its remark that the test results are unverified: its folder
had no installed packages; the results above are from the manager's runs.

- codex-diff r1: 6 findings
- codex-diff r1 F1 [blocker] a git that SIGKILL cannot end yet still holds the caller => fixed (`inTime()`, test seen failing first), except for `spawnSync` in the patch code
- codex-diff r1 F2 the run's reason is lost when the Codex adapter times out => fixed (test seen failing first)
- codex-diff r1 F3 the restore timeout is not tested through a confirmed cleanup => fixed (new test; the code was right, so it passes before too)
- codex-diff r1 F4 a limit of 0 discards every diff => fixed (test seen failing first)
- codex-diff r1 F5 nested lowered limits leak into later tests => fixed (`test/fake-git.ts`)
- codex-diff r1 F6 the docs give one limit for a whole snapshot => fixed (docs and changelog)
