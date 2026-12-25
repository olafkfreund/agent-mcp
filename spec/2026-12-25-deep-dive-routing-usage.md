---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-routing-usage.md
---

# Spec: route memory and token totals say what really happened

Line numbers are at 5b0a273. The routing rule (O1 to O3) and the token carry (O7) were tried on a copy of the source:
one existing test changes, the one that pins `no_rung` past the top (`test/routing.test.ts:93`).

## Design

### Which labels count (O3)

- A label line gets the run's `model` and `effort`. `historyChoice()` skips a line whose pair is not the rung's current pair.
  A line without `model` is from an earlier version and always counts, so an upgrade loses no history.
- Of each rung only the ten newest `pass` and `model-fail` labels count. The log's order is label order
  (`src/route-memory.ts:58`), so the list is read from its end. Ten rather than five: rungs with fewer labels, which is
  nearly all of them, behave exactly as today, and two bad labels do not outvote a good record.
- `good` and `tooWeak` keep their definitions. `memory_days` still applies first.
- `next()` counts every label of its task, whatever its age or pair.

### When history may raise a pick (O1, O2)

The **cold rung** is the start rung for the tier (as today: `start[tier]`, else `start.standard`, else the floor, else the
first rung), raised to the floor. History may move a pick below it freely. It may move a pick above it only when some rung
from the cold rung up to, not including, the chosen one is too weak. Otherwise that level gives no answer: the domain level
passes on to the class level (never for a floored domain, as today), and that to the cold start.

When the highest too-weak rung has no different pair above it, the choice is that rung itself, with the reason
`model failures at <rung>, no higher rung`. The rule above then applies to it too. A light task whose start rung is not known
to be weak starts there; a task that starts at the top stays at the top. `next()` still stops a single task after two model
failures, so nothing loops.

`no_rung` keeps one meaning: no rung at or above the floor has a pair the backend and role may use.

These two sections replace three parts of the pick rule in `spec/2026-12-13-118-cheapest-first-routing.md:73-82`: which
labels count, when a level answers, and what happens past the top. That spec stays as the record of #118.

### Labels that contradict the run (O4)

`label()` refuses `model-fail` with `label_conflicts_with_failure` when `meta.result.error` is `quota_exhausted` or
`auth_required`. The classified code is there; `meta.reason` is only `backend_failed`. `env-fail` is the right label.
`pass` stays allowed on any state: a run can finish its edits and then time out or run out of quota, and the manager's check
decides.

### A refused run is no attempt (O5)

For a run with a `route`, `rootOf()` refuses a parent record that has `refused` with `escalated_from_refused`. This covers
records already on disk, which hold no link to follow, and a refused first attempt. `routeNext()` refuses the same id with
`run_refused`, as `label()` does.

A run without a `route` keeps its link as it is. `rootOf()` runs for it too under a `routing` block, but such a run has no
work class and is in no task (`src/runs.ts:1682`), so a refusal would protect nothing and would break a caller that links a
tier-only retry to a refused run. Without a `routing` block `rootOf()` is not called at all.

### One automatic retry at a time (O6)

`RunManager` keeps a set of task roots with an automatic retry in admission. `prepareRun()` checks and adds the root with no
`await` in between, before it reads the attempts. It removes the root in its `finally`, when the new run's record exists or the
attempt was refused. A second retry of that root is refused at once with `retry_in_progress`. Nothing waits, so nothing can
deadlock or use up another call's deadline. Dry runs neither set nor check it.

Limit: one server process. Two servers on one state directory can still both admit a retry. That stays a documented manager
mistake, like concurrent relabels in the #118 spec.

### Token totals (O7)

New file `src/usage.ts`:

- `addUsage(a, b)` sums field by field. A field neither side observed stays absent, so nothing becomes a false zero.
- `loggedUsage(path)` returns the newest `usage` event in the last 256 KiB of an events log, else undefined. It never throws.

`Run` gets `lastUsage`, the current attempt's newest usage event, and `carriedUsage`, the sum of attempts that were retried.

- On a retry the failed attempt's usage moves into `carriedUsage` and `lastUsage` is cleared, after the last point at which the
  retry can still be called off. It is taken out of the attempt's outcome at the same time: when a stop arrives before the
  second launch, the loop ends at `src/runs.ts:1242` and that same outcome goes to `finish()`, so a copy would count twice.
- `resultFields()` stores `addUsage(run.carriedUsage, outcome.usage)`. The carry is there even when the last attempt has none.
- The outcomes the manager makes up inside an attempt (a stop the backend did not answer, an adapter that threw) take
  `run.lastUsage`. An outcome the adapter returned is trusted as it is: Codex drops its usage on purpose when the figures
  cannot be right (`src/backends/codex.ts:750`).
- `abandon()` stores a result with the carry plus `lastUsage` when there is no decided outcome. `reapOne()` stores
  `loggedUsage()`. Both use `changed_files: []`, as a run with logged denials already does (`src/runs.ts:1856`), and only when
  there is usage to keep.

What the backends report limits this. Codex reports during a turn; Claude and agy only when a turn ends, so an unfinished
turn of theirs stays unobserved. agy's print mode reports each result's own figures.

### Reports (O8)

- `routeAttempts()` copies `result.usage.total_tokens` of an unlabelled run, by the test `label()` uses. A labelled run is
  skipped there, so nothing counts twice.
- A usage group gets `models_used`, a count of runs per answering model, only when a run in it names one. The group key stays
  the requested model. A stored name counts only when it passes `toolName`, as it had to when the Claude adapter stored it
  (`src/backends/claude.ts:331`): the report reads records from disk and must not print other text from them.

### Old records

| Stored before | How it reads now |
|---|---|
| Label line without `model` | counts for whatever pair the rung has |
| `tokens` or `usage` of a retried run | as stored: the last attempt only |
| Ended run without `usage` | unobserved, as before |
| Refusal record | recognised by `refused`, which it always had |
| Record without `model_used` | counted in `runs`, not in `models_used` |

An older version ignores the two new label fields (`valid()` in `src/route-memory.ts:31` checks only its own).

## Alternatives rejected

- Tier in the history key: it splits thin history three ways and orphans every stored label.
- Two newest model failures mean too weak: one bad afternoon demotes a rung that passed for months.
- Keep `no_rung` past the top and only add a reason: the class stays blocked for up to 90 days, which is the fault.
- Refuse `pass` unless the run succeeded, or a `--force` flag: see O4.
- Follow a refused run to its parent: needs a new field, and cannot help stored records or a refused first attempt.
- A per-task lock that waits: it would be held across worktree creation, the guard probe and the quota read.
- Read the attempts again just before the record is written: two calls can both read before either writes.
- `outcome.usage ?? run.lastUsage` for every outcome: it brings back figures Codex dropped on purpose.
- Store the carry in `meta.json` so that a dead server's retried run is complete: a new record field for a rare case. The limit
  is documented.
- Group the usage report by `model_used`: it is a full model id while `model` is a name or alias, so every Claude row would
  split from its older records. A `fallbacks` count would need to know that `opus` and `claude-opus-5-5` are the same.

## Risks

- Picks change on hosts with a `routing` block: light tasks start cheaper and climb after two failures. That is the aim. Floors
  still hold.
- An owner without `routing.start` starts every task at the first rung or the floor until failures say otherwise.
- Totals of new runs rise compared with old ones, because they now include what was missing. The docs say so.
- `retry_in_progress` can refuse a retry whose rival is then refused as well. Sending it again works.
- A caller that names a refused run in `escalated_from` with a `route` and an explicit pair is refused from now on. Without a
  `route` nothing changes.
- Model failures on a rung below the start rung still lower a dearer task to one rung above them, as before (#118). Floors are
  the guard for that; this change does not touch it.

## Verification

- O1, O2, O3: unit tests in `test/routing.test.ts` and `test/route-memory.test.ts`.
- O4, O5, O6: admission and label tests in `test/runs.test.ts`; O6 holds the first admission open with a held quota read.
- O7: `test/usage.test.ts`, and retry, cancel, shutdown and reap tests in `test/runs.test.ts`, one of them a cancel between
  the two attempts.
- O8: `test/cli.test.ts` for the route report, `test/runs.test.ts` for `models_used`.
- O9: the documentation changes are in the diff of the step that changes the behaviour.
