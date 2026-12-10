---
status: approved
issue: 98
spec: spec/2026-12-10-98-herdr-app-mode.md
tiers:
  1: "standard: a two-line gate and one allow-list entry in src/herdr.ts. No secret reaches a backend, and the child allow-list is unchanged. The regression check is the herdr launch test in test/cli.test.ts"
  2: "light: documentation in docs/config.md and CHANGELOG.md, under 40 lines; the check is npm run check"
  3: "standard: a live check from a Herdr app terminal, run by the manager"
  5: "heavy: the cleanup guarantee for cancelled runs (process lifecycle), changed in the probe that gates it; regression check is the probe tests in test/cli.test.ts"
  6: "light: two sentences in docs/config.md and CHANGELOG.md; the check is npm run check"
coders:
  1: "codex: small tricky logic (the gate and the environment split), and the owner asked for Codex as a coder on agent-mcp plans; independent, its check passes on its own"
  2: "agy: the owner asked for agy as a coder on agent-mcp plans; independent of step 1 (docs only), so it can run in parallel"
  5: "codex: small tricky logic (process lifecycle), as in step 1"
  6: "agy: docs, as in step 2"
reviewers:
  - "codex (plan): the agent-team plan review"
  - "agy (diff): reviews step 1, which Codex implemented"
  - "codex (diff): reviews step 2, which agy implemented; the owner asked for both providers as reviewers"
files:
  - src/herdr.ts
  - test/cli.test.ts
  - docs/config.md
  - CHANGELOG.md
  - plan/2026-12-10-98-herdr-app-mode.md
dependencies: []
---

# Plan: Herdr mode from the Herdr desktop app

Approved decisions, carried over from the spec:

- **The gate.** `herdrWrap()` accepts the server as inside Herdr when
  `env.HERDR_ENV === "1"` (the TUI) or when `env.HC_TERMINAL_ID` is a non-empty
  string (an hc terminal in the Herdr app).
  - Otherwise it keeps today's warning, reworded to `not running inside herdr
    or the Herdr app`.
  - The probe check, the label check and the `{command, args, env}` result
    don't change.
  - All three backends already pass `herdr` to `launch()`, so one gate covers
    them:
    - Codex: `src/backends/codex.ts:703` (its label), through both transport
      paths (`:306` app-server, `:539` exec) into the shared gate at `:159`;
    - agy over ACP: `src/backends/agy-acp.ts:139`;
    - Claude: `src/backends/claude.ts:150`.
  - The ACP handshake (`agy-acp.ts:95`) stays unwrapped.
- **The variable.** `HC_TERMINAL_ID` joins `wrapperVariables`, so it reaches
  the wrapper (`herdr-run`) only.
  - It is not added to the child environment allow-list, so a backend spawned
    directly never gets it.
  - `herdr-run` picks its hc path when `HC_TERMINAL_ID` is non-empty and
    `HERDR_ENV` is not `1`: `hc run --bg --parent "$HC_TERMINAL_ID"`. The app
    nests that terminal under the session as a sub-agent. An hc terminal the
    app doesn't know still runs headless (`herdr-run.sh:261`).
- **The probe.** `probeHerdr()` already passes `herdrEnv(process.env)`. With
  the variable added, `doctor --probe` run from an app terminal tests the hc
  path.
  - The checks are unchanged: the line comes back undecorated, stdin stays
    open, and the child runs in the same process group.
  - One herdr probe record per wrapper and label covers both the TUI and the
    app.
- **Out of scope:**
  - OSC 7501 status from wrapped runs: a new nixos_config issue, filed in
    step 4.
  - Enabling `herdr.enabled` on the hosts: nixos_config #3564.

## Steps

1. **`src/herdr.ts` and `test/cli.test.ts`:**
   - `src/herdr.ts:9`: add `"HC_TERMINAL_ID"` to `wrapperVariables`.
   - `src/herdr.ts:26`: replace `if (env.HERDR_ENV !== "1")` with a check
     that is true only when `HERDR_ENV` is not `"1"` and `HC_TERMINAL_ID` is
     unset or empty. Reword the reason to `not running inside herdr or the
     Herdr app`.
   - Update the `herdrWrap` doc comment if it names `HERDR_ENV` only.
   - In `test/cli.test.ts`, add a test next to the herdr launch test
     (about lines 604-650), modelled on it, with a recorded **passed** probe
     throughout:
     - **TUI:** `HERDR_ENV=1` with `HC_TERMINAL_ID` explicitly deleted: the
       run goes through the wrapper, so dropping TUI support fails the test
       even when it runs in an app terminal.
     - **App:** `HERDR_ENV` deleted and `HC_TERMINAL_ID="t2g"`: the run goes
       through the wrapper. A wrapper script that writes its own environment
       names to a file proves `HC_TERMINAL_ID` reaches the wrapper. The
       backend shim's `env.json` shows only what the backend got.
     - **Headless:** `HERDR_ENV` deleted, with `HC_TERMINAL_ID` first deleted
       and then `""`: both runs spawn directly, and exactly one warning reads
       `not running inside herdr or the Herdr app`. That count stays separate
       from the existing failed-probe warning count.
     - **No leak to the backend:** build the run's `spec.env` through the
       production `childEnv()` (`src/policy.ts:384`) from a parent
       environment containing `HC_TERMINAL_ID=t2g`, and assert that a direct
       spawn's captured backend environment lacks it. That fails if anyone
       adds the variable to the child allow-list.
   - Save the original value of every variable the test sets or deletes
     (`HERDR_ENV`, `HC_TERMINAL_ID`, `XDG_STATE_HOME`), and restore it in
     `t.after`, deleting it only if it was unset.

   → Red: the new app case fails on `main` (no wrap). Then green:
   `node --test --experimental-strip-types test/cli.test.ts` and
   `npm run check` pass.

   Deps: none.

   Traps:
   - the test mutates `process.env`, so restore every variable it sets;
   - the warning is emitted once per message (the `warned` set), so a reworded
     message is a new key;
   - never echo variable values in errors.
2. **`docs/config.md` and `CHANGELOG.md`:**
   - `docs/config.md:358-364` (`## herdr`): the wrapper is used inside herdr
     (`HERDR_ENV=1`) or the Herdr app (`HC_TERMINAL_ID` set). The variables
     passed on are the `HERDR_*` ones the wrapper needs, plus
     `HC_TERMINAL_ID`. Run `agent-mcp doctor --probe` from the context you
     use; one record covers both.
   - `CHANGELOG.md` under `## Unreleased`: an "Added" entry for Herdr mode
     from the Herdr app (#98). It is all backends, because Codex, agy and
     Claude all go through the wrapper.

   → `npm run check` passes, and both files read correctly.

   Deps: none.

   Traps: privacy, so no host names, user names or home paths; markdown lines
   under 80 characters, as in the surrounding text.
3. **Live check (manager),** before the merge, from a terminal the Herdr app
   shows on p620: `HC_TERMINAL_ID` non-empty, `HERDR_ENV` not `1`, and the
   terminal listed by `herdr-app ls`. Use the
   branch's build (`node --experimental-strip-types src/cli.ts`) and an
   `AGENT_MCP_CONFIG` overlay `{"herdr":{"enabled":true}}`:
   - `doctor --probe --backend codex` reports `herdr ok`, then the same for
     `agy` and `claude`;
   - for each backend, an `ask` ends `succeeded`;
   - while it runs, `hc ls --json` shows a `<label>-…` terminal whose `parent`
     is the session's `HC_TERMINAL_ID`, and none is left after the run.

   → Record the outputs under `## Evidence`.

   Deps: 1.

   Traps: subscription logins only (`env -u` on the API-key variables). A
   bare `hc run` terminal that the app doesn't know runs headless by design,
   so it can't prove this step. Use a terminal that `herdr-app ls` lists.

   Post-deploy acceptance belongs to nixos_config #3564: after the deploy and
   `herdr.enabled = true`, the owner sees the sub-agent row in the app. It is
   recorded on #3564 and #98 before both close.
4. **Follow-ups (manager):** file a nixos_config issue: `herdr-run` emits OSC
   7501 `working` at start and `done` at the end, so wrapped runs show their
   state in the app.

   → The issue URL, under `## Evidence`.

   Deps: none.

5. **`src/herdr.ts` and `test/cli.test.ts`** (owner decision on 2026-12-10,
   spec decision 6): the probe tests cleanup in place of the process group.
   - `src/herdr.ts:36-38`: the probe command
     `read -r line; command -v sleep >/dev/null || exit 1;
     printf "%s %s\n" "$line" "$$"; exec sleep 60`.
   - `probeHerdr` (`src/herdr.ts:40-80`):
     - once the output is exactly `<sentinel> <pid>\n`, send SIGKILL to the
       wrapper's group (`-child.pid`);
     - poll `process.kill(pid, 0)` every 200 ms; pass when it throws
       `ESRCH` within 10 s;
     - fail on any other output, on a timeout, or if the pid is still alive;
     - keep the overall `timeoutMs` and the existing TERM-then-KILL cleanup
       for a wrapper that never answers;
     - update the doc comment.
   - Tests (`test/cli.test.ts:579-595`):
     - `through` (same group) still passes;
     - `decorating` and `holding` still fail;
     - `regrouping` (`setsid -w`, no cleanup) now fails because its child
       outlives the SIGKILL. Assert the child really ended afterwards, so no
       sleep is left over;
     - a new `bridging` wrapper starts the command in a new session and
       watches the wrapper's pid from inside that session, ending the
       command when the wrapper is gone. It passes, as `herdr-run` would.
   - Pass the command's stdin through explicitly in a backgrounded job
     (`<&0`), or sh gives it `/dev/null`.

   → Red: the `bridging` case fails on the current probe. Then green:
   `node --test --experimental-strip-types test/cli.test.ts` and
   `npm run check`.

   Deps: 1.

   Traps: no process may outlive the test (assert the pids are gone); a pid
   check races with pid reuse only over seconds, which is acceptable; never
   echo values in errors.
6. **`docs/config.md` and `CHANGELOG.md`:**
   - `## herdr` in `docs/config.md`: replace "with the child in the
     wrapper's process group (Linux)" with: the child ends within 10 s after
     the wrapper is killed (Linux).
   - The #98 changelog entry: add that the probe now tests cleanup, not the
     process group, so `herdr-run` passes.

   → `npm run check`.

   Deps: none.

   Traps: as step 2.

Step 3 is rerun after steps 5 and 6, and its new result goes under
`## Evidence`.

## Tests

- `npm run check`: all pass, including the new hc cases.
- `nix build`: the package builds.
- Step 3's live check, recorded under `## Evidence`.

## Rollback

Revert the merge, then bump agent-mcp back in nixos_config. With
`herdr.enabled` off (today's host setting), the change has no effect, so
nothing breaks before #3564.

## Evidence

- 1 red: with `src/herdr.ts` from `main`, the new test fails with `the app
  run should use the wrapper` (manager rerun).
- 1 green: `npm run check`, 452 of 452 pass (manager rerun). Implemented by
  Codex (`gpt-6.2-sol`, medium, tier standard), run ee75d738.

- 2: `npm run check`, 452 of 452 pass (manager rerun). Implemented by agy
  (`gemini-4-hydrogen-low`, tier light), run 36ca6339; the manager reordered
  one sentence in `docs/config.md`.
- 3 (failed, blocks the outcome): from app terminal `t34` (`HERDR_ENV`
  unset, listed by `herdr-app ls`), the gate now passes. The warning changed
  to `the stdio probe has not passed`. But `doctor --probe` records
  `herdr: false` for codex, agy and claude, so every ask ran headless (all
  three `succeeded`, no child terminal).
  - Cause: the probe's line comes back intact, but the command runs in its
    own process group inside the hc terminal (wrapper pid 150190, command
    group 150253). `herdr-run` runs the command in a separate pane or
    terminal on both its TUI and hc paths. It ends the command through its
    own traps (TERM: stop the group, close the pane) and a watchdog (wrapper
    gone: stop the group within about 2 s), not a shared process group. The
    spec's same-group probe requirement can't pass with `herdr-run`.
- 4 (not needed): `herdr-run` already emits OSC 7501 `working` and
  `done`/`error` on its hc path, so no follow-up issue is filed.

- 5 red: with `src/herdr.ts` from before step 5, the probe test fails with
  `bridging should pass` (manager rerun).
- 5 green: `npm run check`, 452 of 452 pass (manager rerun). An earlier
  parallel run under load failed two timing tests unrelated to herdr, a
  different pair each run, and passed on the rerun. Implemented by Codex
  (`gpt-6.2-astra`, high, tier heavy), run b1b17154.

- 3 rerun after step 5 (failed): the probe still records `herdr: false`
  for all three backends.
  - A trace shows no stdout at all while the command runs. `herdr-run`'s
    helper writes the command's stdout to a file and prints it only after the
    command exits (`cat "$dir/out"` near its end); stdin is live through a
    FIFO.
  - agent-mcp's backends speak live protocols over stdio (Codex app-server
    JSON-RPC, agy ACP, Claude stream-json), so a wrapped run can't work
    until `herdr-run` streams stdout. The probe rejects it correctly.
  - Step 5's probe stays: it is what lets a streaming `herdr-run` pass.

- 6: `npm run check`, 452 of 452 pass. Implemented by agy
  (`gemini-4-hydrogen-low`, tier light), run f189cb6a; the manager reflowed
  one line.
- 3 (passed, after nixos_config #3564 made `herdr-run` stream stdout and
  accept `claude`): from app terminal `t34` with that `herdr-run` first on
  `PATH` and this branch's agent-mcp with `herdr.enabled`:
  - `doctor --probe` reports `herdr passes stdio through` for codex, agy and
    claude;
  - one ask each ends `succeeded`;
  - children of `t34` while running were `codex-nl3khq`, `agy-oqczga` and
    `claude-evxjgb`, with none after.

- Diff reviews: agy (steps 1 and 5) READY, one low finding (guard the
  escaped pid before `kill`), fixed; Codex (steps 2 and 6) NOT READY with
  five findings (process group wording, non-empty, warning frequency, step 4
  deviation, missing build result), all fixed. After the fixes:
  `npm run check` 452 of 452 pass, and `nix build` builds.

## Deviations

- Step 3's live check showed that the spec's same-group probe can't pass with
  `herdr-run`. The owner approved a probe that tests cleanup instead
  (2026-12-10): spec decision 6, plan steps 5 and 6.
- Step 4 was not done: `herdr-run` already emits OSC 7501 `working` and
  `done`/`error` on its hc path (nixos_config `home/development/herdr-run.sh`,
  the runner's `finish` and start), so the follow-up issue had no work to ask
  for.
- Step 3 needed two `herdr-run` fixes in nixos_config #3564 (stream stdout
  live, accept the `claude` label) before it could pass.
