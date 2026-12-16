---
status: approved
issue: 141
intent: intent/2026-12-16-141-codex-review-text-usage.md
---

# Spec: Codex native review text and resumed-run usage

## Design

1. **Review text.** In the app-server notification handler (`src/backends/codex.ts:423-430`), an
   `item/completed` whose item type is `exitedReviewMode` (pinned type `ThreadItem`, field `review: string`)
   sets `outcome.final_text` to `item.review`, emits it as a `message` event, and marks the review as final, so
   a later `agentMessage` in the same turn no longer replaces it. Other runs keep taking the last
   `agentMessage`.
2. **Per-run usage.** `thread/tokenUsage/updated` carries `tokenUsage.total` (the thread's running total) and
   `tokenUsage.last` (the latest model call). The adapter keeps a baseline:
   - a new thread (no `resume_session`): baseline 0, so usage is unchanged from today;
   - a resumed thread (reopened twice after diff reviews): the baseline is the thread total Codex itself
     reports on resume. Probed on codex 0.178 (p620): straight after `thread/resume` answers, before any
     turn, Codex sends `thread/tokenUsage/updated` whose `turnId` is the previous turn's and whose `total` is
     the thread's current total (69,092, matching the earlier run's own figures). The adapter takes the
     `total` of the last such update whose `turnId` is not one of this run's turns, received before the
     run's first own update, as the baseline. Each own update reports `total − baseline` per field.
   - no such update before the run's first own update: usage is left unset (unknown), never the thread total.
   If a field would go negative, usage is left unset for that update.
   Why not agent-mcp's run records (the second draft): Codex's diff reviews r2 and r3 showed that the record
   order is not the thread's order. Queued, concurrent, refused and orphaned runs each give a wrong
   baseline, and the record would also leak into `runs_list`. Codex's own figure at resume has none of
   these. Why not `total − last` (the first draft): an interrupt repeats old totals with no new call.
3. The exec transport is unchanged (O3).
4. `CHANGELOG.md`: two Fixed lines.

## Alternatives rejected

- **Summing `last` across updates:** the recorded trace has several updates in one turn, some repeating the
  same call; summing double-counts.
- **Reporting the thread total in a new field:** not needed by any caller; adds API surface.

## Risks

- If Codex sends the first usage update after several model calls in a resumed turn, `total − last` puts the
  earlier calls of this run into the baseline and under-counts; it never over-counts.
- Hosts: p620 and razer at the next bump.

## Verification

- O1: `test/codex.test.ts`: replay of the recorded review with the trailing `agentMessage` removed returns the
  review item's text; with both present, the review item's text wins. Red run first.
- O2: `test/codex.test.ts`: a resumed run whose updates go from total 27,103 to 92,496 reports only this run's
  tokens (computed from the fixture's `last`), not 92,496; a new run reports as today.
- O3: existing exec and non-review tests unchanged.
- O4: `npm run check`.
