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
| `list_resources` / `read_resource` | **Confirmed and worse:** `list_resources` on a server **not** in `child_mcp` ran with **no** permission request. The allow-list is bypassed for resource reads. |
| `mode: "default"` asks before edits | **Refuted.** An implement run in `default` wrote a file with no permission request, like `accept-edits`. |
| Slash commands in follow-ups | **Confirmed.** A follow-up `/help` got agy's slash-command list. First prompts are safe: they always start with the role contract or the no-shell note. |
| Sub-agents and web search run unasked | **Not observed:** in plan mode agy wrote a plan artifact instead of using them. Moved to #145 (owner's decision 1). |
| Also seen | Plan mode writes `implementation_plan.md` under `~/.gemini/antigravity-cli/brain/` (outside the workspace, unasked). Noted for #149. |

## Design (O3)

1. **Eager MCP tools** (`src/backends/agy-acp.ts`, `answerPermission` and `mcpNameOf`, lines 33-39 and 82-97):
   a call whose name is `mcp_<server>_<tool>` is treated as `call_mcp_tool` for `<server>`/`<tool>`. The
   server is found by matching the allowed servers' names (longest first) against the prefix, since names may
   contain `_` or `-`; tool rules apply as for the lazy form. A name that matches no allowed server is denied
   with `server_not_allowed`. With `child_mcp: "inherit"`, the configured server names from `agy mcp list`
   are not known at answer time, so an eager call is allowed only when the text after `mcp_` has the safe-name
   shape (as `call_mcp_tool` with `inherit` is today).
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
