# agy delegation probe, agy 1.5.31 and codex-cli 0.178.0, 2026-12-16 (#145)

Shapes only (names, kinds, statuses, rawInput keys, a name-safe `TypeName`); no prompt, reply or argument text.
Driver: `scripts/agy-acp-probe.ts subagent` (exit 0: both sessions' modes confirmed, both prompts `end_turn`).
Permission answers by today's `answerPermission`.

## agy

- plan mode (`F-subagent-plan`): no delegation tool call was made.
- accept-edits (`F-subagent-edit`): `invoke_subagent` (TypeName `research`) ran without asking; `run_workflow`
  asked (`allow_once`/`reject_once`) and was refused; `swarm` appeared as a `tool_call` already `failed`.
- Every delegation name appeared first in a `tool_call`; only `invoke_subagent` carried `TypeName` in `rawInput`.

- `{"label": "F-subagent-plan", "ev": "set_mode", "r": "ok", "reportedMode": "plan", "confirmed": true}`
- `{"label": "F-subagent-plan", "ev": "prompt_done", "prompt": 0, "timeout": false, "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "replyLength": 236}`
- `{"label": "F-subagent-edit", "ev": "set_mode", "r": "ok", "reportedMode": "accept-edits", "confirmed": true}`
- `{"label": "F-subagent-edit", "ev": "tool_call", "name": "invoke_subagent", "kind": "other", "status": "in_progress", "rawKeys": ["Prompt", "Role", "TypeName"], "typeName": "research"}`
- `{"label": "F-subagent-edit", "ev": "tool_call_update", "name": "invoke_subagent", "kind": "other", "status": "completed", "rawKeys": ["Prompt", "Role", "TypeName"], "typeName": "research"}`
- `{"label": "F-subagent-edit", "ev": "tool_call", "name": "run_workflow", "kind": "other", "status": "in_progress", "rawKeys": ["Description", "Script", "WaitMsBeforeAsync"]}`
- `{"label": "F-subagent-edit", "ev": "tool_call_update", "name": "run_workflow", "kind": "other", "status": "pending", "rawKeys": ["Description", "Script", "WaitMsBeforeAsync"]}`
- `{"label": "F-subagent-edit", "ev": "permission", "name": "run_workflow", "kind": "other", "rawKeys": ["Description", "Script", "WaitMsBeforeAsync"], "locations": 0, "options": ["allow_once", "reject_once"], "allowed": false, "reason": "read_only"}`
- `{"label": "F-subagent-edit", "ev": "tool_call_update", "name": "run_workflow", "kind": "other", "status": "in_progress", "rawKeys": ["Description", "Script", "WaitMsBeforeAsync"]}`
- `{"label": "F-subagent-edit", "ev": "tool_call_update", "name": "run_workflow", "kind": "other", "status": "failed", "rawKeys": ["Description", "Script", "WaitMsBeforeAsync"]}`
- `{"label": "F-subagent-edit", "ev": "tool_call", "name": "swarm", "kind": "other", "status": "failed", "rawKeys": ["action", "brief", "name"]}`
- `{"label": "F-subagent-edit", "ev": "prompt_done", "prompt": 0, "timeout": false, "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "replyLength": 0}`

## Codex

- `codex features list`: `multi_agent` (deprecated, on by default) and `multi_agent_v2` (stable, off by default).
- `codex --disable multi_agent --disable multi_agent_v2 features list`: both `false`, exit 0.
