---
status: draft
issue: 221
tiers:
  1: "standard — new line framing in code all three backends share, with regression tests"
  2: "standard — a failure path in the shared launcher, with a crash test per backend"
  3: "light — one returned field and four mapped names in one file, with existing tests to extend"
  4: "light — changelog"
reviewers:
  - codex-plan  # plan review (team policy)
  - codex-diff  # diff review (team policy)
files:
  - plan/2026-12-23-221-backend-output.md
  - src/backends/codex.ts
  - test/codex.test.ts
  - test/claude.test.ts
  - test/agy-acp.test.ts
  - CHANGELOG.md
dependencies: []
---

# Plan: backend output is never lost to a character, and a bad event fails one run

## Why

`launch()` (`src/backends/codex.ts:317`) starts every backend and reads its output with `node:readline` (`:366`).

- `readline` also splits on U+2028 and U+2029, which JSON allows unescaped in strings. Both halves then fail
  `JSON.parse` and are dropped with a warning. Reproduced on Node 24.22.3: a run ends `succeeded` with an earlier
  message as its answer. If the lost line is Claude's `result`, the run waits for its timeout.
- `receive(message)` (`:375`) is outside the `try`, and `src/` has no `uncaughtException` handler. Reproduced: the
  Claude event `{"type":"assistant","message":{"content":[null]}}` ends the host process, and every run with it.
- Codex exec returns the last `error` event even when the run recovered (`:939`, `:953`), so a successful result says
  `error: "backend_error"`.
- `failureOf` (`:143`) misses four `CodexErrorInfo` values: `apiKeySpendLimitExceeded`, `projectSpendLimitExceeded`,
  `organizationSpendLimitExceeded` and `gatewaySpendLimitExceeded`.

## Proposed outcome

- **O1.** Backend output that contains U+2028 or U+2029 reaches the run whole, on every backend.
- **O2.** An event agent-mcp cannot handle fails its own run promptly; the server and its other runs go on.
- **O3.** A Codex exec run that recovers and succeeds carries no `error`.
- **O4.** The four spend-limit errors end a run as `quota_exhausted`.

## Design

- Frame on `\n` only, in `launch()`, so one change covers all backends. Decode with `setEncoding("utf8")`, which keeps a
  character split across chunks whole. Drop one trailing `\r`. At the end of the stream, read a non-empty tail as a line;
  an empty tail must not warn.
- Look for `\n` in the new chunk only and join the parts when a line ends. Appending to one string and searching it again
  would be quadratic on a very long line.
- Wrap `receive()` in its own `try`. On a throw: one warning event without the content, then the existing `terminate()`,
  so the adapter ends the run as failed. A process-wide handler is rejected: it would leave the run's state unresolved.
- Codex exec returns `error` only for `failed`, as the app-server path already does. The reconnect event stays in the log.

Not in this plan: the quota check ignores account credits (`:1123`). Nobody could show that Codex would run on credits in
that state, so it needs evidence first.

Risk: the reader is on every backend's path. The offline end-to-end jobs run the real Codex and Claude CLIs through it.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Output with U+2028 or U+2029 reaches the run whole | fake-CLI tests for Codex, Claude and agy | pre-merge |
| O2 An event that cannot be handled fails its own run only | test: null content block, the run ends `failed`, the process lives | pre-merge |
| O3 A recovered Codex exec run has no `error` | the reconnect test also expects `error` undefined | pre-merge |
| O4 Spend limits end as `quota_exhausted` | the #89 classification test covers all four | pre-merge |

## Steps

1. `src/backends/codex.ts:366-376`: replace `createInterface` with `\n` framing as designed; remove the unused import.
   Tests: both separators inside a string; a multi-byte character split across two writes; `\r\n`; a last line without a
   newline; normal output gives no warning → verify by the new tests, failing before the change
   Deps: none
   Traps: the outcome is settled on `close`; the tail must be read before that. `output_held_open` destroys stdout, which
   emits no `end`: that path must still settle
   Skills: none
2. `src/backends/codex.ts:375`: contain a throw from `receive()` and terminate the run. Tests in the three adapter test
   files with one malformed nested event each → verify by the new tests, failing before the change
   Deps: 1
   Traps: `terminate()` is declared below the reader but hoisted; later lines after the throw must be ignored. Never log the
   content: events are persisted
   Skills: none
3. `src/backends/codex.ts:143` and `:953`: map the four names; return `error` only when the status is `failed`. Extend the
   #89 test (`test/codex.test.ts:911`) and the reconnect test (about `:959`) → verify by both tests
   Deps: none
   Traps: a cancelled run must not report an earlier reconnect notice either
   Skills: none
4. `CHANGELOG.md` (Unreleased): two `Fixed` lines naming #221 → verify by reading the diff
   Deps: 1, 2, 3
   Traps: none
   Skills: none

## Tests

Run in parallel: `npm run lint`, both `tsc --noEmit` checks, and the test files split over shards. Then the
`offline-codex` and `offline-claude` CI jobs. All pass.

## Rollback

Revert the merge commit. Nothing on disk changes.

## Deviations

None yet.

## Evidence

## Review triage
