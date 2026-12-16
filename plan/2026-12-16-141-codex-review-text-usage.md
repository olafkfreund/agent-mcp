---
status: approved
issue: 141
spec: spec/2026-12-16-141-codex-review-text-usage.md
coders:
  1: agy     # another provider named: owner wants a Codex/agy team per finding; Codex reviews its own protocol
  3: agy     # another provider named: same team split as step 1
  4: agy     # another provider named: same team split; Codex reviews
tiers:
  1: "standard — local new logic in one handler, with fixture-replay regression tests"
  2: "light — changelog only"
  3: "standard — run-record field and adapter baseline, three files, with replay and manager tests"
  4: "standard — adapter-only baseline from the resume report, removing step 3's record lookup, replay tests"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implemented step 1; Codex knows its app-server events
files:
  - src/backends/codex.ts
  - src/backends/types.ts       # step 3: thread_usage and usage_baseline
  - src/runs.ts                 # step 3: record and look up the thread total
  - src/run-schemas.ts          # step 3: Meta declaration (thread_usage)
  - test/runs.test.ts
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
`total` as today. A resumed thread (spec reopened after the diff review) takes as baseline the thread total
recorded by the newest earlier agent-mcp run on the same session; with no such record usage is unset; each
update reports `total − baseline` per field and a negative field leaves that update unset. Exec is unchanged.
Steps 1 and 2 are done (`837e03c`, `45e30b5`); step 3 replaces step 1's `total − last` baseline.
Spec reopened again after diff review r3: step 4 replaces step 3's run-record baseline with the total Codex
reports right after `thread/resume` (a `thread/tokenUsage/updated` carrying the previous turn's id, before
any turn; probed on codex 0.178). With no such report before the run's own first update, usage is unknown.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a native review's final_text is the review item's text | codex.test.ts replay, red first | pre-merge |
| O2 a resumed run's usage counts only its own tokens | codex.test.ts replays with a resume report; live resume on p620 | pre-merge |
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

3. Recorded baseline (spec decision 2, reopened):
   - `src/backends/types.ts`: `BackendOutcome` gains `thread_usage?: Usage` (the thread's running total at the
     run's last usage update); `RunSpec` gains `usage_baseline?: Usage`.
   - `src/backends/codex.ts:352-470`: drop the `total − last` derivation. Baseline = zeros for a new thread;
     for a resumed thread `spec.usage_baseline` when set, else `usageUnknown = true` from the start. Each
     accepted update stores `total` (input, output, total) in `outcome.thread_usage`, also when usage is unknown
     or negative. Report `total − baseline` per field as now.
   - `src/run-schemas.ts:181-202` (the `Meta` declaration, next to `session_id`): `Meta` gains
     `thread_usage?: Usage`. `src/runs.ts:1032` writes it next to `session_id` at finish (never in `toResult`
     or summaries). Before the spec is built (line ~643), when `request.resume_session` is
     set and the backend is `codex`, read `this.records()` and take the newest (`created_at`) record with the
     same backend and `session_id`; if that record has `thread_usage`, pass it as `spec.usage_baseline`,
     otherwise leave it unset (an older record's total would miss the newer run's tokens). A read error
     leaves it unset (usage unknown), never fails the run.
   Tests:
   - `test/codex.test.ts`: replace the r1 `total − last` usage tests. Resumed `setup + second` replay with
     `usage_baseline` = the `first` turn's total (`ask-schema-review.ndjson:26`, 27,103 total, its
     input/output split from that line) → 65,308 / 85 / 65,393; resumed without `usage_baseline` → no usage
     event and `usage` undefined; resumed with `usage_baseline` = the total at `steer-interrupt.ndjson:35`
     (51,865) and the repeated update at line 53 replayed as the run's first update → 0 / 0 / 0, not 25,954;
     a new thread → unchanged;
     `thread_usage` equals the last update's total in each case.
   - `test/runs.test.ts`: with a fake codex adapter that captures its spec and returns `thread_usage`, a second
     run resuming the first's `session_id` gets `usage_baseline` equal to the first's `thread_usage`; with run
     A (total recorded) then run B on the same session (no total), run C gets no baseline; a resume of an
     unknown session gets none; a run on another backend with the same id is ignored.
   → verify by `node --test test/codex.test.ts test/runs.test.ts`, then `npm run check`; red: the interrupt
   test fails on the step-1 code.
   Deps: 1
   Traps: `records()` reads every run's meta; keep it to resumed Codex runs only. Meta is written atomically
   via the existing write path; do not add a second write. `thread_usage` must not reach `run_result`
   (results are a `Pick` at `runs.ts:1465`). Exec paths (`useExec`) unchanged. oxlint `--deny-warnings`.
   Skills: none

4. Baseline from Codex's resume report (spec reopened after diff review r3):
   - Remove step 3's run-record parts: `usageBaseline()` and its call and the `app` gate in `src/runs.ts`;
     the `thread_usage` write at finish; `request.resume_session` at both admission sites (~676, ~738);
     `Meta.thread_usage` and `Meta.request.resume_session` in `src/run-schemas.ts`; `RunSpec.usage_baseline`
     and `BackendOutcome.thread_usage` in `src/backends/types.ts`; both #141 manager tests in
     `test/runs.test.ts`. `git diff origin/main -- src/runs.ts src/run-schemas.ts src/backends/types.ts
     test/runs.test.ts` is then empty.
   - `src/backends/codex.ts` `receive` (~412-420), before the `!active` drop: for a resumed run, a
     `thread/tokenUsage/updated` on this thread received while this run has no own turn id yet (`active?.id`
     unset) fixes `priorTurn` (first such `turnId`). Every update whose `turnId === priorTurn` sets the
     baseline to its `total` and is not reported. The handler then returns. Other updates are the run's own:
     report `total − baseline` per field, or no usage when the baseline is unset (no report came) or a
     field is negative. A new thread keeps the zero baseline. Drop the `usage_baseline` branch.
   Tests in `test/codex.test.ts`, replacing step 3's adapter tests:
   - The resumed `setup + second` replay with a resume report inserted in-test after the
     `thread/resume` reply (the `first` turn's id and its total from `ask-schema-review.ndjson:26`) →
     65,308 / 85 / 65,393, and no usage event for the report itself.
   - The report arriving before `startTurn` (while `active` is unset) → the same result.
   - Without a report → `usage` undefined and no usage event.
   - A report with total 51,865 (`steer-interrupt.ndjson:35`'s turn), then line 53's repeated update as this
     run's own turn → 0 / 0 / 0.
   - A new thread → unchanged.
   → verify by `node --test test/codex.test.ts test/runs.test.ts`, then `npm run check`. Red: the
   report-before-`startTurn` and no-report tests fail on the step-3 code given no `usage_baseline`.
   Live on p620 (scratch state): a Codex ask, then a resume → the resumed usage equals the resume's
   thread total minus the first run's.
   Deps: 3
   Traps: the report arrives after the `thread/resume` reply, possibly before `startTurn` sets `active`;
   a review's turn id comes from the `review/start` reply (`active.id` stays unset until then). Exec paths
   unchanged. oxlint `--deny-warnings`. Do not read `node_modules`.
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

- Diff review r1 found that `total − last` at the first update counts the previous run's last call when a
  resumed run's first update repeats old totals (an interrupt before any call). The spec was reopened and
  re-approved (`9ada2bb`); step 3 is the fix. This plan change needs re-approval.
- Step 3, after diff review r2: the lookup also matches a record whose `request.resume_session` names the
  session (the run record now stores it at admission, `src/run-schemas.ts` `Meta.request`), so a resume
  that died before finishing makes the next resume's usage unknown; any unfinished run on the session also
  makes it unknown; exec-mode Codex (`profile_mode: exec` or a role profile) skips the lookup. Same spec
  decision: baseline = the newest earlier run's recorded total, else unknown.
- Diff review r3 showed record order is not thread order (concurrent admission, queue order, refusals) and
  that `request.resume_session` leaks into `runs_list`. The spec was reopened (`196d4e0`); step 4 removes
  the record lookup. This plan change needs re-approval.
- Step 4 (agy): `receive` matches the thread by `sessionId ?? spec.resume_session`, so a resume report in the
  same stdout chunk as the `thread/resume` reply (before `sessionId` is set) is not dropped.
- Step 4, after diff review r4 (lead): usage belongs to a turn by id, not arrival order. Own turn ids come from
  the `turn/start`/`review/start` replies (and `turn/started` for ordinary turns). An update for a turn not yet
  known waits until the reply names it. Earlier turns' updates set the baseline only until the run's first own
  update; then it is frozen. Same spec decision.
- Step 4, after diff review r5 (lead): thread totals only grow, so the baseline is the largest earlier-turn total
  seen before the first own update, and own usage never moves back to an older snapshot. A turn that completes
  before its start reply is handled names this run's turn, so its buffered usage is kept.

## Evidence

- 1: `npm run check` → 628 pass, 0 fail
- 1 red: `node --test test/codex.test.ts` (old src) → 2 fail
- 2: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c '#141'` → 2
- 3: `npm run check` → 649 pass, 0 fail
- 3 red: `node --test test/codex.test.ts test/runs.test.ts` (step-2 src) → 2 fail (recorded baseline, lookup)
- 3: `node --test --test-name-pattern="#141" test/runs.test.ts` → 2 pass (open run, unrecorded run, exec)
- 3 red: same test on the r2 code → 1 fail
- 3: `npm run check` → 650 pass, 0 fail
- O2: live p620, branch RunManager, scratch state: Codex ask (run dde0a0a7) recorded 45,576 total; resume (run 01a9278f) reported 23,516 = 69,092 − 45,576

- 4: `git diff origin/main -- src/runs.ts src/run-schemas.ts src/backends/types.ts test/runs.test.ts` → empty
- 4: `npm run check` → 648 pass, 0 fail
- 4 red: `node --test test/codex.test.ts` (step-3 src) → 1 fail
- O2: live p620, branch RunManager, scratch state: ask (run f1c41f9a) 68,579; resume (run b875baea) 23,627; Codex's own thread total afterwards 92,206 = 68,579 + 23,627
- 4: `node --test --test-name-pattern="resume report baseline" test/codex.test.ts` → 1 pass (two earlier turns while the reply is pending; a late earlier-turn update)
- 4 red: the two r4 cases on the pre-fix src → each fails alone
- 4: `npm run check` → 648 pass, 0 fail (after the r4 fix)
- O2: live p620: ask (run 658ce0fc) 66,664; native review resume (run 4c48a8d4) → no usage, Codex's thread total unchanged at 66,664 (review tokens are outside the thread, as for a fresh native review, run ee1de1fd)
- 4: `node --test --test-name-pattern="#141" test/codex.test.ts` → 3 pass (r5: reversed earlier reports, a stale own snapshot, a native review completed before its reply)
- 4 red: each r5 case alone on the r4 src → 1 fail each
- 4: `npm run check` → 649 pass, 0 fail (after the r5 fix)

## Review triage
- codex-plan r1: 5 findings
- codex-plan r1 F1 review text guard was run-level; a follow-up turn would lose its answer => fixed (plan r2: per turn)
- codex-plan r1 F2 O2 replay had no turn or expected counts => fixed (plan r2: setup+second, exact counts)
- codex-plan r1 F3 precedence test passes on main (identical texts) => fixed (plan r2: distinct text)
- codex-plan r1 F4 unknown-usage branch untested => fixed (plan r2: missing last, negative field)
- codex-plan r1 F5 changelog grep accepts any mention => fixed (plan r2: two lines under Unreleased)
- codex-diff r1: 1 finding
- codex-diff r1 F1 [blocker] a replayed prior call counted as resumed-run usage => fixed (spec reopened; plan step 3)
- codex-plan r2: 3 findings
- codex-plan r2 F1 [blocker] lookup filtered for thread_usage first, so a stale total could be used => fixed (newest record first; A/B/C test)
- codex-plan r2 F2 [blocker] Meta is declared in src/run-schemas.ts, not in files => fixed (files and step 3)
- codex-plan r2 F3 baseline source lines misnamed => fixed (first turn line 26; steer-interrupt 35 and 53)
- codex-diff r2: 3 findings
- codex-diff r2 F1 [blocker] a queued resume used a total that another open run would make stale => fixed (open run on the session → unknown; test)
- codex-diff r2 F2 [blocker] a resume that died before finish was skipped, so an older total was used => fixed (request.resume_session recorded and matched; test)
- codex-diff r2 F3 exec resumes scanned every record for nothing => fixed (lookup gated on app-server)
- codex-diff r3: 4 findings
- codex-diff r3 F1 [blocker] request.resume_session leaks into runs_list and breaks its schema => fixed (step 4 removes it)
- codex-diff r3 F2 [blocker] simultaneous admissions take the same baseline => fixed (step 4: Codex's own total at resume)
- codex-diff r3 F3 [blocker] admission order is not session order => fixed (step 4)
- codex-diff r3 F4 a refused resume poisons the lookup => fixed (step 4 removes the lookup)
- codex-diff r4: 2 findings
- codex-diff r4 F1 [blocker] arrival order stood in for turn ownership => fixed (own turn ids from start replies; pending updates; test)
- codex-diff r4 F2 a late earlier-turn update could move the baseline => fixed (frozen at the first own update; test)
- codex-diff r5: 3 findings
- codex-diff r5 F1 [blocker] an older earlier-turn report could lower the baseline => fixed (largest total; test)
- codex-diff r5 F2 a stale own snapshot could rewind usage => fixed (own usage only moves forward; test)
- codex-diff r5 F3 a native review completed before its start reply lost its usage => fixed (completion names the turn; test)
- codex-diff r6: 0 findings
