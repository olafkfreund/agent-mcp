---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
spec: spec/2026-12-25-deep-dive-routing-usage.md
tiers:
  1: "light — one sentence of documentation"
  2: "standard — which labels count toward a pick, with unit tests"
  3: "standard — pick rule in one pure function, with unit tests"
  4: "standard — one refusal in label(), with a regression test"
  5: "standard — one refusal in admission, for runs with a route only, and one in runs next, with a regression test"
  6: "heavy — concurrency: two admissions of one task"
  7: "standard — token carry inside one run, with regression tests"
  8: "standard — adds a field to two existing final writes, not a new writer"
  9: "standard — two report columns, with tests"
reviewers:
  - codex  # diff review: a provider other than the implementer
files:
  - intent/2026-12-25-deep-dive-routing-usage.md
  - spec/2026-12-25-deep-dive-routing-usage.md
  - plan/2026-12-25-deep-dive-routing-usage.md
  - src/routing.ts
  - src/route-memory.ts
  - src/runs.ts
  - src/usage.ts          # new
  - src/report.ts
  - src/run-schemas.ts    # UsageGroup only
  - test/routing.test.ts
  - test/route-memory.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
  - test/usage.test.ts    # new
  - docs/config.md
  - docs/tools.md
  - docs/workflow.md
  - docs/showcase.md      # its copy of the pick rule
dependencies: []
---

# Plan: route memory and token totals say what really happened

Line numbers are at 5b0a273; find the quoted code if they moved. TypeScript runs directly on Node 22 or later; tests use
`node --test`. The manager writes `CHANGELOG.md` at merge time, so no step touches it.

## Decisions carried from the spec

- A label line stores the run's `model` and `effort`. A line whose pair is not the rung's current pair is ignored; a line
  without `model` is from an earlier version and always counts.
- Only a rung's ten newest `pass` and `model-fail` labels count toward a pick. `next()` still counts every label of its task.
- History moves a pick above the tier's start rung (raised to the floor) only when a rung between the two is too weak.
- With model failures at the top rung the pick stays there, or at the task's own start rung when that is not known to be weak.
  It is never `no_rung` for that reason.
- `model-fail` is refused on a run whose `result.error` is `quota_exhausted` or `auth_required`. `pass` is not restricted.
- A run with a `route` whose `escalated_from` names a refused run is refused; the retry must name the attempt itself. A run
  without a `route` is in no task, so its link stays a plain link, as today.
- One automatic retry per task root is admitted at a time in one server. A second is refused at once and never waits. Two servers
  on one state directory stay a documented manager mistake.
- A run's `usage` is the sum over its transient retry. The failed attempt's usage is moved into the carry, not copied, so no
  path can count it twice. When the manager ends a run, its last reported usage is kept. An outcome the adapter returned is
  never patched from the event log, because Codex drops wrong figures on purpose.
- A run whose server died after a transient retry keeps only the figures of the last attempt that reported any. Documented.
- The usage report keeps the requested model as its key and gains `models_used`, which lists only stored names that pass
  `toolName`, the test the Claude adapter applies before it stores one.
- This replaces three parts of the pick rule in `spec/2026-12-13-118-cheapest-first-routing.md:73-82`: which labels count, when
  a level answers, and what happens past the top. That spec stays as the record of #118.
- Nothing is migrated. Old label lines and run records read as before.

## Work items

| Item | Step |
|---|---|
| routing:5 | 1 |
| routing:3 | 2 |
| routing:1, routing:2 | 3 |
| routing:4 | 4 |
| routing:0 | 5 |
| routing:6 | 6 |
| gap-usage-accounting-e2e:0 | 7 |
| gap-usage-accounting-e2e:1 | 7 (stop, adapter error), 8 (shutdown, dead server) |
| gap-usage-accounting-e2e:3, gap-usage-accounting-e2e:5 | 9 |

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 passes on dearer rungs alone never raise a pick | step 3 tests in `test/routing.test.ts` | pre-merge |
| O2 failures on the top rung never refuse a pick | step 3 tests in `test/routing.test.ts` | pre-merge |
| O3 the ten newest labels of the rung's current pair count, old lines too | step 2 tests | pre-merge |
| O4 a quota or sign-in failure cannot be labelled `model-fail` | step 4 test | pre-merge |
| O5 a retry with a route that names a refused run is refused and starts no task | step 5 test | pre-merge |
| O6 one of two simultaneous automatic retries starts | step 6 test | pre-merge |
| O7 totals cover a retry and a run ended by the manager or a dead server | steps 7 and 8 tests | pre-merge |
| O8 the reports show unlabelled tokens and answering models | step 9 tests | pre-merge |
| O9 the documentation matches | diff review of the docs in steps 1 to 9 | pre-merge |

## Steps

1. `docs/config.md:581-582`: replace "a rung without it matches its model at any effort" with: a pair is on the ladder only when
   its effort matches the rung's exactly, so a rung without an effort matches only a run without one, and a role's default
   `effort` counts as the run's. → verify by `node --test test/routing.test.ts` (its `rungOf` test already pins the rule)
   Deps: none
   Traps: `docs/tools.md:565-566` already says this; use the same words.
   Skills: none

2. `src/routing.ts:10-20`, `:80-87`, `src/route-memory.ts:31-37`, `src/runs.ts:1739-1744`: which labels count (O3).
   - `RouteEntry` gets optional `model` and `effort`, with a one-line comment that older lines have neither.
   - `valid()` also requires each to be undefined or a string.
   - `label()` adds `model: meta.model, ...(meta.effort !== undefined && { effort: meta.effort })` to the line.
   - `historyChoice()` walks `entries.toReversed()`. It skips an entry when the rung has no pair for the backend, or when
     `model !== undefined` and the pair's `model` or `effort` differs. It skips an entry when that rung already has
     `RECENT_LABELS = 10` counted passes and failures.
   Tests first, in `test/routing.test.ts`: 30 old passes then 10 model failures at `light` no longer pick `light`; 10 passes then
   2 failures still do; two passes stored for another pair are ignored; two passes without `model` count; an effort-less rung
   matches a line without `effort`. In `test/route-memory.test.ts`: `model` and `effort` survive a write and a read, and a
   numeric `model` is skipped. Extend the line assertion at `test/cli.test.ts:1896-1899` with `model`.
   Docs: `docs/config.md:596-599` (`memory_days`: the ten newest labels) and `:628-630` (what a line holds, and that changing a
   rung's pair retires its labels); `docs/tools.md:570-573`.
   → verify by `node --test test/routing.test.ts test/route-memory.test.ts`, then
   `node --test --test-name-pattern "runs label" test/cli.test.ts`
   Deps: none
   Traps: file order is label order, so do not sort by `date`. `brief-fail` and `env-fail` must not use up the ten. Do not filter
   in `chain()` or `next()`. The cli package's label import uses the same `valid()`.
   Skills: none

3. `src/routing.ts:80-140`: the pick rule (O1, O2).
   - `historyChoice()` takes a fourth argument `cold`, a ladder index, and returns every choice through one local function:

     ```ts
     // Failures raise a pick above the start rung; passes on dearer rungs alone do not.
     const answer = (index: number, reason: string) =>
       index <= cold || counts.slice(cold, index).some(tooWeak) ? { index, reason } : undefined;
     ```

   - Past the top (`differentPair(...)` equals `ladder.length`): `answer(weak, "model failures at <id>, no higher rung")`.
   - `pick()` works out `id` and its index before the domain level instead of after it, and passes
     `cold = Math.max(index of id, index of floor?.rung)` to both `historyChoice()` calls. The cold start itself still goes
     through `resolveChoice()` with the unraised index, so the reason `raised to floor` stays.
   Tests first, in `test/routing.test.ts`: two passes at `heavy` leave `tier: "light"` at `light`, at class level and at domain
   level; the same passes plus two failures at `light` raise it; two failures at `top` give `light` for `tier: "light"`, and `top`
   with the reason `no higher rung` when the floor is `top`; a floored domain never falls back to class history. Line 93 pins the
   old refusal: it becomes `standard`, `cold start at standard`.
   Docs: `docs/tools.md:570-576` (the rule, and what `no_rung` means now), `docs/config.md:584-588` (`start`: history goes below it
   freely, above it only on failures), and the two copies of the rule, in `docs/workflow.md:78-81` and `docs/showcase.md:574-577`.
   `docs/onboarding.md:427-428` speaks only of a cheaper rung and stays true.
   → verify by `node --test test/routing.test.ts`
   Deps: 2
   Traps: a prototype of steps 2 and 3 changed no other test in `test/routing.test.ts`, nor the routing tests in
   `test/runs.test.ts`; if one fails, the code is wrong. The range must leave out the chosen rung itself. Leave `next()` alone:
   past the top it still answers `routing_blocked`. `ladder` here is already filtered by `allowed_models`.
   Skills: none

4. `src/runs.ts:1734-1737` (`label()`): after the `not_routed` check, refuse `model-fail` when `meta.result?.error` is
   `quota_exhausted` or `auth_required`: `PolicyError("label_conflicts_with_failure", ...)`.
   Test first, in `test/runs.test.ts` after line 4938, named `routing: ...` so that the check below selects it: a routed run with
   a classified failure, made as at `:3983-3992`, for both codes. `model-fail` rejects with that reason and writes no log line;
   `env-fail` and `pass` are accepted.
   Docs: `docs/tools.md:581-583`; the triage table in `docs/workflow.md:104-108` (out of quota or signed out is `env-fail`).
   → verify by `node --test --test-name-pattern "routing:" test/runs.test.ts`
   Deps: 2
   Traps: `meta.reason` is `backend_failed` on such a run; a check on it never fires. Refuse before `appendLabel()`.
   Skills: none

5. `src/runs.ts:1651-1661` (`rootOf()`), its call at `:840`, and `:1712-1719` (`routeNext()`): a refused run is no attempt.
   - `rootOf()` takes a third argument, whether the new run has a route. The call passes `labels !== undefined`. When that is true
     and the parent record has `refused`, throw `PolicyError("escalated_from_refused", ...)`.
   - `routeNext()`: when `meta.refused`, throw `PolicyError("run_refused", ...)`, as `label()` does.
   Test first, in `test/runs.test.ts` after line 4967, named `routing: ...`: a refused retry's id in `escalated_from` gives
   `escalated_from_refused`, with an automatic pick, with a route and an explicit pair, and in a dry run, and no run starts; a run
   with a tier but no route that names the same id is admitted as before; `routeNext()` rejects with `run_refused`; naming the
   real attempt still works.
   Docs: `docs/tools.md:118` (a run with a route names the attempt, never a refused run), the reason list at `:473`, and `:573-579`.
   → verify by `node --test --test-name-pattern "routing:" test/runs.test.ts`
   Deps: 4
   Traps: the check belongs in `rootOf()`, not in the request schema: without a `routing` block nothing changes. `rootOf()` runs
   for every run under a `routing` block, also one without a route; such a run is in no task (`routeAttempts()` skips a record
   without `work_class`), so refusing it would only break a caller. Records on disk carry `refused: true` already, so no new field.
   Skills: none

6. `src/runs.ts:412` (a new field), `:693-700`, `:840-850`, `:978-987`: one automatic retry of a task at a time (O6).
   - `private readonly retrying = new Set<string>()`, commented with its limit: one server only.
   - `let claimed: string | undefined` beside `routed`, before the `try`.
   - Under `if (auto)`, before the attempts are read: when `request.escalated_from !== undefined && !dry`, throw
     `PolicyError("retry_in_progress", ...)` if the set has `routed.root`, else add it and set `claimed`.
   - In the existing `finally`, first line: `if (claimed) this.retrying.delete(claimed)`.
   Test first, in `test/runs.test.ts`, named `routing: ...`: `quota_check` on and an adapter whose `quota` waits on a `deferred()`.
   Start retry one and wait until its quota read begins; retry two of the same attempt is refused `retry_in_progress` at once. A
   dry run of the same retry and a retry of another task are started but not awaited yet: the quota read is cached per launch
   (`:1035`), so they wait on the same read. Release within `QUOTA_READ_MS` (5 s): retry one runs, the dry run is admitted and
   the other task's retry is not `retry_in_progress`. A third retry then answers `label_missing`. A second case: retry one is
   refused by its quota, and the next retry is not `retry_in_progress`.
   Docs: `docs/tools.md:473` and `:573-579`, with the one-server limit.
   → verify by `node --test --test-name-pattern "routing:" test/runs.test.ts`
   Deps: 5
   Traps: no `await` between the check and the add. Delete only what this call added, or a refused second call frees the first
   one's claim. The run's record is written before the `finally` runs; keep it so. The lifecycle package may add its own check for a
   busy session near `:885`: keep the two apart. A heavy step needs a `6 red:` evidence line.
   Skills: none

7. `src/usage.ts` (new), `src/runs.ts:186-192`, `:1183`, `:1267-1276`, `:1311-1312`, `:1465-1469`: a run's tokens cover its retry
   and an unanswered stop (O7).
   - `addUsage(a, b)`: undefined when both are; else the sum per `tokenFields` key over finite values, with unobserved keys absent.
   - `Run` gets `lastUsage?: Usage` and `carriedUsage?: Usage`. `record()` sets `run.lastUsage = event.usage` on a `usage` event.
   - The two `emptyOutcome(run.stop!)` in the race, and the one in the `catch`, also take `usage: run.lastUsage`.
   - Beside `run.outcome = undefined` at `:1312`: `run.carriedUsage = addUsage(run.carriedUsage, outcome.usage)`,
     `outcome = { ...outcome, usage: undefined }` and `run.lastUsage = undefined`. The usage moves; it is not copied.
   - `resultFields()`: `usage: addUsage(run.carriedUsage, outcome.usage)`.
   Tests first: `test/usage.test.ts` for `addUsage()` (absent fields, zero, a non-finite value, both undefined). In
   `test/runs.test.ts`, beside `:1281`, with an adapter modelled on `denyingAdapter()` (`:5079`): 1,200 tokens and a transient error,
   then 15 gives 1,215; then no usage gives 1,200; a run that hangs after reporting 900 and is cancelled keeps 900; an outcome
   without usage after a usage event stays without it. One more, for the move: an `implement` run whose adapter's `version()`
   waits once the first attempt has failed; cancel, then release; the run is `cancelled` with 1,200, not 2,400.
   Docs: `docs/tools.md:355` (`usage` includes the attempt before a transient retry) and `:820-823`; `docs/workflow.md:175-177`
   (totals from this version on include it; older records do not).
   → verify by `node --test test/usage.test.ts`, then
   `node --test --test-name-pattern "usage|transient|retry|#224" test/runs.test.ts`
   Deps: none
   Traps: carry only after the last `break` that calls the retry off (`:1307-1310`), or the first attempt counts twice. The local
   `outcome` outlives the carry: a stop before the second launch leaves the loop at `:1242` and `finish()` gets the first
   attempt's outcome again, which is why its usage must be taken out. Do not fall back to `lastUsage` for an outcome the adapter
   returned: Codex drops wrong figures (`src/backends/codex.ts:750`).
   Skills: none

8. `src/usage.ts`, `src/runs.ts:1834-1848` (`abandon()`), `:2666-2669` (`reapOne()`): keep the tokens of a run its server left (O7).
   - `loggedUsage(path)`: the newest event with `type: "usage"` in the last 256 KiB, through `parsed()` from `src/report.ts` and
     `addUsage(event.usage, undefined)`; undefined on any error. A `shortcut:` comment names the 256 KiB limit.
   - `abandon()`: without a decided outcome, `usage = addUsage(run.carriedUsage, run.lastUsage)`, and when there is one,
     `result: { changed_files: [], usage }` in `changes`. The denials line at `:1856` already merges with it.
   - `reapOne()`: read `loggedUsage()` before the final write; when there is one,
     `result: { changed_files: [], ...current.result, usage }`.
   Tests first: `loggedUsage()` with no file, an empty file, a torn last line, a usage line beyond the tail and message text that
   contains `"usage"`. In `test/runs.test.ts`, beside `:5133`: a hanging run that reported 900 is `cancelled` with 900 after
   `shutdown()`. Beside `:4302`: a planted orphan with two usage lines and a torn third is `server_exited` with the second; one
   without usage has no `result`.
   Docs: `docs/tools.md:820-823`: such runs count with what they last reported, which for Claude and agy is their last finished
   turn; after a transient retry a dead server's run has only its last reporting attempt.
   → verify by `node --test test/usage.test.ts`, then
   `node --test --test-name-pattern "abandon|reap|orphan|shutdown|#123|#224" test/runs.test.ts`
   Deps: 7
   Traps: a reap must never fail because of the log. When the tail does not start at byte 0, drop its first line: it is a
   fragment. Do not write from a new place: both final writes exist and stay the only ones.
   The lifecycle package changes `reapOne()` and `abandon()` too, so keep the hunks small.
   Skills: none

9. `src/runs.ts:1675-1688` (`routeAttempts()`), `src/report.ts:52-93` (`aggregate()`), `src/run-schemas.ts:135-144`: the reports (O8).
   - `routeAttempts()`: the pushed row gets `tokens` when `typeof meta.result?.usage?.total_tokens === "number"`; its list type
     becomes `(RouteAttempt & { tokens?: number })[]`.
   - `UsageGroup` gets `models_used?: Record<string, number>`; `aggregate()` counts a run under `meta.result.model_used` when that is
     a string that passes `toolName` (`src/states.ts:33`, already imported there). Groups without one do not get the field.
   Tests first: in `test/cli.test.ts:1924-1980` give the planted unlabelled runs T3 and T4 `result.usage.total_tokens` and assert
   `tokens` of their rows; label one and assert the sum does not change. In `test/runs.test.ts` after `:985`: two Claude records
   with model `opus`, answered by two models, give one group with `models_used` 1 and 1; a third record whose `model_used` holds
   a space counts in `runs` and adds no name.
   Docs: `docs/tools.md:810-829` (the new field; `model` is the requested one, and a group's tokens are not split by answering
   model; `tokens` by route covers unlabelled attempts, chained reviews included).
   → verify by `node --test --test-name-pattern "usage report" test/runs.test.ts`, then
   `node --test --test-name-pattern "report --by route" test/cli.test.ts`
   Deps: 7
   Traps: a labelled run is skipped at `:1682`, so nothing counts twice; keep that. Do not change the group key. The existing deep
   comparison of the report must pass unchanged. The record is read from disk and the report test pins that no stored text leaks
   into it, so an unchecked `model_used` must not become a key.
   Skills: none

## Post-merge

None. The new counts appear with the next labels and runs.

## Tests

Each step runs its own check above; the machine is shared, so no step runs the whole suite. After the last step:

- `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json` and `npm run lint` → no output that names an error.
- `node --test test/routing.test.ts test/route-memory.test.ts test/usage.test.ts` → all pass.
- `node --test test/runs.test.ts`, then `node --test test/cli.test.ts` → all pass.

The manager runs `npm run check` once after the merge of all packages.

## Rollback

Revert the merge. An older version ignores the extra label fields and reads the records as before. Label lines written meanwhile
stay valid.

## Deviations

- 3: step 2's test `a label counts only for the rung's current pair` relied on passes at `top` raising a `standard` start; it now picks with `tier: "heavy"`.
- 8: the shutdown test's backend never answers the stop and uses `killAfterMs: 2000` (added to `setup`'s options): with a fake that answers, the run is decided before `abandon()` and already kept its usage.
- 3: the fourth decision is worded too loosely, the code follows the spec: with model failures at the top rung the pick stays there when a rung from the start rung (or a higher floor) up is too weak as well, even if that rung itself is untested; a too-weak start rung below the floor does not count. `docs/tools.md` now says so.
- 9: `models_used` has no prototype: `constructor` and `__proto__` pass `toolName`, and a plain object counted the first as text and dropped the second.

## Evidence

- 1: `node --test test/routing.test.ts` → 19 pass, 0 fail (the `rungOf` test already pins the rule; docs-only step, no red line)
- 2: `node --test test/routing.test.ts test/route-memory.test.ts` → 29 pass, 0 fail; `--test-name-pattern "runs label" test/cli.test.ts` → 1 pass; with `test/runs.test.ts` and `test/cli.test.ts` whole, 416 of 417 pass, the one failure a wrong expectation in the new test, fixed and rerun above; lint and both `tsc` clean
- 3 red: `node --test test/routing.test.ts` before the change → 19 pass, 4 fail (`no_rung` for failures at `top`; `standard` where `light` was expected; `heavy` for the floored domain's `standard`)
- 3: `node --test test/routing.test.ts` → 23 pass, 0 fail; `test/runs.test.ts test/cli.test.ts` → 388 pass, 0 fail; `npm run lint` and both `tsc` clean
- 4 red: `node --test --test-name-pattern "routing: a run that ended" test/runs.test.ts` before the change → 0 pass, 1 fail (`Missing expected rejection: quota_exhausted`)
- 4: `--test-name-pattern "routing:" test/runs.test.ts` → 10 pass, 0 fail; `test/runs.test.ts test/cli.test.ts` → 389 pass, 0 fail; `npm run lint` and both `tsc` clean
- 5 red: `node --test --test-name-pattern "routing: a refused run is no attempt" test/runs.test.ts` before the change → 0 pass, 1 fail (`label_missing` where `escalated_from_refused` was expected)
- 5: `--test-name-pattern "routing:" test/runs.test.ts` → 11 pass, 0 fail; `test/runs.test.ts test/cli.test.ts` → 390 pass, 0 fail; `npm run lint` and both `tsc` clean
- 6 red: `node --test --test-name-pattern "routing: one automatic|routing: a retry refused after" test/runs.test.ts` before the change → 1 pass, 1 fail (`undefined` where `retry_in_progress` was expected: the second retry was admitted); the second test guards the release of the claim, so it passes before too
- 6: `--test-name-pattern "routing:" test/runs.test.ts` → 13 pass, 0 fail; `test/runs.test.ts test/cli.test.ts` → 392 pass, 0 fail; `npm run lint` and both `tsc` clean
- 7 red: `node --test --test-name-pattern "usage covers|keeps its last reported|counts the failed attempt" test/runs.test.ts` before the change → 1 pass, 2 fail (`15` where `1215` was expected; `undefined` where `{ total_tokens: 900 }` was); the third test guards the move, so it passes before too
- 7: `node --test test/usage.test.ts` → 1 pass; `--test-name-pattern "usage|transient|retry|#224" test/runs.test.ts` → 37 pass, 0 fail; `test/runs.test.ts` → 328 pass and `test/cli.test.ts` whole, 0 fail; `npm run lint` and both `tsc` clean
- 8 red: before the change `node --test test/usage.test.ts` → 0 pass, 1 fail (`does not provide an export named 'loggedUsage'`); `node --test --test-name-pattern "reaped orphan keeps|abandoned run keeps its last" test/runs.test.ts` → 0 pass, 2 fail (`undefined` where `{ total_tokens: 900 }` was)
- 8: `node --test test/usage.test.ts` → 2 pass; `--test-name-pattern "abandon|reap|orphan|shutdown|#123|#224" test/runs.test.ts` → 45 pass, 0 fail; `test/runs.test.ts` → 330 pass, `test/cli.test.ts` → 67 pass, 0 fail; `npm run lint` and both `tsc` clean
- 9: `--test-name-pattern "usage report" test/runs.test.ts` → 3 pass, 0 fail (before the change 2 pass, 1 fail: no `models_used`); `--test-name-pattern "report --by route" test/cli.test.ts` → 1 pass (before: `sum: null` for the unlabelled rows); `test/runs.test.ts` → 331 pass, `test/cli.test.ts` → 67 pass, 0 fail; `npm run lint` and both `tsc` clean
- diff review fixes: tests added for the window of exactly ten, the usage of an adapter that throws, a cancel during a silent retry, a shutdown after a retry and inherited names in `models_used`; each fails on a copy of the source with its line removed or changed. `node --test test/routing.test.ts test/usage.test.ts test/runs.test.ts` → 356 pass, 0 fail; `npm run lint` and both `tsc` clean

## Review triage

- codex-plan r1: not obtained (quota_exhausted; weekly quota used up until 2026-12-27 16:23)

- skeptic-plan r1: 6 findings
- skeptic-plan r1 F1 [blocker] step 7 copied the failed attempt's usage into the carry and left it on the local outcome; a stop before the second launch (`src/runs.ts:1242`) then stored it twice => fixed (step 7: the usage moves, with a test)
- skeptic-plan r1 F2 step 5 refused every run under a `routing` block that names a refused run, also one without a route, which is in no task => fixed (step 5: only a run with a route)
- skeptic-plan r1 F3 step 3 left out the copy of the pick rule in `docs/showcase.md:574-577` => fixed (step 3, `files:`)
- skeptic-plan r1 F4 steps 4 to 6 select their tests with the pattern `routing:` but did not say the new tests need that name => fixed
- skeptic-plan r1 F5 step 9 made a stored `model_used` a report key unchecked => fixed (step 9: `toolName`)
- skeptic-plan r1 F6 step 6's test awaited a dry run and another task's retry while the cached quota read was held => fixed (step 6)
- skeptic-plan r1: steps 2 and 3 were tried again on a copy of the source: `test/routing.test.ts` changes only at line 93, and the `routing:` tests of `test/runs.test.ts` and the `runs pick` and `runs label` tests of `test/cli.test.ts` pass unchanged
- claude-diff r1: 6 findings
- claude-diff r1 F1 The new sentence about a too-weak top rung is untrue for one reachable case. It says the pick stays at the top, "or at the tier's start rung when that is not known to be weak". The code instead goes to the top whenever any rung from the start rung up to the to => fixed (review fixes commit)
- claude-diff r1 F2 No test pins the number ten that the docs state (docs/config.md `memory_days`, docs/tools.md routing). The step 2 test passes with a window of 9 or 11, so a later change to RECENT_LABELS would not fail any test while the docs still say ten. => fixed (review fixes commit)
- claude-diff r1 F3 The reset `run.lastUsage = undefined` after a transient retry has no test, and it is the only guard against one double count. Without it, a second attempt that reports nothing and is then stopped stores the first attempt's tokens twice. The code is correct tod => fixed (review fixes commit)
- claude-diff r1 F4 The usage kept when an adapter throws (`outcome.usage = run.lastUsage` in the `catch`) has no test. The plan's work-item table assigns the adapter-error half of gap-usage-accounting-e2e:1 to step 7, and the step 7 report admits the gap. The behaviour itself is => fixed (review fixes commit)
- claude-diff r1 F5 `abandon()` adds `run.carriedUsage` to the last reported usage, but no test covers a shutdown after a transient retry. If the carry were dropped there, an abandoned run would lose its first attempt's tokens without any test failing. The behaviour itself is cor => fixed (review fixes commit)
- claude-diff r1 F6 `models_used` is a plain object keyed by a name read from disk, and `toolName` (`/^[\w.:@/-]{1,64}$/`) lets through names every object inherits. For `constructor`, `toString`, `valueOf` or `hasOwnProperty`, `group.models_used[answered] ?? 0` reads the inherite => fixed (review fixes commit)
- claude-diff r2: 1 findings
- claude-diff r2 F1 The reworded sentence about a too-weak top rung is still untrue in one reachable case: a floor above the tier's start rung. It says the pick stays at the top if a rung "from the start rung up" is too weak as well. The code counts from the higher of the start r => fixed (review fixes commit)
- codex-diff r1: not obtained (quota_exhausted until 2026-12-27 16:23)
