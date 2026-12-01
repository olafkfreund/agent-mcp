---
status: approved
issue: 6
intent: intent/2026-12-01-6-tier-usage-report.md
---

# Spec: Report agent-mcp usage by model tier

## Design

- Accept optional `tier` and `escalated_from` on MCP `run_start` and the
  equivalent `--tier` and `--escalated-from` CLI options. `tier` is a label
  of up to 64 characters using letters, digits, dots, underscores or
  hyphens. `escalated_from` uses the existing run ID format. It identifies
  an earlier attempt even if that record is no longer in the local store.
  Persist both alongside the model and effort in the run metadata. Expose
  them through `runs_list`, `run_result`, `runs list` and `runs show`.
- Labels are for reporting. The role, model, permission checks and run
  verdict still follow the existing request and policy. Older clients and
  stored records can omit both fields. Keep `escalated_from` distinct from
  the existing `retried` flag for an internal backend retry.
- Add `agent-mcp runs report --since <UTC timestamp> [--until <UTC timestamp>]`.
  Require an ISO 8601 timestamp in UTC for the lower bound. Capture the
  current time once if the upper bound is omitted. Reject invalid dates
  and require the lower bound to precede the upper bound. Use `finished_at`
  with an inclusive lower bound and exclusive upper bound. Include all
  terminal runs in that interval, including failures, cancellations and
  timeouts. The report covers the retained run store and is independent
  of the recent-run list limit.
- Emit JSON grouped by backend, model and tier, with `null` tier for old
  or unlabelled runs. Per group return run count, successful verdict count,
  escalation count, and their rates as fractions of that group's run count.
  Sum observed input, output and total token fields independently. Include
  their coverage counts and return `null` for a sum with zero observations.
  Keep grouping and output order stable. An empty window returns an empty
  group list and the requested bounds.
- Read the stored metadata and usage directly. Reporting does not open
  prompts, final answers or event logs. Output contains only the group
  labels, time window and aggregates. Use tier labels for routing names and
  keep account or task data out of them. A failed report or read deadline
  returns an error rather than a partial set of totals.

## Alternatives rejected

- Inferring tiers from model IDs loses cases where one model is used in
  multiple tiers or models change over time.
- A separate reporting index would duplicate the stored usage and verdicts
  and add a synchronization path.
- Adding provider-specific price estimates would conflate token use with
  subscription cost. Record observed tokens and their coverage.

## Risks

- Reading a long retained history takes time. Reuse the run store's metadata
  reader and make a failed scan visible.
- Missing usage data differs by provider. Per-field coverage makes it clear
  when the totals include only some runs.
- The caller supplies escalation links. A retained parent record may be
  unavailable, so report the presence of the link independently of lookup.

## Verification

- Using fake backends, confirm that MCP and CLI metadata survive a process
  restart and appear in inspection. Runs created without labels, including
  a legacy record, remain readable. Invalid labels and IDs are rejected by
  the normal input validation. Confirm labels do not affect model selection
  or the verdict.
- Fixture runs on both time boundaries, in several groups, and across
  terminal states. Verify stable grouping, exact counts and rates, an
  escalation linked to an absent record, backend retries without escalation,
  omitted and partially populated token fields, an empty interval, and
  validation errors. Include a run beyond the recent-run list limit.
- Assert the report excludes prompt and result text and returns an error for
  a failed scan. Run `npm run check` and `npm run build` with isolated client
  configuration. Verify the compiled CLI with the same fake run store.
