---
status: approved
issue: 36
intent: intent/2026-12-04-36-council-review.md
---

# Spec: Council review across providers

Decisions from intent review (all suggestions accepted):

1. Each member is admitted on its own; refusals are listed, the rest run.
2. `join: all` only, waiting up to `wait_s`.
3. No grouping in the server; the skill matches findings.
4. `review_target` is refused in a batch.

## Design

### 1. Two tools

**`run_batch`**: input `backends` (2 to 5 distinct ids), `kind` (`review` or
`ask`), `prompt`, `cwd`, `role?`, `findings?` (boolean), `timeout_s?`,
`wait_s?`. Output: `batch_id`, `state` (`running` or `done`), and `members`,
one per backend in input order: `{ backend, run_id?, state, reason?,
result? }`.

**`batch_status`**: input `batch_id`, `wait_s?`. Same output. It waits up to
`wait_s` (at most 50) for all members to be final.

Refusals with fixed text: `batch_kind_unsupported` (`implement`),
`batch_backends_invalid` (fewer than 2, more than 5, or duplicates),
`review_target_unsupported`. `review_target` is not in the input schema at
all; the server's unknown-key handling (#32) flags it as ignored, and the
manager refuses it if present.

Both input schemas stay within agy's 1000-byte budget, checked by the
existing test over every tool.

### 2. Starting members

`RunManager.startBatch(request)`:

- builds one normal request per backend (same prompt, cwd, role, timeout,
  and `output_schema` when `findings` is set) and calls `prepare()` for each
  in order, like `followReview` (#35) does;
- records each outcome: an accepted run's id, or a refusal's reason (and
  its record's run id when one was written);
- writes `<stateDir>/batches/<batch_id>.json` (0600, directory 0700):
  `{ batch_id, created_at, kind, members: [{ backend, run_id?, reason? }] }`.
  Reads go through it, so `batch_status` works from another server process
  as long as the runs' records exist;
- waits for all accepted members up to `wait_s` (default from config, #38,
  else 20), then answers.

Each member is a full run: its own gate, guards, verdict, record, active
index entry (#37), notification (#40) and concurrency slot; with
`max_concurrent_runs` lower than the batch size, members queue.

### 3. The findings schema

With `findings: true`, each member gets this `output_schema`:

```json
{ "type": "object", "required": ["findings"], "properties": {
  "findings": { "type": "array", "items": { "type": "object",
    "required": ["severity", "summary"],
    "properties": {
      "file": { "type": "string" }, "line": { "type": "integer" },
      "severity": { "type": "string", "enum": ["important", "nit"] },
      "summary": { "type": "string" } } } },
  "not_checked": { "type": "string" } } }
```

Claude, Codex (app-server path) and agy all accept `output_schema` for
`review` and `ask` without `review_target` today. The member's
`structured_output` carries the findings; the server does not merge them.

### 4. Results

A final member carries `result`: the `run_result` shape (`resultWire`, #37),
with `final_text` capped at `policy.max_result_chars`. `state` is `done`
when every member is final. The text fallback lists one line per member
(`<backend> <state>`), then each member's answer under its backend name.

### 5. Skills

- `skills/agent-mcp-review/SKILL.md`: a "several providers" section using
  `run_batch` with `findings: true`, then matching findings by hand and
  reporting agreements, disagreements and each member's `not_checked`.
- The `second-opinion` skill in nixos_config (deploy PR): its consensus path
  calls `run_batch`.

### 6. Docs

`docs/tools.md` (both tools, refusals, the findings schema),
`docs/security.md` (members are ordinary read-only runs), `CHANGELOG.md`.

## Alternatives rejected

- **`run_status` over several run ids** (#31, deferred). The batch keeps the
  members together and survives a lost list of ids.
- **Server-side agree/disagree grouping.** Decision 3.
- **`join: first`.** Decision 2.
- **One tool that both starts and polls** (`run_batch` called again with a
  `batch_id`). Two small tools keep each schema simple.

## Risks

- **Quota:** a batch spends one turn per provider; documented in the skill.
- **Slow members:** the reply shows them as running; `batch_status`
  continues.
- **A member backend that is unverified** is refused alone and listed; the
  others run.
- **Hosts:** p620, razer and p510 after deploy.

## Verification

- `npm run check` with new tests (fake backends):
  - three members start, finish, and return results in input order;
  - one member refused (unknown backend, gate) and two run;
  - refusals: `implement`, one backend, six backends, duplicates,
    `review_target`;
  - `findings: true` passes the schema to each member and returns
    `structured_output`;
  - `batch_status` waits for a slow member, and works from a second manager;
  - members obey `max_concurrent_runs`;
  - the schema budget test covers both tools; the fixture is regenerated.
- `nix build`.
- Live after deploy: a `run_batch` review with Codex and Claude on a small
  diff, `findings: true`.
