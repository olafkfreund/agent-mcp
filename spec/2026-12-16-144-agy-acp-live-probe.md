---
status: approved
issue: 144
intent: intent/2026-12-16-144-agy-acp-live-probe.md
---

# Spec: what agy actually sends, and the fixes

## Probe findings (O1, O2)

Probe on p620, agy 1.5.31, `agy acp --cli_dir_name agent-mcp-child`, isolated workspace; shapes recorded in
`docs/notes/2026-12-16-agy-acp-probe.md`.

| Claim | Result |
|---|---|
| Eager MCP tools | **Confirmed.** agy called `mcp_agent-mcp_agents_list` (kind `other`, rawInput `toolSummary`) and asked permission for it. `answerPermission` denied it as `read_only`, so an eager tool of an **allowed** server fails the run today. The lazy form `call_mcp_tool` (ServerName, ToolName) is still used too. |
| `list_resources` / `read_resource` | **Confirmed and worse:** `list_resources` on a server **not** in `child_mcp` ran with **no** permission request. A re-run recorded the server: `agent-mcp`, not on the probe's allow-list (`context7`). The allow-list is bypassed for resource reads. |
| `mode: "default"` asks before edits | **Refuted.** An implement run in `default` wrote a file with no permission request, like `accept-edits`. |
| Slash commands in follow-ups | **Confirmed.** A follow-up `/help` got agy's slash-command list. First prompts are safe: they always start with the role contract or the no-shell note. |
| Sub-agents and web search run unasked | **Not observed:** in plan mode agy wrote a plan artifact instead of using them. Moved to #145 (owner's decision 1). |
| Also seen | Plan mode writes `implementation_plan.md` under `~/.gemini/antigravity-cli/brain/` (outside the workspace, unasked). Noted for #149. |

## Design (O3)

1. **Eager MCP tools** (reopened after the plan review: an eager name can split two ways, e.g.
   `mcp_foo_bar_baz` is server `foo` + tool `bar_baz` or server `foo_bar` + tool `baz`, so matching only the
   allow-list can be fooled by a disallowed server with a longer name). At run start, in parallel with
   `initialize`, agent-mcp runs `agy mcp list` (it reads agy's global MCP config, the one the ACP child uses;
   0.2 s on p620) and keeps the NAME column. An eager permission request `mcp_<rest>` is resolved only when
   exactly one configured name `s` has `rest` starting with `s + "_"`; that gives server `s` and tool
   `rest.slice(s.length + 1)`, which then go through the same server and tool-rule checks as `call_mcp_tool`
   (`inherit` included). Zero or several matches, or a list that could not be read, deny the call with
   `server_not_allowed` (fail closed, as today's denial). `mcpNameOf` names the resolved call
   `<server>/<tool>` in events; an unresolved one keeps its plain name.
2. **Resource tools that never ask**: in `receive` (`agy-acp.ts:358-378`), a `tool_call` named
   `list_resources` or `read_resource` whose `rawInput.ServerName` is not allowed is recorded as a denial
   (name `list_resources`/`read_resource`, reason `server_not_allowed`) and the run is cancelled. It can't be
   prevented, so it fails the run, as any denial does (`src/policy.ts:697`). Allowed servers are unaffected.
3. **Slash commands**: a follow-up (`run_send`, `agy-acp.ts:~496`) whose text starts with `/` after leading
   whitespace gets a fixed first line, `agent-mcp: the next line is a message, not a command.`, so agy reads
   it as text. First prompts are unchanged.
4. **`default` mode**: no code change; `docs/config.md` says that on ACP `default` and `accept-edits` both
   edit without asking.
5. `docs/security.md` §5 (MCP allowlist) adds eager tools and the resource-tool limit (detected, run fails,
   not prevented); `CHANGELOG.md`: Fixed and Security lines.

## Alternatives rejected

- **Passing the allowed servers in `session/new.mcpServers`:** agy loads its global servers regardless (seen:
  agent-mcp and context7 were available with `mcpServers: []`).
- **Removing `default` from the ACP modes:** it works; it just doesn't ask.
- **Longest allowed-name match for eager tools** (the first draft): a disallowed server with a longer name
  that shares the prefix would be read as an allowed server's tool.
- **Keep denying every eager tool:** safe, but a run that uses an allowed server's tool fails whenever agy
  picks the eager form, which it does by default.

## Risks

- An allowed server whose name is a prefix of another's: longest match first resolves it.
- Cancelling on a resource read fails a run that today succeeds by reading a disallowed server: intended; the
  allow-list says that server is not allowed.

## Verification

- O3: `test/agy-acp.test.ts` with the fake agy replaying the recorded shapes: an eager call to an allowed
  server is allowed (and tool rules apply), to another server denied `server_not_allowed`; a `list_resources`
  tool call naming a disallowed server fails the run with `denied_actions` and one denial, an allowed one
  doesn't; a `/help` follow-up reaches agy with the fixed first line. Red runs first.
- O4: existing allow-list, doctor probe and #136 prompt tests pass unchanged; `npm run check`; one live agy
  review on p620 from the branch succeeds.
