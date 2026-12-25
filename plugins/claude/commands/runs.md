---
description: List recent agent-mcp runs
allowed-tools: Bash(agent-mcp runs list:*)
---

Recent agent-mcp runs, newest first, one JSON object per line:

!`agent-mcp runs list --limit 10`

Summarize them as a short table: run id, backend, kind, state, and how long ago each started. Mention any run that is still active. Answer from this output only; don't call any tools.
