---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: repository content and nested servers cannot step around the owner's rules

## Problem

A deep dive on 2026-12-25 found places where something other than the owner decides what runs on the owner's machine, or where
a protection the owner configured is missing without a word.

- **A repository can run commands outside every sandbox.** A Claude run loads the checkout's own `.claude/settings.json`: its
  hooks, environment, MCP servers and plugins run as the owner, on read-only `ask` and `review` runs too. A Codex child can
  write that file and have the chained Claude review run it. A committed folder shaped like a git directory makes
  agent-mcp's own git run a command from it. A relative `PATH` entry or a relative herdr wrapper path runs a file from the
  checkout.
- **A nested server forgets the owner's rules.** The `AGENT_MCP_CONFIG` overlay does not reach a delegated agent-mcp. It then
  has no guards, no protected paths and the default depth limit, and its start-up prune deletes run history the owner
  chose to keep.
- **Smaller gaps.** A credential path with a `[` in it is not denied to Claude. A subfolder or worktree run gets the wrong
  one of two MCP servers with the same name. The agy command guard misses `~user`. The log masker misses PGP and age keys
  and can stall the server for seconds. The text an owner approves can hide characters.

## Proposed outcome

- **O1.** No git command of agent-mcp takes its configuration from committed content, and neither git nor the herdr wrapper is
  ever looked up inside a checkout.
- **O2.** A nested agent-mcp server applies the same overlay as its parent and never prunes the shared store.
- **O3.** A Claude run does not load the project's settings, hooks, environment, MCP servers, plugins, agents or skills unless
  the role opts in, and still gets the project's `CLAUDE.md`.
- **O4.** A Claude run gets the same local-scope MCP server from a subfolder or a linked worktree as from the checkout itself.
- **O5.** Every configured credential path is denied to Claude or the run is refused; the defaults cover more secret stores; the
  agy guard knows `~user` and the folders that hold agy's settings.
- **O6.** The log masker replaces PGP and age private keys, URL passwords, Basic credentials and common vendor tokens, and
  1 MB of hostile text costs well under a second.
- **O7.** Text shown for approval shows invisible characters as escapes, and a review target cannot start with a dash.

## Affected users and systems

- Owners who use Claude roles and rely on project hooks, permission rules, `.mcp.json`, agents or skills: these stop loading
  until the role sets `project_settings`.
- Owners who delegate (`allow_delegate`), use an overlay, or start agent-mcp from Codex.
- `src/`: `policy.ts`, `git-env.ts`, `config.ts`, `runs.ts`, `server.ts`, `install.ts`, `doctor.ts`, `herdr.ts`,
  `secrets.ts`, `worktrees.ts`, the three adapters and the display helpers.

## Constraints

- Claude runs ignore project settings by default, with an opt-in per role (owner decision).
- A nested server must not prune the shared store (owner decision).
- Project `CLAUDE.md` must keep working by default.
- No new dependency, no provider call in a test, Node 22 and later.
- Changes stay local: other packages are merged beside this one and a later package does the refactoring.

## Open questions

None. The choices made are listed as decisions in the spec.
