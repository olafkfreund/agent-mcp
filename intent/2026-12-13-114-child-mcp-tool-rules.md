---
status: approved
issue: 114
author: olafkfreund
---

# Intent: Per-tool rules for a role's child MCP servers

## Problem

A role's `child_mcp` passes whole MCP servers to a delegated run. A reviewer that needs a GitHub server to read
issues also gets its tools that comment, merge and delete. The only choice today is the whole server or none of it.

gw (aymendn/gw, reviewed on 2026-12-13 with Codex and agy) solves this with per-tool allow, ask and block rules in a
gateway. Its approach has two weaknesses we should not copy: it guesses from tool names and server hints whether a
tool writes, and it asks a person on screen, which a headless run can't do. agent-mcp already enforces explicit
lists per backend (`child_mcp`, `lean.tools`, credential paths), and each backend can also enforce per-tool rules:

- Claude: per-tool `permissions` rules in the per-run settings (`src/backends/claude.ts`).
- Codex 0.177.3: `mcp_servers.<name>.enabled_tools` and `disabled_tools` (`src/backends/codex.ts` already passes
  `-c mcp_servers.<name>.enabled=false`).
- agy: each ACP `call_mcp_tool` permission request names the server (`src/backends/agy-acp.ts:57`); whether it also names the tool is not yet checked; print mode
  takes `mcp(server/tool)` rules.

## Proposed outcome

- **O1.** For each server in a role's `child_mcp`, the owner's config can name which of its tools the role may use
  (an allow list) or which it may not (a block list). Exact names and `*` patterns are accepted.
- **O2.** On all three backends, a run can't call a tool its role's rules leave out. The call is refused, and the
  refusal is visible in the run's events.
- **O3.** A role without tool rules gives its runs exactly the servers and tools they get today.
- **O4.** Rules can only narrow what `child_mcp` already allows; they never add a server. Removing a rule or
  widening a list counts as loosening in `config_preview`, like other permission changes.
- **O5.** `agent-mcp run --dry-run` and `agent-mcp doctor` show the effective rules for a role.
- **O6.** A live run on each backend proves O2: an allowed tool of a real server works, and a blocked tool of the
  same server is refused.

## Affected users and systems

- agent-mcp: config schema and docs, `configure` loosening rules, the three backend adapters, `doctor`, tests.
- Roles that pass MCP servers to runs; none do today on p620 and razer (`child_mcp` is empty), so nothing changes
  there until the owner adds rules.

## Constraints

- Explicit lists only: no guessing from tool names or server hints, no on-screen approvals.
- A backend that can't enforce a rule must refuse the run, not run without the rule.
- No new agent-mcp tool, and the published tools stay inside agy's size budget.
- Existing configs keep loading unchanged.

## Open questions

1. Config shape: a per-role map such as `roles.reviewer.child_mcp_tools: { "github": { "allow": ["get_*",
   "list_*"] } }`, or object entries inside `child_mcp` itself?
2. Should rules also apply when `child_mcp` is `"inherit"`?
3. Allow and block lists together for one server: rejected as ambiguous (proposed), or block wins?
