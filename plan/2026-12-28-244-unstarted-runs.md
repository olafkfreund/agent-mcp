---
status: approved
issue: 244
# coders: none. Both steps are small, and the manager has the code at hand.
tiers:
  1: "standard — local routing logic with regression tests"
  2: "standard — one option on one call, with a new test"
  3: "light — docs and changelog"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-28-244-unstarted-runs.md
  - src/runs.ts
  - src/commands.ts
  - src/doctor.ts
  - test/**
  - docs/**
  - CHANGELOG.md
dependencies: []
---

# Plan: no label for a run that never started, and SIGKILL for doctor's login check

## Why

A routed run that ends in the queue never used a model, yet it counts as an attempt. `runs list --unlabelled` lists it,
and a retry is refused with `label_missing` until someone labels a run that has nothing to judge.

`doctor`'s login check has a 30-second limit, but sends SIGTERM, which a stuck CLI can ignore.

## Proposed outcome

- **O1.** A run that ended before it started needs no label and does not count as an attempt.
- **O2.** `doctor` ends a login check that ignores SIGTERM.

## Design

A run is no attempt when its state is final and it has no `started_at`, the mark `docs/config.md` already names for a
queue timeout. It is then treated like a refused run:

- it is left out of the task's chain, `runs report --by route` and `runs list --unlabelled`;
- `runs label` and `runs next` on it answer `run_not_started`;
- a routed retry naming it is refused with `escalated_from_not_started`: name the attempt before it, or start afresh.

**Limits of this**
- It holds while the run's record is kept. After `runs prune` nothing shows that the run never started, so a retry naming
  it behaves as for any unknown id today: `label_missing` on an automatic pick. A pruned refused run already does the same.
- A label such a run already has stays in the log and still counts.
- A run that got `started_at` but failed a check just before its launch still needs a label (`env-fail`).
- A run still in the queue is unchanged.

**Rejected**
- Letting a retry name a never-started run and picking a fresh rung: more code, and refused runs already work this way.
- Labelling such runs `env-fail` automatically: three of them would block the task.
- A lasting record of never-started runs: a new stored format for a case the caller avoids by starting afresh.

**Decided by the owner, no change needed:** raising a routing floor is not a safe config change. The code and
`docs/config.md` already treat every change under `routing` as loosening.

**Split off:** time limits on git calls, now #245.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a never-started run is no attempt | tests on a queue timeout and a cancel in the queue: next, label, retry, list, report, and a retry after pruning | pre-merge |
| O2 doctor ends a stuck login check | a test with a CLI that ignores SIGTERM | pre-merge |

## Steps

1. Never-started runs → verify by the new tests, then `test/runs.test.ts` and `test/cli.test.ts`
   - `src/runs.ts`: one helper, used in `routeAttempts` (:1872), `rootOf` (:1846), `routeNext` (:1906) and `label` (:1927).
   - `src/commands.ts:411`: `--unlabelled` leaves them out.
   Deps: none
   Traps: a queued run also has no `started_at`; only a final state counts. Test records in `test/cli.test.ts` may lack
   `started_at`, so give the ones meant as attempts a value. Never run two copies of `runs.test.ts` at once.
   Skills: none
2. `src/doctor.ts:68`: `killSignal: "SIGKILL"` → verify by a new test in `test/doctor.test.ts`
   Deps: none
   Traps: the fixture at `test/doctor.test.ts:210` ignores SIGTERM for another command; reuse it. The limit is 30 s, so
   the test must not wait for it in full.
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

- Step 1: the helper is in `src/states.ts`, not `src/runs.ts`, because `src/commands.ts` uses it too.
- Step 2: `DoctorOptions` gained `loginTimeoutMs`, which only the test sets, like `herdrTimeoutMs`.

## Evidence

- 1: `node --test test/runs.test.ts` → 385 pass, 0 fail
- 1 red: `node --test --test-name-pattern='#244' test/runs.test.ts` → 2 fail, no rung for the retry (`label_missing`)
- 2: `node --test test/doctor.test.ts` → pass, within the full run
- 2 red: `node --test --test-name-pattern='login check that ignores' test/doctor.test.ts` → fail after 25 s without SIGKILL
- 3: `node --test` on every other test file → 1140 pass, 0 fail, 1 skipped
- O1: `node --test --test-name-pattern='#244' test/runs.test.ts` → pass, for a queue timeout and a cancel
- O2: `node --test --test-name-pattern='login check that ignores' test/doctor.test.ts` → pass

## Review triage

Round 1 reviewed the first draft, which also held the git limits.

- codex-plan r1: 6 findings
- codex-plan r1 F1 [blocker] a timed-out lookup can make an unmerged worktree removable, so the step is heavy => fixed (the git limits left this plan; now #245)
- codex-plan r1 F2 [blocker] a killed project lookup reads as no project policy => fixed (the git limits left this plan; now #245)
- codex-plan r1 F3 [blocker] cleanup's synchronous git calls stay without a limit => fixed (the git limits left this plan; now #245)
- codex-plan r1 F4 the diff timer can publish partial output => deferred: #245
- codex-plan r1 F5 two callers read a killed probe as an ordinary no => deferred: #245
- codex-plan r1 F6 the retry error depends on the record being kept => fixed (plan/2026-12-28-244-unstarted-runs.md)
- codex-diff r1: 2 findings
- codex-diff r1 F1 a damaged record without a known state is dropped as an attempt => fixed (src/states.ts, with a test)
- codex-diff r1 F2 `runs label` on a never-started run without a rung says `not_routed` => fixed (src/runs.ts, with a test)
