---
status: approved
issue: 118
intent: intent/2026-12-13-118-cheapest-first-routing.md
---

# Spec: Cheapest-first routing for delegated runs

## Decisions on the intent's open questions

Taken as recommended when the intent was approved (2026-12-13):

1. Both routes, one resolver: a `route` label on `run_start` without a `model` or `effort` resolves the rung
   inside agent-mcp; `runs pick` and `dry_run` explain it. A separate field, not `tier: "auto"`, so the planned
   tier stays for floors.
2. The manager labels each attempt with `agent-mcp runs label`. The `handoff` classifier stays for unclear cases
   (NixOS-config follow-up); its answer becomes a label like any other.
3. A floor refusal is a hard refusal with no per-run override. Exceptions are the owner's config.
4. Rungs may map sparsely or repeat a pair for a backend; climbing skips a repeated pair.
5. A separate route-memory log that run pruning does not touch; it keeps no prompts or diffs.
6. Codex native review effort (#119) and agy-acp zero usage (#120) are their own issues.

## Design

### Config: a `routing` block (`src/config.ts`)

A new optional top-level `routing` object. Absent means routing is off: no floors, no memory writes, and
a `route` asking for the automatic pick is refused with `routing_unconfigured`; a `route` beside an explicit model is only a label. Existing configs behave exactly as today.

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

- `rungOf(ladder, backend, model, effort)`: the **highest** rung index whose pair for that backend matches the
  run's pair, or `undefined` when the pair is off the ladder. A rung pair without an effort matches its model at
  any effort (agy puts the effort in the model name).
- `floorOf(routing, { role, kind, tier, domain })`: the highest of the role floor, a reviewer floor for
  `kind: "review"` whatever the role says, the tier floor and the domain floor; each reason is kept.
- `pick(routing, entries, { backend, work_class, domain, tier, floor })`, bossy's `choose` per backend; `floor`
  is the rung `floorOf` gave for the run's role, kind, tier and domain:
  - Look back `memory_days`. Try `work_class + domain`, then `work_class` alone; a domain with a floor uses only
    the first level.
  - Per rung: passes, and model failures. Brief and environment failures don't count.
  - Good: at least 2 passes and more passes than model failures. Too weak: at least 2 model failures and at
    least as many as passes.
  - The lowest good rung wins; if the next lower rung with a different pair is untested (under 2 passes, not too
    weak), probe it instead. With no good rung, one above the highest too-weak rung.
  - A level with neither a good nor a too-weak rung (no lines, or only one pass or one failure per rung) gives
    no answer, and the next level is tried. When no level answers, the cold start is `start[tier]`, else
    `start.standard`, else the floor rung, else the lowest rung.
  - Raise to the floor, then skip upward past rungs with no pair for the backend. If no rung at or above the
    floor has a pair, refuse with `no_rung`. Return `{ rung, model, effort?, floor, reasons[] }`.
- `next(routing, chain, backend, floor)`: the chain is every attempt with the same `root`, oldest first. Stop
  with `routing_blocked` after 3 labelled failures or 2 model failures in the chain. A model failure goes to the
  next higher rung with a **different** pair for the backend. A brief or environment failure stays on the same
  rung. Either way the result is then raised to `floor` and skips rungs with no pair, as in `pick`. Past the
  top rung it is `routing_blocked`, and an unlabelled newest attempt is `label_missing`.

### Run fields (`src/run-schemas.ts`, `src/server.ts`)

`run_start` is at 995 of the 1,000 bytes agy accepts for a tool's description plus input schema
(`test/server.test.ts:214`, #17), so the request gains **one** field:

- `route`: `"<work_class>"` or `"<work_class>/<domain>"`, for example `"implement-step"` or
  `"bugfix/security"`. Each part follows the existing `validTier` rule, checked by a refine, so JSON Schema
  shows only `{"type":"string"}`.
- Without a `model` and an `effort`, a `route` asks for the automatic pick. With either one, the run keeps its
  explicit pair, and the route still labels it and feeds its floors. This replaces the earlier
  `routing: "auto"` field, so no cross-field refinement is needed (`batchRequestSchema` calls `.pick()` on the
  request schema, and Zod refuses `.pick()` on a refined object).
- The server stops advertising the `$schema` key in tool input schemas (57 bytes of `run_start`; clients don't
  read it). With `route` added, `run_start` drops to about 964 bytes. The fixture
  `test/fixtures/tool-input-schemas.json` is regenerated.
- `run_batch` gains `route` and `tier` too (it is at 549 bytes): its members are reviews or asks, and domain and
  tier floors must reach them.

`Meta` gains `work_class`, `domain`, `root`, `rung`, `picked` (the rung the pick returned) and, on a refusal, `floor` at the top level,
beside `tier`. `root` is fixed at admission: the `root` of the `escalated_from` run from its meta when it is
retained, else from its last log line, else the `escalated_from` id itself, else the run's own id. So a chain
A ← B ← C, each linking to the one before, shares one root, and a pruned ancestor still groups its descendants
as long as it was labelled. It also gains
`label: { outcome, cause?, at }`. The projections in `src/states.ts` (`summary`) and the result builder in
`src/runs.ts`, and the strict output schemas for `run_result` and `runs_list`, gain the same optional fields.
Old records simply lack them; the old reader ignores these top-level keys (`src/states.ts:78`), so a rollback
still lists them.

### Admission (`src/runs.ts` `prepareRun`, after `resolveModel` at line 560)

Every start path (`start`, `run_batch` members and chained `review_by` reviews) goes through `prepareRun`, so
the floor is checked once there.

1. For an automatic pick, resolve the rung before `resolveModel`:
   - With `escalated_from`, use `next()` over the chain with the floor from `floorOf`. The chain is every
     attempt with the same `root`: its log lines (whatever their date, so pruning never resets the count) plus
     its retained routed runs, deduplicated by `run_id` and ordered by `attempt_at` (`created_at` for a run with
     no line), then `run_id`. Labels come from the log; a retained run with no line is unlabelled.
   - Otherwise use `pick()` over the memory log, with the floor from `floorOf` for this run's effective role,
     kind, tier and domain, so the pick starts at or above it.
   - Pass the rung's model to `resolveModel` as the request's, and use the rung's effort exactly. When the rung
     has no effort, the run gets none: the role's effort is not filled in, so `runs pick`, the dry run and the
     admitted run all agree on the pair. `allowed_models` still applies.
2. With routing configured, compute `floorOf` and `rungOf` for every run's effective pair, picked or explicit.
   Refuse with `below_floor` when the pair is under the floor. Refuse with `off_ladder` when a floor applies and
   the pair is not on the ladder. The refusal record keeps the resolved model. A picked pair already sits at or
   above the floor, so for it the check is a guard.
3. Inherited context is a label, never a pick. A chained `review_by` review inherits the parent's `tier` and
   `domain` and takes `work_class` `review`, keeps its reviewer role pair, and is checked: the reviewer floor and
   the parent's tier and domain floors apply. A `run_batch` member with a `route` and no pair is an automatic
   pick like `run_start`; one with only a `tier` keeps its role default pair and is checked. A `resume_session`
   run is admitted the same way.
4. The reply: a refusal for `below_floor`, `off_ladder`, `no_rung`, `routing_blocked`, `label_missing` or
   `routing_unconfigured` carries `floor: { rung, reasons[] }` where it applies. `PolicyError` gains an
   optional `detail`, and the catch at `src/runs.ts:632` keeps it. `floor` lives only at the top level of the
   refused run's record (beside `rung`, ignored by the old reader) and in replies built from it: the
   `run_start` reply, `run_result`, and a batch member's `result` (built by `toResult`, `src/runs.ts:337`). The
   batch record and the parent's `review` object keep only the fields they have today (`reason`, `run_id`), so
   no nested `floor` is persisted and a rolled-back server still reads them; the caller reads a chained
   review's floor with `run_result` on its `run_id`. A dry run returns `rung`, `floor` and the pick's `reasons`
   with the resolved model and effort. `DryReply`, the server's strict output schemas and its property
   allowlists (`src/server.ts:105`, `:132`) gain these fields, checked through the MCP server, not only through
   `RunManager`.
5. Floors guard against mistakes, not against a hostile caller: `role`, `tier` and `route` are caller labels.
   `kind: "review"` always takes the reviewer floor.

### Labels and the memory log

- `agent-mcp runs label <run-id> --outcome pass|model-fail|brief-fail|env-fail [--cause <text>]` first appends
  one line to `<state>/route-memory.ndjson` (mode 0600): `{ date, run_id, root, attempt_at, backend, rung,
  work_class, domain, outcome, tokens? }`, where `attempt_at` is the run's `created_at`. Then it writes a copy of
  the label into the run's meta with `atomicMeta`.
- **The log is the single source of truth** for `pick`, `next` and the route report; the meta label is a
  display copy. If the meta write fails after the append, the command reports the error, and running it again
  is harmless.
- The log is append-only. Each record is written as `"\n" + json + "\n"` in one `write` on a file descriptor
  opened with `O_APPEND`, so the CLI and the server need no lock. A short write is reported as an error, never
  retried in a loop, and the leading newline keeps a torn record from swallowing the next one. Nothing rewrites
  the file: `runs prune` leaves it alone (also when `retain_days` is 0), and readers skip blank lines, malformed
  lines and lines older than `memory_days`.
- There is no prompt, path or cause text in the log, so it is safe to keep beyond `retain_days`.
- Labelling a run twice replaces the first label; readers take the last line per `run_id`.
- Only a terminal, non-refused run with a `rung` and a `work_class` can be labelled; otherwise `runs label`
  refuses with `not_routed`. A refused retry has no rung, so it never enters a chain.
- Only labelled lines feed `pick`, so an unlabelled run, an old run or a run that merely `succeeded` never
  teaches it. Tokens are stored for the report only: no backend reports dollars, so the pick never orders by
  cost.
- The label is a CLI command, not an MCP tool. Labelling happens once per attempt, so an agy or Codex manager
  pays one shell call, where a new tool would cost every request of every client.

### CLI and report (`src/commands.ts`, `src/report.ts`)

- `runs pick --backend <b> --work-class <c> [--domain <d>] [--tier <t>] [--role <r>] [--kind <k>]` prints
  the pick and its reasons for that floor context; role and kind default as `run_start` defaults them.
- `runs next <run-id>` reads the run's `root` and prints the next rung or the stop reason.
- `agent-mcp run` gains `--route`, so CLI starts and dry runs reach the same admission.
- `runs report --since … --by route`: one row per backend, work class, start rung and pass rung. A task is a
  `root`. Its attempts are the union of its log lines (whatever their date) and its retained routed runs,
  deduplicated by `run_id` and ordered by `attempt_at` (`created_at` for a run with no line), then `run_id`. It
  is in the window when its newest attempt is. Its start rung is the `rung` of the root attempt itself (the
  attempt whose `run_id` is the `root`), from its retained record or its log line; when the root attempt is in
  neither, the start rung is `unknown`. The columns are tasks, passes, model failures, escalations, tokens where they were observed,
  and `unlabelled`: retained routed runs in the window with no log line. The default report is unchanged; it
  already skips refused records (`src/runs.ts:1369`).

## Alternatives rejected

- **`tier: "auto"`**: it overwrites the planned tier, which the floors and the cold start need.
- **Three new `run_start` fields** (`routing`, `work_class`, `domain`): 1,097 bytes, over agy's budget.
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
- **The log grows without bound** (about 200 bytes per label, so roughly 2 MB per 10,000 labels). Readers
  filter by date. Rotation is left for later, if it ever matters.
- **Concurrent relabels of one run** can leave the meta copy showing the other outcome. The log decides; running
  `runs label` again resyncs the copy. Labelling the same run twice at once is a manager mistake, not a flow.
- **Floors depend on honest labels:** a caller that omits `route` or `tier` gets only the role and review
  floors.

All of this is local to the host running agent-mcp; nothing deploys.

## Verification

- O1: `test/config.test.ts` accepts the example `routing` block and rejects an unknown rung id, duplicate ids
  and a rung with no backends. A config without `routing` parses as before, and the existing suite passes.
- O2: `test/server.test.ts` round-trips `route` → `work_class`, `domain`, `root`, `rung` and `picked` through
  `run_start` → `run_result` and `runs_list`, and `label` after `runs label`. An old fixture record without them
  still lists and reports. Every tool stays within the 1,000-byte budget, `run_batch` accepts `route` and `tier`,
  and an MCP client lists and calls `run_start` and `run_batch` without `$schema` (the repo's SDK client in
  `test/server.test.ts`; agy and Codex by hand, recorded as post-merge evidence).
- O3: `test/routing.test.ts` covers cold start per tier and with no tier, a single pass (no answer, next
  level), promotion after 2 passes, the probe one rung down, too-weak climbing, domain-level fallback, the floor
  clamp, `no_rung`, a sparse or repeated agy pair, and a rung without effort that stays without one.
  `test/runs.test.ts` admits an automatic `kind: "review"` at the reviewer floor on cold history, while an
  explicit pair below it is refused. `runs pick` prints the same answer in `test/cli.test.ts`.
- O4: `test/routing.test.ts` covers the same rung after a brief failure, the next different pair after a model
  failure, the stop after 3 failures and after 2 model failures, `label_missing`, the top rung, and a raised
  floor. `test/runs.test.ts` resolves an automatic pick through a chain A ← B ← C where each attempt links to the
  one before, with run directories listed in a different order from the attempts; with an unlabelled newest
  attempt; and with A and then B pruned while their labels remain, where a retry linking to B still gets root A
  and two logged model failures still stop it with `routing_blocked`.
- O5: `test/runs.test.ts` and `test/server.test.ts` (through the MCP wire) refuse with `below_floor` and
  `off_ladder` on `run_start` with an explicit pair; on a `run_batch` member with `tier: "heavy"` and no `route`,
  whose role default pair is below the heavy floor (read through the member's `result`); on a chained
  `review_by` review whose reviewer pair is below the parent's tier floor and, separately, its domain floor
  (read through the refused review's `run_id` with `run_result`); and on a `resume_session` run. A `run_batch`
  member with a floored `route` is clamped up by the automatic pick, never refused. `kind: "review"` with
  `role: "worker"` still gets the reviewer floor. An automatic retry whose tier was raised moves up to the new
  floor. Every refusal and the dry run show the floor and its reasons, and a refused run never starts its
  adapter.
- O6: `test/runs.test.ts` shows a run that `succeeded` without a label, and an old record, leave the pick
  unchanged. Two labelled passes without usage data change it. Labelling a refused, running or unrouted run is
  refused. A meta write failing after the append leaves the log line, and a relabel is harmless.
  `test/route-memory.test.ts` appends from two processes at once and reads whole lines only; a torn final line
  is skipped without swallowing the next record.
- O7: `test/cli.test.ts` checks `runs report --since … --by route` over a fixture log with an escalated task:
  start rung, pass rung, counts and observed tokens; a task whose first attempt falls before `--since` and whose
  pass falls inside still shows its start rung; a late relabel does not change attempt order; a routed run with
  no label counts as `unlabelled`; a retained unlabelled first attempt at r0 followed by a labelled pass at r3
  shows start r0; a task whose newest attempt is an unlabelled run inside the window is in the window; a task
  whose unlabelled first attempt A was pruned, while its labelled pass B carries `root` A, shows start `unknown`.
