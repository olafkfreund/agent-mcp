---
status: draft
issue: 118
spec: spec/2026-12-13-118-cheapest-first-routing.md
coders:
  2: "codex — independent once step 1 lands: pure functions with their own test file; small tricky logic goes to Codex by default"
tiers:
  1: "standard — new config validation (rung id references) with a regression check"
  2: "standard — local new logic in one new module, fully unit-tested"
  3: "standard — schema and passthrough of optional fields across three files, covered by round-trip tests"
  4: "heavy — admission policy: a floor that can be bypassed is the critical invariant"
  5: "standard — new CLI command and an append-only log, with tests"
  6: "standard — CLI and report additions over existing parsers, with tests"
  7: "light — documentation and changelog only"
reviewers:
  - "codex (plan) — default plan reviewer when Claude Code manages"
  - "agy (diff) — a provider other than the implementers (Claude, Codex); the owner wants agy as a reviewer on agent-mcp plans"
files:
  - src/config.ts
  - src/routing.ts
  - src/run-schemas.ts
  - src/server.ts
  - src/runs.ts
  - src/commands.ts
  - src/report.ts
  - schema/config.schema.json
  - test/config.test.ts
  - test/routing.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/cli.test.ts
  - test/fixtures/**
  - docs/config.md
  - docs/tools.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
  - plan/2026-12-13-118-cheapest-first-routing.md
dependencies: []
---

# Plan: Cheapest-first routing for delegated runs

agent-mcp gains an optional `routing` config: a ladder of rungs from cheapest to dearest, each mapping to a
`{model, effort?}` per backend, plus a starting rung per tier, floors per role, tier and domain, and
`memory_days` (default 90).

- **Routing off.** Without `routing`, nothing changes: no floors, no memory writes, and `routing: "auto"` is
  refused with `routing_unconfigured`.
- **New `run_start` fields.** `routing: "auto"` resolves the rung inside agent-mcp, from `pick` over the memory
  log, or from `next` over the escalation chain when `escalated_from` is set. `work_class` and `domain` are
  plain labels. `routing: "auto"` with an explicit `model` or `effort` is `invalid_request`.
- **Floors.** After `resolveModel`, every start path (`start`, batch members and chained reviews, all through
  `prepareRun`) refuses a pair below the floor (`below_floor`). It refuses a pair that is off the ladder when a
  floor applies (`off_ladder`). `kind: "review"` always takes the reviewer floor. There is no per-run override.
- **Labels.** The manager labels each attempt with `agent-mcp runs label <id> --outcome
  pass|model-fail|brief-fail|env-fail [--cause …]`. The label goes into the run's meta and appends one line to
  `<state>/route-memory.ndjson`: date, run_id, root, backend, rung, work_class, domain, outcome and tokens. The
  line holds no prompt, path or cause.
- **What teaches the pick.** Only labelled lines do. The pick orders by ladder position, never by cost.
- **CLI.** `runs pick` and `runs next` explain a decision. `runs report --by route` shows start rung against
  pass rung. The default report skips refused records with an empty model.
- **Out of scope.** No new MCP tool. #119 and #120 stay separate. The NixOS-config follow-up wires `handoff` to
  `runs label` and `routing: "auto"`.

### Pick and next rules (spec, copied for implementers)

- `rungOf`: the highest rung index whose pair for the backend equals the run's `(model, effort)`. When neither
  side has an effort, the two efforts are equal.
- `floorOf`: the highest of `floors.roles[role]`, `floors.roles.reviewer` when `kind === "review"`,
  `floors.tiers[tier]` and `floors.domains[domain]`. Each contributing reason is kept.
- `pick`:
  - Look back over `memory_days` of labelled lines for this backend. Try `work_class + domain`, then
    `work_class` alone; a domain listed in `floors.domains` uses only the first level.
  - Per rung, count passes and model failures. A rung is good with 2 or more passes and more passes than model
    failures. It is too weak with 2 or more model failures that are at least its passes.
  - Choose the lowest good rung. If the next lower rung with a different pair is untested (under 2 passes and
    not too weak), choose that instead.
  - With no good rung, choose one above the highest too-weak rung. With no history, choose
    `start[tier ?? "standard"]`.
  - Raise the result to the floor, and skip rungs with no pair for the backend.
- `next(chain)`:
  - Stop with `routing_blocked` when there are 3 or more labelled failures, or 2 or more model failures.
  - An unlabelled last attempt is `label_missing`.
  - After a model failure, go to the next higher rung whose pair differs; past the top, `routing_blocked`.
    After a brief or environment failure, stay on the same rung.
  - The chain is the root (`escalated_from`) plus the retained runs whose `escalated_from` is that root.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 one owner-editable ladder with a model and effort per backend | `node --test test/config.test.ts` | pre-merge |
| O2 runs carry work class, domain and failure cause; old records still work | `node --test test/server.test.ts` | pre-merge |
| O3 a start rung from past outcomes, cold start and floor clamp | `node --test test/routing.test.ts test/cli.test.ts` | pre-merge |
| O4 next rung after a failure and the stop rule | `node --test test/routing.test.ts test/runs.test.ts` | pre-merge |
| O5 run_start refuses below the floor on every start path | `node --test test/runs.test.ts` | pre-merge |
| O6 only verified (labelled) runs teach the pick | `node --test test/runs.test.ts` | pre-merge |
| O7 runs report shows start rung against pass rung | `node --test test/cli.test.ts` | pre-merge |

## Steps

1. src/config.ts: add the `routing` strict object. Put a rung schema near `roleBackend` (line 24), and
   `routing: routing.optional()` in `configSchema` (lines 176-193).
   - A rung is `{ id, claude?, codex?, agy? }` with a `catchall` of `{ model, effort? }`, and at least one
     backend.
   - `ladder` holds 2-16 rungs with unique ids.
   - `start` has optional `light`, `standard` and `heavy`. `floors` has `roles` (the four roles), `tiers` (the
     three tiers) and `domains` (a record keyed by label).
   - `memory_days` is an int from 1 to 3650, default 90.
   - In the top-level `superRefine` (line 194), reject any `start` or `floors` value that names no rung id, with
     the path.
   - Export `type Routing`. Regenerate the schema with `npm run schema` and commit `schema/config.schema.json`.
   - Tests in test/config.test.ts: the spec's example parses; unknown rung ids, duplicate ids and an empty rung
     are rejected; a config without `routing` parses unchanged.
   → verify by `node --test test/config.test.ts` and `git diff --stat schema/`
   Deps: none
   Traps: keep every schema plain for agy (no `pattern`, no `exclusiveMinimum`; #15, #17); `configSchema` is
   strict, so the key must be declared.
   Skills: none

2. src/routing.ts (new), test/routing.test.ts (new): pure `rungOf`, `floorOf`, `pick` and `next`, following
   the rules above. There is no I/O.
   - Inputs: `Routing`, the backend, `{ model, effort }`, `{ role, kind, tier, domain }`, memory entries
     `{ date, root, run_id, backend, rung, work_class, domain, outcome, tokens? }` and a `now` for the window.
   - Return `{ rung, model, effort?, floor, reasons: string[] }`, or `{ blocked: "routing_blocked" |
     "label_missing" }`.
   - Tests:
     - cold start per tier and with no tier;
     - promotion after 2 passes, and the probe one rung down;
     - too-weak climbing;
     - the `work_class + domain` level, then `work_class` alone, and no fallback for a floored domain;
     - the floor clamp, including the reviewer floor via `kind: "review"` with `role: "worker"`;
     - a sparse rung and a repeated agy pair, skipped both by `next` and by the probe;
     - `next` staying on a brief or env failure, stopping at 3 failures or 2 model failures, `label_missing`
       and the top rung;
     - an entry outside `memory_days` ignored;
     - `rungOf` returning the highest of repeated rungs, and `undefined` off the ladder.
   → verify by `node --test test/routing.test.ts` and `npx tsc --noEmit`
   Deps: 1
   Traps: import `Routing` as a type only. No dollar fields: order by ladder index.
   Skills: none

3. Run fields.
   - src/run-schemas.ts: in `runRequestSchema` (lines 19-46), add `routing: z.enum(["auto"]).optional()`, and
     `work_class` and `domain` using the `validTier` refine. Add a request-level `superRefine` that turns
     `routing` with `model` or `effort` into `invalid_request`. Extend `RunLabels` (line 83) with `work_class`
     and `domain`. Add `rung?`, `picked?` and `label?: { outcome, cause?, at }` to `Meta` (line 157).
   - src/server.ts: add `work_class`, `domain`, `rung` and `picked` as `maybe` beside `tier` in `runResult`
     (line 58) and the `runs_list` rows (line 173). Add `label` as an optional strict object.
   - src/runs.ts: store the request labels at line 594, beside `tier`. Carry them through `summary` and the
     result builder, the same way `tier` is.
   - Tests in test/server.test.ts: round-trip through `run_start` → `run_result` and `runs_list`; an old fixture
     record without the fields still lists.
   → verify by `node --test test/server.test.ts`
   Deps: none
   Traps: keep the new labels out of `Meta.result`, because the strict result schema rejects unknown keys
   (plan 6). Use no `pattern` in `run_start` (#112). `batchRequestSchema` picks fields, so a batch gets none of
   these.
   Skills: none

4. Admission in src/runs.ts `prepareRun`.
   - Before `resolveModel` (line 560): with `request.routing === "auto"`, refuse `routing_unconfigured` when
     `config.routing` is absent. Otherwise read the memory log, or the chain when `escalated_from` is set, and
     call `pick` or `next`. A blocked answer refuses with its reason. Otherwise pass `{ model, effort }` into
     `resolveModel` as the request's, so `allowed_models` still applies.
   - After `resolveModel`: when `config.routing` is set, compute `floorOf` and `rungOf` for the effective pair.
     Throw `PolicyError("below_floor", …)` or `PolicyError("off_ladder", …)` naming the floor rung and its
     reasons. Record `rung` and `picked` in the meta (line 593).
   - In the dry reply (line 584), add `rung`, `floor` and `reasons`.
   - Chain read: scan `this.directory` metas, filtered by `escalated_from === root` plus the root itself,
     bounded by the deadline the same way `report` is (line 1352).
   - Tests in test/runs.test.ts:
     - refusals on `run_start`, on a `run_batch` member and on a chained `review_by` review;
     - `kind: "review"` with `role: "worker"` refused below the reviewer floor;
     - `routing_unconfigured`;
     - `routing: "auto"` cold start, and the next rung via `escalated_from` after a labelled model failure;
     - the dry run showing the floor;
     - a refusal record that keeps its model.
   → verify by `node --test test/runs.test.ts`; red first: write the batch-member floor test before the check
   and see it fail.
   Deps: 2, 3
   Traps: the floor goes after `resolveModel` and before the dry-run return, so dry runs show refusals too. A
   refused record must keep `model` (the `src/report.ts:53` throw). Never read the memory log under
   `routing` off.
   Skills: none

5. Labels and the memory log.
   - src/runs.ts: add `label(run_id, { outcome, cause? })`. Refuse an unknown, non-terminal or refused run.
     Write `label` into meta with `atomicMeta`, through `run.writes` when the run is live. Then `appendFile` one
     JSON line (mode 0600) to `join(this.stateDir, "route-memory.ndjson")` with `root = escalated_from ?? run_id`
     and the rung from meta. It holds no cause, prompt or cwd.
   - Add `readMemory(now)`, which takes the last line per `run_id` and skips malformed lines. `pruneRuns` (line
     1452) also trims log lines older than `memory_days`, by writing a temp file and renaming it.
   - src/commands.ts `runsCommand` (line 342): add `label <id> --outcome <o> [--cause <text>]`, and update the
     usage error at line 390.
   - Tests in test/runs.test.ts and test/cli.test.ts:
     - a label changes the pick only after the second pass;
     - an unlabelled `succeeded` run and an old record leave the pick unchanged;
     - relabelling replaces;
     - a refused or running run is refused;
     - the log line has no cause;
     - prune trims old lines and keeps the new ones.
   → verify by `node --test test/runs.test.ts test/cli.test.ts`
   Deps: 4
   Traps: the log is read by `pick` in step 4, so share the reader. Pass routing-off through untouched. Write
   the line in one `appendFile` call, under 4 KiB.
   Skills: none

6. CLI pick, next and report.
   - src/commands.ts: `runs pick --backend <b> --work-class <c> [--domain <d>] [--tier <t>] [--role <r>]
     [--kind <k>]` prints the `pick` result as JSON. `runs next <run-id>` prints the `next` result. Both exit 1
     with `routing_unconfigured` when routing is off.
   - src/report.ts: add `routeReport(entries)`, one row per backend, work_class, start rung and pass rung, with
     tasks, passes, model failures, escalations and observed tokens. `runs report --by route` prints it.
   - In the existing loop (line 48), `continue` on `meta.refused === true && !meta.model` before validation.
   - Tests in test/cli.test.ts: pick and next match `routing.ts` on fixtures; the route report over a fixture
     log with an escalated task; the default report over a refused record with an empty model no longer throws.
   → verify by `node --test test/cli.test.ts` and `npm run check`
   Deps: 5
   Traps: keep `runs report` without `--by` byte-identical for existing callers. `--by` accepts only `route`.
   Skills: none

7. Docs.
   - docs/config.md: the `routing` block, the spec's example ladder (covering every model in the managed role
     table), and the floors and their refusals.
   - docs/tools.md: `routing`, `work_class`, `domain` and the new refusal reasons on `run_start`, plus the
     `runs label`, `pick`, `next` and `report --by route` commands.
   - skills/agent-mcp-delegate/SKILL.md: a short section on starting with `routing: "auto"` and labelling each
     attempt.
   - CHANGELOG.md: one `### Added` line under `## Unreleased`.
   → verify by `npm run check` (lint and the markdown-free test suite) and `git diff --stat`
   Deps: 6
   Traps: the plugin copies `skills/` at pack time (`scripts/plugin-skills.mjs`), so edit only the source.
   Skills: none

## Post-merge

1. Owner: add a `routing` block to the agent-mcp config in the NixOS config (separate repo and gate), then run
   `agent-mcp runs pick --backend codex --work-class implement-step --tier light` to see the cold start.
2. Open the NixOS-config follow-up: the managed role table, `handoff` using `routing: "auto"` and `runs label`,
   and gating the diff review.

## Tests

```bash
npm run check          # lint, both tsc passes, every node --test file: expect 0 failures
node --test test/routing.test.ts test/runs.test.ts test/cli.test.ts test/server.test.ts test/config.test.ts
```

## Rollback

Revert the merge commit. A config with a `routing` block would then fail strict validation, so remove that
block from the owner config first. `route-memory.ndjson` can be deleted; nothing else reads it. Run records
with the new optional fields still read under the old code, because the extra meta keys are ignored by the
summary builder; check this with `runs list` after the revert.

## Deviations

None yet.

## Evidence

## Review triage
