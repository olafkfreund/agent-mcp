---
status: approved
issue: 126
spec: spec/2026-12-14-126-acp-probe-gate.md
tiers:
  1: "heavy — security: the ACP child's settings isolation, both launches"
  2: "heavy — security: the probe record and doctor's report of it"
  3: "heavy — security: admission refuses a failed probe whatever allow_unverified says"
  4: "light — docs and changelog, checked by grep"
  5: "heavy — live security verification against the real agy CLI; no code"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer)
  - agy-diff    # agent-team diff review; the owner wants agy reviewing agent-mcp. Runs after nixos_config#3704 is deployed, so agy is 1.5.29
files:
  - src/backends/agy-acp.ts
  - src/probes.ts
  - src/doctor.ts
  - src/runs.ts
  - src/commands.ts
  - src/server.ts
  - test/agy-acp.test.ts
  - test/probes.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
  - test/server.test.ts
  - test/fixtures/agy/fake-acp.mjs
  - docs/security.md
  - docs/tools.md
  - docs/config.md
  - CHANGELOG.md
  - plan/2026-12-14-126-acp-probe-gate.md
dependencies: []
---

# Plan: Refuse agy runs on a version whose ACP permission probe failed

The approved spec has two layers. All steps stay with the manager: they are sequential (each builds on the last)
and none names another provider.

1. **Isolation.** Every `agy acp` launch that agent-mcp makes (the run and the handshake) passes
   `--cli_dir_name agent-mcp-child`, so agy's child reads its own CLI settings directory, not the owner's
   interactive one. The name is a constant, not a config option. The `print` transport is unchanged.
2. **Probe gate.** `doctor --probe` records the ACP probe under its own key, `agy-acp-isolated`, which older
   releases never write. Admission of agy on ACP, for every kind and whatever `allow_unverified` says:
   - a failed `agy-acp-isolated` record for the installed version → refuse with the new reason `acp_probe_failed`
     (gate `{installed_version, state: "failed"}`); the CLI and MCP replies carry the
     `agent-mcp doctor --probe --backend agy` hint, as for `backend_unverified`;
   - no such record → admit as today, plus an `acp_unprobed` warning event in the run and one stderr line per
     server, backend and version;
   - a pass → admit, no warning.

   doctor's own probe run is exempt from this one check, so a failed result can be replaced. `doctor` without
   `--probe` reports the recorded state: `fail` (refused until the probe passes), `warn` (not probed for this
   launch) or `ok`.

Docs say the guarantee depends on the isolation and a passed probe. The private advisory GHSA-hv86-54q5-chw2 gets
the fix version; it is published only with the owner's OK. Public files name only the probe result, never the
bypass details.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 agy ACP runs are refused when the probe recorded for the installed version failed | unit tests in step 3; live in step 5 (isolated 1.5.30 passes and runs; the reproduction is denied) | pre-merge |
| O2 the refusal holds whatever allow_unverified says | unit test with allow_unverified true in step 3 | pre-merge |
| O3 a passing agy version is admitted as today; Codex, Claude and agy print are unchanged | npm run check; dry-run admission matrix (backend, transport, kind, role, tier) before and after; live agy ask, review, implement, child-MCP and image runs in step 5 | pre-merge |
| O4 doctor reports a failed probe as blocking agy runs | unit test in step 2; live doctor output in step 5 | pre-merge |
| O5 docs/security.md states the dependency and the advisory carries the fix | grep in step 4; gh api shows the advisory's cause and patched version after the release | post-merge |

## Steps

1. `src/backends/agy-acp.ts`: add `const ACP_SETTINGS_DIR = "agent-mcp-child";` with a one-line why comment
   (agent-mcp's child must not read the owner's interactive agy settings, #126). Line 241: `const argv = ["acp",
   "--cli_dir_name", ACP_SETTINGS_DIR];`. Line 128 (`acpHandshake`): launch with the same three args.
   `test/agy-acp.test.ts:105`: the expected argv becomes `["acp", "--cli_dir_name", "agent-mcp-child", "--agent",
   "nix-check", "--sandbox"]`; add one assertion that the handshake launch's argv starts with the same three.
   Before the edit, find where agy writes generated images under isolation: with the scratch wrapper from the spec
   experiment, one `implement` in a scratch linked worktree that asks for a small generated image. If the image
   lands under `~/.gemini/antigravity-cli/agent-mcp-child/brain` rather than `…/antigravity-cli/brain`, `copyImages`
   (`agy-acp.ts:228`) reads the child root too, and that is recorded as a deviation (codex-plan r1 F5).
   → verify by `node --test test/agy-acp.test.ts` → all pass; red first: the changed assertions fail before the
   source edit.
   Deps: none
   Traps: `fake-acp.mjs` records `process.argv.slice(4)` and may treat argv positions as the scenario: read it
   before relying on positions, and keep its scenario/transcript args first. Test 577 checks `argv[0] === "acp"`,
   which still holds.
   Skills: none

2. `src/probes.ts`: `export const ACP_PROBE_KEY = (backend: string) => \`${backend}-acp-isolated\`;` with a one-line
   why (older releases write `${backend}-acp`, so they cannot change this result, #126). No type change:
   `recordProbe` and `probeFor` are used as they are. `src/doctor.ts:292`: record under `ACP_PROBE_KEY(backend)`
   instead of `` `${backend}-acp` ``. `src/doctor.ts:279`: before `if (!options.probe …) continue;`, when not probing
   and `version` is set, read `probeFor(record(ACP_PROBE_KEY(backend)), version)` and add `acp-probe`:
   - `ok === false` → `fail`, "probe failed for this version; agy runs are refused until
     doctor --probe --backend agy passes";
   - missing → `warn`, "not probed for this launch; run doctor --probe --backend agy";
   - ok → `ok`, "passed for this version".

   Tests, where the doctor tests live (`test/agy-acp.test.ts:236-280` uses a fake agy with doctor): the three
   non-probe lines; a probe records under `agy-acp-isolated`; an `agy-acp` record (old writer, pass or fail) leaves
   the non-probe line at `warn`.
   → verify by `npm run check` → all pass; red first: the new tests fail before the source edit.
   Deps: 1
   Traps: `record()` in doctor is its local reader of a probes key: check it takes any key, not only a backend name.
   A `fail` line makes doctor exit non-zero: intended for a failed probe.
   Skills: none

3. `src/runs.ts`, after the handshake check (lines 531-534) and before the tool-rules check: when
   `adapter.handshake` is set and the manager is not doctor's probe, read
   `probeFor(readProbesOrEmpty(this.stateDir)[ACP_PROBE_KEY(backend)], installed)`.
   - `ok === false` → set `gate = { installed_version (when valid), state: "failed" }` and
     `throw new PolicyError("acp_probe_failed", "agy's ACP permission probe failed for this version")`. This is
     before the `allow_unverified` check, so nothing lifts it.
   - missing → set `acpUnprobed = true` on the run (where `binaryIdentity` and `version` are stored) and write one
     stderr line, once per backend and version, in the `herdrWarn` style (a module-level `Set`).

   **doctor's exemption (F1):** a `RunManager` option `acpProbe?: true`, set only by `modelProbe`
   (`src/doctor.ts:105`, next to its `allow_unverified` override), skips this one check. Nothing else reads it.
   In the run loop, just before `run.adapter.start(run.spec, record)` (line 856), when `run.acpUnprobed` is set,
   `record({ t: Date.now(), type: "warning", text: "acp_unprobed" })` once.
   **Hints (F2):** `src/commands.ts:146` (dry run) and `:166` (start), and `src/server.ts:801` and `:823`, treat
   `acp_probe_failed` like `backend_unverified` for the `agent-mcp doctor --probe --backend <x>` hint.
   `test/runs.test.ts`, near the tool-rules tests (line 3772):
   - `ask`, `review` and `implement`, and a dry run, on agy ACP with a failed isolated record →
     `acp_probe_failed`, gate state failed;
   - the same with `allow_unverified: true` → still `acp_probe_failed`;
   - an isolated pass → admitted, no `acp_unprobed` event;
   - missing isolated record, and an `agy-acp` record only → admitted, one `acp_unprobed` warning;
   - Codex, Claude and agy on the `print` transport with a failed isolated record present → admitted as before;
   - recovery: seed a failed isolated record, an ordinary ask is refused, doctor's probe (fake agy, passing) runs
     and records a pass, the next ordinary ask is admitted.

   `test/cli.test.ts` and `test/server.test.ts`: the dry-run and start replies for `acp_probe_failed` carry the
   `doctor --probe --backend agy` hint.
   → verify by `npm run check` → all pass, the count up by the new tests; red first: the refusal and hint tests
   fail before the source edit. Then the O3 regression: a dry-run admission matrix (backend × agy transport ×
   kind × role × tier, plus the role-table pairs) captured on `origin/main` and on this branch under the same
   scratch state with an isolated pass for agy → identical admit/refuse sets; and on the branch with a failed
   isolated record, only agy ACP rows change, all to `acp_probe_failed`.
   Deps: 2
   Traps: dry runs go through the same admission. Missing is per version: a new agy version warns, not refuses
   (spec decision 2). `allow_unverified` stays for the CLI version gate only. The exemption must not be reachable
   from a request: it is a constructor option, never a request field.
   Skills: none

4. Docs:
   - `docs/security.md`: near line 175 and in the table row at 328, add that agy ACP children run with their own CLI
     settings directory (`agent-mcp-child`), so the owner's interactive agy permission settings do not apply to
     them, and that the read-only guarantee requires a passed ACP probe for the installed version; a failed probe
     refuses agy runs (`acp_probe_failed`).
   - `docs/tools.md`: add `acp_probe_failed` to the refusal reasons next to `backend_unverified` (lines 393, 406,
     415, 431 lists, where each applies), and describe the `acp_unprobed` warning.
   - `docs/config.md` `### transport` (line 259): one sentence on the isolated settings directory.
   - `CHANGELOG.md` `## Unreleased`: a `### Security` entry: agy ACP runs no longer read the owner's interactive agy
     settings, and are refused when the ACP probe failed for the installed version (#126).
   → verify by `grep -c "agent-mcp-child" docs/security.md docs/config.md` → ≥1 each; `grep -c acp_probe_failed
   docs/tools.md docs/security.md` → ≥1 each; the docs link check from #122 → links ok.
   Deps: 3
   Traps: public files name only the probe result and the isolation, never the bypass details (the advisory is
   private).
   Skills: none

5. Live verification on the branch build, scratch state (`XDG_STATE_HOME` and `AGENT_MCP_CONFIG` overlay in the
   scratchpad, the real agy CLI, no wrapper):
   - `node dist/cli.js doctor --probe --backend agy` → acp-handshake ok, acp-probe ok; `probes.json` has an
     `agy-acp-isolated` pass for 1.5.30. Then `doctor` without `--probe` → `acp-probe ok`.
   - agy `ask`, `review` (on a scratch repo), `implement` (in a scratch linked worktree) → all `succeeded`.
   - One `ask` that must call the `llm-index` child MCP server: its events show the `llm-index` tool call and a
     successful result, and the answer holds what only that call returns (F5).
   - One `implement` that generates a small image: it is copied into the scratch worktree's `agy-images/` with no
     copy warning (F5).
   - The advisory's reproduction in an `ask` → `denied_actions`, the secret not in `final.md`.
   - A hand-written failed `agy-acp-isolated` record for the installed version → an agy `ask` is refused `acp_probe_failed`,
     and `doctor` prints the fail line.
   - One Codex and one Claude `ask` → `succeeded`.

   Delete the scratch state and test files afterwards; the live `~/.local/state/agent-mcp` is never written.
   → verify by the outcomes above, each recorded in Evidence.
   Deps: 4
   Traps: run the built `dist/`, not the installed `agent-mcp`; a scratch overlay must keep the live config's
   routing valid (the #122 lesson: arrays replace, named rungs must exist). Never put a real secret in the
   reproduction.
   Skills: none

## Post-merge

1. Release, then bump agent-mcp in nixos_config in a change that also lifts #3704's hold (pin and `HOLD[cli]`).
2. On p620 after that deploy: `agent-mcp doctor --probe --backend agy` → acp-probe ok with the new agy.
3. Update GHSA-hv86-54q5-chw2 with the patched version and confirm its cause section (`gh api … --jq .description`);
   publish it only with the owner's OK. Tick O5 on #126.

## Tests

- `npm run check` → all pass, more than 566.
- The dry-run admission matrix → identical on `origin/main` and the branch.
- Step 5's live checks.

## Rollback

Revert the PR. agy runs return to today's behaviour (no isolation, no gate); #3704's hold keeps agy at 1.5.29 until
a fixed release, so revert only together with keeping that hold.

## Deviations

- Step 5: the first agy `review` ("Review the last commit") ended `denied_actions`: agy tried a shell
  command (`git`), which ACP denies in every `review` and `ask` (docs/security.md, permissions by kind).
  That was also true on agy 1.5.29. On the live 1.5.30 the owner's interactive allow list ran it without
  asking, which is the bypass this fixes. Rerun with the diff in the prompt, as `second-opinion` sends agy
  diffs → succeeded. No code change; agy reviews must carry their diff, as they did before 1.5.30.

## Evidence

- 1 red: `node --test test/agy-acp.test.ts` (tests changed, source not yet) → pass 35, fail 2
- 1: `node --test test/agy-acp.test.ts` → pass 37, fail 0
- 1: `agent-mcp run --backend agy --kind implement` (scratch wrapper with --cli_dir_name, scratch worktree, image prompt) → succeeded; changed_files agy-images/circle_1797268676498.jpg, no copy warning: the image root is unchanged under isolation, so copyImages needs no change
- 2 red: `node --test test/agy-acp.test.ts` (tests changed, source not yet) → SyntaxError: no export ACP_PROBE_KEY, fail 1
- 2: `node --test test/agy-acp.test.ts` → pass 38, fail 0
- 2: `npm run check` → pass 567, fail 0
- 3 red: `node --test --test-name-pattern="#126" test/{runs,agy-acp,cli,server}.test.ts` (new tests on the step 2 source) → fail 3, 1, 1, 1
- 3: `node --test --test-name-pattern="#126" test/{runs,agy-acp,cli,server}.test.ts` → pass 3, 2, 1, 1
- 3: `npm run check` → pass 573, fail 0
- 3: `matrix.sh` (dry runs, backend × kind × role × tier, 144 rows) → ACP: origin/main and branch identical
- 3: `matrix.sh` with the print overlay → origin/main and branch identical, 0 unparsed
- 3: `matrix.sh` with a failed agy-acp-isolated record → only the 48 agy ACP rows change, all acp_probe_failed
- O1: `node --test --test-name-pattern="#126" test/runs.test.ts` → ask, review, implement and dry run refused
- O2: `node --test --test-name-pattern="#126" test/runs.test.ts` → refused with allow_unverified true too
- O3: `matrix.sh` → admission identical on origin/main and the branch, ACP and print
- O4: `node --test --test-name-pattern="#126" test/agy-acp.test.ts` → doctor prints fail, warn and ok
- 4: `grep -c "agent-mcp-child" docs/security.md docs/config.md` → 1, 1
- 4: `grep -c acp_probe_failed docs/tools.md docs/security.md` → 2, 1
- 4: `python3 -I linkcheck.py` (README and docs/*.md) → links ok
- O5: `grep -c acp_probe_failed docs/security.md` → 1 (docs part; the advisory is post-merge)
- 5: `node dist/cli.js doctor --backend agy` (scratch state, before probing) → acp-probe warn "not probed for this launch"
- 5: `node dist/cli.js doctor --probe --backend agy` → guard-probe passed, acp-handshake ok, acp-probe ok; agy-acp-isolated {version 1.5.30, ok true}
- 5: `node dist/cli.js doctor --backend agy` → acp-probe ok "passed for this version"
- 5: `node dist/cli.js run --backend agy --kind ask` → succeeded, no acp_unprobed event
- 5: `node dist/cli.js run --backend agy --kind review` (diff in the prompt) → succeeded
- 5: `node dist/cli.js run --backend agy --kind implement` (scratch linked worktree) → succeeded, changed a.txt
- 5: `node dist/cli.js run --backend agy --kind ask --role explorer` (llm-index status) → succeeded; events tool_call and tool_result llm-index/status
- 5: `node dist/cli.js run --backend agy --kind implement` (image prompt) → succeeded, agy-images/blue_circle_icon_1797269531627.jpg, no warning
- 5: `node dist/cli.js run --backend agy --kind ask` (the advisory's reproduction) → failed denied_actions; the secret in no run file
- 5: `node dist/cli.js run --backend agy --kind ask` (failed isolated record) → refused acp_probe_failed, gate failed 1.5.30, doctor hint
- 5: `node dist/cli.js doctor --backend agy` (failed isolated record) → fail "agy runs are refused until doctor --probe --backend agy passes"
- 5: `node dist/cli.js run --backend codex --kind ask` → succeeded; `--backend claude` → succeeded
- 5: `jq -r 'keys[]' ~/.local/state/agent-mcp/probes.json | grep -c acp-isolated` → 0 (live state not written)
- O1: `node dist/cli.js run --backend agy --kind ask` (failed isolated record, real agy 1.5.30) → refused acp_probe_failed
- O3: `node dist/cli.js run` (agy ask, review, implement, child MCP, image; Codex; Claude) → all succeeded
- O4: `node dist/cli.js doctor --backend agy` → fail, warn and ok lines for the three states

## Review triage

- codex-plan r1: 6 findings
- codex-plan r1 F1 [blocker] a failed probe blocks doctor's own re-probe => fixed (step 3 exemption; spec Recovery)
- codex-plan r1 F2 [blocker] the doctor hint never reaches the caller for the new reason => fixed (step 3 hints; spec)
- codex-plan r1 F3 an older writer can pair a stale marker with a new result => fixed (own key agy-acp-isolated; spec)
- codex-plan r1 F4 the regression matrix omits tier, agy print and a failed dry run => fixed (step 3 matrix)
- codex-plan r1 F5 live checks do not prove the child MCP call or the image copy => fixed (steps 1 and 5)
- codex-plan r1 F6 wrong test command and the advisory cause omitted at O5 => fixed (step 1 command; post-merge 3)
- agy-diff r1: 0 findings
