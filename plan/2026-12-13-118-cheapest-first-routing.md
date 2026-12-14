---
status: approved
issue: 118
spec: spec/2026-12-13-118-cheapest-first-routing.md
coders:
  2: "codex — independent once step 1 lands (pure functions, own test file, own check); small tricky logic goes to Codex by default"
tiers:
  1: "standard — new config validation (rung id references) with a regression check; route-outcomes: standard no history"
  2: "standard — local new logic in one new module, fully unit-tested; route-outcomes: standard no history"
  3: "standard — schema fields and optional passthrough across schema, meta, summary and output schemas, with round-trip tests; route-outcomes: standard no history"
  4: "heavy — concurrency: an append-only log written by the CLI and the server without a lock is the source of truth"
  5: "heavy — admission policy: a floor that can be bypassed on any start path is the critical invariant"
  6: "standard — two CLI commands and a report grouping over existing parsers, with tests; route-outcomes: standard no history"
  7: "light — documentation and changelog only, no code or config files"
reviewers:
  - "codex (plan) — default plan reviewer when Claude Code manages"
  - "agy (diff) — a provider other than the implementers (Claude, Codex); the owner wants agy as a reviewer on agent-mcp plans"
files:
  - src/config.ts
  - src/routing.ts            # new, pure
  - src/route-memory.ts       # new, the log's I/O
  - src/run-schemas.ts
  - src/server.ts
  - src/states.ts
  - src/policy.ts
  - src/runs.ts
  - src/commands.ts
  - src/report.ts
  - schema/config.schema.json
  - test/config.test.ts
  - test/routing.test.ts      # new
  - test/route-memory.test.ts # new
  - test/runs.test.ts
  - test/server.test.ts
  - test/cli.test.ts
  - test/fixtures/tool-input-schemas.json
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
`{model, effort?}` per backend, a starting rung per tier, floors per role, tier and domain, and `memory_days`
(default 90). Absent `routing` means today's behaviour exactly.

A run may carry `route` (`"<work_class>"` or `"<work_class>/<domain>"`) on `run_start` and on `run_batch`, which
also gains `tier`. Without `model` and `effort`, `route` asks for an automatic pick; with either, it only labels
the run and feeds its floors. Each run gets a `root` at admission, so a chain of retries is every run with the
same root. The manager labels each finished attempt with the CLI `runs label`, which appends a line to
`<state>/route-memory.ndjson`, the single source of truth for `pick`, `next` and the route report. Every start
path checks the floor in `prepareRun` after `resolveModel`. `runs pick`, `runs next`, `agent-mcp run --route`
and `runs report --by route` expose it. No new MCP tool.

### Decisions carried from the approved spec

- Open questions: a `route` without model/effort resolves inside agent-mcp (`runs pick` and `dry_run` explain
  it); the manager labels with `runs label`; a floor refusal is hard with no per-run override; sparse or
  repeated pairs are allowed and climbing skips a repeated pair; a separate memory log; #119 (Codex native
  review ignores effort) and #120 (agy-acp records missing usage as 0) are separate issues.
- `rungOf(ladder, backend, model, effort)`: the **highest** rung index whose pair matches; a rung pair without
  an effort matches its model at any effort; `undefined` when off the ladder.
- `floorOf(routing, {role, kind, tier, domain})`: the highest of the role floor, the reviewer floor whenever
  `kind: "review"` (whatever the role), the tier floor and the domain floor; every reason is kept.
- `pick(routing, entries, {backend, work_class, domain, tier, floor})`, where `floor` is `floorOf` for the
  run's effective role, kind, tier and domain:
  - Only lines within `memory_days`. Levels: `work_class + domain`, then `work_class`; a domain with a floor
    uses only the first level.
  - Per rung: passes and model failures; brief and environment failures don't count.
  - Good: ≥2 passes and passes > model failures. Too weak: ≥2 model failures and model failures ≥ passes.
  - The lowest good rung wins; if the next lower rung with a **different** pair is untested (<2 passes, not too
    weak), probe it instead. No good rung: one above the highest too-weak rung.
  - A level with neither a good nor a too-weak rung gives no answer; try the next level. No level answers:
    `start[tier]`, else `start.standard`, else the floor rung, else the lowest rung.
  - Raise to the floor, then skip upward past rungs with no pair for the backend; none left → `no_rung`.
    Returns `{rung, model, effort?, floor, reasons[]}`.
- `next(routing, chain, backend, floor)`: the chain is every attempt with the same `root`, oldest first;
  `routing_blocked` after 3 labelled failures or 2 model failures, or past the top rung; a model failure climbs
  to the next rung with a **different** pair; a brief or environment failure stays; either way the result is
  then raised to `floor` and skips rungs with no pair; an unlabelled newest attempt is `label_missing`.
- Chain membership: the root's log lines, whatever their date (pruning never resets the count), plus its
  retained routed runs, deduplicated by `run_id`, ordered by `attempt_at` (`created_at` for a run with no line),
  then `run_id`. Labels come from the log; a retained run with no line is unlabelled.
- `root` is fixed at admission: the `root` of the `escalated_from` run from its meta when retained, else from
  its last log line, else the `escalated_from` id itself, else the run's own id. A chain A ← B ← C shares one root; a pruned ancestor still
  groups its descendants.
- Admission: an automatic pick passes the rung's model to `resolveModel` and uses the rung's effort **exactly**
  (no role effort fill when the rung has none); `allowed_models` still applies. Then `floorOf`/`rungOf` on the
  effective pair: `below_floor` under the floor, `off_ladder` when a floor applies and the pair is off the
  ladder. The check runs on every run's effective pair, picked or explicit. The refusal record keeps the
  resolved model. Inherited context is a label, never a pick: a chained `review_by` review inherits the
  parent's `tier` and `domain` with `work_class: "review"`, keeps its reviewer pair and is checked; a batch
  member with `route` and no pair is an automatic pick; one with only `tier` keeps its role default pair and is
  checked; `resume_session` runs are admitted the same way. Floors guard
  against mistakes, not hostile callers.
- Where the caller reads `floor: {rung, reasons[]}`: only at the top level of the refused run's record and in
  replies built from it: the `run_start` reply, `run_result`, a batch member's `result` (built by `toResult`)
  and the dry run with `rung` and the pick's `reasons`. The batch record and the parent's `review` object keep
  today's fields (`reason`, `run_id`), so nothing nested is persisted and a rolled-back server still reads
  them; a chained review's floor is read with `run_result` on its `run_id`.
- Log: each record `"\n" + json + "\n"` in one `write` on an fd opened with flag `'a'`, mode 0600, no lock; a short write
  is an error, never retried in a loop; never rewritten; untouched by `runs prune` (also at `retain_days: 0`).
  Readers skip blank, malformed and older-than-`memory_days` lines and take the last line per `run_id`. Line:
  `{date, run_id, root, attempt_at, backend, rung, work_class, domain, outcome, tokens?}`; no prompt, path or
  cause text. The meta label is a display copy written after the append; a concurrent relabel can leave it
  stale, and running `runs label` again resyncs it. Only a terminal, non-refused run with a `rung` and a
  `work_class` can be labelled, else `not_routed`. Tokens are for the report only and never steer a pick.
- Route report: a task is a `root`; its attempts are found as for a chain; it is in the window when its newest
  attempt is; its start rung is the `rung` of the root attempt (`run_id` equal to `root`) from its retained
  record or log line, or `unknown` when the root attempt is in neither; `unlabelled` counts retained routed runs
  in the window with no log line.
- Without `routing`: no floors, no log writes, an automatic-pick `route` is refused with
  `routing_unconfigured`, a `route` beside an explicit model is only a label.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The owner's config holds one ladder of rungs from cheapest to dearest, each naming a model and effort per backend; renaming a model is a config change | `test/config.test.ts` accepts the example block and rejects unknown, duplicate and backend-less rungs; `npm run check` passes | pre-merge |
| O2 A run can carry its work class and domain and, after verification, why it failed; old records and older clients keep working | `test/server.test.ts` round-trips `route`, `root`, `rung`, `picked` and `label`; an old fixture record still lists; every tool under 1,000 bytes; an SDK client lists and calls tools without `$schema` | pre-merge |
| O3 Given a work class, domain and backend, agent-mcp returns a starting rung by the pick rule, with a configured default when there is no history | `test/routing.test.ts` pick cases; `test/runs.test.ts` admits an automatic review at the reviewer floor; `runs pick` in `test/cli.test.ts` | pre-merge |
| O4 After a failed run, agent-mcp returns the next rung, and stops after 3 failures or 2 model failures | `test/routing.test.ts` next cases; `test/runs.test.ts` predecessor-linked chains and chains whose labelled attempts were pruned | pre-merge |
| O5 `run_start` refuses a run below the floor for its role, tier or domain and names the floor and the reason | `test/runs.test.ts` and `test/server.test.ts` refusals on an explicit `run_start` pair, a tier-only batch member, a chained review under tier and domain floors and a resumed run; a routed batch member clamped up; a raised floor on retry | pre-merge |
| O6 Only manager-verified runs count as passes; a merely succeeded or unlabeled run never lowers a pick; tokens never steer it | `test/route-memory.test.ts` and `test/runs.test.ts` label cases | pre-merge |
| O7 `runs report` shows per work class the rung runs started on and the rung they passed on | `test/cli.test.ts` `runs report --since … --by route` over a fixture log, including a cross-window task, a mixed labelled and unlabelled chain and a pruned unlabelled start | pre-merge |

## Steps

1. `src/config.ts` (insert beside the other top-level keys of `configSchema` at `:173`): add the optional
   `routing` block (`ladder` 2-16 rungs, unique ids, each rung `{id, claude?, codex?, agy?}` with at least one
   backend, each `{model, effort?}`; `start` `{light?, standard?, heavy?}`; `floors` `{roles?, tiers?,
   domains?}`; `memory_days` default 90), all `z.strictObject` like the rest. A `superRefine` on the routing
   object (never on the run request) rejects an unknown rung id in `start` or `floors`. Export the `Routing`
   type. Run `npm run schema`. Add a reference entry to `docs/config.md` for every new key (`routing`,
   `ladder`, `id`, `start`, `floors`, `roles`, `tiers`, `domains`, `memory_days` and the per-backend `model` and
   `effort`), because `test/package.test.ts:130` requires every schema key there. Tests in `test/config.test.ts`: the spec's example ladder parses; unknown id,
   duplicate id, a rung with no backend, 1 rung and 17 rungs are rejected; a config without `routing` parses to
   the same value as before.
   → verify by `npm run check` and `npm run schema && git diff --exit-code schema/`.
   Deps: none
   Traps: `retain_days` (`src/config.ts:121`) is untouched; the schema file is generated, never hand-edited.
   Skills: none

2. `src/routing.ts` (new, no I/O): `rungOf`, `floorOf`, `pick` and `next` exactly as in "Decisions carried";
   entries are `{date, run_id, root, attempt_at, backend, rung, work_class, domain?, outcome}`; `pick` and
   `next` take `now` as a parameter. `test/routing.test.ts`: cold start per tier, with no tier, and with no
   `start`; a single pass (no answer, next level); promotion after 2 passes; the probe one rung down (skipping a
   repeated pair); too-weak climbing; domain-level fallback and a floored domain staying on level one; the floor
   clamp, including a cold start below the passed-in floor; `no_rung`; a sparse agy rung; a rung without effort
   staying without one; `rungOf` returning the highest of two rungs with the same pair; `floorOf` giving the
   reviewer floor to `kind: "review"` with `role: "worker"` and taking the highest of tier, domain and role;
   `next` same rung after a brief failure, next different pair after a model failure, stop after 3 failures,
   after 2 model failures and past the top rung, `label_missing`, and a brief failure under a raised floor
   moving up to that floor.
   → verify by `node --test test/routing.test.ts` and `npm run check`.
   Deps: 1
   Traps: rung order is the ladder's array order, never cost; `pick` ignores entries outside `memory_days`
   whatever the reader passes, but `next` counts every entry in the chain regardless of age (pruning and expiry
   never reset a task's failure count). Test: the same two expired model failures give `pick` its cold start and
   `next` `routing_blocked`.
   Skills: none

3. Run fields and record types. `src/run-schemas.ts`: add `route: z.string().refine(...)` to `runRequestSchema`
   (each `/` part follows `validTier`; at most one `/`); the refine sits on the field, so `batchRequestSchema`'s
   `.pick()` at `:62` keeps working; add `route` and `tier` to that pick. Add optional `work_class`, `domain`,
   `root`, `rung`, `picked` and `label: {outcome, cause?, at}` to `Meta`, to `summary` in `src/states.ts:57`,
   to `toResult` in `src/runs.ts:1266`, and to the strict output schemas for `run_result` and `runs_list`.
   Admission only stores `work_class`/`domain` from `route` here; `root`, `rung` and `picked` come in step 5.
   `src/server.ts`: at tool registration (`:377`) stop emitting the `$schema` key in input schemas; regenerate
   `test/fixtures/tool-input-schemas.json`. `test/server.test.ts`: `route` → `work_class`/`domain` round-trip
   through `run_start` → `run_result` and `runs_list`; an old fixture record without the new fields still lists
   and reports; the existing byte test (`:214`) passes for every tool; the repo's SDK client lists the tools and
   calls `run_start` (dry run) and `run_batch` with `route` and `tier` with no `$schema` in the schemas.
   → verify by `node --test test/server.test.ts` and `npm run check`; record the measured `run_start` and
   `run_batch` bytes in Evidence.
   Deps: 1
   Traps: Zod refuses `.pick()` on a refined object; the MCP handler keeps only declared keys
   (`src/server.ts:395`), so `route` and `tier` must be declared on every tool that takes them; keep the new meta
   keys top-level, the old reader ignores them (`src/states.ts:78`).
   Skills: none

4. `src/route-memory.ts` (new): `appendLabel(stateDir, line)` opens `<state>/route-memory.ndjson` with
   flag `'a'` (write, create, append) and mode 0600, writes `"\n" + JSON.stringify(line) + "\n"` with one `write`, refuses a
   record of 4 KiB or more, and throws on a short write without retrying; `readLabels(stateDir, {since})` reads
   the file, skips blank, malformed and old lines, and keeps the last line per `run_id`; `readAll` (no date
   filter) for the report. `src/commands.ts`: `runs label <run-id> --outcome pass|model-fail|brief-fail|env-fail
   [--cause <text>]` reads the run's meta, refuses a non-terminal or refused run and, with `not_routed`, a run
   without `rung` or `work_class`; refuses with `routing_unconfigured` when routing is off; appends `{date,
   run_id, root, attempt_at: created_at, backend, rung, work_class, domain, outcome, tokens?}` (no cause, prompt
   or path); then writes the `label` copy into the meta with `atomicMeta`. `runs prune` is not changed.
   `test/route-memory.test.ts`: 0600 mode; 50 appends from each of two child processes at once give 100 whole
   parseable lines; a malformed line, a torn final line followed by a good record (the good record survives) and
   an old line; a relabel wins; no cause text in the file. `test/cli.test.ts`: labelling a running, refused or
   unrouted run is refused; a meta write failing after the append leaves the log line, and a second `runs label`
   is harmless and resyncs the copy; `runs prune` with `retain_days: 0` and with old runs leaves the log intact.
   Fixture metas set `root` and `rung` by hand, since admission writes them only from step 5.
   → verify by `node --test test/route-memory.test.ts test/cli.test.ts` and `npm run check`; red first: the
   torn-line test fails against a reader that splits on newline without the leading-newline record format.
   Deps: 1, 3
   Traps: never rewrite or truncate the log; `prune` returns early when `retain_days` is 0
   (`src/runs.ts:1409`) and must stay that way; Node's `appendFile` loops on short writes, so use one
   `fs.write` on an fd; a numeric `O_APPEND|O_CREAT` without `O_WRONLY` opens read-only and `write` fails with
   `EBADF`.
   Skills: none

5. Admission in `src/runs.ts` `prepareRun` (all of `start` `:272`, batch members `:327` and chained `review_by`
   `:962` go through it; the effective role is known at `:449`; `resolveModel` at `:560`):
   - Set `root` per "Decisions carried" for every run with routing configured (meta of a retained
     `escalated_from`, else its last log line from `readAll`).
   - Compute the floor with `floorOf` for the effective role, kind, tier and domain.
   - Automatic pick (routing configured, `route` set, no `model` and no `effort`): with `escalated_from`, build
     the chain per "Chain membership" (`readAll` lines with this root plus retained routed runs with this root)
     and call `next` with the floor; otherwise `pick` with the floor over `readLabels`. Pass the rung's model as
     the request model and its effort exactly; `resolveModel` (`src/policy.ts:364`, effort fill at `:378`) must
     not fill the role's effort for a picked run. Record `rung` and `picked`.
   - Every run, picked or explicit: `rungOf` on the effective pair after `resolveModel`; refuse `below_floor` /
     `off_ladder`; the refusal record keeps the resolved model and gets top-level `floor`; record `rung` when on
     the ladder.
   - The chained review request at `:958` carries the parent's `tier` and the parent's `work_class`/`domain` as
     labels (`work_class: "review"`), never `route`, so it keeps its reviewer pair and is checked. A batch member
     with `route` is an automatic pick; one with only `tier` keeps its role default pair and is checked. A
     `resume_session` run is admitted the same way.
   - `src/policy.ts:137` `PolicyError` gains optional `detail`; the catch at `src/runs.ts:632` keeps it and
     writes it as top-level `floor` on the refused record. `toResult` (`src/runs.ts:1266`) projects `floor`, so a
     batch member's `result` (`src/runs.ts:337`) and `run_result` carry it. `batchFailure` and the parent's
     `review` object (`:969`) are **not** changed. `DryReply`, the server's output schemas and its property
     allowlists (`src/server.ts:105`, `:132`) gain `rung`, `floor` and `reasons`.
   - `src/commands.ts:110` `runOnce`: `agent-mcp run` gains `--route`, passed into the request.
   Tests through `RunManager` (`test/runs.test.ts`) **and** the MCP wire (`test/server.test.ts`): `below_floor`
   and `off_ladder` on `run_start` with an explicit pair; on a `run_batch` member with `tier: "heavy"` and no
   `route` whose role default pair is below the heavy floor (floor read from the member's `result`); on a
   chained review whose reviewer pair is below the parent's tier floor, and separately its domain floor (floor
   read with `run_result` on the review's `run_id`); on a `resume_session` run; a `run_batch` member with a
   floored `route` is clamped up, not refused; `kind: "review"` with `role: "worker"` gets the reviewer floor;
   an automatic `kind: "review"` on cold history is admitted at the reviewer floor; an automatic retry after a
   brief failure whose tier was raised moves up to the new floor (dry run too); a refused run never starts its
   adapter; the dry run shows `rung`, `floor` and reasons; an automatic pick through A ← B ← C (each linking to
   the one before, run directories listed out of order); with A and then B pruned while their labels remain, a
   retry linking to B gets root A and two logged model failures stop it with `routing_blocked`; an unlabelled
   newest attempt gives `label_missing`; a run that `succeeded` without a label and an old record leave the pick
   unchanged, while two labelled passes without usage change it; the end-to-end round trip of `picked`, `rung`,
   `root` and, after `runs label`, `label`; no `routing` block → no floors and `routing_unconfigured`;
   `agent-mcp run --route … --dry-run` prints the same pick. Rollback check: a batch record and a parent
   `review` object written by the new code parse with today's strict `batchOutput` and review schemas
   (`src/server.ts:85`, `:46`), since they gain no field.
   → verify by `node --test test/runs.test.ts test/server.test.ts test/cli.test.ts` and `npm run check`; red
   first: a below-floor tier-only batch member is admitted before the change.
   Deps: 2, 3, 4
   Traps: the floor check runs after `resolveModel`, never before; never persist a nested `floor` in the batch
   record or the `review` object (the old strict schemas reject it); refused runs are already skipped by the
   default report (`src/runs.ts:1369`); Codex native `review/start` sends no effort (`src/backends/codex.ts:464`,
   #119): the floor still checks the requested pair.
   Skills: none

6. `src/commands.ts` (the `runs` subcommand parser at `:345`) and `src/report.ts` (beside `aggregate` at `:44`):
   `runs pick --backend <b> --work-class <c> [--domain <d>] [--tier <t>] [--role <r>] [--kind <k>]` prints the
   pick and its reasons, computing the floor as admission does (role and kind default as `run_start` defaults
   them); `runs next <run-id>` reads the run's `root` and prints the next rung or the stop reason; `runs report
   --since … --by route` builds tasks per the "Route report" decision from `readAll` lines plus retained routed
   runs, with columns tasks, passes, model failures, escalations, observed tokens and `unlabelled`. The default
   report is unchanged. `test/cli.test.ts`: `runs pick` matches a step-2 case; `runs next` on a fixture chain;
   the report over a fixture log with an escalated task, a task whose first attempt is before `--since` and
   whose pass is inside (start rung still shown), a late relabel (attempt order unchanged), a routed run with no
   label (`unlabelled`), a retained unlabelled first attempt at r0 then a labelled pass at r3 (start r0), a task
   whose only in-window attempt is unlabelled (in the window), and a task whose unlabelled first attempt was
   pruned and whose labelled pass B carries `root` A (start `unknown`, pass r3).
   → verify by `node --test test/cli.test.ts` and `npm run check`.
   Deps: 2, 4, 5
   Traps: none
   Skills: none

7. Docs: `docs/config.md` extends step 1's key reference with the managed role table as the worked example
   ladder (every model in that table is on it, so no current plan is `off_ladder`); `docs/tools.md` documents
   `route`, `tier` on `run_batch`, `root`, the refusal reasons and where `floor` appears; `docs/tools.md:105`
   notes that `escalated_from` may name any earlier attempt and the chain follows `root`;
   `skills/agent-mcp-delegate/SKILL.md` adds `route` and `runs label`; `CHANGELOG.md` gets an entry.
   → verify by `npm run check` (`test/package.test.ts` reads every `skills/*/SKILL.md`).
   Deps: 5, 6
   Traps: keep the example ladder in step with the spec's.
   Skills: none

## Post-merge

1. On a host with the new build, list the tools and call `run_start` with `dry_run` from agy and from Codex,
   and record that both see `route` with no `$schema` key (the spec's manual part of O2).
2. Follow-up outside this repo (NixOS config, its own issue): the managed role table and `handoff` start using
   `route` and `runs label`. Nothing in this PR deploys.

## Tests

- `npm run check` (lint, tsc twice, `node --test`) passes after every step.
- `npm run schema && git diff --exit-code schema/` shows the committed schema is current.

## Rollback

Revert the merge commit. Old code ignores the new top-level meta keys (`src/states.ts:78`), the memory log is a
separate file nothing else reads, and a config without `routing` behaves as before. An owner who added
`routing` must remove it first, because `configSchema` is a strict object (`src/config.ts:173`). Batch records
and parent `review` objects gain no field, so the old strict output schemas still read them (step 5 tests this);
`floor` sits only at the top level of refused run records, where the old reader ignores it.

## Deviations

- Step 1: `test/configure.test.ts` (not in `files:`) gains rows for every `routing` path, because
  `test/configure.test.ts:36` requires the `config_apply` loosening table to cover every config schema path.
  Every `routing` change is classed as loosening (owner approval through `config_apply`), so `src/configure.ts`
  is unchanged.
- Step 4: `src/cli.ts` (not in `files:`) gains the `runs label` usage line, asserted by the existing `--help`
  test. The label logic lives in `RunManager.label` (`src/runs.ts`), which already owns run meta reads and writes.
- Step 5: `src/cli.ts` (not in `files:`) adds `[--route C[/D]]` to the `run` usage line. Two step-3 tests
  changed: the `run_start` label round trip now passes an explicit model (a bare `route` is an automatic pick,
  refused without routing), and the batch test checks `tier` passthrough plus `routing_unconfigured` for a routed
  batch; routed batch members are covered by the step-5 routing tests.
- Step 6: `src/cli.ts` (not in `files:`) gains the `runs pick | next` usage line and `[--by route]`. The pick, next
  and report entry points live on `RunManager` (`src/runs.ts`), which owns the run store and the chain reader;
  `src/report.ts` holds the pure `routeReport` aggregation.

## Evidence

- 1: `npm run check` → 529 tests, 529 pass, 0 fail
- 1: `node --test test/config.test.ts` → 20 pass (routing: example ladder, unknown/duplicate ids, empty rung, 1 and 17 rungs)
- O1: `node --test test/config.test.ts` → routing tests pass
- 2: `node --test test/routing.test.ts` → 18 pass (implemented by Codex run c351854d, reviewed and rerun by the manager)
- 2: `npm run check` → 547 tests, 547 pass, 0 fail
- O3: `node --test test/routing.test.ts` → pick cases pass
- 4: `node --test test/route-memory.test.ts` → 6 pass (0600, 4 KiB cap, torn line, last label wins, 2 processes × 50 appends → 100 whole lines)
- 4 red: `node --test --test-name-pattern=torn test/route-memory.test.ts` with records written without the leading newline → 1 fail (the torn line swallows the next record)
- 4: `node --test test/cli.test.ts` (runs label) → refusals, log first, meta failure after append, relabel resync, prune keeps the log
- 4: `npm run check` → 554 tests, 554 pass, 0 fail
- O6: `node --test test/route-memory.test.ts test/cli.test.ts` → only labelled, routed, finished runs enter the log
- 5: `node --test --test-name-pattern=routing test/runs.test.ts` → 7 routing tests pass (explicit below_floor/off_ladder with floor, never starts; reviewer floor for kind review; resume; cold start per tier and clamp; unlabelled success vs two labelled passes; root/rung/picked/label round trip; chain A←B←C out of directory order, label_missing, pruned roots, raised floor, routing_blocked; tier-only and routed batch members; chained review under tier and domain floors with no nested floor)
- 5 red: `node --test --test-name-pattern="batch members, routed or tier-only" test/runs.test.ts` with the below_floor throw disabled → 1 fail (the tier-only batch members were admitted)
- 5: `node --test --test-name-pattern="routing over the wire" test/server.test.ts` → 1 pass (refusal, dry refusal and dry admit carry floor, rung and reasons through MCP; run_result keeps floor)
- 5: `node --test --test-name-pattern="run --route" test/cli.test.ts` → 1 pass
- 5: `npm run check` → 563 tests, 563 pass, 0 fail
- O5: `node --test test/runs.test.ts test/server.test.ts` → floor refusals on run_start, batch members, chained reviews and resumed runs
- O4: `node --test --test-name-pattern=routing test/runs.test.ts` → chain by root, pruned roots and stop rules
- O6: `node --test --test-name-pattern=routing test/runs.test.ts` → unlabelled success leaves the pick; two labelled passes without usage change it
- 6: `node --test --test-name-pattern="runs pick, runs next" test/cli.test.ts` → 1 pass (pick with history and cold start, next label_missing then climb, report groups incl. cross-window start, late relabel, mixed chain start r0, pruned root start unknown, unlabelled run, tokens)
- 6: `npm run check` → 564 tests, 564 pass, 0 fail
- O7: `node --test --test-name-pattern="runs pick, runs next" test/cli.test.ts` → runs report --by route shows start and pass rungs per work class
- O3: `node --test --test-name-pattern="runs pick, runs next" test/cli.test.ts` → runs pick prints the admission pick
- 7: `npm run check` → 564 tests, 564 pass, 0 fail (incl. test/package.test.ts: every config key documented, skill within 150 lines)
- 7: docs/tools.md, docs/config.md, skills/agent-mcp-delegate/SKILL.md, CHANGELOG.md
- 5 red: `node --test --test-name-pattern="prints the same pick" test/cli.test.ts` before the agy-diff r2 F1 fix → 1 fail (`{"state":"failed","reason":"preflight_failed"}` for a dry-run retry before the store exists)
- 5: `node --test --test-name-pattern="prints the same pick" test/cli.test.ts` → 1 pass (run --route --dry-run matches runs pick; retry with no store; unknown backend exits 2)
- 5: `npm run check` → 566 tests, 566 pass, 0 fail (after the agy-diff r2 fixes)
- O4: `node --test test/routing.test.ts` → next cases pass, incl. expired failures still blocking
- 3: `npm run check` → 529 tests, 529 pass, 0 fail
- 3: `node --test test/server.test.ts` → 61 pass (route round trip through run_start, run_result, runs_list and run_batch; bad routes refused; no `$schema`)
- 3: measured input schema bytes → run_start 943 (+21 description = 964 of 1,000), run_batch 543
- O2: `node --test test/server.test.ts` → route labels round-trip; byte budget and no-`$schema` assertions pass

## Review triage

- codex r1: 9 findings
- codex r1 F1 [blocker] a superRefine on runRequestSchema breaks batchRequestSchema's .pick() => fixed (8609fda)
- codex r1 F2 [blocker] run_start is at 995 of agy's 1,000 bytes; three new fields exceed it => fixed (8609fda)
- codex r1 F3 [blocker] batch members and chained reviews lose tier and domain, so domain floors are skipped => fixed (01b0c0d)
- codex r1 F4 [blocker] floor details are lost on the MCP wire and in the catch at src/runs.ts:632 => fixed (01b0c0d)
- codex r1 F5 [blocker] intent O6 required usage data, which the spec said never steers the pick => fixed (8609fda)
- codex r1 F6 step order put admission before the log reader, and src/states.ts was missing from files => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r1 F7 concurrent labels, prune rewrites and retain_days 0 can lose memory; grade the step heavy => fixed (01b0c0d)
- codex r1 F8 undefined pick cases: no tier, a single result, no pair at or above the floor, a rung without effort => fixed (8609fda)
- codex r1 F9 the escalation chain order was undefined => fixed (8609fda)
- codex r2: 8 findings
- codex r2 F1 [blocker] the tier floor is lost on batch members and chained reviews => fixed (01b0c0d)
- codex r2 F2 [blocker] the automatic pick lacks the role and review floor inputs => fixed (01b0c0d)
- codex r2 F3 [blocker] chains linked to the previous attempt break the stop rule and the report => fixed (01b0c0d)
- codex r2 F4 concurrent relabels can leave meta and log disagreeing, and a short write can tear a line => fixed (01b0c0d)
- codex r2 F5 the route report cannot recover the start rung across the window, and unlabelled tasks are missing => fixed (01b0c0d)
- codex r2 F6 step 3 used meta fields step 4 introduced, and labelling unrouted runs was undefined => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r2 F7 floor details are dropped by the batch and chained-review reply projections => fixed (01b0c0d)
- codex r2 F8 no three-client check for the $schema removal, and missing anchors and a run --route decision => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r3: 7 findings
- codex r3 F1 [blocker] pruning a labelled attempt resets the failure count and can mis-assign the root => fixed (aa03087)
- codex r3 F2 [blocker] the batch and chained-review refusal fixtures cannot produce their refusals => fixed (aa03087)
- codex r3 F3 [blocker] an automatic retry can select a rung below a raised floor => fixed (aa03087)
- codex r3 F4 [blocker] step 1 fails test/package.test.ts:130 because config keys are documented only in step 7 => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r3 F5 O_APPEND|O_CREAT without a write flag fails with EBADF => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r3 F6 the report gets the start rung wrong for partially labelled chains => fixed (aa03087)
- codex r3 F7 a nested floor in batch records and review objects breaks the old strict schemas on rollback => fixed (aa03087)
- codex r4: 2 findings
- codex r4 F1 [blocker] step 2 applied the memory_days filter to next, so expired failures could reset the stop count => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r4 F2 [blocker] the report rule gave r3, not unknown, when a pruned unlabelled root was followed by a labelled pass => fixed (spec/2026-12-13-118-cheapest-first-routing.md)
- agy-diff r1: not obtained (denied_actions: the prompt asked agy to run git diff, which its read-only review mode denies; run 2eb08df9)
- agy-diff r2: 4 findings
- agy-diff r2 F1 routeAttempts reads the run store without awaiting ready or tolerating a missing store, so a dry run retry before the store exists fails with preflight_failed => fixed (src/runs.ts routeAttempts awaits ready and treats ENOENT as no runs; test/cli.test.ts "prints the same pick")
- agy-diff r2 F2 runs pick accepts an unknown --backend and prints a garbage pick => fixed (src/commands.ts usage error; test/cli.test.ts "prints the same pick")
- agy-diff r2 F3 a route-memory line with an unparseable attempt_at is kept and lands in every report window => fixed (src/route-memory.ts valid(); test/route-memory.test.ts)
- agy-diff r2 F4 no test that run --route --dry-run prints the same pick as runs pick with routing configured => fixed (test/cli.test.ts "prints the same pick")
