---
status: approved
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
   - keep a per-turn flag `reviewDone`, reset to false in `startTurn` (line 466). On `item/completed` with
     `item.type === "exitedReviewMode"`, set `outcome.final_text = item.review`, `reviewDone = true`, emit
     `{ type: "message", text: item.review }`. On `agentMessage`, always emit the message event; set
     `final_text` only when `reviewDone` is false. A queued follow-up turn after a review therefore still
     sets `final_text` from its own answer.
   - keep `baseline` (undefined until the first update). New thread (`!spec.resume_session`): baseline is
     all zeros. Resumed: at the run's first update, baseline = `total − last` per field. If that first
     update has no `last`, usage stays unknown for the whole run (later updates do not set a baseline).
     Report `total − baseline` per field; if any field is negative, set `outcome.usage = undefined` and emit
     no usage event for that update.
   Tests in `test/codex.test.ts`, replaying `test/fixtures/codex/ask-schema-review.ndjson` (review item line
   86, message line 88; usage updates at lines 26, 36, 67):
   - review item only (message line removed in-test) → final_text is the review text (red on main);
   - both present, the trailing `agentMessage` given distinct text in-test → final_text is the review text
     and both `message` events appear in order (red on main);
   - a native review followed by a queued ordinary follow-up → final_text is the follow-up's answer;
   - usage, using the existing resumed `setup + second` replay (test at line 244): resumed → 65,308 input,
     85 output, 65,393 total (baseline 59,761 − 32,658 = 27,103; red on main); the same second-turn slice as
     a new thread → 92,396 input, 100 output, 92,496 total; the resumed replay with one usage notification
     repeated still gives 65,393 (subtraction, not summing `last`);
   - a resumed first update without `last` → no usage at all; an update giving a negative field → no usage
     event for it.
   → verify by `node --test test/codex.test.ts`, then `npm run check`.
   Deps: none
   Traps: notifications are dropped while no turn is active (`codex.ts:408`), so updates before the first
   turn never reach the handler (the turn-id comparison applies only when both ids exist); use the pinned 0.172 types (`ThreadItem`, `ThreadTokenUsage`) without `any`;
   exec (`useExec`) paths must not change; oxlint `--deny-warnings`.
   Skills: none
2. `CHANGELOG.md` Unreleased: two Fixed lines (#141), one for review text, one for usage. → verify by
   `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#141"` → 2.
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

- 1: `npm run check` → 628 pass, 0 fail
- 1 red: `node --test test/codex.test.ts` (old src) → 2 fail
- 2: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c '#141'` → 2

## Review triage
- codex-plan r1: 5 findings
- codex-plan r1 F1 review text guard was run-level; a follow-up turn would lose its answer => fixed (plan r2: per turn)
- codex-plan r1 F2 O2 replay had no turn or expected counts => fixed (plan r2: setup+second, exact counts)
- codex-plan r1 F3 precedence test passes on main (identical texts) => fixed (plan r2: distinct text)
- codex-plan r1 F4 unknown-usage branch untested => fixed (plan r2: missing last, negative field)
- codex-plan r1 F5 changelog grep accepts any mention => fixed (plan r2: two lines under Unreleased)
