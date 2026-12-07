---
status: approved
issue: 80
author: olafkfreund
---

# Intent: A stale server keeps serving under Claude Code

## Problem

Since #28, a stale agent-mcp server (one whose `agent-mcp` on `PATH` now
points at a newer build) exits once it is idle, but only under a client
that restarts an exited stdio server. The only such client on the list is
Claude Code (`RESPAWNING_CLIENTS` in `src/server.ts`). #63 PR B made the
server recognize Claude Code 2.1.337, which never sends `initialize`, so
the exit now really happens.

The live check after the #77 deploy on 2026-12-07 showed the result:

- The session's server became stale with the deploy. After one
  `agents_list` call, which answered `stale: true`, it exited as designed.
- Claude Code 2.1.337 then marked agent-mcp as failed and dropped its
  tools. It did not start a new server, then or later.
- The session had no agent-mcp until the owner ran `/mcp` → agent-mcp →
  Reconnect.

Before the exit, a stale server still answered every call on the old build.
After it, the session has nothing. So the self-heal now makes an upgrade
worse for every Claude Code session. The docs say Claude Code 2.1.336
restarted an exited server in testing; 2.1.337, on the 2026-07-28
protocol, does not.

## Proposed outcome

- A stale server never exits on its own under any client. It keeps serving
  on its build, and its replies carry `stale: true` with the reconnect hint
  (`/mcp` → agent-mcp → Reconnect), as under Codex today.
- After an agent-mcp deploy, a Claude Code session keeps working until the
  owner reconnects it.
- The docs (`docs/showcase.md`, `docs/onboarding.md`, `docs/security.md`,
  `docs/tools.md`) stop promising a restart under Claude Code and record
  what 2.1.337 does.
- #63 is closed with this result, and its plan records the live check.

## Affected users and systems

- agent-mcp `src/server.ts` (the idle exit and the hint), its tests, the
  docs and `CHANGELOG.md`.
- Every Claude Code session on p620, razer and p510 at each agent-mcp
  deploy. p510 bumps of agent-mcp are approved.
- The #77 plan's step 4 evidence goes in the same docs follow-up.

## Constraints

- A stale server still never refuses a run for being stale, and keeps its
  running runs.
- The `stale`, `stale_server` and `waiting_on` fields and their meaning
  don't change.
- Shutting down on stdin close or a signal is unchanged.
- No new config option.

## Open questions

1. **Delete the exit, or keep it switched off?** Deleting removes the idle
   exit, the client recognition from `initialize` and from each request's
   envelope (#63 PR B), and the second hint text: less code, and no client
   is known to restart a server. Keeping it with an empty client list leaves
   that code unused until some client restarts servers. I lean towards
   deleting it; git keeps it if a client changes.
2. **Report it to Anthropic?** A Claude Code that restarted an exited stdio
   server, or reconnected on `notifications/tools/list_changed`, would make
   the exit useful again. Filing that is the owner's call.
