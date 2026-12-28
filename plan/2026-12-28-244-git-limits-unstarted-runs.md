---
status: draft
issue: 244
# coders: none. Both steps are small and sequential, and the manager has the code at hand.
tiers:
  1: "standard — one shared helper and four call sites; a killed git already takes the failure path, and a test pins it"
  2: "standard — local routing logic with regression tests"
  3: "light — docs and changelog"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-28-244-git-limits-unstarted-runs.md
  - src/policy.ts
  - src/diff.ts
  - src/doctor.ts
  - src/worktrees.ts
  - src/runs.ts
  - src/commands.ts
  - test/**
  - docs/**
  - CHANGELOG.md
dependencies: []
---

# Plan: time limits on git calls, and no label for a run that never started

## Why

Most git commands agent-mcp runs have no time limit. A hung filesystem or a stuck clean filter then holds a run, its
queue slot or a cleanup forever. `doctor`'s login check has a limit, but sends SIGTERM, which a stuck CLI can ignore.

A routed run that ends in the queue never used a model, yet it counts as an attempt. `runs list --unlabelled` lists it,
and a retry is refused with `label_missing` until someone labels a run that has nothing to judge.

## Proposed outcome

- **O1.** A git command that hangs is killed, and what asked for it fails instead of waiting forever.
- **O2.** A killed git command never reads as a clean workspace, an unchanged tree or a worktree that is safe to remove.
- **O3.** `doctor` ends a login check that ignores SIGTERM.
- **O4.** A run that ended before it started needs no label and does not count as an attempt.

## Design

**Limits.** `git()` in `src/policy.ts` already takes a timeout and kills with SIGKILL; almost no caller passes one. It gets
a default from one exported object, `gitLimits = { read: 60_000, slow: 600_000 }`. An object, so a test can lower it; it
is not a config setting.

| Limit | Commands |
|---|---|
| 60 s | every read, and the diffs in `src/diff.ts` (`reviewGit` already has 60 s) |
| 10 min | the snapshot's `add -A` and `write-tree`, and `worktree add`: they grow with the repository |
| none | `worktree remove`, `worktree move` and `branch -d`/`-D`: killing one halfway leaves a half-removed worktree, which is worse than waiting |

**Killed is failed (O2).** Checked in the code, and pinned by tests:
- The snapshot before a run throws, so the run is refused. The one after gives `workspace_unverified`, which `verdict()`
  turns into `modified_workspace` when the first snapshot was good.
- `HEAD` and `indexEmpty` accept only exit code 1 as an answer. A kill has no exit code, so it throws.
- Cleanup's yes/no probes read any failure as "no", which keeps the worktree.
- `captureDiff` counts a SIGKILL as success only when it cut the output itself. The time limit must not set that flag.

**Never started (O4).** A run is no attempt when its state is final and it has no `started_at`, the mark `docs/config.md`
already names for a queue timeout. It is then treated like a refused run:
- it is left out of the task's chain, `runs report --by route` and `runs list --unlabelled`;
- `runs label` and `runs next` on it answer `run_not_started`;
- a routed retry naming it is refused with `escalated_from_not_started`: name the attempt before it, or start afresh.

A label such a run already has stays in the log and still counts. A run still in the queue is unchanged.

**Rejected**
- A config setting for the limits: nobody asked for one.
- Letting a retry name a never-started run and picking a fresh rung: more code, and refused runs already work this way.
- Labelling such runs `env-fail` automatically: three of them would block the task.

**Risks**
- A healthy repository so slow that a read takes over 60 s now fails. p620 once took 230 ms per fsync, far from that.
- A `worktree add` killed after 10 minutes can leave a partial folder and branch, as any failed add does today.
- A run that got `started_at` but failed a check just before its launch still needs a label (`env-fail`).

**Decided by the owner, no change needed:** raising a routing floor is not a safe config change. The code and
`docs/config.md` already treat every change under `routing` as loosening.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a hung git is killed | tests with a git that sleeps, for a read, a snapshot and a diff | pre-merge |
| O2 killed is never clean | tests: the run ends `modified_workspace`, clean keeps the worktree, no diff file is left | pre-merge |
| O3 doctor ends a stuck login check | a test with a CLI that ignores SIGTERM | pre-merge |
| O4 a never-started run is no attempt | tests on `queue_timeout_s`, a cancel in the queue, next, label, list and report | pre-merge |

## Steps

1. Time limits → verify by the new tests, then `test/policy.test.ts`, `test/worktrees.test.ts` and `test/runs.test.ts`
   - `src/policy.ts:230`: `gitLimits`, and `timeout = gitLimits.read`. `:387`, `:395` and `:396`: `slow`.
   - `src/worktrees.ts:222`: `slow`. `:238`, `:239`, `:1009`, `:1017`, `:1300`, `:1309`, `:1355`, `:1358`, `:1387`,
     `:1403`: no limit (`0`).
   - `src/diff.ts:93` (`captureDiff`): a timer that kills, destroys stdout and leaves `cut` false. `:127` and `:146`:
     `timeout` and `killSignal`.
   - `src/doctor.ts:68`: `killSignal: "SIGKILL"`.
   Deps: none
   Traps: a filter git started can outlive it and hold the pipe, so `captureDiff` must destroy stdout as `reviewGit` does.
   A fake git in tests: reuse the pattern at `test/runs.test.ts:2611`. Restore `gitLimits` in `t.after`.
   Skills: none
2. Never-started runs → verify by the new tests, then `test/runs.test.ts` and `test/cli.test.ts`
   - `src/runs.ts`: one helper, used in `routeAttempts` (:1872), `rootOf` (:1846), `routeNext` (:1906) and `label` (:1927).
   - `src/commands.ts:411`: `--unlabelled` leaves them out.
   Deps: none
   Traps: a queued run also has no `started_at`; only a final state counts. Test records in `test/cli.test.ts` may lack
   `started_at`, so give the ones meant as attempts a value. Never run two copies of `runs.test.ts` at once.
   Skills: none
3. `docs/tools.md` (:543, :712 to :722, :819, :1139), `docs/config.md` (`queue_timeout_s`), `CHANGELOG.md` → verify by `npm test`
   Deps: 1, 2
   Traps: `test/package.test.ts` checks the docs, line counts included.
   Skills: none

## Post-merge

None. It ships with the next release.

## Tests

`npm run lint`, both type checks, and the full suite with TMPDIR in `/dev/shm`: no failures. Each new test fails first.

## Rollback

Revert the commit. No stored format changes.

## Deviations

None yet.

## Evidence

None yet.

## Review triage

None yet.
