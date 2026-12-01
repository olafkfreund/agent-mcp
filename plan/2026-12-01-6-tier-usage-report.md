---
status: approved
issue: 6
spec: spec/2026-12-01-6-tier-usage-report.md
coders:
  1: "codex — carry optional metadata through the run store and existing entry points"
  2: "codex — implement the CLI report and document the contract"
reviewers:
  - "claude (plan) — check compatibility, privacy and report arithmetic"
  - "claude (diff) — verify the CLI and store changes against the approved plan"
files:
  - src/runs.ts
  - src/server.ts
  - src/commands.ts
  - src/cli.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/cli.test.ts
  - docs/tools.md
  - plan/2026-12-01-6-tier-usage-report.md
dependencies: []
---

# Plan: Report agent-mcp usage by model tier

Add optional labels to existing run records and a CLI report over retained
metadata. Keep the current model selection, permissions, verdict logic and
seven MCP tools. Keep older clients and records compatible. Group terminal
runs by backend, model and tier and distinguish missing token counts from
recorded zeroes.

## Steps

1. In `src/runs.ts` (request schema at lines 19–38, `Meta` at 59–78,
   `summary` at 198–200, enqueue at 328–349 and result at 663–679), accept
   optional `tier` matching `^[A-Za-z0-9._-]{1,64}$` and `escalated_from`
   matching the existing run ID rule. Move the existing `validId` pattern
   before schema construction so the same rule validates both. Store both
   at the top level of `Meta`, beside the saved model and effort. Carry
   them through `summary` and the result builder. Keep them out of the
   backend execution spec and leave the internal `retried` flag separate.
   Do not require the escalation's previous record to be retained. Missing
   fields remain absent in old records and older-client responses.

   In `src/server.ts` (schemas at lines 28–89 and handlers at 247–281),
   extend the strict result and list output schemas for those two fields.
   Reuse `runRequestSchema.shape` for `run_start` and keep the existing
   Antigravity-compatible `output_schema` override. In `src/commands.ts`
   (lines 92–110) parse `--tier` and `--escalated-from` using the existing
   CLI parser and pass them into the same manager validation. Inspect
   `runs list` and `runs show` to confirm the shared summary exposes both
   labels. Preserve the existing `runs show` behavior of omitting answer
   text. Keep the new labels outside `Meta.result`, so the old result
   builder's spread of that field cannot carry unknown keys into its
   strict MCP schema.

   Extend the fake-backend tests in `test/server.test.ts` near the existing
   start/result/list round trip (lines 123–181), `test/cli.test.ts` near
   the run and inspection test (lines 545–588), and `test/runs.test.ts`
   near the shared store and private metadata tests (lines 289–300 and
   378–411). Cover a fresh reader using the same private store, a legacy
   record, rejected invalid labels and IDs, accepted labels on unchanged
   model and verdict, and the distinction from the backend retry flag.
   Run `node --test test/runs.test.ts test/server.test.ts test/cli.test.ts`.
2. In `src/commands.ts` (`runsCommand`, lines 140–161) add
   `runs report --since <UTC timestamp> [--until <UTC timestamp>]`.
   Require a UTC ISO 8601 date and time ending in `Z`. Accept whole seconds
   or one to three fractional digits, reject finer precision, and compare
   the parsed UTC date back to the normalized input to reject calendar
   rollover. Default the end
   to the current time captured once, require start before end and return
   the normalized bounds. Update CLI help in `src/cli.ts` (lines 10–20)
   and the run option, reporting and compatibility notes in `docs/tools.md`
   (run inspection around lines 60–118 and CLI examples around 166–175).
   Tell callers to use routing names for tier labels and keep account and
   task data out of the labels.

   In `src/runs.ts`, next to `list` and `records` (lines 682–703), add a
   report method that reuses the existing metadata scan and deadline.
   `readJson` already propagates invalid JSON and I/O failures. Let the
   report alone reject a published record with a mismatched ID or invalid
   terminal `finished_at`, backend, or model. Run creation assigns the
   model and terminal transitions assign `finished_at`. Skip directories
   without a published `meta.json`, as a concurrent writer may still be
   creating one. Preserve list and reconciliation behavior. Count terminal
   records whose `finished_at` lies in `[since, until)`.
   Use one group per backend, model and tier, with `null` for unlabelled
   records. Sort by backend, then model, then tier, with `null` first and
   timezone- and locale-independent string ordering.
   Emit one JSON object with `since`, `until` and `groups`. Each group has
   `backend`, `model`, `tier`, `runs`, `passed`, `escalations`, `pass_rate`
   and `escalation_rate`. Divide both rates by `runs`, counting `succeeded`
   as a pass and a present `escalated_from` as an escalation. Include
   `tokens.input_tokens`, `tokens.output_tokens` and `tokens.total_tokens`,
   each with `sum` and `observed_runs`. Read `Meta.result.usage` and sum
   each finite nonnegative integer independently, including zero. Treat
   invalid or missing fields as unobserved, and use `null` for a sum with
   no observations. A deadline or I/O failure prints a fixed
   error to stderr and exits nonzero with no aggregate on stdout. Report
   an empty successful window as `groups: []`.

   Add CLI and run-store cases in `test/cli.test.ts` (existing run fixtures
   around lines 545–588) and `test/runs.test.ts` (existing private store
   fixtures around lines 289–300). Include exact time boundaries, unfinished
   records, failure/cancel/timeout, stable ordering across several groups,
   a missing parent, an internal retry that is not an escalation, legacy
   records, zero/partial/no usage, an empty window, and a match beyond the
   recent-list limit. Use corrupt JSON and a terminal record with an
   invalid finish timestamp to verify scan failures with no totals on
   stdout. Test missing `--since`, absent or offset timezone, February 30,
   more than three fractional digits, and equal or reversed bounds.
   Assert no stored prompt, answer, event data or account names appear.
   Reuse the fake backends and private `HOME`/XDG test helpers. Run
   `node --test test/runs.test.ts test/cli.test.ts`.
3. Run `npm run check`, `npm run build` and `git diff --check`. Verify the
   compiled CLI against the same fixture. Check baseline compatibility
   with a labelled record by inspecting it through the pre-change
   `runs list` and `run_result` in a private store. The baseline uses a
   plain JSON read, an explicit summary and a result assembled from
   `Meta.result`, so old schemas receive only their existing fields. Run the
   fresh independent diff review against this plan. Open the PR with links
   to intent, spec and plan, and `Closes #6`. Wait for CI before merge.

## Tests

Use Node 22 or later and the locked dependencies. All new assertions run
without live client configuration, subscriptions or model calls. Compare
MCP and CLI inspection of a labelled run and verify report output against
fixture counts for the entire retained window. Capture the successful
tests and the compiled CLI invocation in the PR.

## Rollback

Revert the implementation to remove the options and report. Stored labels
are optional and existing readers continue to consume the other run fields.
No run history migration is required.

## Deviations

- The report disables startup reconciliation so its counts only reflect
  already-published terminal records. Existing commands still reconcile on
  startup. The CLI test verifies an orphan run is left untouched.
