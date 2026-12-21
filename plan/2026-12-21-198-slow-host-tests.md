---
status: approved
issue: 198
tiers:
  1: "light — test-only edits in test/server.test.ts (about 6 lines), checked by a CPU-throttled run that fails today"
  2: "light — one number in test/codex.test.ts, checked by node --test test/codex.test.ts"
reviewers:
  - codex-diff  # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-21-198-slow-host-tests.md
  - test/server.test.ts
  - test/codex.test.ts
dependencies: []
---

# Plan: three tests stop failing on a slow host (p510)

## Why

Building agent-mcp 2350562 from source on p510 (nixos_config#3855) failed with 3 of 998 tests, so p510
could only be deployed by copying p620's build. Each test assumes a fast host:

- `test/server.test.ts:550` ("steer on agy is unsupported ...") gives the fake agy run 4 s to emit its
  first event (`run_status` `wait_s: 4`, line 561) and the whole test 10 s. On p510 `after_event` was 0.
- `test/server.test.ts:768` ("a terminal run_status carries the run_result payload ...") starts a run with
  `wait_s: 4` (line 792) and then replaces its `final.md` with a FIFO (lines 793-795), assuming the run has
  finished. On a slow host it has not: the run writes `final.md` after the `rm`, so `mkfifo` fails
  (`Error: mkfifo` on p510), or the run is still `running` at line 797.
- `test/codex.test.ts:898` (#146 inventory cases) uses the `ruled()` harness, which sets
  `discoveryTimeoutMs: 1_000` (line 744). That one timeout also covers the server-level tool discovery,
  which spawns the fake Codex; on p510 it ran out first, giving `tool_rules_unenforced: Codex tool
  discovery failed` instead of `mcp_inventory_unexpected`.

Reproduced on p620 with the CPU throttled to 15%
(`systemd-run --user --wait --pipe --same-dir -p CPUQuota=15% node --test ...`): the two server tests fail
(the first by the 10 s test timeout, the second with `'running' !== 'succeeded'` at line 797). The Codex
test passes there; its p510 failure is taken from the build log.

## Proposed outcome

- **O1.** The two server tests pass on p620 with the CPU throttled to 15%.
- **O2.** The Codex #146 test's discovery has 5 s instead of 1 s, and the test still passes.
- **O3.** The agent-mcp Nix package builds on p510 from source.

## Design

Make each test wait for the state it needs instead of assuming a fast host:

- Line 561 and the line 776-777 `run_start` calls: `wait_s: 4` becomes `wait_s: 20`. `run_status` and
  `run_start` return as soon as the event or the final state arrives, so a fast host waits no longer.
  Test timeouts grow to match: line 550 `10_000` → `40_000`, line 768 `20_000` → `60_000`.
- Line 768 test: after `run_start` (line 792), `await slow.finished(run_id)` before removing `final.md`.
  The FIFO is then created after the run has written its result, which is what the test means to check.
- `test/codex.test.ts:744`: `discoveryTimeoutMs: 1_000` → `5_000`. The two `"hang"` cases wait out this
  timeout, so the test grows by about 8 s on every host (it took 34.6 s throttled; its own limit is 60 s).

Alternatives rejected:

- **Skip slow tests inside the Nix build.** Hides real regressions on the hosts that build agent-mcp.
- **Separate timeouts for server discovery and the thread inventory in the harness.** Keeps the hang cases
  fast, but it adds a production option for a test. Not worth 8 s.
- **Limit `node --test` concurrency in the Nix build.** p510's load comes from the whole host, not only
  the test runner, and the race in the line-768 test is a test bug on any slow host.

Risk: on p510 the Codex discovery could still exceed 5 s; O3 shows whether it does.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The two server tests pass on p620 with the CPU throttled to 15% | `systemd-run --user --wait --pipe --same-dir -p CPUQuota=15% node --test --test-name-pattern=...` on both tests: fails before step 1, passes after | pre-merge |
| O2 The Codex #146 test has 5 s discovery and passes | `node --test test/codex.test.ts` passes; line 744 reads `5_000`; `npm run check` | pre-merge |
| O3 The agent-mcp package builds on p510 from source | at the next nixos_config bump, `nix build` of the agent-mcp derivation on p510 with no substituters exits 0 | post-merge |

## Steps

1. `test/server.test.ts`: line 550 timeout `10_000` → `40_000`, line 561 `wait_s: 4` → `20`; line 768
   timeout `20_000` → `60_000`, lines 776-777 `wait_s: 4` → `20`, and after line 792 add
   `await slow.finished(run_id);` → verify by the throttled run of both tests (O1), red before the edit.
   Deps: none.
   Traps: none.
   Skills: none.
2. `test/codex.test.ts:744`: `discoveryTimeoutMs: 1_000` → `5_000` → verify by `node --test test/codex.test.ts`
   and `npm run check` (about 10 minutes on p620).
   Deps: none.
   Traps: none.
   Skills: none.

## Post-merge

1. At the next nixos_config agent-mcp bump, build the agent-mcp derivation on p510 from source (not copied
   from p620; p510 builds need the owner's OK), check the exit code, and tick O3 on #198.

## Tests

- The throttled run of the two server tests → pass.
- `node --test test/codex.test.ts` → pass.
- `npm run check` → exit 0.

## Rollback

Revert the commit.

## Deviations

- Step 1: both edited server setups also get `deadlineMs: 25_000` (lines 558 and 773). The per-call deadline
  (default 5 s, `src/runs.ts:442` and `:1570`) caps `wait_s`, so `wait_s: 20` alone could not wait past 5 s
  (codex-diff r1 F2). The FIFO setup keeps its 700 ms deadline.
- Step 2: the inherit-mode case's thread-inventory delay goes from 1.5 s to 6 s (`test/codex.test.ts:947`), so
  it still arrives after the 5 s discovery timeout and still proves inherit runs apply no deadline
  (codex-diff r1 F1). That test grows from about 2.6 s to 7 s.

## Evidence

- 1: e5b362f
- 1: ab4b864
- 1 red: `systemd-run --user --wait --pipe --same-dir -p CPUQuota=15% node --test --test-name-pattern="steer on agy is unsupported|a terminal run_status carries" test/server.test.ts` (before step 1) → fail: the steer test timed out after 10000 ms; the run_result test `'running' !== 'succeeded'` at line 797
- 1: `systemd-run --user --wait --pipe --same-dir -p CPUQuota=15% node --test --test-name-pattern="steer on agy is unsupported|a terminal run_status carries" test/server.test.ts` → pass 2, fail 0 (13.2 s and 22.4 s)
- 2: e5b362f
- 2: `node --test test/codex.test.ts` → pass 82, fail 0; the #146 inventory test 14.1 s, the inherit case 7.0 s with the 6 s delay
- 2: `npm run check` → exit 0; tests 996, pass 995, fail 0
- O1: `systemd-run --user --wait --pipe --same-dir -p CPUQuota=15% node --test --test-name-pattern="steer on agy is unsupported|a terminal run_status carries" test/server.test.ts` → pass 2, fail 0
- O2: `npm run check` → exit 0; `test/codex.test.ts:744` reads `discoveryTimeoutMs: 5_000`

## Review triage

- codex-diff r1: 2 findings
- codex-diff r1 F1 the 5 s discovery timeout exceeds the inherit case's 1.5 s delay, so that case no longer proves inherit runs apply no deadline => fixed (ab4b864: delay 6 s, `test/codex.test.ts:947`)
- codex-diff r1 F2 the 5 s per-call deadline caps `wait_s: 20`, so the server waits cannot exceed 5 s => fixed (ab4b864: `deadlineMs: 25_000` on both setups)
