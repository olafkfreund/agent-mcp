---
status: approved
issue: 112
author: olafkfreund
---

# Intent: agy sessions can start agent-mcp runs again

## Problem

An agy session can't call `run_start`. agy 1.5.29 reports "tool run_start is not enabled for server agent-mcp"
and offers every other agent-mcp tool. This happens with every build tested: the current one, the one before #110,
and one with a smaller `run_start` (963 bytes). When `run_start` loads lazily, it works, and an agy-started run
followed its assigned skill (run 8688b29d, #110 O2).

The eager setting comes from agent-mcp itself. `agent-mcp install` writes `tools.run_start.eager: true` into
agy's MCP config (`src/install.ts:16`, `eagerTools`), `docs/install.md` shows it, and `test/cli.test.ts:936`
expects it. nixos_config writes the same entry for p620 and razer.

Install merges the `tools` entries it writes with the ones already there (`src/install.ts:214`), so a re-install
keeps an existing `run_start: { eager: true }`.

## Proposed outcome

- **O1.** `agent-mcp install` no longer marks `run_start` eager for agy. Running it again on a config that has
  `run_start: { eager: true }` removes that setting and leaves the other entries as they are.
- **O2.** The agy permission rule that lets agy call `run_start` without asking (`mcp(agent-mcp/run_start)`) stays.
- **O3.** `docs/install.md` shows the new agy entry, and says why `run_start` isn't eager.
- **O4.** After the release and nixos_config's matching change, an agy session on p620 starts a run with
  `run_start` and gets its result.

## Affected users and systems

- agent-mcp: `src/install.ts`, its test in `test/cli.test.ts`, `docs/install.md`, the changelog.
- agy users who ran `agent-mcp install`; nixos_config's agy MCP entry on p620 and razer (O4).

## Constraints

- No change to the `run_start` tool itself; Claude Code and Codex callers see the same tools.
- The other five agent-mcp tools stay eager: agy loads them.
- `install` keeps refusing to overwrite an agy entry it doesn't recognise, as today.

## Open questions

1. Should `install` remove `eager` for `run_start` from an existing entry (proposed, O1), or only stop adding it
   for new entries?
2. Is agy's eager size limit worth finding? Proposed: no; lazy loading works.
