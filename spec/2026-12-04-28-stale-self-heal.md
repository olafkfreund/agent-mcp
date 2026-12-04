---
status: approved
issue: 28
intent: intent/2026-12-04-28-stale-self-heal.md
---

# Spec: Self-heal a stale server (A1 step 2)

Decisions from intent review (all suggestions accepted):

1. The precondition is tested live first; a client that doesn't restart an
   exited server keeps today's hint.
2. No refusing new runs while stale; the server only exits when idle.
3. Exit only for clients known to restart the server, by the MCP
   `initialize` client name.

## The precondition, tested (2026-12-04, p620)

A stdio MCP server that records each start and exits right after answering
one `tools/call`, asked to be called twice:

| Client | Second call | Starts | Client name |
|---|---|---|---|
| Claude Code 2.1.336 (`claude -p`) | succeeded, new process | 2 | `claude-code` |
| Codex CLI 0.173.0 (`codex exec`) | `Transport closed` | 1 | n/a |

So self-heal applies to Claude Code only. Codex sessions keep the
`stale_server` hint. agy and other clients are untested and keep the hint.

## Design

### 1. Knowing the client

`createServer` (`src/server.ts:253`) keeps its `McpServer`. After
initialization, `server.server.getClientVersion()?.name` (MCP SDK 2.4.0)
gives the client's name. A constant lists the clients that restart an
exited stdio server:

```ts
// Tested 2026-12-04 (#28): the client starts a new server on the next call. Codex 0.173.0 does not.
const RESPAWNING_CLIENTS = new Set(["claude-code"]);
```

### 2. When the server exits

`serve()` (`src/server.ts:640-700`) gains `maybeExit()`. It calls the existing
`stop()` (which runs `manager.shutdown` and `process.exit(0)`) only when all
of these hold:

- `stale()` is true (the launcher on PATH resolves to a new build);
- the client's name is in `RESPAWNING_CLIENTS`;
- no tool call is in progress (a counter around every tool handler);
- the manager owns no active run: a new `RunManager.busy()` returns true while
  its `active` map is not empty (queued, running, cancelling or reviewing).

`maybeExit()` runs after each tool reply has been written (`setImmediate`
after the handler returns) and on a timer every `staleTtlMs` (30 s,
`unref`), so an idle session heals without a further call. It logs one fixed
line to stderr before stopping: `agent-mcp: stale and idle; exiting so the
client starts the new build`.

A tool call that arrives while stopping gets today's `server_exiting` reply;
Claude Code then starts the new build on the following call.

### 3. Nothing else changes

- The `stale_server` hint stays in replies for every client, including
  Claude Code until the exit happens.
- A launcher that vanished mid-upgrade is still not stale (`staleness()`).
- Runs are persisted and reconciled as today; an exit between runs loses
  nothing, and `run_result` works from the new server.

### 4. Docs

`docs/tools.md` (stale servers): Claude Code reconnects itself once the old
server is idle; other clients still need `/mcp` → Reconnect or a restart.
`CHANGELOG.md`.

## Alternatives rejected

- **Exiting for every client.** Codex would lose agent-mcp until restarted:
  worse than a stale build.
- **Refusing runs while stale** (the issue's first idea). The old build
  works; a refusal costs a turn and teaches nothing the hint doesn't.
- **A config switch to turn it off.** The client list is the switch; add a
  setting only if a Claude Code release stops restarting servers.
- **Re-exec in place** (`execve` of the new build on the same stdio). The
  client's MCP session state (initialize, capabilities) would not survive.

## Risks

- **A future Claude Code that stops restarting servers** would leave the
  session without agent-mcp until `/mcp` → Reconnect. The test in §"The
  precondition" is cheap to repeat; the docs say how.
- **A tool call racing the exit** gets `server_exiting` once.
- **Hosts:** every Claude Code session on p620, razer and p510 heals within
  30 s of idling after a deploy.

## Verification

- `npm run check` with new tests (`test/server.test.ts`, in-process server
  with a fake `staleness` and an injected client name and exit function):
  - stale + `claude-code` + idle → exits once, after the reply is written;
  - stale + `codex-mcp-client` (or no name) → never exits;
  - stale + an active run → exits only after the run ends;
  - not stale → never exits;
  - a tool call in progress delays the exit.
- `nix build`.
- Live after deploy: with a Claude Code session open on p620, deploy any
  agent-mcp change; within about 30 s of idle the session's next agent-mcp
  call runs on the new build (`agents_list` shows `server.stale: false` and
  the new version) without `/mcp`.
