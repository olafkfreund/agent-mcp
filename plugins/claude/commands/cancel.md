---
description: Cancel an agent-mcp run this session started
argument-hint: <run id>
allowed-tools: mcp__plugin_agent-mcp_agent-mcp__run_cancel
---

Call the agent-mcp `run_cancel` tool with `run_id` set to `$ARGUMENTS`, then report the state it returns. If it answers `run_not_owned`, tell the user that another session started the run and that `agent-mcp runs cancel <id>`, with the run's id, in their own terminal stops it. Don't run that command yourself.
