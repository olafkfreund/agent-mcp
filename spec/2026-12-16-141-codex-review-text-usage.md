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
   - a resumed thread: on the run's first usage update, baseline = `total − last` (owner's decision 1); each
     update then reports `total − baseline` per field (input, output, total).
   If a field would go negative or the first update is missing, usage is left unset (unknown) rather than the
   thread total.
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
