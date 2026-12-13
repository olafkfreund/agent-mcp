---
status: approved
issue: 118
intent: intent/2026-12-13-118-cheapest-first-routing.md
---

# Spec: Cheapest-first routing for delegated runs

## Decisions on the intent's open questions

Taken as recommended when the intent was approved (2026-12-13):

1. Both routes, one resolver: `routing: "auto"` on `run_start` resolves the rung inside agent-mcp; `runs pick`
   and `dry_run` explain it. A separate field, not `tier: "auto"`, so the planned tier stays for floors.
2. The manager labels each attempt with `agent-mcp runs label`. The `handoff` classifier stays for unclear cases
   (NixOS-config follow-up); its answer becomes a label like any other.
3. A floor refusal is a hard refusal with no per-run override. Exceptions are the owner's config.
4. Rungs may map sparsely or repeat a pair for a backend; climbing skips a repeated pair.
5. A separate route-memory log that run pruning does not touch; it keeps no prompts or diffs.
6. Codex native review effort (#119) and agy-acp zero usage (#120) are their own issues.

## Design

### Config: a `routing` block (`src/config.ts`)

A new optional top-level `routing` object. Absent means routing is off: no floors, no memory writes, and
`routing: "auto"` is refused with `routing_unconfigured`. Existing configs behave exactly as today.

```jsonc
"routing": {
  "ladder": [                      // cheapest first, 2-16 rungs, ids unique
    { "id": "r0", "claude": { "model": "haiku",  "effort": "low" },
                  "codex":  { "model": "gpt-6-luna", "effort": "low" },
                  "agy":    { "model": "gemini-4-hydrogen-low" } },
    { "id": "r1", "claude": { "model": "haiku",  "effort": "medium" }, "codex": { "model": "gpt-6-luna", "effort": "medium" },
                  "agy": { "model": "gemini-4-hydrogen-low" } },
    { "id": "r3", "claude": { "model": "sonnet", "effort": "medium" }, "codex": { "model": "gpt-6.2-sol", "effort": "medium" },
                  "agy": { "model": "gemini-4-hydrogen-medium" } },
    { "id": "r5", "claude": { "model": "opus",   "effort": "medium" }, "codex": { "model": "gpt-6.2-astra", "effort": "medium" },
                  "agy": { "model": "gemini-4-neon-medium" } },
    { "id": "r6", "claude": { "model": "opus",   "effort": "high" },   "codex": { "model": "gpt-6.2-astra", "effort": "high" },
                  "agy": { "model": "gemini-4-neon-high" } }
  ],
  "start": { "light": "r0", "standard": "r3", "heavy": "r6" },   // cold start per tier; unset tier → "standard"
  "floors": {
    "roles": { "reviewer": "r5", "manager": "r5" },
    "tiers": { "standard": "r3", "heavy": "r5" },
    "domains": { "security": "r5", "data": "r5" }
  },
  "memory_days": 90
}
```

- A rung entry per backend is `{ model, effort? }` (agy puts the effort in the model name). A backend may be
  missing from a rung; rung ids are referenced by `start` and `floors`, and a reference to an unknown id fails
  config validation.
- `docs/config.md` documents the block and gives the managed CLAUDE.md role table as the worked example.

### Pure routing functions (new `src/routing.ts`)

No I/O; unit-tested on their own.

- `rungOf(ladder, backend, model, effort)`: the **highest** rung index whose pair for that backend equals the
  run's pair, or `undefined` when the pair is off the ladder.
- `floorOf(routing, { role, kind, tier, domain })`: the highest of the role floor, a reviewer floor for
  `kind: "review"` whatever the role says, the tier floor and the domain floor; each reason is kept.
- `pick(routing, entries, { backend, work_class, domain, tier })`, bossy's `choose` per backend:
  - Look back `memory_days`. Try `work_class + domain`, then `work_class` alone; a domain with a floor uses only
    the first level.
  - Per rung: passes, and model failures. Brief and environment failures don't count.
  - Good: at least 2 passes and more passes than model failures. Too weak: at least 2 model failures and at
    least as many as passes.
  - The lowest good rung wins; if the next lower rung with a different pair is untested (under 2 passes, not too
    weak), probe it instead. With no good rung, one above the highest too-weak rung. With no history,
    `start[tier]`.
  - Raise to the floor, skip rungs with no pair for the backend, and return
    `{ rung, model, effort, floor, reasons[] }`.
- `next(routing, chain, backend)`: stop with `routing_blocked` after 3 labelled failures or 2 model failures in
  the chain. A model failure goes to the next higher rung with a **different** pair for the backend. A brief or
  environment failure stays on the same rung. Past the top rung it is `routing_blocked`, and an unlabelled last
  attempt is `label_missing`.

### Run fields (`src/run-schemas.ts`, `src/server.ts`)

New optional request fields, plain in JSON Schema (length limits and a refine, no `pattern`; agy drops a
tool whose schema it can't parse, #17, #112):

- `routing: "auto"`: a single-value enum.
- `work_class`: a label such as `implement-step`, `bugfix` or `docs`.
- `domain`: a label such as `security`, `data`, `backend` or `docs`.

Both labels use the existing `validTier` rule. `routing: "auto"` with an explicit `model` or `effort` is
`invalid_request`. `Meta` gains `work_class`, `domain`, `rung` and `picked` (the rung the pick returned) at the
top level, beside `tier`. It also gains `label: { outcome, cause?, at }`. The strict output schemas for
`run_result` and `runs_list` gain the same optional fields. Old records simply lack them.

### Admission (`src/runs.ts` `prepareRun`, after `resolveModel` at line 560)

Every start path (`start`, `run_batch` members and chained `review_by` reviews) goes through `prepareRun`, so
the floor is checked once there.

1. With `routing: "auto"`, resolve the rung before `resolveModel`:
   - With `escalated_from`, use `next()` over the chain. The chain is the root run plus every retained run whose
     `escalated_from` is the root.
   - Otherwise use `pick()` over the memory log.
   - Then pass the rung's model and effort to `resolveModel` as the request's, so `allowed_models` still applies.
2. With routing configured, compute `floorOf` and `rungOf` for the effective pair. Refuse with
   `below_floor` when the pair is under the floor. Refuse with `off_ladder` when a floor applies and the pair is
   not on the ladder. The refusal record keeps the resolved model, so `runs report` reads it.
3. A dry run returns `rung`, `floor` and the pick's `reasons` with the resolved model and effort.

### Labels and the memory log

- `agent-mcp runs label <run-id> --outcome pass|model-fail|brief-fail|env-fail [--cause <text>]` writes
  `label` into the run's meta with `atomicMeta`.
- It also appends one line to `<state>/route-memory.ndjson` (mode 0600): `{ date, run_id, root, backend,
  rung, work_class, domain, outcome, tokens? }`. There is no prompt, path or cause text in the log, so it is
  safe to keep beyond `retain_days`.
- Labelling a run twice replaces the first label; the log takes the last line per `run_id`.
- Only a terminal run that is not refused can be labelled. `runs prune` trims the log to `memory_days`.
- Only labelled lines feed `pick`, so an unlabelled run, an old run or a run that merely `succeeded` never
  teaches it. Tokens are stored for the report only: no backend reports dollars, so the pick never orders by
  cost.
- The label is a CLI command, not an MCP tool. Labelling happens once per attempt, so an agy or Codex manager
  pays one shell call, where a new tool would cost every request of every client.

### CLI and report (`src/commands.ts`, `src/report.ts`)

- `runs pick --backend <b> --work-class <c> [--domain <d>] [--tier <t>]` prints the pick and its reasons.
- `runs next <run-id>` prints the next rung or the stop reason.
- `runs report --since … --by route`: one row per backend, work class, start rung and pass rung, built from the
  memory log. The columns are tasks, passes, model failures, escalations and tokens where they were observed.
- The default report also skips refused records whose model is empty, which fixes the
  `invalid terminal run metadata` throw at `src/report.ts:53`.

## Alternatives rejected

- **`tier: "auto"`**: it overwrites the planned tier, which the floors and the cold start need.
- **New MCP tools `run_pick` and `run_label`**: every one of the eleven tools costs tokens on every request in
  three clients, while labelling is rare and `dry_run` already explains a pick.
- **Raising `retain_days` to 90**: that keeps prompts, diffs and logs three times as long to learn from four
  labels per run.
- **A pick ordered by cost**: no backend reports dollars (`src/backends/types.ts:115`), and agy's usage is
  unreliable until #120.
- **A Claude Code hook, as bossy does**: it covers one client. agent-mcp is the one place all three managers
  pass through.
- **A classifier run on every failure**: the manager already holds the diff and the check output. A classifier
  stays an option for unclear cases.

## Risks

- **No savings without labels.** Until the `handoff` skill calls `runs label` (the NixOS-config follow-up),
  memory fills only from manual labels. The report shows this as tasks with no label.
- **Floors can refuse today's plans** if the owner's ladder leaves out a model a plan names. That is
  `off_ladder`, so the docs' example ladder includes every model in the managed role table.
- **Codex native review** runs at Codex's default effort whatever the floor check saw, until #119.
- **Small samples:** two passes promote a rung. A wrong promotion costs one failed attempt, which is then
  recorded.
- **Concurrent appends** to the log from two servers: one `appendFile` per line under 4 KiB is atomic on local
  filesystems; the reader skips a malformed line.

All of this is local to the host running agent-mcp; nothing deploys.

## Verification

- O1: `test/config.test.ts` accepts the example `routing` block and rejects an unknown rung id, duplicate ids
  and a rung with no backends. A config without `routing` parses as before, and the existing suite passes.
- O2: `test/server.test.ts` round-trips `work_class`, `domain`, `rung`, `picked` and `label` through
  `run_start` → `run_result` and `runs_list`. An old fixture record without them still lists and reports.
- O3: `test/routing.test.ts` covers cold start per tier, promotion after 2 passes, the probe one rung down,
  too-weak climbing, domain-level fallback, the floor clamp and a sparse or repeated agy pair. `runs pick`
  prints the same answer in `test/cli.test.ts`.
- O4: `test/routing.test.ts` covers the same rung after a brief failure, the next different pair after a model
  failure, the stop after 3 failures and after 2 model failures, `label_missing` and the top rung.
  `test/runs.test.ts` resolves `routing: "auto"` with `escalated_from` through the chain.
- O5: `test/runs.test.ts` refuses with `below_floor` and `off_ladder` on `run_start`, on a `run_batch` member and
  on a chained `review_by` review. `kind: "review"` with `role: "worker"` still gets the reviewer floor. A
  dry run shows the floor.
- O6: `test/runs.test.ts` shows a run that `succeeded` without a label, and an old record, leave the pick
  unchanged. A labelled pass changes it after the second one. Labelling a refused or running run is refused.
- O7: `test/cli.test.ts` checks `runs report --by route` over a fixture log with an escalated task: start rung,
  pass rung, counts and observed tokens. The default report no longer throws on a refused record with an
  empty model.
