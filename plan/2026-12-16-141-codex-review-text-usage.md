---
status: draft
issue: 141
spec: spec/2026-12-16-141-codex-review-text-usage.md
coders:
  1: agy     # another provider named: owner wants a Codex/agy team per finding; Codex reviews its own protocol
tiers:
  1: "standard — local new logic in one handler, with fixture-replay regression tests"
  2: "light — changelog only"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implemented step 1; Codex knows its app-server events
files:
  - src/backends/codex.ts
  - test/codex.test.ts
  - test/fixtures/codex/*.ndjson   # derived replay fixtures only if the step needs them
  - CHANGELOG.md
  - plan/2026-12-16-141-codex-review-text-usage.md
dependencies: []
---

# Plan: Codex native review text and per-run usage

Approved decisions (spec): on the app-server transport, an `item/completed` whose item is `exitedReviewMode`
sets `final_text` to `item.review`, emits it as a `message` event, and a later `agentMessage` in the run no
longer replaces it. Usage: `thread/tokenUsage/updated` carries `total` and `last`; a new thread reports
`total` as today; a resumed thread takes `baseline = total − last` at the run's first update and reports
`total − baseline` per field; a negative field or a missing first update leaves usage unset. Exec is unchanged.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a native review's final_text is the review item's text | codex.test.ts replay, red first | pre-merge |
| O2 a resumed run's usage counts only its own tokens | codex.test.ts replay of the 27,103 → 92,496 updates | pre-merge |
| O3 non-review, new and exec runs report as today | existing codex.test.ts tests unchanged | pre-merge |
| O4 npm run check passes | `npm run check` | pre-merge |

## Steps

1. `src/backends/codex.ts:426-441` (notification switch, `item/completed` and `thread/tokenUsage/updated`):
   - keep a run-level `reviewText: string | undefined`. On `item/completed` with `item.type ===
     "exitedReviewMode"`, set `outcome.final_text = item.review`, `reviewText = item.review`, emit
     `{ type: "message", text: item.review }`. On `agentMessage`, set `final_text` only when `reviewText` is
     undefined (still emit the message event).
   - keep `baseline` (undefined until the first update). New thread (`!spec.resume_session`): baseline is
     all zeros. Resumed: at the first update, baseline = `total − last` per field. Report
     `total − baseline` per field; if any field is negative, or the first update had no `last`, set
     `outcome.usage = undefined` and emit no usage event.
   Tests in `test/codex.test.ts`, replaying `test/fixtures/codex/ask-schema-review.ndjson` (review item line
   86, message line 88):
   - review item only (message line removed in-test) → final_text is the review text;
   - both present → the review text wins;
   - the same fixture as a resumed run → usage equals the sum of the run's `last` values, not 92,496;
   - as a new run → usage as today (the final `total`).
   → verify by `node --test test/codex.test.ts`, then `npm run check`. Red: the new tests fail on
   `origin/main`.
   Deps: none
   Traps: notifications are already filtered to the active turn (`codex.ts:408`), so updates before a turn
   starts never reach the handler; use the pinned 0.172 types (`ThreadItem`, `ThreadTokenUsage`) without `any`;
   exec (`useExec`) paths must not change; oxlint `--deny-warnings`.
   Skills: none
2. `CHANGELOG.md` Unreleased: two Fixed lines (#141). → verify by `grep -n "#141" CHANGELOG.md`.
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the other wave-1 fixes (p620, razer).

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch state: a Codex native review with `review_target` → final_text is the
  review; a resumed ask → usage well below the thread total.

## Rollback

Revert the squash commit.

## Deviations

None yet.

## Evidence

## Review triage
