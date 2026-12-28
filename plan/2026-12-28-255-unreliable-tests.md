---
status: draft
issue: 255
tiers:         # every implementation step
  1: "light — two waits in one test file, checked by a forced race"
  2: "standard — the same wait in three test files, checked by a forced race"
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

- **D1.** Wait for the condition itself: a file with content, a first event, the server's `config reloaded` line, the last append.
- **D2.** For the prune timer: after the policy is written, wait for `config reloaded`, then 400 ms, and only then add the old run. The
  pause remains because nothing shows that a prune begun earlier has ended. It only has to list an empty folder.
- **D3.** No change in `src/`: each behaviour is right as it is. A prune that began under the old policy may finish under it.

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
   - `:148` prune timer: after the first `writePolicy(0)`, wait until `server.stderr()` has `config reloaded`, then 400 ms, before the
     old run is added.
   → verify with a 300 ms delay before the run is saved as `running` (`src/runs.ts:1227`) and a 150 ms delay before `pruneRuns` in
   `src/prune.ts:256`, both in a scratch copy only.
   Deps: none
   Traps: the forced delays never go into this branch.
   Skills: none
2. Wait for content, not only for the file, as `test/process-group.test.ts:77` already does:
   - `test/notify.test.ts:66` and `:86`;
   - `test/process-group.test.ts:55`;
   - `test/runs.test.ts:190`, `:1155` and `:3311`. The first two also pass the PID to a cleanup `kill`; PID 0 there would kill the
     test's own process group.
   → verify with a PID file that is created empty and filled 200 ms later.
   Deps: none
   Traps: none
   Skills: none
3. `test/cli.test.ts:1856`: keep the promise of the last append, and at the end of the test, also when it fails, stop the timer and
   wait for that promise before the folder is removed.
   → verify with a 1 ms timer.
   Deps: none
   Traps: the `rm` in `home()` is registered first and therefore runs first, so an extra `t.after` is too late.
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

None yet.

## Evidence

None yet.

## Review triage

None yet.
