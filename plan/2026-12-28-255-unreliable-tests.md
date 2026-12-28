---
status: approved
issue: 255
tiers:         # every implementation step
  1: "light — one wait and one starting policy in one test file, checked by a forced race"
  2: "standard — the same wait in four test files, checked by a forced race"
  3: "light — one timer in one test file, checked by a forced race"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-28-255-unreliable-tests.md
  - test/server.test.ts
  - test/notify.test.ts
  - test/process-group.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
dependencies: []
---

# Plan: four tests that fail now and then

All steps stay with the manager: they are small and in one session. Only tests change.

## Why

Four tests failed once each on code that passes otherwise. The Nix build runs the suite, so one such failure stops a deploy; it
stopped p510 twice on 2026-12-28. Each cause was proven by delaying one step in a scratch copy, which gives the original error every
time:

| Test | Cause |
|---|---|
| `test/notify.test.ts:79`, the deadline kills the whole group | The test reads the PID file as soon as it exists, which can be before its content is written. An empty file reads as PID 0, and a signal to PID 0 always succeeds, so the process never seems to end. |
| `test/server.test.ts:773`, steer on agy | `run_status` also returns when the state changes. If the run is still `queued` at the first look, the call returns at `running` with no event yet. This is documented behaviour. |
| `test/server.test.ts:148`, the prune timer | A prune that read the old policy just before the change can still be listing runs when the test adds its old run, and removes it. |
| `test/cli.test.ts:1841`, follow into a closed pipe | A timer appends to a file without waiting for the write. The folder is removed first and the timer stopped later, because `t.after` calls run in the order they were added. |

## Proposed outcome

- **O1.** Each of the four tests passes with its race forced.
- **O2.** The other tests that read a file as soon as it exists wait for its content as well.
- **O3.** Every test still checks what it checked before.

## Design

- **D1.** Wait for the condition itself: a file with content, a first event, the server's `config reloaded` line.
- **D2.** The prune timer test starts with `retain_days: 365`, so its 60-day-old run is too young for any prune begun before the
  change, however late that one ends. The test then goes to 0, waits for `config reloaded`, and goes on as today: the run stays at 0
  and with a broken config, and goes at 30. The two 400 ms pauses remain: they give the timer time to do something wrong, so a slow
  machine cannot make them fail.
- **D3.** The follow test appends with a synchronous call, so no write is ever pending when its folder goes.
- **D4.** A PID read from a file must be above 0 before a test signals it or draws a conclusion from it.
- **D5.** No change in `src/`: each behaviour is right as it is. A prune that began under the old policy may finish under it.

Rejected: longer timeouts (none of the four is short of time); retrying failed tests (hides real faults); leaving the suite out of
the Nix build (the build is what protects the hosts).

Risk: a wait that never ends hides a failure. Each new wait therefore has a limit, its own or the test's `timeout`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the four tests pass with their race forced | the forced delays below, on the old and the new tests | pre-merge |
| O2 the same mistake is gone elsewhere | `grep` over `test/` for a wait on `existsSync` followed by a read | pre-merge |
| O3 the tests check the same things | no assertion removed in the diff; the full suite | pre-merge |

## Steps

1. `test/server.test.ts`:
   - `:784` steer: repeat `run_status` until `after_event` is above 0, with the test's 40 s `timeout` as the limit.
   - `:148` prune timer: start with `retain_days: 365`; after `writePolicy(0)`, wait until `server.stderr()` has `config reloaded`.
   → verify with a 300 ms delay before the run is saved as `running` (`src/runs.ts:1227`) and a delay of 150 ms and one of
   600 ms, longer than any pause in the test, before `pruneRuns` in `src/prune.ts:256`, all in a scratch copy only.
   Deps: none
   Traps: the forced delays never go into this branch.
   Skills: none
2. Wait for content, not only for the file, as `test/process-group.test.ts:77` already does:
   - `test/notify.test.ts:66` and `:86`;
   - `test/process-group.test.ts:55`;
   - `test/runs.test.ts:190`, `:1155` and `:3311`;
   - `test/server.test.ts:1660`.
   In `test/process-group.test.ts`, the cleanup at `:36` signals only a PID above 0, because 0 would kill the test's own process
   group, and the checks at `:47` and `:115` first assert that the PID is above 0. `test/server.test.ts:1368` asserts the same before its
   cleanup uses the PID. The other tests that read a PID from a file have such a guard or cannot pass on an empty file.
   → verify with a PID file that is created empty and filled 200 ms later, and the cleanup with one that stays empty.
   Deps: none
   Traps: none
   Skills: none
3. `test/cli.test.ts:1856`: append with `appendFileSync`, and stop the timer in a `finally` around the wait, before the folder goes.
   → verify with a 1 ms timer, 20 times.
   Deps: none
   Traps: the `rm` in `home()` is registered first and therefore runs first, so stopping the timer in `t.after` is too late.
   Skills: none

## Post-merge

1. Release 0.4.0 with #243, #251 and #255, already approved by the owner on 2026-12-28. Each host deploy needs its own approval.

## Tests

- The forced races, old tests against new tests, in a scratch copy.
- Each changed test 40 times, 8 at once → no failure.
- The full suite in five parallel parts, lint and both type checks → pass.

## Rollback

Revert the merge. Nothing outside `test/` changes.

## Deviations

- Step 1: the prune timer test also keeps the server's config check cached for 60 s, and its wait for `config reloaded` ends after
  10 s with a failed check. Without the first, a timer that no longer reads the disk could pass; found by the diff review.

## Evidence

- 1 red: `node --test --test-name-pattern='steer on agy|prune timer reloads' test/server.test.ts` on the old tests with the forced delays → 2 fail, with the errors of #255
- 1: 567daf9
- 1: 32173e4
- 1: `node --test --test-name-pattern='steer on agy|prune timer reloads' test/server.test.ts` with the forced delays → 2 pass, 0 fail
- 1: `node --test --test-name-pattern='prune timer reloads' test/server.test.ts` with a cached `source.refresh()` in the timer → 1 fail, as it should
- 2 red: `node --test` on the notify, runs and server tests of step 2, old, with a PID file filled 200 ms late → 4 fail; the old `process-group` check passes on an empty file
- 2: 567daf9
- 2: 32173e4
- 2: `node --test` on the same tests, new, with the same delay → 5 pass, 0 fail
- 2: `setsid -w node --test --test-name-pattern='stopGroup without confirm' test/process-group.test.ts` with a file that stays empty → exit 1, the test's own group is not killed
- 3 red: `node --test --test-name-pattern='into a closed pipe' test/cli.test.ts`, old, 1 ms timer, 10 times → 2 fail
- 3: 567daf9
- 3: `node --test --test-name-pattern='into a closed pipe' test/cli.test.ts` with a 1 ms timer, 30 times → 30 pass, 0 fail
- O1: `node --test` on each of the four tests 40 times, 16 at once → 160 pass, 0 fail
- O1: `node --test --test-name-pattern='prune timer reloads' test/server.test.ts` 20 times after 32173e4 → 20 pass, 0 fail
- O2: `grep -nE 'existsSync' test/*.test.ts` → no wait on a file's existence followed by a read of a PID
- O3: `node --test` over every test file, in five parallel parts, `server.test.ts` again at 32173e4 → 1580 pass, 0 fail, 1 skipped
- O3: `oxlint --type-aware --deny-warnings src test scripts` and both `tsc --noEmit` checks → exit 0

## Review triage

- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] the cleanup in `process-group.test.ts` can signal PID 0, and `gone(0)` passes falsely => fixed (plan/2026-12-28-255-unreliable-tests.md)
- codex-plan r1 F2 [blocker] a 400 ms pause leaves the prune race open => fixed (plan/2026-12-28-255-unreliable-tests.md)
- codex-plan r1 F3 [blocker] waiting for the last append does not cover earlier ones => fixed (plan/2026-12-28-255-unreliable-tests.md)
- codex-plan r1 F4 `server.test.ts:1660` has the same PID file race => fixed (plan/2026-12-28-255-unreliable-tests.md)
- codex-diff r1: 3 findings
- codex-diff r1 F1 [blocker] the wait for the config reload has no limit of its own => fixed (32173e4)
- codex-diff r1 F2 the prune test no longer proves that the timer bypasses the config cache => fixed (32173e4)
- codex-diff r1 F3 an empty PID file at the end of the wait reads as PID 0 in `server.test.ts` => fixed (32173e4)
