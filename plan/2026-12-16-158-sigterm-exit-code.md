---
status: approved
issue: 158
tiers:
  1: "standard — one shared rule in three adapters, with a regression test per adapter"
  2: "light — changelog line, with the check from step 1"
reviewers:
  - codex-plan  # plan review (team policy: a standard step)
  - codex-diff  # diff review: the manager (Claude) implements; Codex did not
files:
  - plan/2026-12-16-158-sigterm-exit-code.md
  - src/backends/codex.ts            # launch(): signalGroup result, stoppedByUs in place of terminated()
  - src/backends/agy.ts
  - src/backends/agy-acp.ts
  - src/backends/claude.ts
  - test/fake-backend.ts             # --term-exit <code>
  - test/fixtures/agy/fake-acp.mjs   # scenario termExit
  - test/agy.test.ts
  - test/agy-acp.test.ts
  - test/claude.test.ts
  - CHANGELOG.md
dependencies: []
---

# Plan: a finished turn is not failed by agy's own exit code on agent-mcp's SIGTERM

## Why

An agy run whose turn finished can still end `failed` / `exit_nonzero`. After the last turn agent-mcp closes
the child's stdin; if the child is still running 5 s later, `terminate()` sends SIGTERM to its process group
(`src/backends/codex.ts:369-379`). The success rule forgives only a death by signal:
`answered && child.terminated() && exit.signal ? 0 : exit.exit_code`. agy traps SIGTERM and exits with a
code (143 by convention), so `exit.signal` is null and finished work is reported as failed. Seen once in about
450 agy runs on p620 (run `f4c84a9c`). The print transport (`src/backends/agy.ts:183`) and Claude
(`src/backends/claude.ts:345`) use the same expression.

## Proposed outcome

- **O1.** An answered agy ACP run whose child ignores stdin EOF and exits 143 on agent-mcp's SIGTERM ends
  `succeeded`.
- **O2.** The same holds for the agy print transport and for Claude.
- **O3.** An ordinary answered run (not cancelled, not an ACP policy stop) whose child exits with any other
  nonzero code after agent-mcp's SIGTERM, or with 143 when agent-mcp delivered no SIGTERM to its process group,
  still ends `failed` with that exit code: a nonzero code the child chose is kept.
- **O4.** Runs that end on their own are unchanged; `npm run check` passes.

## Design

The original adapters (commit `56a1949`, "a forced shutdown counts as exit 0 only when our signal ended the
child; an exit code the child chose is kept") deliberately keep child-chosen codes. The issue proposes
forgiving any code once agent-mcp has signalled. This plan takes the narrower rule: forgive a signal **or**
exit code 143 (128 + SIGTERM), and only when `terminated()` is true. 143 is the conventional
"ended by SIGTERM" code, so the exit is still "our signal ended it"; a code such as 1 or 2 after our signal is
a failure the child reported and stays one.

One helper in `src/backends/codex.ts` replaces `terminated()`, whose only callers are these three
expressions (the object `launch()` returns; its type is inferred):

```ts
// Our SIGTERM ended it: by signal, or by the conventional 128+15 code a child that traps SIGTERM exits with (#158).
const stoppedByUs = (exit: Pick<BackendOutcome, "exit_code" | "signal">) =>
  signalled && (exit.signal !== null || exit.exit_code === 143);
```

`signalled` is true only when `terminate()`'s SIGTERM was delivered: `signalGroup()` returns whether
`process.kill()` succeeded (false when the child had already exited or on `ESRCH`), and `terminate()` records
it. A child that exited 143 on its own, with its whole group gone before our signal, is therefore not counted
as ours. Known limit, accepted: the signal goes to the process group, so if the leader has already exited 143
but a descendant is still in the group, the send succeeds and the leader's own 143 is counted as ours. That
needs the leader to exit 143 by itself in the same moment agent-mcp's 5 s grace runs out after a finished turn;
the cost is one finished run reported `succeeded`, as it would have been had the signal reached it.
`killTimer` is still set as now, so the SIGKILL fallback is unchanged. The argument type is the one
`launch().closed` already resolves to (`signal` is `string | null`).

returned as `stoppedByUs` in place of `terminated`. Each adapter's expression becomes
`answered && child.stoppedByUs(exit) ? 0 : exit.exit_code` (agy-acp keeps its `policyStopped ||` prefix).

Rejected:
- Any code after our SIGTERM (the issue's proposal): reverses the reviewed `56a1949` rule and would hide a
  child that fails during shutdown with a real error code.
- Raising the 5 s grace: makes the race rarer, not gone, and slows every lingering run.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 ACP run, exit 143 on our SIGTERM, succeeds | agy-acp.test.ts termExit 143 case | pre-merge |
| O2 print transport and Claude do the same | agy.test.ts and claude.test.ts --term-exit 143 cases | pre-merge |
| O3 other nonzero codes, or 143 without our signal, still fail | the code-1 case per adapter; the spontaneous 143 case | pre-merge |
| O4 self-ending runs unchanged; check passes | `npm run check` | pre-merge |

## Steps

1. Code and tests:
   - `src/backends/codex.ts:360-384`: `signalGroup()` returns `true` only after `process.kill()` succeeds
     (`false` on the early return and on `ESRCH`); its other callers ignore the result. `terminate()` sets
     `signalled = signalGroup("SIGTERM")`. Replace `terminated` with `stoppedByUs` as above, in the declaration
     and the returned object; `grep -rn "terminated()" src` must then find nothing.
   - `src/backends/agy.ts:181-183`, `src/backends/claude.ts:344-345`, `src/backends/agy-acp.ts:717-719`: use
     `child.stoppedByUs(exit)` (`running.stoppedByUs` in claude.ts); update each comment to "our signal, or the
     143 a child that traps it exits with, counts; any other code the child chose is kept".
   - `test/fake-backend.ts`: option `term-exit` (string). When set, install
     `process.on("SIGTERM", () => process.exit(Number(values["term-exit"])))` and keep the process alive after
     the replay ends (as `--sleep` does), so it lingers past stdin EOF.
   - `test/fixtures/agy/fake-acp.mjs`: scenario `termExit` (number). When set, the `acp` process installs the
     same SIGTERM handler and does not exit on stdin EOF (keep it alive with an interval).
   - Tests, one pair per adapter, next to the existing shutdown tests: an answered turn whose child exits 143 on
     SIGTERM → `succeeded`, exit_code 0; the same with exit 1 → `failed`, raw `exit_code` 1. Each waits the
     5 s shutdown grace: give the tests `{ timeout: 20_000 }`.
   - One more test in `test/agy.test.ts`: an answered print replay with the existing `--exit 143` (the child
     exits 143 on its own at stdin EOF, no SIGTERM) → `failed`, raw `exit_code` 143. It passes before and after
     and guards against forgiving 143 without our signal. (`exit_nonzero` itself comes from `verdict()`, whose
     policy test already covers it.)
   - Red run: the three 143 tests against the old src
     (`git diff -- src > p; git checkout -q -- src; node --test --test-name-pattern="#158" test/...; git apply p`)
     must fail; the code-1 tests pass both before and after.
   → verify by `node --test --test-name-pattern="#158" test/agy.test.ts test/agy-acp.test.ts test/claude.test.ts`
   (7 pass) and `npm run check`.
   Deps: none
   Traps: tests need the real 5 s timer (no fake clock in these suites); keep the comment rule (why only); the
   fakes must not print anything new on stdout (the adapters parse it).
   Skills: none
2. `CHANGELOG.md` under Unreleased: `- Fixed: a finished agy or Claude turn is no longer failed when the child,
   stopped by agent-mcp's SIGTERM after the turn, exits with code 143 (#158).`
   → verify by `grep -n "#158" CHANGELOG.md`.
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the next nixos_config bump (owner's OK).

## Tests

- `node --test --test-name-pattern="#158" test/agy.test.ts test/agy-acp.test.ts test/claude.test.ts` → 7 pass.
- `npm run check` → all pass, none skipped.

## Rollback

Revert the PR's squash commit; the three adapters return to the signal-only rule.

## Deviations

None yet.

## Evidence
- 1: `node --test --test-name-pattern="#158" test/agy.test.ts test/agy-acp.test.ts test/claude.test.ts` → 7 pass, 0 fail
- 1 red: `node --test --test-name-pattern="#158" test/agy.test.ts test/agy-acp.test.ts test/claude.test.ts` (old src) → 3 fail (the three exit-143-on-SIGTERM cases), 4 pass
- 1: `grep -rn "terminated()" src` → no match
- O1: `node --test --test-name-pattern="#158" test/agy-acp.test.ts` → the 143 case ends succeeded, exit_code 0
- O2: `node --test --test-name-pattern="#158" test/agy.test.ts test/claude.test.ts` → the 143 cases end succeeded
- O3: `node --test --test-name-pattern="#158" test/agy.test.ts test/agy-acp.test.ts test/claude.test.ts` → the code-1 cases end failed with exit_code 1; the spontaneous 143 ends failed with exit_code 143
- O4: `npm run check` → 784 pass, 0 fail, 0 skipped
- 2: `grep -n "#158" CHANGELOG.md` → 6:  the turn, exits with code 143 (#158).

## Review triage
- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] the helper's `NodeJS.Signals` argument type rejects `closed`'s `string | null` signal => fixed (argument is `Pick<BackendOutcome, "exit_code" | "signal">`)
- codex-plan r1 F2 [blocker] no test that a spontaneous 143 without our SIGTERM still fails => fixed (agy print `--exit 143` case)
- codex-plan r1 F3 `killTimer` records a SIGTERM attempt even when delivery failed => fixed (`signalled` from `signalGroup()`'s result)
- codex-plan r1 F4 O3's wording covered exit 0, cancel and policy stops => fixed (O3 scoped to ordinary answered runs and nonzero codes)
- codex-plan r2: 2 findings
- codex-plan r2 F1 [blocker] a group send can succeed after the leader already exited 143 while a descendant lives, so 143 is counted as ours => fixed (O3 stated as a delivered group SIGTERM; the limit documented and accepted in Design)
- codex-plan r2 F2 the code-1 cases asserted only `failed`, not the kept code => fixed (assert raw `exit_code` 1)
- codex-diff r1: 2 findings
- codex-diff r1 F1 the reviewer could not run the seven #158 tests (EROFS under /tmp in its sandbox) => rejected: a sandbox limit, not a product failure; the lead's runs are in Evidence and CI runs them
- codex-diff r1 F2 the step 2 Evidence line quoted the wrong grep output => fixed (corrected to line 6)
