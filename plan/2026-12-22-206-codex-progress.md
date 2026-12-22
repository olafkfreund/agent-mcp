---
status: approved
issue: 206
coders:
  1: codex  # the owner named Codex for Codex work; independent of the other issues' branches
tiers:
  1: "standard — two notifications mapped to one event and a status field, with regression tests"
reviewers:
  - codex-plan  # plan review (team policy)
  - claude-diff  # diff review by a provider other than the implementer
files:
  - plan/2026-12-22-206-codex-progress.md
  - src/**
  - test/**
  - schema/**
  - docs/**
  - CHANGELOG.md
dependencies: []
---

# Plan: live plan and changed files from Codex

Approval: the owner approved this batch's plans in advance on 2026-12-22 ("I preapprove all intent/specs and plans").

## Why

During a turn Codex sends its step list (`turn/plan/updated`) and the diff so far (`turn/diff/updated`). agent-mcp ignores
both, so a caller sees only a tool count and cannot tell early that a job goes the wrong way.

## Proposed outcome

- **O1.** `run_status` of a running Codex run shows its latest step list, each step with its state.
- **O2.** It also shows how many files the turn has changed so far.
- **O3.** A long or hostile plan cannot flood the event log, a status reply or a progress line.

## Design

- New run event `{ t, type: "plan", steps: { step: string; status: "pending" | "in_progress" | "completed" }[] }`, sent by
  the app-server path in `src/backends/codex.ts` for `turn/plan/updated` only when its thread id and turn id are both present and equal the
  active ones; anything else, a late one from an earlier turn included, is dropped. Codex's
  `inProgress` becomes `in_progress`; an entry with another status or a non-string step is dropped. At most 20 steps. Each step is masked with
  `maskSecrets` first and cut to 200 characters after, so a cut never hides a credential from the detector. An event equal to the last one is
  not sent again.
- Plan and diff events are each sent at most once per 5 s of a run: a newer value replaces the waiting one, which goes out when the 5 s are over or
  the turn ends. So alternating plans cannot flood the log.
- When a new turn starts after one that sent a plan or a diff, the adapter sends an empty plan and a zero count, so status never shows the last
  turn's values.
- New run event `{ t, type: "diff", files: number }` for `turn/diff/updated`: the number of `diff --git ` lines at line starts, sent
  only when it changes. The diff text itself is never stored: the verdict's own snapshot stays the only source of changed files.
- `progress()` in `src/report.ts` keeps the last of each; `Progress` and the strict status shape in `src/server.ts` get optional `plan`
  and `files_changed`. The one-line progress notification (`src/runs.ts`, "One line for a progress notification") gets at most fixed words and
  counts, such as `step 2 of 5`, never step text.
- Step text is model output: the event also goes through `maskEvent` in `src/secrets.ts` like every other event.
- The exec path sends neither. `docs/tools.md` says the fields are Codex app-server only.

Rejected: storing the diff text (large, repeated, and it can disagree with the verdict). Risk: more events per run; the equality checks keep
them few.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The step list is in run_status | codex test on the notification; server or runs test on the status; a live run | pre-merge |
| O2 The file count is in run_status | the same tests | pre-merge |
| O3 Limits, masking and duplicates hold | codex tests: an alternating burst, a credential across character 200, a second turn without updates, a late notification; `npm run check` | pre-merge |

## Steps

1. Implement the design with tests, docs and `CHANGELOG.md` → verify by the new tests and `npm run check`.
   Deps: none.
   Traps: do not touch lines 1-12 of `src/runs.ts` (a downstream patch changes them). Vendored protocol types go in
   `src/backends/codex-protocol/0.178/v2/`, only those needed.
   Skills: none.

## Tests

- The codex, report, secrets, runs and server tests, `npm run check` → exit 0.

## Rollback

Revert the commit.

## Deviations

- The plan half is dropped. In a live check on Codex 0.179.0, gpt-6-luna, gpt-6.2-sol, gpt-6.2-astra and
  gpt-6.1-sol offered no `update_plan` tool and sent no `turn/plan/updated`, so `progress.plan` would never be
  filled. Only the changed-file count ships. It covers Codex's edit tool, not files written by shell commands.

## Evidence

- 1: 3550f66
- O1: not applicable, dropped (see Deviations)
- O2: `agent-mcp run --backend codex --kind implement` with three `apply_patch` edits → count 1 at 3.3 s, 3 at 8.3 s
- O3: `node --test "test/**/*.test.ts"` in six shards → 1018 tests, 1017 pass, 0 fail, 1 skipped

## Review triage

- codex-plan r1: 3 findings
- codex-plan r1 F1 [blocker] alternating plans still flood the log => fixed (plan/2026-12-22-206-codex-progress.md)
- codex-plan r1 F2 [blocker] cutting before masking can keep part of a credential => fixed (plan/2026-12-22-206-codex-progress.md)
- codex-plan r1 F3 status can show the last turn's values => fixed (plan/2026-12-22-206-codex-progress.md)
- claude-diff r1: 4 findings, verdict READY
- claude-diff r1 F1 the text reply of run_status leaves the count out => fixed (src/server.ts)
- claude-diff r1 F2 no test puts the count through the output schema => fixed (test/server.test.ts)
- claude-diff r1 F3 the count of a failed attempt stays until the retry's first diff => rejected: rare, and those edits may still be on disk
- claude-diff r1 F4 "1 files changed" => fixed (src/runs.ts)
