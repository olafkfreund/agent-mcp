---
status: approved
issue: 36
spec: spec/2026-12-04-36-council-review.md
coders:
  1: codex    # independent of the other roadmap items in flight: new tools and a batch method; runs in parallel on its own branch
  2: codex    # same worker, continues in its worktree
  3: codex    # same worker
tiers:
  1: heavy      # several runs admitted and awaited as one, across processes, with partial failure
  2: standard   # two MCP tools inside agy's schema budget
  3: light      # skill and docs
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - claude    # diff review: a provider other than the implementer (Codex)
files:
  - plan/2026-12-04-36-council-review.md
  - src/runs.ts                 # startBatch, batchStatus, the findings schema
  - src/server.ts               # run_batch and batch_status tools
  - test/runs.test.ts
  - test/server.test.ts
  - test/fixtures/tool-input-schemas.json   # regenerated with UPDATE_TOOL_SCHEMAS=1
  - skills/agent-mcp-review/SKILL.md
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Council review across providers

Approved decisions: each member admitted on its own; `join: all` only; no
grouping in the server; `review_target` refused in a batch. Spec: two tools,
`run_batch` and `batch_status`; members are normal runs through `prepare()`
(as `followReview` does for #35); a batch record
`<stateDir>/batches/<batch_id>.json`; `findings: true` gives each member a
fixed `output_schema` (findings with `file?`, `line?`, `severity`
`important|nit`, `summary`, plus `not_checked?`).

## Plan review

Codex (gpt-6.2-astra) reviewed this draft: NOT READY, 6 findings, all
confirmed against the code. The rules below are part of the plan and
override the steps where they differ.

1. **One deadline for the whole call.** `startBatch` takes the tool's
   absolute deadline and passes it to every `prepare()`, the record writes,
   the wait and the result reads. The batch record is written before the
   first admission (members `pending`) and rewritten atomically after each,
   so accepted run ids are discoverable even if the call ends early. Once the
   deadline passes, no further member is admitted: the rest are recorded as
   `{ state: "failed", reason: "deadline_exceeded" }` and never start. Test:
   one member accepted, a second whose admission hangs (a slow version
   lookup), a third pending: the call returns in time, the third never
   starts, and a second manager's `batchStatus` finds the first's run id.
2. **Refusals at the boundary.** `run_batch` checks the raw arguments before
   the unknown-key stripping: a `review_target` key returns
   `review_target_unsupported` with nothing admitted. `kind` is published as
   a plain string so that `implement` reaches the handler and returns
   `batch_kind_unsupported`. Both tested through the MCP client with zero
   runs started.
3. **Fresh config.** `run_batch` joins the tools that refresh the config
   before running (`src/server.ts:305`). Test: disable one backend after
   the server starts, then a batch refuses that member and runs the others.
4. **Output shapes.** A member's `result` uses the full `run_result` output
   shape (`outputSchemas.run_result` without `ignored_input`), so `refused`
   and `gate` survive. A call that fails as a whole (refused batch, unknown
   `batch_id`, deadline before admission) returns `{ state: "failed",
   reason }`, and the output schemas allow both envelopes. Test: each final
   member's `result` equals `run_result` for its id, including a gate
   refusal and `structured_output` findings.
5. **Unknown backends.** A backend that is not a configured adapter is not
   passed to `prepare()`: its member, at its input position, is
   `{ backend: "?", state: "failed", reason: "backend_unavailable" }` with
   no run record. Test with a sentinel name: it appears in no reply, text,
   batch record or second-manager status. A configured but unverified member
   keeps its refusal run id and `gate` while its peers finish.
6. **Carried-over details.** The record holds `batch_id`, `created_at`,
   `kind` and members. `wait_s` is capped at 50, default 20 (or the
   configured default once #38 is merged). The text fallback starts with the
   `batch_id`, for polling. The shared test helper accepts multiline replies
   for the new tools. Members get #40's notifications like any run. The
   review skill says results are advice from other agents. After merge, the
   nixos_config deploy PR updates the `second-opinion` consensus path.

## Steps

1. **Batches in the run manager** (`src/runs.ts`).
   - `FINDINGS_SCHEMA` constant as in spec §3.
   - `startBatch(input, deadline)`: validate with a strict zod schema
     (`backends` 2-5 distinct non-empty strings; `kind` `review|ask`;
     `prompt`; `cwd`; `role?`; `findings?`; `timeout_s?`; `wait_s?`);
     `implement` → `batch_kind_unsupported`, bad backends →
     `batch_backends_invalid`, any `review_target` key →
     `review_target_unsupported` (fixed text). Then for each backend in
     order: `runRequestSchema.parse({...})` and `this.prepare(request, at,
     expired)`; record `{ backend, run_id }` or `{ backend, run_id?, reason
     }`. Write the batch record (0600 in a 0700 directory, temp file and
     rename). Then wait like `start()` for all accepted runs' `done` up to
     `wait_s`, and return `batchView(batch_id)`.
   - `batchView(batch_id)`: read the record (validate the id pattern and
     that each member run id matches it), and for each member read
     `get()`/`result()` to fill `state`, `reason` and, when final,
     `result` via `resultWire`. `state: "done"` when all members are final.
   - `batchStatus(batch_id, wait_s, deadline)`: wait (polling the records
     every 250 ms, like `status()` does, so it works from another process)
     until done or the wait ends, then `batchView`.
   - Tests (`test/runs.test.ts`, fake backends named `codex`, `claude`,
     `agy`): three members finish, in input order, with results; one refused
     (unknown backend) and two run; each refusal; `findings: true` reaches
     each member's spec as `output_schema`; a slow member shows `running`
     then `batchStatus` returns it done; `batchStatus` from a second
     manager; `max_concurrent_runs: 1` queues members.
   - Check: `npm run check`.
   - Traps: never run `implement`; every member keeps its own record,
     index entry (#37) and slot; errors never echo backend names a caller
     typed unless they are configured ids.
2. **The tools** (`src/server.ts`).
   - `run_batch` and `batch_status` registered like `run_start`, with
     output schemas (`batch_id`, `state`, `members[]` with `backend`,
     `run_id?`, `state`, `reason?`, `result?` as `runResult`); short
     descriptions; inputs without property descriptions (agy budget).
   - Text fallback: `<backend> <state>[ (<reason>)]` per member, then each
     final member's answer under `## <backend>`.
   - Regenerate the fixture; the 1000-byte test covers both tools.
   - Tests (`test/server.test.ts`): the tools are listed with exact
     annotations (read-only hints false for `run_batch`, true for
     `batch_status`), a batch through the MCP client, the text fallback.
   - Check: `npm run check`.
3. **Skill and docs** (`skills/agent-mcp-review/SKILL.md`, `docs/tools.md`,
   `docs/security.md`, `CHANGELOG.md`): a "several providers" section using
   `run_batch` with `findings: true`, matching by hand, reporting
   agreements, disagreements and `not_checked`; quota note.
   - Check: `npm run check` (the skill tool-name test lists the new tools).

## Tests

`npm run check`, `nix build`; live after deploy: a Codex + Claude batch
review of a small diff with `findings: true`.

## Rollback

Revert the merge commit; batch records under `batches/` are inert.

## Deviations

Step 1 persists the admission deadline alongside the planned batch fields so another process can recognize expired pending members before the final rename or after an interrupted admission.

Step 3 also updates `test/package.test.ts`, which owns the skill tool-name check specified in that step.

Steps 1 to 3 were implemented by a Codex worker (agent-mcp run b9aaed22,
gpt-6.2-astra, heavy); the manager verified and committed them.

Diff review (Claude Opus through agent-mcp run dcb76368, READY, 4 minor
findings and a nit; the manager fixed three):

- A reader in another process treats a still-`pending` member as expired
  only 5 s after the admission deadline, so a member accepted just before
  the deadline, whose record write is still queued, isn't reported
  `deadline_exceeded` while it runs.
- A failed record write stops admission like a missed deadline instead of
  throwing: the reply, built from memory, still carries the `batch_id` and
  every admitted run id. The write after the deadline that marks the
  remaining members gets its own 500 ms budget so other readers see it.
- `batches/` is `chmod 0700` after creation, like `runs/`.
- Kept as approved: a batch whose members all failed to start before the
  deadline answers `deadline_exceeded` as a whole (rule 4), and a
  `batch_status` read that misses its deadline answers `deadline_exceeded`.

Rebase onto #28, #38, #39 and #40 (manager):

- `wait_s` is optional since #38: a batch waits `defaults.wait_s` when the
  request leaves it out (rule 6).
- A batch reply reports its members, so the server treats them like a run
  reply's own run for #40's notices: their notices are dropped from that
  reply and, when final with a result, marked as reported.
- The server test compares a member's `result` with `run_result` minus its
  `finished` notices.

