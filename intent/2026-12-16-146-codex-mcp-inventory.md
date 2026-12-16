---
status: approved
issue: 146
author: olafkfreund
---

# Intent: Codex MCP allow-list ignores unlisted servers

## Problem

Before a restricted Codex run, agent-mcp disables the servers it finds with `codex mcp list`, and after start
it checks the thread's reported MCP inventory only for servers named in per-tool rules
(`src/backends/codex.ts:75`, `:502`). A server Codex connects to that is neither in the list output nor in the
tool rules (for example a project-defined one) is not refused. `docs/security.md:284` claims more.

## Proposed outcome

- **O1.** For every app-server run with a restricted `child_mcp`, the complete reported server inventory is
  compared with the allow-list before the prompt; any other server fails the run with a fixed reason.
- **O2.** The exec transport reports only the enforcement it can establish (docs and the capability flag).
- **O3.** Runs with `child_mcp: "inherit"` and runs whose servers are all allowed are unchanged;
  `npm run check`.

## Affected users and systems

Codex adapter, docs. p620 and razer at the next bump.

## Constraints

No extra model turn; the inventory call must not slow a run noticeably.

## Open questions

None.
