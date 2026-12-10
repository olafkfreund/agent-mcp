---
status: draft
issue: 98
spec: spec/2026-12-10-98-herdr-app-mode.md
tiers:
  1: "standard: a two-line gate and one allow-list entry in src/herdr.ts. No secret reaches a backend, and the child allow-list is unchanged. The regression check is the herdr launch test in test/cli.test.ts"
  2: "light: documentation in docs/config.md and CHANGELOG.md, under 40 lines; the check is npm run check"
  3: "standard: a live check from a Herdr app terminal, run by the manager"
coders:
  1: "codex: small tricky logic (the gate and the environment split), and the owner asked for Codex as a coder on agent-mcp plans; independent, its check passes on its own"
  2: "agy: the owner asked for agy as a coder on agent-mcp plans; independent of step 1 (docs only), so it can run in parallel"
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
    - Codex: `src/backends/codex.ts:159`;
    - agy over ACP: `src/backends/agy-acp.ts:139`;
    - Claude: `src/backends/claude.ts:150`.
  - The ACP handshake (`agy-acp.ts:95`) stays unwrapped.
- **The variable.** `HC_TERMINAL_ID` joins `wrapperVariables`, so it reaches
  the wrapper (`herdr-run`) only.
  - It is not added to the child environment allow-list, so a backend spawned
    directly never gets it.
  - `herdr-run` picks its hc path from it: `hc run --bg --parent
    "$HC_TERMINAL_ID"`. The app nests that terminal under the session as a
    sub-agent.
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
   - In `test/cli.test.ts`, extend the herdr launch test (about lines
     604-650), or add a test next to it modelled on it:
     - with `HERDR_ENV` unset and `HC_TERMINAL_ID=""`: the run spawns
       directly, and the warning says `not running inside herdr or the Herdr
       app`;
     - with `HERDR_ENV` unset, `HC_TERMINAL_ID="t2g"` and a passed probe: the
       run goes through the wrapper (the wrapper log shows `agy <binary>`),
       and the wrapper's captured environment names include
       `HC_TERMINAL_ID`;
     - a direct spawn's captured environment (probe not passed) does not
       include `HC_TERMINAL_ID`.
   - Save and restore `HC_TERMINAL_ID` in `t.after`, as the test does for
     `HERDR_ENV`.

   → Red: the new hc case fails on `main` (no wrap). Then green:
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
3. **Live check (manager),** from a Herdr app terminal on p620, with the
   branch's build (`node --experimental-strip-types src/cli.ts`) and an
   `AGENT_MCP_CONFIG` overlay `{"herdr":{"enabled":true}}`:
   - `doctor --probe --backend codex` reports `herdr ok`, then the same for
     `agy` and `claude`;
   - for each backend, an `ask` ends `succeeded`;
   - while it runs, `hc ls --json` shows a `<label>-…` terminal whose `parent`
     is the session's `HC_TERMINAL_ID`, and none is left after the run.

   → Record the outputs under `## Evidence`.

   Deps: 1.

   Traps: subscription logins only (`env -u` on the API-key variables). If
   this session is not in an hc terminal, run the check from one through
   `hc run`, and say so in the evidence.
4. **Follow-ups (manager):** file a nixos_config issue: `herdr-run` emits OSC
   7501 `working` at start and `done` at the end, so wrapped runs show their
   state in the app.

   → The issue URL, under `## Evidence`.

   Deps: none.

## Tests

- `npm run check`: all pass, including the new hc cases.
- `nix build`: the package builds.
- Step 3's live check, recorded under `## Evidence`.

## Rollback

Revert the merge, then bump agent-mcp back in nixos_config. With
`herdr.enabled` off (today's host setting), the change has no effect, so
nothing breaks before #3564.

## Evidence

None yet.

## Deviations

None yet.
