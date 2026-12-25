---
description: Show one agent-mcp run's state and verdict
argument-hint: <run id>
allowed-tools: Bash(agent-mcp runs show:*)
---

!`agent-mcp runs show "$ARGUMENTS"`

Report this run's state, verdict and reason in two or three lines. If it isn't finished, say so. Answer from this output only; don't call any tools.
