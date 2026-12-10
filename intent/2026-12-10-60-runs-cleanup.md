---
status: draft
issue: 60
author: olafkfreund
---

# Intent: Cheaper polling and run-store reads, and a smaller `src/runs.ts`

## Problem

A review after the deep code review found waste in the run store. Rechecked on
main (6b622a3):

- **Polling.** `poll` in `src/runs.ts` wakes every 25 ms. In `event` mode it
  re-reads the whole `events.ndjson` each time. `agent-mcp run` polls this way
  for the length of a run, and a Codex run can log thousands of events.
- **Writes.** Each event is its own `appendFile` (`src/runs.ts:1073`). Codex
  emits one event per token delta.
- **Store scans.** Each `implement` start calls `reconcile()`
  (`src/runs.ts:800`), which reads every `meta.json` in the store (414 run
  directories on p620 at the last count). `runs list`, `report` and `news`
  also read every meta one at a time.
- **Duplication:**
  - the git environment, `within`, `validId` and `waitSeconds`;
  - the list of unfinished states, copied in `runs.ts`, `server.ts`,
    `commands.ts` and `active.ts`;
  - the id, backend and kind allowlists;
  - `summary()` in `src/active.ts`, a copy that has drifted from the
    original.
- **Size.** `src/runs.ts` is 1845 lines. Batch, report/prune and the
  process-group helpers live there, beside the run lifecycle. Every roadmap
  item next in line (#68, #69, #70) touches this file.
- **No lint step.** `npm run check` type-checks and tests, but does not lint.

## Proposed outcome

- **O1.** **Polling costs less.** Waiting on a run no longer re-reads the whole
  event log on every wake-up, and wakes less often while nothing changes.
  Measured before and after on the same recorded run: the bytes read and the
  CPU time of `agent-mcp run --wait-s`.
- **O2.** **Writes and scans cost less.** Event lines are written in batches,
  not one call per event. An `implement` start does not read every `meta.json`
  in the store. `runs list`, `report` and `news` read metas in parallel, with a
  bound.
- **O3.** **One copy of each shared helper and list.** The unfinished-state
  list, the allowlists, the git environment, `within`, `validId`,
  `waitSeconds` and `summary()` each exist once.
- **O4.** **`src/runs.ts` is split** into run lifecycle, batch, report/prune and
  process-group modules. Exported names and behaviour are unchanged.
- **O5.** **Nothing a caller sees changes.** Tool inputs and outputs, CLI
  output, the files in the run store and every existing test stay the same.
  `npm run check` and `nix build` pass.

## Affected users and systems

- agent-mcp: `src/runs.ts` (and new modules split from it), `src/server.ts`,
  `src/commands.ts`, `src/active.ts`, `src/cli.ts`, tests, `CHANGELOG.md`.
- Callers that wait on runs: the skills, `agent-mcp run`, and every MCP
  client. They should see only lower cost.
- The nixos_config patch `pkgs/agent-mcp/herdr-observation.patch` touches
  `src/runs.ts`. The split will probably break it, so the deploy bump needs the
  patch rebased.
- Deployed through nixos_config. p510 needs the owner's OK.

## Constraints

- Behaviour-preserving refactor: no change to the tool schemas, CLI flags,
  result shapes or the on-disk run store format.
- Event order and durability are unchanged. Batching must not lose the last
  events of a run that ends or crashes: everything is flushed before the
  terminal state is written.
- A crash mid-run still leaves a readable `events.ndjson` (whole lines only).
- No new runtime dependency.
- Owner request: Codex and agy implement the steps, and the manager reviews,
  commits and deploys.

## Open questions

1. **Lint.** Add a linter to `npm run check` (a new dev dependency such as
   ESLint, or Biome), or leave lint out of this issue? Recommendation: leave it
   out and open its own issue. Adding a linter means a config and a round of
   fixes across the whole repo, unrelated to the run store.
2. **One PR or two.** Efficiency fixes (O1, O2) and the split (O3, O4) both
   touch `src/runs.ts`. Recommendation: one branch, with the split as the first
   step and the efficiency fixes after it, so each lands in its new module.
