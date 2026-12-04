---
description: Cancel an agent-mcp run this session started
argument-hint: <run id>
allowed-tools: mcp__plugin_agent-mcp_agent-mcp__run_cancel
---

Call the agent-mcp `run_cancel` tool with `run_id` set to `$ARGUMENTS`, then report the state it returns. If it answers `run_not_owned`, say that only the session that started the run can cancel it.
