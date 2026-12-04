---
status: draft
issue: 28
author: olafkfreund
---

# Intent: Self-heal a stale server (A1 step 2)

## Problem

Step 1 of #28 shipped with #29: a server whose launcher on PATH now resolves
to a different build reports `stale_server: true`, adds a reconnect hint to
its text replies, reloads its config when the file changes, and re-resolves
a deleted backend binary. But it keeps running the old code until someone
types `/mcp` → Reconnect. Today, after every deploy, each open session
(Claude Code, Codex, Factory) keeps the old build: this session itself showed
`stale_server: true` all afternoon.

## Proposed outcome

- A stale server with no active runs exits, so the client starts the new
  build on its next tool call, without a manual reconnect.
- It never exits while a run it owns is queued, running, cancelling or
  reviewing; it waits until they end.
- It does this only where it is known to help: if a client does not restart
  an exited stdio server, exiting would leave that session without
  agent-mcp, which is worse than a stale one.

## Affected users and systems

- agent-mcp: `src/server.ts` (the stale check and shutdown), `src/runs.ts`
  (whether any run is active), `src/staleness.ts`, docs.
- Every client session on p620, razer and p510.

## Constraints

- **Precondition, from the issue:** confirm that Claude Code and Codex
  restart an exited stdio server on the next call. The research scout found
  no evidence either way in the installed packages (Claude Code 2.1.336,
  Codex 0.173.0); it has to be tested live.
- **No lost runs:** never exit with an active run; runs are already persisted
  and reconciled, so an exit between runs loses nothing.
- **No exit on a false alarm:** a launcher that vanished mid-upgrade is not a
  new build (as `staleness()` already treats it).

## Open questions

Each has a suggested answer; approving the intent as written accepts them.

1. **How to verify the precondition.** *Suggested:* the spec's first step is
   a live test with a tiny stdio server that exits after its first reply,
   under `claude -p` and `codex exec`. If either client doesn't restart it,
   step 2 stops there: this issue closes with the hint kept, and the result
   is recorded.
2. **Refusing new runs while stale.** The issue suggests it. *Suggested:* no:
   the old build still works, and a refusal costs a turn. The server only
   exits when idle.
3. **Per-client behaviour.** *Suggested:* if only some clients restart the
   server, exit only when the client is known to (from the MCP
   `initialize` client name), and keep the hint for the rest.
