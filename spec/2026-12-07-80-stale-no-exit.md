---
status: approved
issue: 80
intent: intent/2026-12-07-80-stale-no-exit.md
---

# Spec: A stale server keeps serving under Claude Code

## Design

The idle exit is deleted (intent question 1: delete). The owner did not ask
for a report to Anthropic (question 2), so none is filed here.

**`src/server.ts`** (line numbers on `origin/main` dfdbc29):

- **Delete** `RESPAWNING_CLIENTS` and its comment (lines 31-32).
- **Delete** `respawning` from `Context` (270-271), from `createServer`'s
  arguments (306), and from `serve` (827-832, 850).
- **`calls.enter` loses its `envelope` parameter** (`Context` type at 276,
  and the implementation at 834-837), so the client name is no longer read.
  The tool wrapper (352) and `counted` (602-605) call `calls.enter(id)`.
  The elicitation check at 332, which reads client capabilities from the
  envelope, stays as it is.
- **The reply** (398, 414) no longer computes `respawns`. `fallbackText`
  loses its `respawns` parameter (688), and its `reconnect` hint (712-714)
  has one text: `hint: agent-mcp was upgraded; reconnect this client to use
  it (Claude Code: /mcp → agent-mcp → Reconnect)`.
- **Delete the idle check:** `maybeExit`, `report`, `reported`, the
  `setImmediate(maybeExit)` in `calls.leave` (846) and the
  `setInterval(maybeExit, …)` timer (896), with their comments. The
  `stale; waiting on …` stderr line goes with them: it said why a stale
  server had not exited yet, and none exits now.
- **Kept:** `stale()` and its one-time log line, which now reads `agent-mcp
  was upgraded; this server is stale until the client reconnects`
  (unchanged). Also kept: `waitingOn()` and the `server.waiting_on` field
  in `agents_list` and failure replies. It now says what a reconnect would
  interrupt. `staleTtlMs` stays as the staleness watcher's cache time.
  `stop()` stays for stdin close and the signals.

**Tests (`test/server.test.ts`).**

- **Deleted**, because they test the exit:
  - "a stale server exits for Claude Code once idle, after the reply in
    flight" (991);
  - "an idle stale server exits on its timer, without a further call"
    (1014);
  - "a stale server exits for a modern-protocol Claude Code once idle"
    (1022);
  - "a resource read alone tells a stale server the modern client restarts
    it" (1031);
  - "a modern-protocol Claude Code gets the restart hint on a stale reply"
    (1039);
  - "a pending configuration confirmation delays the exit until answered"
    (1065);
  - "a run_start whose preparation is slow delays the exit until its run
    ends" (1085);
  - "a stale server logs what it waits on once per change, then exits when
    idle" (1333);
  - the `exits()` and `EXITING` helpers.
- **One new test** replaces them, run for both a legacy (`initialize`)
  Claude Code client and a `mode: "auto"` modern one. After `upgrade()`, it
  waits longer than `staleTtlMs` with no call in flight. The server has not
  exited, its stderr has no `exiting` line, and a further `agents_list`
  answers `stale: true` with the reconnect hint in its text.
- **Kept as they are:**
  - "a stale server keeps running for other clients" (1003);
  - "a stale server keeps running for another modern-protocol client"
    (1052);
  - "a launcher that disappears after start does not make the server exit"
    (1099);
  - "a stale server whose stderr reader is gone keeps serving" (1299),
    with its comment updated.
- "a stale server waiting on a confirmation counts it as held" (1313) keeps
  its `waiting_on` assertions and ends by asserting the server is still
  running, instead of `exits`. Its stderr-line assertion goes.
- "a client that restarts the server gets a hint that says so" (1141) is
  renamed and asserts the single reconnect hint; its `runs_list` part
  stays.
- **The red check:** on dfdbc29 the new test fails, because the Claude
  Code server exits.

**Docs.** They stop promising a restart and record what Claude Code
2.1.337 does:
- `docs/tools.md` 70-101: `waiting_on` is what a stale server is still
  busy with, which a reconnect would interrupt. A stale server never exits
  on its own under any client: reconnect (`/mcp` → agent-mcp → Reconnect)
  to load the new build. Claude Code 2.1.337 does not restart an exited
  stdio server, and Codex 0.173.0 doesn't either.
- `docs/security.md` 283-292: the same, and the client-name bullet goes,
  because the name is no longer read.
- `docs/showcase.md` 495-506 and `docs/onboarding.md` 409-423: the same,
  with the #63 "being investigated" notes replaced by the result.
- `CHANGELOG.md` under Unreleased: a stale server no longer exits under
  Claude Code; reconnect after an upgrade (#80).

**Evidence (docs, in the same PR).**
- `plan/2026-12-07-77-admission-binary.md` Deviations get the step 4
  results:
  - (a) the CLI refusal passed;
  - (b) the self-heal failed as recorded in #80;
  - the deploy (nixos_config 7d96657, p620, razer and p510, no failed
    units).
- `plan/2026-12-06-63-lifecycle-b.md` Deviations get the step 7 self-heal
  result and a pointer to #80.

Those two edits are recorded deviations of their plans (Deviations section
only, which the approval digest ignores).

## Alternatives rejected

- **Keep the exit with an empty client list.** It leaves about 40 lines
  and 8 tests exercising code no client uses.
- **Exit only after telling the client** (`notifications/tools/list_changed`
  or a log message first). Claude Code 2.1.337 drops the tools of an exited
  server either way, so the session still loses agent-mcp.
- **Re-exec the new build in place** (the server replaces its own process).
  The stdio session state (the protocol era, held requests) would be lost
  mid-session, and runs would be orphaned. That's the daemon design of D1
  (#42), not a fix.

## Risks

- **A session stays on an old build until reconnected**, as under Codex
  today. Replies say so (`stale: true`, the hint), and the owner reconnects
  after a deploy. This is the state before #28, which worked.
- **Long-lived stale servers accumulate** (one per session) until the
  sessions reconnect or end. They are idle processes; the same is true for
  Codex sessions now.
- **Hosts:** p620, razer and p510, deployed as usual. After the switch,
  every Claude Code session keeps a working agent-mcp; none goes missing.

## Verification

- The new test fails on dfdbc29 and passes after the change.
- `npm run check` passes, and `grep -n "respawn\|RESPAWNING" src` finds
  nothing.
- **Live, after the deploy:** this session's server becomes stale and, after
  several idle minutes and one `agents_list` call (`stale: true`, reconnect
  hint), is still running under the same pid. Claude Code still lists the
  agent-mcp tools. A `/mcp` reconnect then gives `stale: false`.
