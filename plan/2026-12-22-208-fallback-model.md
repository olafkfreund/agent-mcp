---
status: approved
issue: 208
coders:
  1: claude  # the owner named Claude (model fable) for Claude work; independent of the other issues' branches
tiers:
  1: "standard — one role setting and one result field, with regression tests"
reviewers:
  - codex-plan  # plan review (team policy)
  - codex-diff  # diff review by a provider other than the implementer
files:
  - plan/2026-12-22-208-fallback-model.md
  - src/**
  - test/**
  - schema/**
  - docs/**
  - examples/**
  - CHANGELOG.md
dependencies: []
---

# Plan: a fallback model for Claude runs

Approval: the owner approved this batch's plans in advance on 2026-12-22 ("I preapprove all intent/specs and plans").

## Why

A Claude run fails when its model is overloaded. Claude Code's `--fallback-model` tries other models in order.
agent-mcp also never records which model really answered.

## Proposed outcome

- **O1.** A role can list fallback models for Claude, and unrouted runs of that role pass them.
- **O2.** A routed run (one with a `route`, a `tier`, inherited labels or any routing floor) never gets a fallback, so floors and labelled history stay true.
- **O3.** A Claude run's result says which model answered.

## Design

- `roles.<role>.claude.fallback_models`: 1 to 3 names, each matching a plain model-name pattern with no comma (the CLI
  splits on commas). Config only: a caller cannot ask for one. If the role has `allowed_models`, each name must be in it,
  checked when the config is parsed. Changing the list needs confirmation; add its row to `test/configure.test.ts`.
- `RunSpec.fallback_models` is set in `src/runs.ts` only for backend `claude` and only when the request has no `route`,
  no `tier`, no chained-review labels, and `floorOf` gave no floor (a role or a review can have one by itself). The adapter adds `--fallback-model a,b`.
- `BackendOutcome.model_used`: the `message.model` of the last main-thread `assistant` event (no
  `parent_tool_use_id`) of the current turn that passes the safe-name check. It is cleared with `result` before each send,
  so a follow-up never inherits the last turn's model. Synthetic models such as `<synthetic>` are ignored. It is stored in
  the run's meta and returned as `model_used` by every reply that carries a result: extend the strict shared result
  shape in `src/server.ts`. The requested `model` is unchanged.

Rejected: a `run_start` option (a caller could step around `allowed_models` cost choices); fallback on routed runs with
the label moved to the model used (the routing history would need a new rule for one rare case).
Risk: a fallback answers with a weaker model; `model_used` makes that visible.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Unrouted Claude runs pass the role's list | claude test on argv; config tests on limits and `allowed_models` | pre-merge |
| O2 Routed runs pass none | runs tests with `route`, with `tier`, a chained review, and a plain review under a floor | pre-merge |
| O3 The result names the model that answered | claude, runs and server tests: a switch mid-run, a subagent event, a synthetic one, a follow-up without a model, and a finished run read from disk | pre-merge |

## Steps

1. Implement the design with tests, `npm run schema`, and docs (`docs/config.md`, `docs/tools.md`, `CHANGELOG.md`)
   → verify by the new tests and `npm run check`.
   Deps: none.
   Traps: `src/runs.ts` import lines are touched by a downstream patch, so do not add or reorder imports at the top of it.
   Skills: none.

## Tests

- `node --test test/claude.test.ts`, the config and runs tests, `npm run check` → exit 0.

## Rollback

Revert the commit.

## Deviations

None yet.

## Evidence

## Review triage

- codex-plan r1: 5 findings
- codex-plan r1 F1 [blocker] an unlabelled run can still have a floor => fixed (plan/2026-12-22-208-fallback-model.md)
- codex-plan r1 F2 the model can leak across turns => fixed (plan/2026-12-22-208-fallback-model.md)
- codex-plan r1 F3 the server's strict result shape rejects model_used => fixed (plan/2026-12-22-208-fallback-model.md)
- codex-plan r1 F4 the new config key needs a row in test/configure.test.ts => fixed (plan/2026-12-22-208-fallback-model.md)
- codex-plan r1 F5 CHANGELOG.md is not in files => fixed (plan/2026-12-22-208-fallback-model.md)
