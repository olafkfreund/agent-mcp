---
status: approved
issue: 98
author: olafkfreund
---

# Intent: Herdr mode from the Herdr desktop app

## Problem

agent-mcp's Herdr mode (`herdr.enabled`) runs each delegated backend through a
wrapper (`herdr-run`), so the run shows up as its own terminal. It only starts
inside the herdr TUI. `herdrWrap()` returns early unless `HERDR_ENV=1`
(`src/herdr.ts:26`), and only the TUI sets that variable.

A session in the Herdr desktop app runs in a herdr-core (hc) terminal. That
terminal has `HC_TERMINAL_ID` set and no `HERDR_ENV`. So from the app, every
delegated run (handoff, second-opinion, `run_batch`) spawns headless, and the
log says `spawning codex directly, not through herdr: not running inside herdr`.
The owner can't see delegated Codex, agy or Claude runs while they work.

The other parts are already in place:
- **The app nests sub-agents.** Per its guide, the app shows a terminal started
  with `hc run` as a sub-agent of its `parent`. The owner's Agents panel nests it
  under the calling session's row.
- **`herdr-run` has a working hc path.** It sets the parent and carries stdio
  over FIFOs. It has been fixed in nixos_config #3559 and was checked by hand on
  one host.
- **All three backends go through the wrapper hook.** Codex, agy over ACP
  (`src/backends/agy-acp.ts:139`) and Claude (`src/backends/claude.ts:150`) each
  pass `herdr` to `launch()`.

Two pieces are missing in agent-mcp:
- the gate that recognises an hc terminal;
- passing `HC_TERMINAL_ID` to the wrapper, which is how `herdr-run` picks its hc
  path.

`doctor --probe` has the same gap, so the wrapper is never verified from the app.

## Proposed outcome

With `herdr.enabled = true` and a session in the Herdr app:
- each delegated Codex, agy or Claude run appears as a sub-agent under that
  session's row while it works, and disappears when it ends;
- each run returns the same result, verdict and changed files as a headless run
  of the same request.

`agent-mcp doctor --probe --backend <x>`, run from an app terminal, verifies the
wrapper there, so the mode can turn on.

Outside the TUI and the app, nothing changes: runs stay headless.

nixos_config #3564 then sets `herdr.enabled = true` on the hosts, and both
issues close.

## Affected users and systems

- **agent-mcp:** `src/herdr.ts` (the gate, the wrapper variables, the probe
  environment), docs, tests.
- **The owner:** Claude Code, Codex and agy sessions in the Herdr app on p620
  and razer. p510 runs no app session; it gets the same build, and nothing
  changes there.
- **nixos_config #3564:** bump agent-mcp and enable Herdr mode.

## Constraints

- **Headless stays the default and the fallback.**
  - Without `HERDR_ENV=1` or a non-empty `HC_TERMINAL_ID`, behaviour is
    unchanged.
  - If the wrapper's probe hasn't passed, the run spawns directly, as today.
- **No new variables reach the backend.** `HC_TERMINAL_ID` goes only to the
  wrapper process, never to a backend spawned directly.
- **The probe keeps its guarantees,** in the hc context too: stdin passthrough,
  undecorated stdout, and the same process group, so cancel and reap still
  reach the child.
- **Subscription logins only.** No API keys.
- **Deploy:** p510 is deployed only under the standing approval for agent-mcp
  bumps. Shared hosts are announced on the agent bus first.

## Open questions

1. **One probe record, or one per context?** The probe record is keyed by
   wrapper and backend, not by context (TUI or app). Is a pass in one context
   good enough for the other, or should the record note the context?
   Recommendation: one record, because the same `herdr-run` serves both.
2. **Should the wrapped run report its own status?** The app shows agent status
   only from terminals that emit OSC 7501 (`working`, `blocked`, `idle`,
   `done`). A backend running under agent-mcp is non-interactive and emits
   none, so its row would show no state.
   - `herdr-run` (nixos_config) could emit `working` at start and `done` at the
     end.
   - Recommendation: a follow-up issue on nixos_config, outside #98.
