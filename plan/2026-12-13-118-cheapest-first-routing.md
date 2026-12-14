---
status: draft
issue: 118
spec: spec/2026-12-13-118-cheapest-first-routing.md
coders:
  2: "codex — independent once step 1 lands (pure functions, own test file, own check); small tricky logic goes to Codex by default"
tiers:
  1: "standard — new config validation (rung id references) with a regression check; route-outcomes: standard no history"
  2: "standard — local new logic in one new module, fully unit-tested; route-outcomes: standard no history"
  3: "heavy — concurrency: an append-only log written by the CLI and the server without a lock is the source of truth"
  4: "standard — one schema field and optional passthrough across schema, meta, summary and output schemas, with round-trip tests; route-outcomes: standard no history"
  5: "heavy — admission policy: a floor that can be bypassed on any start path is the critical invariant"
  6: "standard — two CLI commands and a report grouping over existing parsers, with tests; route-outcomes: standard no history"
  7: "light — documentation and changelog only, no code or config files"
reviewers:
  - "codex (plan) — default plan reviewer when Claude Code manages"
  - "agy (diff) — a provider other than the implementers (Claude, Codex); the owner wants agy as a reviewer on agent-mcp plans"
files:
  - src/config.ts
  - src/routing.ts           # new, pure
  - src/route-memory.ts      # new, the log's I/O
  - src/run-schemas.ts
  - src/server.ts
  - src/states.ts
  - src/policy.ts
  - src/runs.ts
  - src/commands.ts
  - src/report.ts
  - schema/config.schema.json
  - test/config.test.ts
  - test/routing.test.ts     # new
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

A run may carry **one** new field, `route` (`"<work_class>"` or `"<work_class>/<domain>"`). Without `model` and
`effort` it asks for an automatic pick; with either, it only labels the run and feeds its floors. The manager
labels each finished attempt with the CLI `runs label`, which appends a line to `<state>/route-memory.ndjson`,
the single source of truth for `pick` and `next`. Every start path checks the floor in `prepareRun` after
`resolveModel`. `runs pick`, `runs next` and `runs report --by route` explain and measure it. No new MCP tool.

### Decisions carried from the approved spec

- Open questions: a `route` without model/effort resolves inside agent-mcp (`runs pick` and `dry_run` explain
  it); the manager labels with `runs label`; a floor refusal is hard with no per-run override; sparse or
  repeated pairs are allowed and climbing skips a repeated pair; a separate memory log; #119 (Codex native
  review ignores effort) and #120 (agy-acp records missing usage as 0) are separate issues.
- `rungOf(ladder, backend, model, effort)`: the **highest** rung index whose pair matches; a rung pair without
  an effort matches its model at any effort; `undefined` when off the ladder.
- `floorOf(routing, {role, kind, tier, domain})`: the highest of the role floor, the reviewer floor whenever
  `kind: "review"` (whatever the role), the tier floor and the domain floor; every reason is kept.
- `pick(routing, entries, {backend, work_class, domain, tier})`:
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
- `next(routing, chain, backend)`: chain oldest first; `routing_blocked` after 3 labelled failures or 2 model
  failures, or past the top rung; a model failure climbs to the next rung with a **different** pair; a brief or
  environment failure stays; an unlabelled newest attempt is `label_missing`.
- Admission: an automatic pick passes the rung's model to `resolveModel` and uses the rung's effort **exactly**
  (no role effort fill when the rung has none); `allowed_models` still applies. Then `floorOf`/`rungOf` on the
  effective pair: `below_floor` under the floor, `off_ladder` when a floor applies and the pair is off the
  ladder. The refusal record keeps the resolved model. A chained `review_by` review inherits the parent's
  domain with `work_class: "review"`; `resume_session` runs are admitted the same way. Floors guard against
  mistakes, not hostile callers.
- Log: append-only, one `appendFile` line under 4 KiB with `O_APPEND`, mode 0600, no lock, never rewritten,
  untouched by `runs prune` (also at `retain_days: 0`). Readers skip malformed lines and lines older than
  `memory_days`, and take the last line per `run_id`. No prompt, path or cause text. Only terminal,
  non-refused runs are labelled. Tokens are stored for the report only and never steer a pick.
- Without `routing`: no floors, no log writes, an automatic-pick `route` is refused with
  `routing_unconfigured`, a `route` beside an explicit model is only a label.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The owner's config holds one ladder of rungs from cheapest to dearest, each naming a model and effort per backend; renaming a model is a config change | `test/config.test.ts` accepts the example block and rejects unknown, duplicate and backend-less rungs; `npm run check` passes | pre-merge |
| O2 A run can carry its work class and domain and, after verification, why it failed; old records and older clients keep working | `test/server.test.ts` round-trips `route` to `work_class`, `domain`, `rung`, `picked` and `label`; an old fixture record still lists; `run_start` stays under 1,000 bytes | pre-merge |
| O3 Given a work class, domain and backend, agent-mcp returns a starting rung by the pick rule, with a configured default when there is no history | `test/routing.test.ts` pick cases; `runs pick` in `test/cli.test.ts` prints the same answer | pre-merge |
| O4 After a failed run, agent-mcp returns the next rung, and stops after 3 failures or 2 model failures | `test/routing.test.ts` next cases; `test/runs.test.ts` chain ordering through `escalated_from` | pre-merge |
| O5 `run_start` refuses a run below the floor for its role, tier or domain and names the floor and the reason | `test/runs.test.ts` and `test/server.test.ts` refusals on `run_start`, a batch member, a chained review and a resumed run | pre-merge |
| O6 Only manager-verified runs count as passes; a merely succeeded or unlabeled run never lowers a pick; tokens never steer it | `test/route-memory.test.ts` and `test/runs.test.ts` label cases | pre-merge |
| O7 `runs report` shows per work class the rung runs started on and the rung they passed on | `test/cli.test.ts` `runs report --since … --by route` over a fixture log | pre-merge |

## Steps

1. `src/config.ts`: add the optional `routing` block (shape in the spec's Design; `ladder` 2-16 rungs, unique
   ids, each rung `{id, claude?, codex?, agy?}` with at least one backend, each `{model, effort?}`; `start`
   `{light?, standard?, heavy?}`; `floors` `{roles?, tiers?, domains?}`; `memory_days` default 90). A
   `superRefine` on the routing object (not on the run request) rejects an unknown rung id in `start` or
   `floors`. Export the `Routing` type. Run `npm run schema` to regenerate `schema/config.schema.json`. Tests in
   `test/config.test.ts`: the spec's example ladder parses; unknown id, duplicate id, a rung with no backend, 1
   rung and 17 rungs are rejected; a config without `routing` parses to the same value as before.
   → verify by `npm run check` and `git diff --exit-code schema/` after `npm run schema`.
   Deps: none
   Traps: `retain_days` (`src/config.ts:121`) is untouched; the schema file is generated, never hand-edited.
   Skills: none

2. `src/routing.ts` (new, no I/O): `rungOf`, `floorOf`, `pick` and `next` exactly as in "Decisions carried"
   above; input entries are `{date, run_id, root, backend, rung, work_class, domain?, outcome}`; `pick` takes
   `now` as a parameter for testability. `test/routing.test.ts`: cold start per tier, with no tier, and with
   no `start`; a single pass (no answer, next level); promotion after 2 passes; the probe one rung down (skipping
   a repeated pair); too-weak climbing; domain-level fallback and a floored domain staying on level one; the
   floor clamp; `no_rung`; a sparse agy rung; a rung without effort staying without one; `rungOf` returning the
   highest of two rungs with the same pair; `floorOf` giving the reviewer floor to `kind: "review"` with
   `role: "worker"`; `next` same rung after a brief failure, next different pair after a model failure, stop
   after 3 failures, after 2 model failures and past the top rung, and `label_missing`.
   → verify by `node --test test/routing.test.ts` and `npm run check`.
   Deps: 1
   Traps: rung order is the ladder's array order, never cost; entries outside `memory_days` are ignored here
   too, so the function is correct whatever the reader passes.
   Skills: none

3. `src/route-memory.ts` (new): `appendLabel(stateDir, line)` creates `<state>/route-memory.ndjson` with mode
   0600 and writes one JSON line with `appendFile(..., {flag: "a"})`, refusing a line of 4 KiB or more;
   `readLabels(stateDir, {since})` streams the file, skips malformed and old lines, and keeps the last line per
   `run_id`. `src/commands.ts`: `runs label <run-id> --outcome pass|model-fail|brief-fail|env-fail
   [--cause <text>]` reads the run's meta, refuses a non-terminal or refused run, appends `{date, run_id, root
   (escalated_from ?? run_id), backend, rung, work_class, domain, outcome, tokens?}` (no cause, prompt or path),
   then writes `label: {outcome, cause?, at}` into the meta with `atomicMeta`; if routing is unconfigured it
   refuses with `routing_unconfigured`. `runs prune` is not changed (it never touches this file).
   `test/route-memory.test.ts`: 0600 mode; 50 concurrent `appendLabel` calls from two processes give 50 whole
   lines; a malformed line and an old line are skipped; a relabel wins; no cause text in the file.
   `test/runs.test.ts`/`test/cli.test.ts`: labelling a running or refused run is refused; a meta write failing
   after the append leaves the log line, and a second `runs label` is harmless; `runs prune` with
   `retain_days: 0` and with old runs leaves the log intact.
   → verify by `node --test test/route-memory.test.ts` and `npm run check`; red first: the concurrency test
   fails against a write-then-rename implementation.
   Deps: 1
   Traps: never rewrite or truncate the log; `prune` returns early when `retain_days` is 0
   (`src/runs.ts:1409`) and must stay that way.
   Skills: none

4. Run fields. `src/run-schemas.ts`: add `route: z.string().refine(...)` to `runRequestSchema` (each `/` part
   follows `validTier`; at most one `/`); the refine sits on the field, not the object, so
   `batchRequestSchema`'s `.pick()` keeps working; add `route` to the batch pick. `src/server.ts`: stop
   emitting the `$schema` key in tool input schemas; regenerate `test/fixtures/tool-input-schemas.json`. Add
   optional `work_class`, `domain`, `rung`, `picked` and `label` to `Meta`, to `summary` in `src/states.ts:57`,
   to the result builder in `src/runs.ts`, and to the strict output schemas for `run_result` and `runs_list`.
   `test/server.test.ts`: `route` → `work_class`/`domain` round-trip through `run_start` → `run_result` and
   `runs_list`; an old fixture record without the fields still lists and reports; `run_start` input size stays
   under 1,000 bytes (the existing test at `test/server.test.ts:214`); `run_batch` still initialises and
   accepts `route`.
   → verify by `node --test test/server.test.ts` and `npm run check`; record the measured `run_start` bytes in
   Evidence.
   Deps: 1
   Traps: Zod refuses `.pick()` on a refined object; the MCP handler keeps only declared keys
   (`src/server.ts:395`), so `route` must be declared on every tool that takes it; the old reader ignores extra
   top-level meta keys (`src/states.ts:78`), keep them top-level.
   Skills: none

5. Admission in `src/runs.ts` `prepareRun` (all of `start` `:272`, batch members `:327` and chained `review_by`
   `:962` go through it; `resolveModel` at `:560`):
   - Automatic pick (routing configured, `route` set, no `model` and no `effort`): with `escalated_from`, build
     the chain (the root plus every retained run whose `escalated_from` is the root, sorted by `created_at` then
     `run_id`, labels from `readLabels`) and call `next`; otherwise `pick` over `readLabels`. Pass the rung's
     model as the request model and its effort exactly; `src/policy.ts:364` `resolveModel` must not fill the
     role's effort for a picked run. Record `rung` and `picked`.
   - Floor: with routing configured, `floorOf` + `rungOf` on the effective pair; refuse `below_floor` /
     `off_ladder`; the refusal record keeps the resolved model.
   - A chained review inherits the parent's `domain` with `work_class: "review"`; a `resume_session` run is
     admitted the same way.
   - `src/policy.ts:137` `PolicyError` gains optional `detail`; the catch at `src/runs.ts:632` keeps it; the
     refusal reply carries `floor: {rung, reasons[]}`. `DryReply`, the server's output schemas and its property
     allowlists (`src/server.ts:105`, `:132`) gain `rung`, `floor` and `reasons`.
   Tests through `RunManager` (`test/runs.test.ts`) **and** the MCP wire (`test/server.test.ts`): `below_floor`
   and `off_ladder` on `run_start`, on a `run_batch` member, on a chained review where a domain floor above
   the reviewer floor applies, and on a `resume_session` run; `kind: "review"` with `role: "worker"` gets the
   reviewer floor; refusal and dry run show the floor and reasons; an automatic pick with `escalated_from`
   resolves through a chain whose run directories list in a different order from the attempts, and an
   unlabelled newest attempt refuses with `label_missing`; a run that `succeeded` without a label and an old
   record leave the pick unchanged, while two labelled passes without usage change it; no `routing` block →
   no floors and `routing_unconfigured` for an automatic pick.
   → verify by `node --test test/runs.test.ts test/server.test.ts` and `npm run check`; red first: a below-floor
   batch member is admitted before the change.
   Deps: 2, 3, 4
   Traps: the floor check runs after `resolveModel`, never before; refused runs are already skipped by the
   report (`src/runs.ts:1369`), so no report change is needed for them; Codex native `review/start` sends no
   effort (`src/backends/codex.ts:464`, #119): the floor still checks the requested pair.
   Skills: none

6. `src/commands.ts` and `src/report.ts`: `runs pick --backend <b> --work-class <c> [--domain <d>]
   [--tier <t>]` prints the pick and its reasons (same function as admission); `runs next <run-id>` resolves
   the root and prints the next rung or the stop reason; `runs report --since … --by route` gives one row per
   backend, work class, start rung and pass rung from the memory log in the window, with tasks, passes, model
   failures, escalations and observed tokens. The default report is unchanged. `test/cli.test.ts`: `runs pick`
   matches the step-2 case; `runs next` on a fixture chain; the report over a fixture log with an escalated
   task leaves out lines outside the window.
   → verify by `node --test test/cli.test.ts` and `npm run check`.
   Deps: 2, 3
   Traps: none
   Skills: none

7. Docs: `docs/config.md` documents the `routing` block with the managed role table as the worked example
   ladder (every model in that table is on it, so no current plan is `off_ladder`); `docs/tools.md` documents
   `route`, the refusal reasons and the `floor` reply; `skills/agent-mcp-delegate/SKILL.md` adds `route` and
   `runs label`; `CHANGELOG.md` gets an entry.
   → verify by `npm run check` (`test/package.test.ts` reads every `skills/*/SKILL.md`).
   Deps: 5, 6
   Traps: keep the example ladder in step with the spec's.
   Skills: none

## Post-merge

1. Follow-up outside this repo (NixOS config, its own issue): the managed role table and `handoff` start using
   `route` and `runs label`. Nothing in this PR deploys.

## Tests

- `npm run check` (lint, tsc twice, `node --test`) passes after every step.
- `npm run schema && git diff --exit-code schema/` shows the committed schema is current.

## Rollback

Revert the merge commit. Old code ignores the new top-level meta keys (confirmed by the Codex plan review), the
memory log is a separate file nothing else reads, and a config without `routing` behaves as before. An owner who
added `routing` must remove it, because the old config schema rejects unknown keys.

## Deviations

None yet.

## Evidence

## Review triage

- codex r1: 9 findings
- codex r1 F1 [blocker] a superRefine on runRequestSchema breaks batchRequestSchema's .pick() => fixed (8609fda)
- codex r1 F2 [blocker] run_start is at 995 of agy's 1,000 bytes; three new fields exceed it => fixed (8609fda)
- codex r1 F3 [blocker] batch members and chained reviews lose tier and domain, so domain floors are skipped => fixed (8609fda)
- codex r1 F4 [blocker] floor details are lost on the MCP wire and in the catch at src/runs.ts:632 => fixed (8609fda)
- codex r1 F5 [blocker] intent O6 required usage data, which the spec said never steers the pick => fixed (8609fda)
- codex r1 F6 step order put admission before the log reader, and src/states.ts was missing from files => fixed (plan/2026-12-13-118-cheapest-first-routing.md)
- codex r1 F7 concurrent labels, prune rewrites and retain_days 0 can lose memory; grade the step heavy => fixed (8609fda)
- codex r1 F8 undefined pick cases: no tier, a single result, no pair at or above the floor, a rung without effort => fixed (8609fda)
- codex r1 F9 the escalation chain order was undefined => fixed (8609fda)
