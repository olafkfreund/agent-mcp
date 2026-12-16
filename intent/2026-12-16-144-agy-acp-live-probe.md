---
status: approved
issue: 144
author: olafkfreund
---

# Intent: verify which permission requests agy actually sends

## Problem

The agy research review claimed, from its own knowledge, four agy behaviours that agent-mcp's permission
handling (`answerPermission`, `src/backends/agy-acp.ts:67-102`) may not cover. None has been seen on the
installed agy (1.5.30):

1. "Eager" MCP tools named `mcp_<server>_<tool>`, and `list_resources` / `read_resource`, that don't arrive as
   `call_mcp_tool`. Our rules match only that form, so an allowed server's call could fail the run, or skip
   the allow-list if agy doesn't ask.
2. Built-in `invoke_subagent`, `search_web` and `run_workflow` running without a permission request (our image
   fixture shows `invoke_subagent` with none).
3. `mode: "default"` on implement asking before each edit, which agent-mcp denies.
4. Slash commands in follow-up prompts (we pass `--disable-slash-commands` on print only).

Fixing blind would risk breaking runs that work today.

## Proposed outcome

- **O1.** A repeatable live probe script drives `agy acp` on p620 through each of the four cases and records
  every permission request and tool-call shape agy sends (names and kinds only, no content).
- **O2.** The findings are written up in the spec of this task, each claim marked confirmed or refuted.
- **O3.** Each confirmed gap is fixed in agent-mcp in this task, with a fake-agy test reproducing the recorded
  shape; each refuted claim is recorded in `docs/security.md` only if it changes what the docs promise.
- **O4.** Nothing that works today breaks: the doctor probe, MCP allow-list tests and live reviews still pass.

## Affected users and systems

The agy ACP adapter and `docs/security.md`. p620 (the probe runs there, spending a few model turns on your agy
subscription). p620 and razer at the next bump.

## Constraints

- The probe uses scratch directories and an isolated `XDG_STATE_HOME`; it never changes the deployed probe
  record or your agy settings.
- No web search content is kept from the probe.

## Open questions

None open. Owner's decisions:

1. **Scope split.** If the probe confirms many gaps, proposed: fix the permission-handling ones here and move
   anything about sub-agents to #145 (native sub-agents and `allow_delegate`).
