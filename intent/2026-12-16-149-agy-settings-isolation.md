---
status: approved
issue: 149
author: olafkfreund
---

# Intent: agy runs share settings that an earlier run can change

## Problem

Every agy ACP run uses the same settings folder (`--cli_dir_name agent-mcp-child`,
`src/backends/agy-acp.ts:145`), and agy also reads `~/.gemini/config` (global MCP servers, rules, hooks). An
implement run can run commands, so it could write auto-allow rules or hooks there that weaken later review
runs; none of these paths is in the default credential or write protection. The #144 probe also showed plan
mode writing `implementation_plan.md` under `~/.gemini/antigravity-cli/brain/`, outside the workspace.
Separately, modes, efforts and the agent name are hardcoded (`agy-acp.ts:17-21`), while agy reports its modes
and config options in `session/new` (seen in the probe: modes default, accept-edits, auto, plan; options
model, thought_level, mode).

## Proposed outcome

- **O1.** An implement run's shell commands that name agy's settings folders are denied, as credential paths
  are today.
- **O2.** A read-only run detects a change to `agent-mcp-child` settings since the last probe and refuses, or
  the folder is reset before each read-only run (decided in the spec).
- **O3.** Effort and mode are checked against what agy reports in `session/new`, falling back to today's lists.
- **O4.** `npm run check`; live review and implement on p620 still work.

## Affected users and systems

agy ACP adapter, credential defaults, docs. p620 and razer at the next bump.

## Constraints

Your own interactive agy settings (`~/.gemini/antigravity-cli`) are never changed by agent-mcp.

## Open questions

None for the intent; the reset-or-detect choice is a spec decision.
