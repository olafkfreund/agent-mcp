---
status: approved
issue: 106
author: olafkfreund
---

# Intent: Lean Claude starts

## Problem

Every Claude run that agent-mcp starts (`src/backends/claude.ts`, `claudeAdapter`) sends about 40k tokens of
prompt on each request before it does any work. The start already passes `--strict-mcp-config` with the role's
`child_mcp`, but it still loads the claude.ai connectors, the dynamic system-prompt sections, the full skills
list and every built-in tool definition. A run makes dozens of requests, so this is paid many times over.

Reviewer, explorer and ask runs also get the same tools as workers. They are read-only only because they start
in permission mode `plan` and are told so, not because they lack `Edit` and `Write`.

Measured on p620 on 2026-12-12 (issue #106) with a one-word Haiku prompt, input plus cache tokens per request:
plain `claude` 66,171; agent-mcp today 39,742; with the lean flags and worker tools 15,549.

## Proposed outcome

- **O1.** A Claude worker (`kind: implement`) run and an ask run each use under about 20k input plus cache tokens
  per request on the one-word prompt from #106, down from about 39.7k. (An ask stays above a worker: plan mode puts
  the credential deny rules into its prompt; #107 tracks shrinking them.)
- **O2.** A Claude reviewer, explorer or ask run has no `Edit` or `Write` tool at all: the tool is absent, not
  denied.
- **O3.** Each lean item (connectors off, dynamic prompt sections excluded, the skills-list budget, the tool
  list, slash commands off) is a per-role config option with the #106 values as defaults, so a role can opt back
  in to a connector, a tool or slash commands.
- **O4.** A resumed Claude run starts with the same tool list as its first start.
- **O5.** Workers keep `/clear` and `/effort`: slash commands stay on for them.
- **O6.** The existing guards still apply to every lean start: the `--settings` hooks, the credential deny paths
  and `--permission-mode`.
- **O7.** `agent-mcp doctor` shows the argv each role's Claude run would start with.
- **O8.** No Claude run gets the subagent tool (`Task`, also named `Agent`) unless its role sets
  `allow_delegate: true`, and a review or ask run never gets it, whatever the role's tool list says.
- **O9.** Workers get `LSP` by default, and both `LSP` (in a worker) and `WebSearch` (opted in on an ask role)
  work in a headless agent-mcp run.

## Affected users and systems

- Every Claude run agent-mcp starts, on every host that runs agent-mcp (p620, razer, p510 via nixos_config).
- The config schema (`src/config.ts`) and its generated JSON schema and docs.
- Codex and agy runs: unchanged.
- nixos_config picks up the release with `nix flake update agent-mcp` and a deploy, done by the owner or the
  nixos_config session. Its `herdr-observation.patch` may need a refresh if the touched lines move.

## Constraints

- Must not weaken a guard: hooks, deny paths and the permission mode stay as they are.
- `--tools`, `--exclude-dynamic-system-prompt-sections`, `--disable-slash-commands`, `ENABLE_CLAUDEAI_MCP_SERVERS`,
  `SLASH_COMMAND_TOOL_CHAR_BUDGET` and `disableClaudeAiConnectors` must work on the pinned Claude Code
  (2.1.346); the version gate and doctor probe must still pass.
- `ToolSearch` stays in every default list so MCP tools remain loadable on demand.
- Existing configs keep loading: every new option is optional with a default.
- Out of scope (#106): herdr team members and herdr-plus `claude` panes (nixos_config), the spec kit's retry
  ladder and verify gates.

## Open questions

1. Which settings apply to runs with no role, and to the `manager` role? Proposed: pick by run kind when no role
   is given (`implement` gets worker defaults; `review` and `ask` get the read-only defaults), and `manager` gets
   worker defaults.
2. Item 6 of #106, `CLAUDE_CODE_PROMPT_CACHE_TTL` (`5m` for workers and reviewers), is marked optional. Include
   it here, or leave it out? Proposed: leave it out of this task.
3. What value for `SLASH_COMMAND_TOOL_CHAR_BUDGET`? #106 names the variable but no number; the spec will take
   the herdr-spec-kit value unless you set one.
