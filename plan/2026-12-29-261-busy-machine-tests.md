---
status: approved
issue: 261
tiers:         # every implementation step
  1: "standard — changed test logic, with the failure reproduced before and after"
  2: "standard — time limits in several test files, with the whole suite as the check"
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

That is ten test cases: the server test runs twice, and two masking cases fail. The rest of the suite passes at 30%.

## Proposed outcome

- **O1.** Each test in the table passes at the CPU limit where it fails now.
- **O2.** Each check of a time that this plan changes still fails when the behaviour is broken, also when it is only late.
- **O3.** The whole suite passes with each file held to 30% of one CPU.
- **O4.** On a free machine no part of the suite gets slower by more than 15 s.

## Design

- **D1.** A limit that only stops a test that hangs may be long: it costs nothing when the test passes. `until` waits 30 s in
  `runs.test.ts`, `notify.test.ts` and `process-group.test.ts`. The checks after it stay.
- **D2.** A limit that is the point of a test stays tied to the time that the code promises:
  - *Stalled probe:* the test measures the time from the probe's start to the hand-off to the adapter and wants less than 5 s; the code
    allows the probe 2 s. The run itself gets a deadline of 25 s, and the test's keep-alive timer 30 s.
  - *Calls before the deadline:* the server's deadline goes from 700 ms to 2 s, so that a slow machine can admit the first run. Each call
    must answer within 4.5 s.
  - *Full queue:* the fifth run gets a deadline of 2 s. Both allowances go from 2 s to 5 s, still below the 10 s and 50 s that the calls
    ask to wait.
- **D3.** All 16 speed tests in `secrets.test.ts` (seven of 5 MiB, seven of 1 MiB in pieces, the one of 500 ms and the one of 4 s) measure CPU time
  (`process.cpuUsage()`) in place of real time. Each keeps its own limit (500 ms, 2 s, 4 s). The guard test at `agy-acp.test.ts:61` did
  not fail and stays as it is.
- **D4.** Time limits of whole tests go up only where a test needs much more time on a slow machine: `cli.test.ts` and the
  `policy.test.ts` lock test with its child limit to 60 s, `cli.test.ts:1310` to 120 s, `agy-acp.test.ts:1253` to 60 s,
  `server.test.ts` 437, 456, 477 and 596 to 30 s.
  Tests that mostly wait a fixed time keep their limit, because there it is the only check of that time: `agy-acp.test.ts` 762, 1103, 1794
  and 1901, and `codex.test.ts` 878. They need at most 3 s more at 30%.

Tried in a throwaway copy:

| Test | Passes at | Fault put in | Result |
|---|---|---|---|
| stalled probe | 10% | the probe may take 8 s | fails, hand-off after 8.0 s |
| calls before the deadline | 15% | the server answers after 5 s | fails, 5.0 s |
| full queue | 30%, not at 15% | not tried yet | step 1 does it |
| masking, nine cases | 25% | not tried yet | at most 1.2 s of CPU time, at 25% and at full speed |
| change list | 15% | none: only the wait of D1 changes | |

Rejected: skipping these tests in the Nix build (it would hide real faults); running fewer tests at once (slower for everybody, and the load
comes from other builds); one factor on all limits (it would hide late answers).

Risk: a hanging test takes longer to fail. A machine even slower than 30% of one CPU per test file can still fail.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the ten cases pass where they failed | each one at its limit from the table, three times | pre-merge |
| O2 late behaviour is still caught | one fault for each check of D2, one slowed masking function for D3 | pre-merge |
| O3 the suite passes at 30% | the scan of all files, 12 at a time | pre-merge |
| O4 no slower | the time of the suite in five parts, before and after | pre-merge |

## Steps

1. D1 in the three `until` helpers; D2 in `runs.test.ts:171`, `runs.test.ts:871` and `server.test.ts:725`; D3 in `secrets.test.ts`.
   → verify by O2, and by the runs of these tests at their CPU limits.
   Deps: none
   Traps: a limit must stay below the time of the late version, not only below that of a version with no limit at all. Never run two
   whole copies of `runs.test.ts` at once.
   Skills: none
2. D4 in `cli.test.ts` (822, 1248, 1258, 1310, 1481, 1656, 1705, 1762), `policy.test.ts:205`, `agy-acp.test.ts:1253` and
   `server.test.ts` (437, 456, 477, 596). CHANGELOG.
   → verify by O1, O3 and O4.
   Deps: 1
   Traps: before raising a limit, read what else in the test checks the time; if nothing does and the time matters, leave it and say so
   under Deviations (`server.test.ts:456` checks a confirmation deadline).
   Skills: none

## Post-merge

None. The change reaches the hosts with the next release; the owner decides when.

## Tests

- O1 to O4, then the full suite in five parallel parts, lint and both type checks → pass.

## Rollback

Revert the merge.

## Deviations

- D1, D2: stricter than planned, after the diff review. The hand-off after the probe must come within 3.5 s (planned 5 s), a server call within
  2.8 s (planned 4.5 s: the deadline of 2 s plus the 0.8 s that the test allowed before), and the two allowances of the full queue stay at
  2 s (planned 5 s). `statusIs` still waits only 6 s for a run that must time out.
- D4: `cli.test.ts:822` gets 300 s, not 60 s. It needs about 60 s of CPU time, so more than three minutes at 30%.
- D1, found by the last full run: `deadline()` in `runs.test.ts` allows 20 s, not 4 s, as in `cancel.test.ts`. A test that is not in the table
  failed because starting a process was held up in the kernel (`kernel_clone`) while the processors were idle; with 20 copies at once about
  half failed. The shared
  cleanup, and the checks for which 4 s or 6 s is the point, keep their old limit.

## Evidence

- 1: 1a86065
- 1: 776373c
- 1: c6d4c13
- 1: fb6852d
- 1: `node --test --test-name-pattern=<test>` with the probe at 4 s → fails, hand-off after 4.0 s
- 1: `node --test --test-name-pattern=<test>` with the server 1.5 s late → fails, 3.5 s
- 1: `node --test --test-name-pattern=<test>` with a queued start or a status poll 3 s late → each fails
- 1: `node --test test/secrets.test.ts` with the masking slowed down → the cases of 5 MiB, of 500 ms, in pieces and streamed are caught
- 1: `node --test --test-name-pattern=<the test of the last deviation>` 20 copies at once → 20 pass, before the change 10
- 2: ee8adce
- 2: 776373c
- O1: `systemd-run --user --scope -p CPUQuota=<limit> node --test --test-name-pattern=<test>` → nine of the ten cases pass 3 of 3 at the limits of
  the table; the herdr test passes in the scan and once more alone at 30%
- O2: fb6852d
- O3: `node --test <file>` for each of 42 files at 30% of a CPU, 12 at a time → 42 pass, at 776373c; the tests changed after it pass alone
- O4: `node --test` in five parts, before and after → server 132 s and 135 s, cli 140 s and 128 s, runs 215 s and 206 s, worktrees 225 s and
  183 s, the rest 325 s and 321 s; 1581 pass, 0 fail, 1 skipped

## Review triage

- codex-plan r1: 5 findings
- codex-plan r1 F1 [blocker] longer test limits hide a late command-update wait and a late SIGTERM => fixed (plan/2026-12-29-261-busy-machine-tests.md)
- codex-plan r1 F2 [blocker] the probe's 2 s budget is not measured; a cutoff of 8 s would pass => fixed (plan/2026-12-29-261-busy-machine-tests.md)
- codex-plan r1 F3 [blocker] an allowance of 10 s does not prove the 700 ms deadline, and admission can still fail => fixed (plan/2026-12-29-261-busy-machine-tests.md)
- codex-plan r1 F4 steps verify outcomes before the changes they need; O4 has no number => fixed (plan/2026-12-29-261-busy-machine-tests.md)
- codex-plan r1 F5 the masking tests in scope and their limits are not named => fixed (plan/2026-12-29-261-busy-machine-tests.md)
- codex-diff r1: 4 findings
- codex-diff r1 F1 the longer `until` hides a late run or queue timeout => fixed (test/runs.test.ts)
- codex-diff r1 F2 a doubled probe budget would pass => fixed (test/runs.test.ts)
- codex-diff r1 F3 a queued wait that returns 3 s late would pass => fixed (test/runs.test.ts)
- codex-diff r1 F4 a server reply 2 s late would pass => fixed (test/server.test.ts)
- codex-diff r2: 3 findings
- codex-diff r2 F1 two timeout checks see the timeout through another state and wait 30 s; a last read can take 20 s => fixed (test/runs.test.ts)
- codex-diff r2 F2 a late `git_timeout` in admission and a slow cancel pass with the 20 s default => fixed (test/runs.test.ts)
- codex-diff r2 F3 a wrapper that is killed too late ends by itself after 60 s and passes => fixed (test/cli.test.ts)
