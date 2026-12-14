---
status: draft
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
  - test/agy-acp.test.ts
  - test/probes.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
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
2. **Probe gate.** `doctor --probe` records the ACP probe with the marker `acp: "isolated-1"` in the `agy-acp`
   entry for the version. Admission of agy on ACP, for every kind and whatever `allow_unverified` says:
   - a marked failed record → refuse with the new reason `acp_probe_failed` (gate `{installed_version, state:
     "failed"}`, message naming `agent-mcp doctor --probe --backend agy`);
   - a missing or unmarked record → admit as today, plus an `acp_unprobed` warning event in the run and one stderr
     line per server, backend and version;
   - a marked pass → admit, no warning.

   `doctor` without `--probe` reports the recorded state: `fail` (refused until the probe passes), `warn` (not probed
   for this launch) or `ok`.

Docs say the guarantee depends on the isolation and a passed probe. The private advisory GHSA-hv86-54q5-chw2 gets
the fix version; it is published only with the owner's OK. Public files name only the probe result, never the
bypass details.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 agy ACP runs are refused when the probe recorded for the installed version failed | unit tests in step 3; live in step 5 (isolated 1.5.30 passes and runs; the reproduction is denied) | pre-merge |
| O2 the refusal holds whatever allow_unverified says | unit test with allow_unverified true in step 3 | pre-merge |
| O3 a passing agy version is admitted as today; Codex, Claude and agy print are unchanged | npm run check; dry-run admission matrix before and after; live agy ask, review, implement and child-MCP runs in step 5 | pre-merge |
| O4 doctor reports a failed probe as blocking agy runs | unit test in step 2; live doctor output in step 5 | pre-merge |
| O5 docs/security.md states the dependency and the advisory carries the fix | grep in step 4; gh api on the advisory after the release | post-merge |

## Steps

1. `src/backends/agy-acp.ts`: add `const ACP_SETTINGS_DIR = "agent-mcp-child";` with a one-line why comment
   (agent-mcp's child must not read the owner's interactive agy settings, #126). Line 241: `const argv = ["acp",
   "--cli_dir_name", ACP_SETTINGS_DIR];`. Line 128 (`acpHandshake`): launch with the same three args.
   `test/agy-acp.test.ts:105`: the expected argv becomes `["acp", "--cli_dir_name", "agent-mcp-child", "--agent",
   "nix-check", "--sandbox"]`; add one assertion that the handshake launch's argv starts with the same three.
   → verify by `npm run build && node --test dist/test/agy-acp.test.js` (or the repo's single-file test command) →
   all pass; red first: the changed assertions fail before the source edit.
   Deps: none
   Traps: `fake-acp.mjs` records `process.argv.slice(4)` and may treat argv positions as the scenario: read it
   before relying on positions, and keep its scenario/transcript args first. Test 577 checks `argv[0] === "acp"`,
   which still holds.
   Skills: none

2. `src/probes.ts`: `VersionProbe` and `BackendProbe` gain `acp?: string`. `recordProbe`'s `changes` accepts
   `"ok" | "guard" | "acp"`, and `acp` is copied into the version entry like `ok`. `probeFor` returns `acp`.
   `clean()` keeps it (it already copies records as they are). `src/doctor.ts:292`: record
   `{ ok: result.passed, acp: ACP_PROBE_MARK }`, with `export const ACP_PROBE_MARK = "isolated-1"` in `probes.ts`.
   `src/doctor.ts:279`: before `if (!options.probe …) continue;`, when not probing and `version` is set, read
   `probeFor(record("agy-acp"), version)` and add `acp-probe`:
   - marked and `ok === false` → `fail`, "probe failed for this version; agy runs are refused until
     doctor --probe --backend agy passes";
   - missing or unmarked → `warn`, "not probed for this launch; run doctor --probe --backend agy";
   - marked and ok → `ok`, "passed for this version".

   `test/probes.test.ts`: the marker round-trips through `recordProbe`/`readProbes`/`probeFor`, and an older record
   without it reads back with `acp` undefined. A doctor test (where the doctor tests live, `test/cli.test.ts` or
   `test/agy-acp.test.ts`) covers the three non-probe lines.
   → verify by `npm run check` → all pass; red first: the new tests fail before the source edit.
   Deps: 1
   Traps: the doctor key is `${backend}-acp`, i.e. `agy-acp`; `record()` in doctor is its local reader, use it.
   `doctor` exit status: a `fail` line already makes doctor exit non-zero; that is intended for a failed probe.
   Skills: none

3. `src/runs.ts`, after the handshake check (line 531-534) and before the tool-rules check: when
   `adapter.handshake` is set, read `probeFor(readProbesOrEmpty(this.stateDir)[`${backend}-acp`], installed)`.
   - `acp === ACP_PROBE_MARK && ok === false` → set `gate = { installed_version (when valid), state: "failed" }`
     and `throw new PolicyError("acp_probe_failed", "agy's ACP permission probe failed for this version; run
     agent-mcp doctor --probe --backend agy")`. This is before the `allow_unverified` check, so nothing lifts it.
   - missing or unmarked → set `acpUnprobed = true` on the run (where `binaryIdentity` and `version` are stored) and
     write one stderr line, once per backend and version, in the `herdrWarn` style (a module-level `Set`).
   In the run loop, just before `run.adapter.start(run.spec, record)` (line 856), when `run.acpUnprobed` is set and
   not yet emitted, `record({ t: Date.now(), type: "warning", text: "acp_unprobed" })` once.
   `test/runs.test.ts`, near the tool-rules tests (line 3772):
   - `ask`, `review` and `implement` on agy ACP with a marked failed record → `acp_probe_failed`, gate state failed;
   - the same with `allow_unverified: true` → still `acp_probe_failed`;
   - a marked pass → admitted, no `acp_unprobed` event;
   - missing and unmarked records → admitted, events include one `acp_unprobed` warning;
   - Codex and Claude with an `agy-acp` failed record present → admitted as before.
   → verify by `npm run check` → all pass, the count up by the new tests; red first: the refusal tests fail before
   the source edit. Then the O3 regression: a dry-run admission matrix (backend × kind × role, plus the role-table
   pairs) captured on `origin/main` and on this branch, under the same scratch state with a marked pass for agy
   → identical admit/refuse sets.
   Deps: 2
   Traps: dry runs go through the same admission; a dry run with a failed record refuses too (intended). Unprobed
   is per version: a new agy version with no record warns, not refuses (spec decision 2). `allow_unverified` stays
   for the CLI version gate only.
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
   - `node dist/cli.js doctor --probe --backend agy` → acp-handshake ok, acp-probe ok; `probes.json` has
     `acp: "isolated-1"` for 1.5.30. Then `doctor` without `--probe` → `acp-probe ok`.
   - agy `ask`, `review` (on a scratch repo), `implement` (in a scratch linked worktree) → all `succeeded`; one
     `ask` that calls the `llm-index` child MCP server → `succeeded`.
   - The advisory's reproduction in an `ask` → `denied_actions`, the secret not in `final.md`.
   - A hand-written marked failed record for the installed version → an agy `ask` is refused `acp_probe_failed`,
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
3. Update GHSA-hv86-54q5-chw2 with the patched version; publish it only with the owner's OK. Tick O5 on #126.

## Tests

- `npm run check` → all pass, more than 566.
- The dry-run admission matrix → identical on `origin/main` and the branch.
- Step 5's live checks.

## Rollback

Revert the PR. agy runs return to today's behaviour (no isolation, no gate); #3704's hold keeps agy at 1.5.29 until
a fixed release, so revert only together with keeping that hold.

## Deviations

None yet.

## Evidence

## Review triage
