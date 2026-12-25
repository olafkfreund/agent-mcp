---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: route memory and token totals say what really happened

## Problem

A deep dive on 2026-12-25 confirmed eleven findings in cheapest-first routing (#118) and in token accounting. Line numbers
are at 5b0a273. Ids in brackets are the work items.

Routing:

1. **Dear passes raise cheap tasks** [routing:1]. History has no tier. After two heavy tasks pass on the top rung, a light
   task starts one rung below it instead of at its own start rung (`src/routing.ts:80-97`, `:130-140`).
2. **A weak top rung blocks a whole work class** [routing:2]. Two `model-fail` labels on the top rung refuse every automatic
   pick for that class with a bare `no_rung`, light tasks included, for up to 90 days (`src/routing.ts:98-101`).
3. **Old passes hide new failures** [routing:3]. Thirty old passes outweigh ten new failures. A label also stays attached to
   a rung after the owner gives that rung another model (`src/routing.ts:89-90`, `src/route-memory.ts:6`).
4. **An empty quota can be blamed on the model** [routing:4]. `runs label` accepts `model-fail` on a run that ended with
   `quota_exhausted` or `auth_required` (`src/runs.ts:1734-1736`).
5. **A refused run becomes a new task** [routing:0]. A retry that names a refused run is a dead end (`label_missing`, then
   `run_refused`) or, with an explicit pair, starts a second task (`src/runs.ts:1657`).
6. **Two retries at once both start** [routing:6]. Nothing covers the time between reading a task's attempts and writing the
   new run's record (`src/runs.ts:846`, `:950`), so the same work can be paid for twice.
7. **The config reference is wrong** [routing:5]. `docs/config.md:581-582` says a rung without an effort matches any effort.

Token totals:

8. **A transient retry forgets the first attempt's tokens** [gap-usage-accounting-e2e:0] (`src/runs.ts:1305-1312`). The run
   counts as observed, so the shortfall is invisible.
9. **A run ended by the manager stores no tokens** [gap-usage-accounting-e2e:1], although they are in its event log: a slow
   stop, a server shutdown, or a server that died (`src/runs.ts:1267-1270`, `:1834-1848`, `:2666-2669`).
10. **`runs report --by route` leaves out unlabelled attempts' tokens** [gap-usage-accounting-e2e:3], and so every chained
    review's (`src/runs.ts:1681-1688`).
11. **The usage report hides fallbacks** [gap-usage-accounting-e2e:5]. Tokens stand under the requested model with no sign
    that another one answered (`src/report.ts:58,70`).

## Proposed outcome

- **O1.** A task starts above its own start rung only when model failures between the two rungs say so; passes on dearer rungs
  alone never raise it.
- **O2.** Model failures on the top rung never refuse a pick; the pick gives the reason instead.
- **O3.** Only a rung's ten newest pass and model-fail labels count, and only those for the pair the rung has now. Labels
  written before this change still count.
- **O4.** A run that ended for quota or sign-in cannot be labelled `model-fail`.
- **O5.** A retry with a `route` that names a refused run is refused with a reason that says so, and starts no new task.
- **O6.** Of two automatic retries of one task sent to one server at the same time, only one starts.
- **O7.** A run's token total covers its transient retry, and what its backend had reported when the manager or a dead server
  ended it.
- **O8.** `runs report --by route` counts the tokens of unlabelled attempts, and `runs report` shows which models answered.
- **O9.** The documentation says what a label, a pick and a token total mean, including the effort rule.

## Affected users and systems

Every host that has a `routing` block, for O1 to O6. Every host, for O7 and O8. The files are `route-memory.ndjson` and
`runs/*/meta.json` in the state directory. No NixOS option and no provider call changes.

## Constraints

- Stored label lines and run records of earlier versions read as before. An older version can read what this one writes.
- No migration. Old totals are not corrected.
- `next()` keeps its limits: three failures, two model failures, or past the top.
- Tokens never steer a pick.
- Floors, `allowed_models` and `off_ladder` do not change.
- Other packages change `src/runs.ts` at the same time, so each change stays small and local.

## Open questions

None. The choices left open by the findings are settled in the spec.
