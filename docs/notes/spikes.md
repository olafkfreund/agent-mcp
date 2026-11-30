# Spike notes (plan step 0, 2026-11-30)

Live checks run before writing the adapters. Versions: Claude Code 2.1.332,
Codex CLI 0.172.0, agy (Antigravity CLI) 1.5.18, Node 24. Trimmed
recordings are in `test/fixtures/`.

## (a) Codex `app-server`

- The CLI is `codex -c forced_login_method=chatgpt [-c …] app-server
  --listen stdio://`. It speaks newline-delimited JSON-RPC:
  - `initialize` (`clientInfo`, `capabilities`), then the `initialized`
    notification;
  - `model/list`, `thread/start`, `turn/start`, `turn/steer`,
    `turn/interrupt`, `review/start` and `thread/resume`.

  These names match `codex app-server generate-ts`.
- **`thread/start`** takes `model`, `cwd`, `sandbox` (`read-only` |
  `workspace-write` | `danger-full-access`), `approvalPolicy`,
  `developerInstructions`, `config` overrides and `ephemeral`.
  - The result echoes the effective model, sandbox, approval policy and
    `instructionSources`.
  - `instructionSources` includes the user's global `AGENTS.md`, so
    children inherit user instructions. Role contracts go in
    `developerInstructions`.
- **`turn/start`** takes `input` (`[{type:"text", text, text_elements:[]}]`),
  `effort` and `outputSchema`.
  - The final answer arrives as an `item/completed` with an `agentMessage`
    item. With an `outputSchema`, its text is the JSON object.
  - The end of a turn is `turn/completed`, with `turn.status`
    `completed` or `interrupted`.
- **`turn/steer`** (`threadId`, `expectedTurnId`, `input`) works during a
  running turn.
- **`turn/interrupt`** (`threadId`, `turnId`) ends the turn with
  `status: "interrupted"`.
- **`review/start`** (`threadId`, `target: {type:"uncommittedChanges"}`)
  runs inline on the thread. The stream shows an `enteredReviewMode`
  item, then command items, then `exitedReviewMode` and an `agentMessage`
  holding the review. The target and custom instructions are alternative
  variants, so the role contract goes on the thread.
- **Shutdown:** closing stdin after `turn/completed` makes the process
  exit with code 0 within about 50 ms.
- **The MCP allowlist can be enforced.** One
  `-c mcp_servers.<name>.enabled=false` per configured server (from
  `codex mcp list --json`) left only the built-in `codex_apps` running.
- **Profiles are not available on app-server.** `codex -p <profile>
  app-server` fails with `--profile only applies to runtime commands`.
  Exact profiles need `codex exec -p`.
- **No approval requests were seen.** With `approvalPolicy: "untrusted"`
  and `sandbox: "workspace-write"`, `touch` ran without one; in
  `read-only`, the write simply failed. Adapters therefore enforce
  permissions through the sandbox mode. The three approval request
  methods (`item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`, `item/permissions/requestApproval`)
  are handled from the generated types, using synthetic fixtures.

## (b) agy stream-json

- **The command** is `agy --input-format stream-json --output-format
  stream-json … --print=`. `--print` must be given an empty value and
  placed last, because `--print` followed by another flag takes that flag
  as the prompt.
- **Input:** one line per user turn,
  `{"event":"user","message":{"content":"…"}}`.
- **Output events:**
  - `init` (`conversation_id`, `init.model`, `init.tools`);
  - `step_update` (`state`, `step_type`, `text_delta`, `usage`);
  - `result` (`status`, `response`, `denied_actions`, `usage`).
- **Multi-turn:** a second input line on the open stdin starts the next
  turn. EOF after a `result` ends the process with exit 0.
- **Cancel:** SIGINT to the process group gives
  `result.status: "ERROR"`, exit 1 and `error: interrupted` on stderr. The
  process ends, and `--conversation <id>` resumes the session.
- **Startup:** with many MCP servers configured, the first answer arrived
  about 35 s after `init`, while the model's step took about 2 s.

## (c) agy MCP allowlist

`--settings '{"permissions":{"deny":["mcp(*)"]}}'` and
`deny: ["mcp(<server>/*)"]` both blocked an MCP tool call that succeeded
without them.

- They block it **even with `--dangerously-skip-permissions`**.
- The denied call appears as a tool step with `state: ERROR` (`Permission
  denied for mcp(server/tool). Matches user-configured deny`), **not** in
  `denied_actions`.
- The denied servers still start.

Result: agy's `mcp_allowlist` is **enforced** through deny rules.

## (d) Claude

- `claude -p --verbose --input-format stream-json --output-format
  stream-json --strict-mcp-config --mcp-config '{"mcpServers":{}}'` gives
  an `init` event with `mcp_servers: []` and no `mcp__` tools.
- **Input:** `{"type":"user","message":{"role":"user","content":"…"}}`.
- **Interrupt:** `{"type":"control_request","request_id":"…","request":{"subtype":"interrupt"}}`
  receives a `control_response` with `subtype: success`. The turn then
  ends with `result.subtype: "error_during_execution"` and
  `is_error: true`. Adapters map this to `cancelled`, not `failed`.
- With a positional prompt, put `--` before it, because `--mcp-config`
  consumes the following arguments.
- Managed and user hooks still run in the child.

## (e) herdr-run

- It passes bytes through unchanged: 300 KB of random data came back
  identical.
- **It holds stdin back until EOF**, so an interactive stream-json
  session cannot run through it.
- It adds about 6.5 s per launch, and it accepts only the labels `codex`
  and `agy`.

Result: doctor's herdr probe fails for interactive use, and children are
spawned directly (spec risk R3 fallback).

## (f) Depth propagation to grandchild MCP servers

| Backend | Does `AGENT_MCP_DEPTH` reach a stdio MCP server the child starts? |
|---------|--------------------------------------------------------------|
| Claude  | Yes (inherited environment) |
| agy     | Yes (inherited environment; tested with a workspace `.agents/mcp_config.json`) |
| Codex   | **No, by default.** Yes with `env_vars = ["AGENT_MCP_DEPTH"]` on the server entry |

Result: the Codex adapter always sets the depth explicitly on agent-mcp's
own entry (`-c mcp_servers.<name>.env.AGENT_MCP_DEPTH="<n+1>"`), and
`install codex` writes `env_vars = ["AGENT_MCP_DEPTH"]`.
