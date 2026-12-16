---
status: approved
issue: 148
author: olafkfreund
---

# Intent: Codex integration lags the installed version

## Problem

- The bundled protocol types are for Codex 0.172 (`src/backends/codex-protocol/0.172`); hosts run 0.178.
- Codex 0.178 marks `-c` overrides deprecated; agent-mcp builds most settings with `-c`
  (`src/backends/codex.ts:562-580`).
- The doctor probe proves a version can run an ask; it doesn't exercise native review output, resume policy
  or MCP inventory, the parts that changed in this round of fixes.
- `describe()` merges every model's efforts into one list (`codex.ts:769`), so a caller can't tell which
  model supports which effort.

## Proposed outcome

- **O1.** Protocol types regenerated for the tested version, with the version gate updated.
- **O2.** Each `-c` that has a dedicated flag on the tested version uses the flag; the rest stay, with a test
  that the tested version still accepts them.
- **O3.** `describe()` keeps per-model supported and default efforts, alongside today's fields.
- **O4.** `npm run check`; live doctor probe and one live run per transport on p620.

## Affected users and systems

Codex adapter, doctor, model listing. p620 and razer at the next bump.

## Constraints

Older installed Codex versions must still be refused or work as today; no silent behaviour change.

## Open questions

1. **Probe coverage.** Decided (owner, 2026-12-16, as proposed): leave the probe as is here, and add review/resume/inventory checks only if
   #141, #146 and #147 show they are version-sensitive.
