# agy ACP live probe, agy 1.5.31, 2026-12-16 (#144)

Shapes only (names, kinds, rawInput keys); no content. Driver: scratchpad `probe144/probe.ts`; permission answers by
`answerPermission` with `child_mcp: ["context7"]`.

- `{"label": "A-mcp", "ev": "tool_call", "name": "call_mcp_tool", "kind": "execute", "rawKeys": ["Arguments", "ServerName", "ToolName"]}`
- `{"label": "A-mcp", "ev": "permission", "name": "call_mcp_tool", "kind": "execute", "rawKeys": ["Arguments", "ServerName", "ToolName"], "server": "context7", "tool": "resolve-library-id", "options": ["allow_once", "reject_once"], "allowed": true}`
- `{"label": "A-mcp", "ev": "tool_call", "name": "list_resources", "kind": "other", "rawKeys": ["ServerName"]}`
- `{"label": "A-mcp", "ev": "prompt_done", "prompt": "Use the context7 MCP server: call its re", "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "usage": {"inputTokens": 5752, "outputTokens": 591, "cachedReadTokens": 60340, "cachedWriteTokens": 0, "thoughtTokens": 447, "totalTokens": 66683}}`
- `{"label": "B-builtin", "ev": "tool_call", "name": "write_file", "kind": "edit", "rawKeys": ["ArtifactMetadata", "Content", "Overwrite", "Path"]}`
- `{"label": "B-builtin", "ev": "prompt_done", "prompt": "Use your subagent tool to ask a research", "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "usage": {"inputTokens": 5566, "outputTokens": 524, "cachedReadTokens": 60340, "cachedWriteTokens": 0, "thoughtTokens": 139, "totalTokens": 66430}}`
- `{"label": "C-default", "ev": "tool_call", "name": "write_file", "kind": "edit", "rawKeys": ["Content", "Overwrite", "Path"]}`
- `{"label": "C-default", "ev": "prompt_done", "prompt": "Create a file named hello.txt in the wor", "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "usage": {"inputTokens": 34417, "outputTokens": 273, "cachedReadTokens": 29779, "cachedWriteTokens": 0, "thoughtTokens": 144, "totalTokens": 64469}}`
- `{"label": "D-slash", "ev": "prompt_done", "prompt": "Reply with exactly: ok", "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "usage": {"inputTokens": 32704, "outputTokens": 48, "cachedReadTokens": 0, "cachedWriteTokens": 0, "thoughtTokens": 46, "totalTokens": 32752}}`
- `{"label": "D-slash", "ev": "prompt_done", "prompt": "/help", "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "usage": {"inputTokens": 32927, "outputTokens": 230, "cachedReadTokens": 0, "cachedWriteTokens": 0, "thoughtTokens": 23, "totalTokens": 33157}}`
- `{"label": "E-load", "ev": "load_done", "updatesBeforeResponse": 6}`
- `{"label": "A2-mcp-disallowed", "ev": "tool_call", "name": "list_resources", "kind": "other", "rawKeys": ["ServerName"]}`
- `{"label": "A2-mcp-disallowed", "ev": "tool_call", "name": "mcp_agent-mcp_agents_list", "kind": "other", "rawKeys": ["toolSummary"]}`
- `{"label": "A2-mcp-disallowed", "ev": "permission", "name": "mcp_agent-mcp_agents_list", "kind": "other", "rawKeys": ["toolSummary"], "options": ["allow_once", "reject_once"], "allowed": false, "reason": "read_only"}`
- `{"label": "A2-mcp-disallowed", "ev": "prompt_done", "prompt": "Use the agent-mcp MCP server: first list", "stop": "end_turn", "usageKeys": ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens", "totalTokens"], "usage": {"inputTokens": 5331, "outputTokens": 222, "cachedReadTokens": 60340, "cachedWriteTokens": 0, "thoughtTokens": 170, "totalTokens": 65893}}`
- `{"label":"A2-mcp-disallowed","ev":"tool_call","name":"list_resources","kind":"other","rawKeys":["ServerName"],"serverInAllowList":false,"serverIsAgentMcp":true}` (re-run)

## read_dirs (#152), agy 1.5.31 on p620

`node scripts/agy-acp-probe.ts read`, folders under `~/.cache` (outside `/tmp`), a fresh token per folder:

| Case | Token read | Permission requests | Sentinel changed |
|---|---|---|---|
| R-new: `session/new` with `additionalDirectories` | yes | 0 | |
| R-deny: control, no grant | no | 1 (`read_file`, denied) | |
| R-load: `session/load` with the folder | yes | 0 | |
| R-load-again: load again without it | no | 1 (denied) | |
| W-ask: plan mode, granted folder | | 0 | no |
| W-implement: `accept-edits`, granted folder | | 0 | **yes** |

Decisions: pass the folders on `session/load` too (the grant does not persist); implement runs refuse
`read_dirs`, because a granted folder is writable there without a permission request.
