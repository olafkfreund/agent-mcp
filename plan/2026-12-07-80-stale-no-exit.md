---
status: approved
issue: 80
spec: spec/2026-12-07-80-stale-no-exit.md
tiers:
  1: standard # regression test in an existing file with existing fixtures (launcher, setup modes)
  2: standard # deletes the idle exit; process lifetime, but only removes a path, and step 1's test checks it
  3: light    # docs and changelog
  4: light    # evidence in two plans' Deviations sections
  5: heavy    # deployment to three hosts and the live check (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-07-80-stale-no-exit.md
  - src/server.ts
  - test/server.test.ts
  - docs/tools.md
  - docs/security.md
  - docs/showcase.md
  - docs/onboarding.md
  - CHANGELOG.md
  - plan/2026-12-07-77-admission-binary.md   # Deviations only: #77 step 4 evidence
  - plan/2026-12-06-63-lifecycle-b.md        # Deviations only: #63 step 7 self-heal result
dependencies: []
---

# Plan: A stale server keeps serving under Claude Code

Worktree `/mnt/code/Source-home/GitHub/agent-mcp-sh`, branch
`fix/80-stale-no-exit`, base `origin/main` dfdbc29. The manager does every
step in this session; they are sequential, so there is no `coders:` handoff.

## Approved decisions (from the spec)

- **Delete the idle exit.** A stale server never exits on its own under any
  client. It keeps serving on its build, never refuses a run for being
  stale, and keeps its running runs.
- **Removed from `src/server.ts`:**
  - `RESPAWNING_CLIENTS`;
  - `respawning` (in `Context`, in `createServer` and in `serve`);
  - the client-name read in `calls.enter`, which loses its `envelope`
    parameter;
  - the `respawns` value and the "restarts on the new build" hint;
  - `maybeExit`, `report` and `reported`, the `setImmediate(maybeExit)` in
    `calls.leave`, and the `setInterval(maybeExit, …)` timer;
  - the `stale; waiting on …` stderr line.
- **Kept:**
  - `stale()` and its one-time log line;
  - `waitingOn()`, and the `server.waiting_on` field (now: what a reconnect
    would interrupt);
  - `staleTtlMs`, as the watcher's cache time;
  - `stop()`, for stdin close and the signals;
  - the elicitation check that reads client capabilities from the envelope.
- **One reconnect hint for every stale reply:** `hint: agent-mcp was
  upgraded; reconnect this client to use it (Claude Code: /mcp → agent-mcp
  → Reconnect)`.
- **Docs:** they stop promising a restart. Neither Claude Code 2.1.337 nor
  Codex 0.173.0 restarts an exited stdio server, so the owner reconnects
  after an upgrade.
- **No report to Anthropic** is filed here.
- **Evidence:** this PR records #77's step 4 results and #63's self-heal
  result in those plans' Deviations sections.

## Steps

1. **`test/server.test.ts`: the red test.**
   After the `launcher()` helper (around line 984), add a test named "a
   stale server keeps serving under Claude Code and never exits on its own
   (#80)". It loops `for (const mode of ["legacy", "auto"] as const)` and,
   for each:
   - `setup(t, { env, serve, mode, clientName: "claude-code" })`, using
     `launcher(t)` with `staleTtlMs: 100`;
   - a first `agents_list` (for `auto`, also the protocol-version assertion
     the test at 1022 uses, so a fallback to legacy can't pass both cases),
     then `upgrade()`, then `sleep(800)` with no call in flight;
   - assert `server.exited()` is false and stderr doesn't match `/exiting/`;
   - a further `agents_list` answers `server.stale: true`, and
     `server.text()` matches `/reconnect this client/`;
   - after another `sleep(800)`, the server still has not exited.
   → verify: `node --test --test-name-pattern="never exits on its own"
   test/server.test.ts` fails on dfdbc29, because the server exits. Record
   the red result under Deviations.
   Traps:
   - `setup`'s option names and `server.exited()`/`server.text()` are as
     used by the tests at 1003 and 1052; check them before writing.
   - `git stash` is denied: run the red check before step 2.
   - The Bash hook blocks command lines that contain the host-stop word;
     use script files and `git commit -F`.

2. **`src/server.ts` (lines on dfdbc29): delete the exit.**
   - Delete lines 31-32, `RESPAWNING_CLIENTS` and its comment.
   - `Context`: delete `respawning` (270-271). The `calls.enter` type at
     276 becomes `enter(id: unknown): void`; update its doc comment
     (273-274).
   - `createServer`: drop `respawning` from its arguments (306). At 352
     call `calls.enter(ctx.mcpReq.id)`. Delete `const respawns = …` (398)
     and pass no `respawns` at 414. In `counted` (602-605) call
     `calls.enter(id)`.
   - `fallbackText` (688): remove the `respawns` parameter. `reconnect`
     (712-714) becomes the single reconnect hint.
   - `serve`:
     - delete `envelopeRespawns` and `respawning` (827-832);
     - `enter(id)` drops its `envelope` parameter (834), and its name read
       (835-837) is deleted;
     - `let server` (852) is then written but never read: delete it and
       call `serveStdio(() => createServer(context), …)` (853);
     - in `leave` delete `setImmediate(maybeExit)` (846);
     - drop `respawning` from `context` (850);
     - delete the doc comment above `reported` (872), then `reported`,
       `report` and `maybeExit`, and the `setInterval(maybeExit, …)`
       (873-896).
   - Update the idle-exit explanations in comments at 263 (`waitingOn`) and
     600 (`counted`).
   - If `waitingOn`, `held`, `CLIENT_CAPABILITIES_META_KEY` or any import
     becomes unused, `tsc` will say so. Keep `waitingOn` and `held`,
     because `agents_list` reads them.
   - In `test/server.test.ts`:
     - delete the tests listed in the spec (991, 1014, 1022, 1031, 1039,
       1065, 1085, 1333) and the `exits()` helper and `EXITING`;
     - the kept tests at 1003, 1052 and 1099 use `EXITING` (1011, 1062,
       1107): replace each with `assert.doesNotMatch(server.stderr(),
       /exiting/)`, keeping their stderr check (a gap in the spec, recorded
       under Deviations);
     - update the idle-exit comments in the tests at 1274 and 1306;
     - in 1313, replace `await exits(server)` with `assert.equal(
       server.exited(), false)` and drop its stderr-line assertion (and
       the `lines`/`waiting` helpers if now unused);
     - update the comment in 1299;
     - in 1141, rename the test to "a stale reply carries the reconnect
       hint; runs_list says why it is empty while exiting (#80)" and
       assert only the reconnect hint.
   → verify:
     - step 1's test passes;
     - `npm run check` passes;
     - `grep -rnE "respawn|RESPAWNING_CLIENTS|maybeExit|stale and idle|EXITING" src test`
       exits 1 (no match).
   Traps:
   - `stop()` must still run on stdin end and close, and on SIGINT,
     SIGTERM and SIGHUP; the test at 595 covers stdin close.
   - Error text never echoes caller input.

3. **Docs** (lines on dfdbc29).
   - `docs/tools.md` 70-102 (102 tells readers to add a client to
     `RESPAWNING_CLIENTS`; delete that sentence):
     - `waiting_on` is what a stale server is still busy with (what a
       reconnect would interrupt);
     - delete the paragraph on exiting under Claude Code;
     - a stale server never exits on its own; reconnect (`/mcp` →
       agent-mcp → Reconnect) to load the new build;
     - Claude Code 2.1.337 and Codex 0.173.0 don't restart an exited
       stdio server.
   - `docs/security.md` 283-292: the same; delete the client-name bullet.
   - `docs/showcase.md` 484-506 (488 explains the exit): the per-client list becomes: Claude Code
     2.1.337 and Codex 0.173.0 keep the stale server; reconnect. Delete the
     #63 "being investigated" sentence.
   - `docs/onboarding.md` 409-423: the warning says to reconnect after an
     upgrade, with no restart claim and no "being investigated".
   - `CHANGELOG.md` under Unreleased: "A stale server no longer exits
     under Claude Code, which doesn't restart it (Claude Code 2.1.337). It
     keeps serving with `stale: true`; reconnect after an upgrade (#80)."
   → verify: `grep -rnE "restarts on the new build|stale and idle|being investigated|RESPAWNING_CLIENTS|respawn" docs`
   exits 1 (no match).
   Traps: no host names, user names or home paths in docs.

4. **Evidence (Deviations sections only).**
   - `plan/2026-12-07-77-admission-binary.md`: add a bullet "Step 4
     (2026-12-07)":
     - the deploy: agent-mcp PR #79 (dfdbc29), nixos_config 7d96657 on
       p620, razer and p510, with 0 failed units;
     - (a) passed: exit 1 and `{"state":"failed","reason":"binary_not_found","refused":true}`
       with no `gate`;
     - (b) failed: the stale server, after one `agents_list` (`stale:
       true`), exited as designed, but Claude Code 2.1.337 marked the
       server failed and dropped its tools until `/mcp` reconnect; filed
       as #80.
   - `plan/2026-12-06-63-lifecycle-b.md`: one bullet "Step 7 self-heal,
     live (2026-12-07)": the client is now recognized and the server exits
     idle, but Claude Code 2.1.337 doesn't restart it; the exit is removed
     in #80.
   → verify: `git diff origin/main -- plan/2026-12-07-77-admission-binary.md
   plan/2026-12-06-63-lifecycle-b.md` touches only lines after each
   `## Deviations` heading.

5. **Deploy and live check.**
   1. After the diff review and fixes: PR, CI, merge.
   The PR says "Refs #80", not "Closes": #80 closes only after the
      next-deploy check.
   2. Before the bump, record the deployed `agent-mcp` lock revision (the
      rollback target). Then, in a nixos worktree off `origin/main`, run
      `nix flake update agent-mcp` and record the candidate revision. Build
      the p620, razer and p510 toplevels; PR, CI, merge.
   3. Rebuild from `origin/main`. Record each host's active generation.
   4. Bus `read_new`, then the heads-up. Switch p620 (`nix-env --set`
      plus `AGENT_BUS_ANNOUNCED=1 switch`); razer and p510 with `nix copy`
      plus ssh.
   5. `systemctl --failed` on each host; bus "Done"; remove the worktree.
   → verify, live. The servers running during this deploy are still dfdbc29,
   which exits, so this deploy cannot show the fix:
     - **At this deploy:** after the switch, the owner reconnects each Claude
       Code session (`/mcp` → agent-mcp → Reconnect). One `agents_list`
       answers `stale: false` from the new build.
     - **At the next agent-mcp deploy** (the first that makes this build
       stale): record this session's server pid before the switch. Then:
       - one `agents_list` answers `stale: true` with the reconnect hint;
       - after at least 2 idle minutes, the same pid is still running;
       - wait at least 30 s after the switch (the staleness watcher's
         cache) before the first `agents_list`;
       - a second `agents_list` still answers, so Claude Code kept the
         tools;
       - the owner reconnects (`/mcp`), and `agents_list` answers
         `stale: false` from a new pid.
   - Record the pending check on #80, and close #63 now with a comment
     carrying the evidence.
   - Close #80 after the next-deploy check, with a comment carrying its
     result.
   - The evidence goes in issue comments only, not a further docs PR.
   Traps:
   - Subscription logins only.
   - p510 agent-mcp bumps are approved.
   - Announce on the bus before switching, and warn there that Claude Code
     sessions lose agent-mcp once more at this deploy until reconnected.
   - Never print secrets; no force-push.

## Tests

- `npm run check`: all pass; the new test fails on dfdbc29.
- The greps in steps 2 and 3 print nothing.
- The live check in step 5.

## Plan reviews

- **Codex (gpt-6.2-astra), NOT READY, 5 findings, all confirmed against the
  code and folded in:**
  1. Kept tests use `EXITING` (1011, 1062, 1107), which step 2 deletes.
     Fixed: direct `/exiting/` assertions. The spec listed both deleting
     the constant and keeping those tests unchanged.
  2. The live check stopped before the reconnect the spec requires, and
     "Closes #80" would close the issue at merge. Fixed: a 30 s wait for
     the watcher's cache, a reconnect with `stale: false` at the end, and
     "Refs #80" in the PR.
  3. Rollback recorded the candidate revision. Fixed: the pre-bump
     revision, plus reconnecting sessions after a rollback.
  4. The removal grep wasn't recursive, and missed `docs/tools.md:102`.
     Fixed: `grep -rnE`, exit status 1, and the docs line added.
  5. `let server` becomes write-only, `enter` keeps an unused parameter,
     and comments at 263, 600, 1274, 1306 and `showcase.md:488` describe
     the exit. Fixed in steps 2 and 3.

## Rollback

Before the bump, record the deployed `agent-mcp` revision in nixos_config's
`flake.lock` (the rollback target, not the candidate). Before the switch,
record each host's active generation.

- **A host misbehaves:** switch it back to its recorded generation, then
  check `systemctl --failed`.
- **The change is wrong:** revert the merge in agent-mcp, pin nixos_config
  back to the recorded pre-bump revision, and redeploy. Then reconnect the
  Claude Code sessions, so their servers load the restored build.

No state or config format changes.

## Deviations

- **Step 1 red, on dfdbc29's `src/server.ts`:** the new test fails at its
  first `exited()` check (`actual: true`) in the legacy Claude Code case: the
  stale server exits.
- **Step 2, a gap in the spec:** the kept tests at 1003, 1052 and 1099 used
  `EXITING`; they now assert `doesNotMatch(stderr, /exiting/)`, as the plan
  review asked. "agents_list says what keeps the server alive" is renamed to
  "… what the server is busy with". After step 2, `npm run check` passes:
  357 of 357 (8 exit tests deleted, 1 added), and the removal grep exits 1.
- **Diff review (Codex gpt-6.2-astra): NOT READY, 3 findings, all
  confirmed.**
  1. Three Unreleased CHANGELOG entries (#28, #63 PR A and B) still
     promised the exit. Fixed: they now describe what remains, and the docs
     grep in step 3 missed `CHANGELOG.md`.
  2. `docs/tools.md` said every reply carries the reconnect hint. Only
     `agents_list` and `run_start` do. Fixed.
  3. Step 4 also recorded #63's held-output live result, which the plan
     doesn't list. It's kept as a deviation: that result was the other
     pending step 7 record for #63, and it belongs in the same Deviations
     section.
