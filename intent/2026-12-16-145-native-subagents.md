---
status: approved
issue: 145
author: olafkfreund
---

# Intent: native sub-agents bypass allow_delegate and max_depth

## Problem

`allow_delegate: false` only removes the agent-mcp MCP server from a run (`src/policy.ts:561-580`), and
`max_depth` counts only agent-mcp's own nesting. Both vendors ship their own sub-agents:

- Codex: the multi-agent feature (`features.multi_agent`), which the Codex research review says is on by
  default; agent-mcp never turns it off.
- agy: `invoke_subagent` (and `run_workflow`, `swarm`); our image fixture shows `invoke_subagent` running with
  no permission request. The #144 probe could not trigger it in plan mode, so whether review and ask runs can
  use it is still open.

A role that forbids delegation can still spawn native children that agent-mcp neither counts nor records.

## Proposed outcome

- **O1.** On Codex, a role with `allow_delegate: false` runs with Codex's multi-agent feature off, on both
  transports.
- **O2.** On agy, a live probe shows whether `invoke_subagent` can run in review, ask and implement, and with
  or without a permission request; where it asks, agent-mcp denies it for roles with `allow_delegate: false`;
  where it can't be stopped, the docs say so.
- **O3.** `docs/security.md` states what `allow_delegate` and `max_depth` cover per backend.
- **O4.** Roles with `allow_delegate: true` and runs that use no sub-agents are unchanged; `npm run check`.

## Affected users and systems

Codex and agy adapters, role policy, docs. p620 and razer at the next bump.

## Constraints

agy's image generation uses `invoke_subagent` (TypeName `image-generator`) on implement; it must keep working.

## Open questions

1. **Image generation on implement.** Decided (owner, 2026-12-16, as proposed): keep allowing the `image-generator` sub-agent on implement even
   with `allow_delegate: false`, since it is a tool, not delegation.
