---
status: approved
issue: 5
author: olafkfreund
---

# Intent: Guided configuration from inside the agents

## Problem

To configure agent-mcp, a user edits `config.json` by hand against
`docs/config.md`. The settings include:

- the model and effort for each role;
- worker permissions;
- which backends are on;
- protected paths and branches;
- the guards;
- the MCP servers each role may use.

A wrong value shows up only at the next `run_start` or `doctor`. Nothing guides
a new user from inside Claude Code, Codex or agy, the agents they already use
agent-mcp from.

Many of these settings are safety policy: `protected_paths`, guards,
`bypassPermissions` and `danger-full-access`. A setup that agents drive must
not let an agent loosen the rules that bind it.

## Proposed outcome

- **Start in any agent.** A user asks Claude Code, Codex or agy to set up
  agent-mcp. The agent walks them through the settings and shows the
  resulting config and a diff before anything changes.
- **Form questions where possible.** On clients that support MCP
  elicitation, the questions appear as a form the user answers. Elsewhere the
  agent asks the same questions in chat.
- **Writes are safe.** Only valid configs are written, with a backup, by the
  same safe writer that `agent-mcp install` uses.
- **Loosening safety needs the person.** Any change that weakens safety needs
  a confirmation the model cannot give itself. That means a form answered by
  the person, or a command the person runs in their own terminal.
- **Nix-managed configs stay read-only.** A config that Nix or another tool
  manages (a read-only or store-linked file) is never written. The setup shows
  the settings to change in that tool instead.
- **Docs.** A configuration guide, and a page on guided setup.

## Affected users and systems

- agent-mcp users on all three clients.
- agent-mcp's MCP tools, prompts, skills, CLI and docs.
- The owner's machines, which use a Nix-generated config. There the setup
  only previews and prints.

## Constraints

- **The model never confirms its own changes.** It never approves a change
  that weakens safety:
  - more permissive worker modes or sandboxes;
  - fewer protected paths, branches or guards;
  - a higher recursion depth;
  - a wider set of MCP servers per role.

  A delegated child run (depth > 0) can never apply config.
- **No secrets.** API keys, tokens and account identifiers never appear in a
  question, preview or result.
- **New tools fit agy.** Each tool's description plus input schema stays
  within 1000 bytes, using only the JSON Schema keywords Gemini supports
  (lessons from #8–#17). Otherwise agy hides the tool without warning.
- **Existing behaviour stays.** Hand-edited configs, `AGENT_MCP_CONFIG`
  overlays and `agent-mcp install` keep working unchanged.
- **Subscription logins only**, as everywhere in agent-mcp.

## Open questions

- **Elicitation support.** Which clients support MCP elicitation today?
  Codex's app-server protocol has elicitation types. Claude Code and agy need
  a check.
- **Client registration.** Should the setup also register agent-mcp with each
  client, which `agent-mcp install` does today, or only edit agent-mcp's own
  config?
- **Chat-only clients.** Is a printed `agent-mcp config apply <file>` command,
  run by the person, an acceptable way to confirm loosening there? Or should
  loosening be form-only?
