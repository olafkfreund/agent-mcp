---
status: draft
issue: 261
tiers:         # every implementation step
  1: "standard — changed test logic, with the failure reproduced before and after"
  2: "light — time limits of tests only, with the whole suite as the check"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-29-261-busy-machine-tests.md
  - test/*.test.ts
  - CHANGELOG.md
dependencies: []
---

# Plan: tests that hold on a busy machine

Tests only; `src/` does not change. All steps stay with the manager, one after the other.

## Why

The Nix build of agent-mcp runs its test suite, so one test that fails on a busy machine stops a whole system update. That happened on
2026-12-29 with three tests, at a load of about 40.

A CPU limit on the test process (`systemd-run --user --scope -p CPUQuota=30%`) gives the same failures without loading the machine:

| Test | Fails at | Cause |
|---|---|---|
| `runs.test.ts:2640` change list over 1 MiB | 25% | the helper `until` gives up after 6 s |
| `runs.test.ts:171` stalled repository probe | 15% | the probe uses 2 s of a 3.5 s deadline, the run needs more than the rest |
| `server.test.ts:725` calls answer before the deadline | 25% | the first call must answer within 1 s of real time |
| `runs.test.ts:871` full queue | 30% | a deadline of 180 ms ends before the run is admitted |
| `policy.test.ts:205` six processes, one lock | 30% | the six processes are stopped after 4.5 s |
| `secrets.test.ts:235` masking 1 MiB, two of seven cases | 30% | the limit of 2 s is real time, not work |
| `cli.test.ts:822` and `cli.test.ts:1258` | 30% | the test's own limit of 30 s |

The rest of the suite passes at 30%, but 21 more tests use over half of their time limit there.

## Proposed outcome

- **O1.** Each test in the table passes at the CPU limit where it fails now.
- **O2.** Each changed test still fails when the behaviour it checks is broken.
- **O3.** The whole suite passes with each file held to 30% of one CPU.
- **O4.** On a free machine the suite does not get slower by more than a few seconds.

## Design

- **D1.** A limit that only stops a test that hangs may be long: it costs nothing when the test passes. `until` waits 30 s in
  `runs.test.ts`, `notify.test.ts` and `process-group.test.ts`.
- **D2.** A limit that is the point of a test keeps its meaning. It moves away from the normal time, but stays well below the time a
  broken version takes:
  - *Stalled probe:* a deadline of 25 s. A version that waits for the probe reaches the deadline and fails.
  - *Calls before the deadline:* each call may take 10 s. A version that ignores the deadline takes at least 20 s.
  - *Full queue:* a deadline of 2 s for the fifth run and an allowance of 10 s. A version that ignores the deadline takes 50 s.
- **D3.** The masking tests measure CPU time of the process (`process.cpuUsage()`) in place of real time. The limit of 2 s stays, so a
  slow algorithm is still caught.
- **D4.** Time limits of a test, or of its child processes, become 60 s where the test fails at 30% or uses over half of its limit there;
  120 s where it is 60 s already.

Tried in a throwaway copy: the three tests of the issue pass at 25%, 15% and 10% with D1 and D2. With the probe's budget or the call
deadline broken on purpose, they still fail.

Rejected: skipping these tests in the Nix build (it would hide real faults); running fewer tests at once (slower for everybody, and the load
comes from other builds); one factor on all limits (it would also loosen the limits that are the point of a test).

Risk: a hanging test now takes up to 60 s to fail instead of 30 s.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the nine tests pass where they failed | each one at its limit from the table, three times | pre-merge |
| O2 they still catch a fault | the behaviour broken on purpose, for each test changed under D2 and D3 | pre-merge |
| O3 the suite passes at 30% | the scan of all files, 12 at a time | pre-merge |
| O4 no slower | the time of the suite in five parts, before and after | pre-merge |

## Steps

1. The tests of the table: D1 in the three `until` helpers, D2 in `runs.test.ts:171`, `runs.test.ts:871` and `server.test.ts:725`, D3 in
   `secrets.test.ts:235` and its neighbours that measure real time.
   → verify by O1 and O2.
   Deps: none
   Traps: a changed limit must stay below the time of the broken version; work out both. Never run two whole copies of
   `runs.test.ts` at once.
   Skills: none
2. D4: `policy.test.ts:205` (also its child limit of 4.5 s), `cli.test.ts` 822, 1248, 1258, 1310, 1481, 1656, 1705, 1762,
   `agy-acp.test.ts` 762, 1103, 1253, 1794, 1901, `codex.test.ts` 878, `follow.test.ts` 232 and 431 (if they have such a limit),
   `server.test.ts` 437, 456, 477, 596, 1453. CHANGELOG.
   → verify by O3 and O4.
   Deps: 1
   Traps: where the time limit itself is what the test proves, leave it and say so under Deviations.
   Skills: none

## Post-merge

None. The change reaches the hosts with the next release; the owner decides when.

## Tests

- O1 to O4, then the full suite in five parallel parts, lint and both type checks → pass.

## Rollback

Revert the merge.

## Deviations

None yet.

## Evidence

None yet.

## Review triage

None yet.
