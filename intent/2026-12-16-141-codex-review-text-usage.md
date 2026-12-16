---
status: approved
issue: 141
author: olafkfreund
---

# Intent: Codex native review text and resumed-run usage are wrong

## Problem

1. A Codex native review (`kind: review` with `review_target`) takes its answer from the last ordinary
   message (`src/backends/codex.ts:423`). Codex delivers the review itself as an `item/completed` whose item is
   `exitedReviewMode` with a `review` field; agent-mcp ignores it. Our recorded trace
   (`test/fixtures/codex/ask-schema-review.ndjson:86`, `:88`) happens to carry both, so the test passes; a
   review without a trailing message would return no text or the wrong text.
2. Codex reports the thread's running token total; agent-mcp stores it as the run's usage (`codex.ts:442`).
   A resumed run therefore reports earlier runs' tokens again, and `agent-mcp report` over-counts.

## Proposed outcome

- **O1.** A native review's `final_text` is the review item's text when Codex sends one, whatever messages
  follow it.
- **O2.** A run's `usage` is the tokens used by this run only: the thread total at the end minus the total
  when the run started.
- **O3.** Non-review runs, new (not resumed) runs and the exec transport report as today.
- **O4.** `npm run check` passes.

## Affected users and systems

The Codex adapter (app-server path); `run_result`, `agent-mcp report`, route-outcomes token counts. p620 and
razer at the next bump.

## Constraints

Nothing that works today may break; recorded fixtures stay valid.

## Open questions

None open. Owner's decisions:

1. **Resumed runs with no starting total.** If Codex sends no usage before the first turn, proposed: take the
   first `thread/tokenUsage/updated` of the run's turn minus its `last` figure as the baseline; if that can't
   be established, report usage as unknown rather than the thread total.
