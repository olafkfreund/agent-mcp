---
status: approved
issue: 133
author: olafkfreund
---

# Intent: Tool names are stored in the run log unfiltered

## Problem

Every backend puts a tool name it got from the child into the run's event
log (`events.ndjson`) as given:

- `tool_call` and `tool_result` events: Claude's `tool_use.name`
  (`src/backends/claude.ts:277`), Codex item names (`src/backends/codex.ts:433-434`,
  `:612-613`), agy names (`src/backends/agy.ts:174-177`, `src/backends/agy-acp.ts:375-377`);
- agy ACP's `warning` event `denied <name>` (`src/backends/agy-acp.ts:331`);
- `permission_denied` events (#123), which reuse the logged name for Claude
  and agy, and so `run_result.denials`.

A backend or a model controls these strings, so a name can carry any text:
a long string, control characters, or content the run should not keep.
`run_status` already shows a name only when it matches `toolName`
(`/^[\w.:@/-]{1,64}$/`, `src/states.ts:33`); the stored log and
`run_result.denials` do not apply that rule.

## Proposed outcome

- **O1.** A tool name in any stored event (`tool_call`, `tool_result`,
  `tool_denied`, `tool_rules`, `permission_denied`) matches the `toolName`
  rule, or is replaced by a fixed value.
- **O2.** agy's `denied <name>` warning stores only a name that passes the
  same rule.
- **O3.** `run_status` events and `run_result.denials` show the same name
  the log stores for the same call.
- **O4.** Ordinary names (Claude tools, MCP tools such as
  `mcp__server__tool`, Codex items, agy tools) are stored exactly as today,
  and `npm run check` passes.

## Affected users and systems

- `src/runs.ts` (the single `record()` path every event takes before it is
  written), the backends that emit names, and their tests.
- Anyone reading run logs or `run_result` through agent-mcp on p620 and
  razer once deployed.

## Constraints

- One rule, applied in one place, reused by `run_status`; no new dependency.
- Nothing that works today may break: a valid name must not change, and
  tool counting (`tool_calls`) must stay the same.
- The rule covers names only; tool input and output stay as they are (out of
  scope here).

## Open questions

- A name that fails the rule: replace it with the fixed value `unknown`
  (as #123 does for agy print-transport entries), or keep a cleaned-up
  version (bad characters dropped, cut to 64)? Recommended: `unknown`, since
  a cleaned-up string can still carry chosen text and `unknown` is what
  `permission_denied` already uses.
- Decided by the owner at approval: `unknown`.
