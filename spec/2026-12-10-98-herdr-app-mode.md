---
status: approved
issue: 98
intent: intent/2026-12-10-98-herdr-app-mode.md
---

# Spec: Herdr mode from the Herdr desktop app

## Design

All code changes are in `src/herdr.ts`. Both open questions from the intent
take the recommended answer.

1. **The gate.** `herdrWrap()` (`src/herdr.ts:26`) accepts the server as inside
   Herdr when either holds:
   - `env.HERDR_ENV === "1"`, from the TUI, as today;
   - `env.HC_TERMINAL_ID` is a non-empty string, from an hc terminal in the
     app.

   Otherwise it keeps today's warning, reworded to "not running inside herdr or
   the Herdr app".

   Nothing else changes: the probe check, the label check and the
   `{command, args, env}` result stay the same. All three backends already pass
   `herdr` to `launch()`:
   - Codex: `src/backends/codex.ts:159`;
   - agy over ACP: `src/backends/agy-acp.ts:139`;
   - Claude: `src/backends/claude.ts:150`.

   So the gate change covers all three backends. The ACP handshake probe
   (`agy-acp.ts:95`) stays unwrapped on purpose.

2. **The variable.** `HC_TERMINAL_ID` joins `wrapperVariables`
   (`src/herdr.ts:9`). `herdrEnv()` then passes it to the wrapper only.
   - `herdr-run` picks its hc path from it: `HC_TERMINAL_ID` set and
     `HERDR_ENV` not `1`.
   - That path starts the run with `hc run --bg --parent "$HC_TERMINAL_ID"`.
     The app shows such a terminal as a sub-agent of the calling session.
   - The variable is not added to the child environment allow-list, so a
     backend spawned directly still doesn't get it.

3. **The probe.** `probeHerdr()` already builds the wrapper's environment from
   `herdrEnv(process.env)` (`src/herdr.ts:47`). With the variable added,
   `agent-mcp doctor --probe --backend <x>` run from an app terminal probes the
   wrapper's hc path, with the same three requirements as before:
   - the line comes back undecorated;
   - stdin stays open;
   - the command is in the wrapper's process group.

   `probes.json` keeps one herdr record per wrapper and backend label (open
   question 1). The TUI and the app run the same `herdr-run`, so a pass in one
   counts for both. A wrapper that fails in one context fails its next probe
   and falls back to direct spawning.

4. **Docs.**
   - `docs/config.md` (`## herdr`, lines 358-373): the wrapper is used inside
     herdr (`HERDR_ENV=1`) or the Herdr app (`HC_TERMINAL_ID`), and the
     variables passed are the `HERDR_*` ones plus `HC_TERMINAL_ID`.
   - `CHANGELOG.md`: an "Added" entry.

5. **Out of scope** (open question 2): OSC 7501 status from wrapped runs. That
   belongs in `herdr-run`, in nixos_config, so it is filed there as its own
   issue. Enabling `herdr.enabled` on the hosts is nixos_config #3564.

6. **The probe tests cleanup, not the process group** (owner decision on
   2026-12-10, after step 3's live check). `herdr-run` runs the command in a
   separate pane or hc terminal on both its paths, so the command can never
   share the wrapper's process group. `herdr-run` ends the command itself:
   - on TERM, through its traps;
   - if the wrapper dies, through a watchdog.

   This supersedes the same-group requirement in decision 3 and in the
   intent's constraints. The probe keeps its other two checks: the line
   comes back undecorated, and stdin stays open. In place of the group check:
   - the probe command echoes the line with its own pid, then keeps running
     (an `exec` to a long sleep, after checking that `sleep` exists);
   - the probe then sends SIGKILL to the wrapper's process group, as a
     worst-case cancel;
   - it passes only if that pid is gone within 10 s.

   A wrapper that keeps the child in its own group passes too: the group
   SIGKILL ends both. A wrapper that leaves the child running (for example
   `setsid` with no cleanup) fails.

## Alternatives rejected

- **A new `herdr.mode: tui|app|auto` setting:** the environment already tells
  the two contexts apart, and a setting adds a way to get it wrong.
- **Calling `hc run` from agent-mcp directly, without `herdr-run`:** that
  duplicates the stdio FIFO bridge, the space and tab lookup, and the fallback
  that `herdr-run` already has and tests. It would also add a second
  implementation to keep in step with hc.
- **One probe record per context:** it doubles the probes the owner must run,
  with no case where the same wrapper behaves differently that we know of.
- **Passing `HC_TERMINAL_ID` to every child:** backends don't need it, and the
  allow-list exists to keep the child environment minimal.

- **Keeping the same-group check, and changing `herdr-run` instead:** a
  command inside a separate terminal can't share the caller's process group,
  so Herdr mode could never pass the probe with `herdr-run`.

## Risks

- **A run spawned through the wrapper from an hc terminal on a host without the
  app** (an `hc` terminal outside the app): `herdr-run` falls back to headless
  when it can't find the terminal's space and tab (`herdr-run.sh:261`). The run
  still succeeds, just without a sub-agent row. Affects any host with `hc` but
  no app window.
- **A stale probe record from the TUI context on a host where the hc path
  misbehaves:** the run goes through a wrapper that fails. Mitigation: the
  probe's three checks are the same ones a real run needs, and nixos #3564
  re-runs `doctor --probe` from an app terminal after the deploy.
- **Headless behaviour regresses:** covered by the existing test that a run
  outside Herdr spawns directly, plus a new case with `HC_TERMINAL_ID=""`.
- **p510:** gets the build and nothing changes there. No app session runs on
  it, and `herdr.enabled` is still off until #3564.

## Verification

- **Unit tests** (`test/cli.test.ts`, next to the existing herdr probe test
  at about line 579):
  - `herdrWrap` wraps with `HC_TERMINAL_ID` set and no `HERDR_ENV`, once the
    probe has passed;
  - with `HC_TERMINAL_ID` empty or unset (and no `HERDR_ENV`), it doesn't wrap
    and warns;
  - the wrapper's environment carries `HC_TERMINAL_ID`, and a direct spawn's
    doesn't.
- **Red:** the hc case fails on `main` before the change.
- **Full suite:** `npm run check`; `nix build` for the package.
- **Live, from an app terminal on p620** (through the branch's build, with an
  `AGENT_MCP_CONFIG` overlay setting `{"herdr":{"enabled":true}}`):
  - `agent-mcp doctor --probe --backend codex` reports `herdr ok`;
  - a Codex `ask` ends `succeeded`;
  - while it runs, `hc ls --json` shows a `codex-…` terminal whose `parent` is
    the session's `HC_TERMINAL_ID`, and none remains after it ends;
  - the same for agy and Claude.
- **After the deploy and nixos #3564:** you see the sub-agent row in the app.
