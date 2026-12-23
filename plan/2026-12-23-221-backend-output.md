---
status: approved
issue: 221
tiers:
  1: "standard — new line framing in code all three backends share, with regression tests"
  2: "light — one returned field and four mapped names in one file, with existing tests to extend"
  3: "light — changelog"
reviewers:
  - codex-plan  # plan review (team policy)
  - codex-diff  # diff review (team policy)
files:
  - plan/2026-12-23-221-backend-output.md
  - src/backends/codex.ts
  - test/codex.test.ts
  - CHANGELOG.md
dependencies: []
---

# Plan: backend output is never lost to a character, and Codex errors are named correctly

## Why

- `launch()` (`src/backends/codex.ts:317`) starts every backend and reads its output with `node:readline` (`:366`), which
  also splits on U+2028 and U+2029. JSON allows both unescaped in strings. The pieces then fail `JSON.parse` and are dropped
  with a warning. Reproduced on Node 24.22.3: a run ends `succeeded` with an earlier message as its answer. If the lost line
  is Claude's `result`, the run waits for its timeout.
- Codex exec returns the last `error` event even when the run recovered (`:939`, `:953`), so a successful result says
  `error: "backend_error"`.
- `failureOf` (`:143`) misses four `CodexErrorInfo` values: `apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`,
  `organizationSpendLimitExceeded` and `gatewaySpendLimitExceeded`.

## Proposed outcome

- **O1.** Backend output that contains U+2028 or U+2029 reaches the run whole, on every backend.
- **O2.** A Codex exec run that recovers and succeeds carries no `error`.
- **O3.** The four spend-limit errors end a run as `quota_exhausted`.

## Design

- A small exported function beside `launch()` reads a stream and calls back once per line, split on `\n` only. `launch()`
  uses it, so one change covers all backends, and a test can feed it exact chunks. It decodes with `setEncoding("utf8")`,
  which keeps a character split across chunks whole, and drops one trailing `\r`.
- On the stream's `end` it reads a non-empty tail as a line; an empty tail does not warn. The child's `close` comes after its
  streams have ended, so the tail is read before the run settles. The grace timer (`:354-359`) destroys the streams and
  settles without `end`; an unfinished tail is then dropped, as now.
- It looks for `\n` in the new chunk only and joins the parts when a line ends. Searching one growing string again would be
  quadratic on a very long line.
- Codex exec returns `error` only for `failed`. The reconnect event stays in the log.

Not in this plan:

- An event that parses but cannot be handled ends the server. Containing it changes how runs settle, which is heavy work: it
  is in the intent for #224.
- The quota check ignores account credits (`:1123`). Nobody could show that Codex would run on credits in that state.

Risk: the reader is on every backend's path. The offline end-to-end jobs run the real Codex and Claude CLIs through it.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Output with U+2028 or U+2029 reaches the run whole | framing tests on exact chunks, and a fake-CLI run whose final answer holds both | pre-merge |
| O2 A recovered Codex exec run has no `error` | the reconnect test also expects `error` undefined | pre-merge |
| O3 Spend limits end as `quota_exhausted` | the #89 classification test covers all four | pre-merge |

## Steps

1. `src/backends/codex.ts:366-376`: the line reader as designed; remove the `readline` import. Tests on exact byte chunks:
   both separators; a character split across two chunks; `\r\n`; a last line without a newline; no warning on normal output.
   One fake-CLI run: the final record holds both separators, has no newline, and is the answer → verify by the new tests,
   failing before the change, and by the held-open test (`test/codex.test.ts:901`), which must still pass
   Deps: none
   Traps: a destroyed stream emits no `end`; that path must still settle
   Skills: none
2. `src/backends/codex.ts:143,953`: map the four names; return `error` only when the status is `failed`. Extend the table at
   `test/codex.test.ts:923` and the reconnect test (about `:959`) → verify by both tests, failing before the change
   Deps: none
   Traps: a cancelled run must not report an earlier reconnect notice either
   Skills: none
3. `CHANGELOG.md` (Unreleased): `Fixed` lines naming #221 → verify by reading the diff
   Deps: 1, 2
   Traps: none
   Skills: none

## Tests

Run in parallel: `npm run lint`, both `tsc --noEmit` checks, and the test files split over shards. Then the
`offline-codex` and `offline-claude` CI jobs. All must pass.

## Rollback

Revert the merge commit. Nothing on disk changes.

## Deviations

None yet.

## Evidence

- 1 red: `node --test --test-name-pattern='#221' test/codex.test.ts` → 2 failed: the line came back in three pieces, and no record was received
- 1: `node --test --test-name-pattern='#221|#63' test/codex.test.ts` → 4 passed, the held-open test included
- 2 red: `node --test --test-name-pattern='#89' test/codex.test.ts` → 2 failed: no failure class, and the reconnect notice as `error`
- 2: `node --test --test-name-pattern='#89' test/codex.test.ts` → 2 passed
- 3: CHANGELOG.md
- O1: `node --test --test-name-pattern='#221' test/codex.test.ts` → 2 passed
- O2: `node --test --test-name-pattern='#89' test/codex.test.ts` → 2 passed, `error` undefined after a recovery
- O3: `node --test --test-name-pattern='#89' test/codex.test.ts` → 2 passed, all four names in both handlers
- 1: `lint, both type checks and all tests, in parallel parts` → 1079 passed, 0 failed, 1 skipped

## Review triage

- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] terminating the child does not guarantee a failed run => rejected: the containment step left this plan and is problem 6 in the intent for #224
- codex-plan r1 F2 [blocker] the containment step is heavy => rejected: the step left this plan for the heavy intent for #224; the tail is read on `end`, before `close`, so step 1 orders nothing new
- codex-plan r1 F3 the containment test can pass while the bug remains => rejected: the step left this plan; the stronger test is a constraint in the intent for #224
- codex-plan r1 F4 settlement misstated and chunk test not deterministic => fixed (plan/2026-12-23-221-backend-output.md)
- codex-diff r1: 1 finding
- codex-diff r1 F1 [blocker] no single run shows an answer with both separators and no final newline becoming `final_text` => fixed (test/codex.test.ts)
