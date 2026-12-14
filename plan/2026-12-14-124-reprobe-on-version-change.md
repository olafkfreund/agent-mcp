---
status: draft
issue: 124
spec: spec/2026-12-14-124-reprobe-on-version-change.md
coders:
  2: codex   # independent of step 1 (reads records only, own test file); the owner wants Codex coding on agent-mcp
tiers:
  1: "standard — new selection logic in doctor, with regression tests on today's output"
  2: "standard — a new read-only field and notice in agents_list, with tests"
  3: "light — docs and changelog, checked by grep and the link check"
  4: "heavy — replaces a host unit that spends model turns and files issues, in nixos_config"
  5: "heavy — live verification on p620 and razer after the deploy; no code"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer)
  - agy-diff    # agent-team diff review by a provider that implemented nothing here; the owner wants agy reviewing agent-mcp
files:
  - src/doctor.ts
  - src/commands.ts
  - src/server.ts
  - test/cli.test.ts
  - test/server.test.ts
  - docs/tools.md
  - docs/onboarding.md
  - CHANGELOG.md
  - plan/2026-12-14-124-reprobe-on-version-change.md
dependencies: []
---

# Plan: re-probe a backend by itself after its CLI version changes

Approved spec decisions, carried over:

- **`doctor --probe-if-changed`:** runs only the probes whose result for the installed version is missing: the
  model probe (not for the adapter's tested version, and not for a handshake backend), the guard probe (when
  `policy.guard_probe` names a command) and the isolated ACP probe (`ACP_PROBE_KEY`, handshake backends).
  - A recorded result, passed or failed, is never probed again in this mode. A disabled backend is skipped.
  - A probe that cannot run is `fail` with its reason, and nothing is recorded.
  - Output and exit codes are as for `doctor --probe`. `--json` adds `probed: [{ backend, version, probes }]`,
    where each probe is `{ kind, result }` and `result` is `ok`, `failed`, `not_run` or `skipped`.
  - `doctor` and `doctor --probe` without the flag are unchanged.
- **`agents_list`:** each backend gains `probes: { model, guard, acp? }`, each value `ok`, `failed`, `missing` or
  `not_needed`.
  - `model` is `not_needed` for the tested version and for a handshake backend. `guard` is `not_needed` without a
    guard command. `acp` appears only for a handshake backend.
  - When an enabled backend has `missing` or `failed`, `server.notice` names the backend and version and gives
    `agent-mcp doctor --probe-if-changed`, or `agent-mcp doctor --probe --backend <x>` for a failure.
  - The existing `doctor` field is unchanged.
- **nixos_config `agent-mcp-reprobe`:** an owner user unit replacing `agy-guard-probe-auto`.
  - It runs after Home Manager activation when any CLI version changed, and daily from a timer.
  - It runs `agy-guard-probe` first when `~/.cache/agy-implement/probed` does not name the installed agy version,
    at most once per version per day.
  - Then it runs `agent-mcp doctor --probe-if-changed --json`.
  - It opens one issue per host, backend and version, titled `<host>: <backend> <version> probe failed`, with the
    existing de-duplication, and posts one bus line. A later pass closes the issue.
  - It is hardened like the old unit, never fails activation, and is on where `dev.agentMcp` is on.
- **Docs:** `docs/tools.md` (the flag, `probes` and `notice`), `docs/onboarding.md` (one sentence) and
  `CHANGELOG.md`.

Steps 1 and 2 are independent (step 2 only reads records), so step 2 goes to Codex while the manager does step 1.
Steps 3 to 5 are sequential and stay with the manager.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 probes run by themselves after a version change | unit tests in step 1; the unit's journal and probes.json on p620 after the deploy in step 5 | post-merge |
| O2 a failing or unrunnable probe reaches the owner once | unit test in step 1; the forced failure in step 5 opens one issue and a pass closes it | post-merge |
| O3 a session sees a missing probe at once | unit tests in step 2 | pre-merge |
| O4 at most one turn per backend per version; disabled is skipped | unit tests in step 1; two unit runs in a row in step 5 | post-merge |
| O5 nothing that works today breaks | npm run check; the snapshot test of doctor output in step 1 (host builds are checked again in step 4) | pre-merge |

## Steps

1. `src/doctor.ts` and `src/commands.ts`: add `probeIfChanged?: boolean` to `DoctorOptions` (`src/doctor.ts:147`)
   and the `--probe-if-changed` flag to `doctorCommand` (`src/commands.ts:59`).
   - In the per-backend loop (`src/doctor.ts:198-330`), work out per probe whether to probe: `options.probe`, or
     `options.probeIfChanged` with that probe's record missing for `version`:
     - guard: `probeFor(record(backend), version)?.guard` undefined;
     - ACP: `probeFor(record(ACP_PROBE_KEY(backend)), version)?.ok` undefined;
     - model: `gateState(...)` is `unverified` and `version !== adapter.testedVersion`.
   - Use that wherever the code tests `options.probe` for that probe. Under `probeIfChanged`, the "not probed"
     outcomes (refused, unstarted, binary changed, earlier fail) are reported as `fail`, not `warn`.
   - Collect `probed` entries, and print them in `--json` as `{ checks, probed }`. Without the flag, `--json`
     stays `{ checks }`.
   - Tests in `test/cli.test.ts`, with the fake adapter and a scratch state dir:
     - (a) a missing record is probed and recorded;
     - (b) a recorded ok or failed result is not probed (no model turn: the fake counts turns);
     - (c) a new version is probed, and a downgrade to a recorded version is not;
     - (d) a disabled backend is skipped;
     - (e) an unrunnable probe is `fail`, records nothing and exits 1;
     - (f) a snapshot: `doctor` and `doctor --probe` lines and exit codes on a fixed state equal those on `main`.

   → verify by `node --test test/cli.test.ts` and `npm run check`.
   Deps: none.
   Traps: the probes file lock (`recordProbe`); the ACP record lives under `ACP_PROBE_KEY`, not `agy`;
   `modelProbe` spends a turn, so the tests must use the fake adapter, never a real CLI.
   Skills: none.
2. `src/server.ts`: in `agents_list` (`src/server.ts:499-536`), add `probes` to each backend and `notice` to
   `server`, by the rules above, from `readProbes(stateDir())` (already read there) and `ACP_PROBE_KEY`.
   - Extend the output schema (`src/server.ts:118-140`) with the two optional fields.
   - Tests in `test/server.test.ts`:
     - a missing guard result → `probes.guard: "missing"` and a `notice` with `--probe-if-changed`;
     - a failed ACP record → `acp: "failed"` and the `--probe --backend agy` notice;
     - everything recorded → no `notice`;
     - a disabled backend gives no notice.

   → verify by `node --test test/server.test.ts` and `npm run check`.
   Deps: none.
   Traps: the output schema is strict, so new fields must be declared; an unreadable probes file verifies
   nothing, so it counts as `missing`.
   Skills: none.
3. `docs/tools.md` (the doctor section and `agents_list`), `docs/onboarding.md` (step 2, "Check": one sentence on
   automatic re-probing where the nixos_config unit is installed) and `CHANGELOG.md` (Unreleased).
   → verify by `grep -n "probe-if-changed" docs/tools.md docs/onboarding.md CHANGELOG.md` and the link check.
   Deps: 1, 2.
   Traps: none.
   Skills: none.
4. nixos_config, in a worktree on branch `feat/agent-mcp-reprobe` (no issue number in the name, so CI's plan
   check does not look for a nixos_config plan), after this PR is merged:
   - bump `agent-mcp` (`nix flake update agent-mcp`);
   - add `home/development/agent-mcp-reprobe.sh` and its unit and activation in `home/development/agent-mcp.nix`,
     with the hardening of the old unit (`NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`,
     `ReadWritePaths` for `%h` and `%t`) and a daily timer;
   - remove `agy-guard-probe-auto` from `home/development/antigravity-config.nix`. Keep the `autoProbe` option as
     the switch for the new unit, so host settings still apply.

   The PR links this plan.
   → verify by `shellcheck home/development/agent-mcp-reprobe.sh`, `nix build` of the p620 and razer toplevels,
   and CI.
   Deps: 1, 2, 3, and this PR merged.
   Traps:
   - the agent-mcp patches in nixos_config must still apply after the bump;
   - name the branch without an issue number;
   - `gh` runs as the owner;
   - never include secrets in an issue body.

   Skills: nixos-standards.
5. Live, after the nixos_config PR is merged and deployed to p620 and razer with the bus steps:
   - (a) the unit ran after activation; the journal shows `--probe-if-changed`; `probes.json` has records for
     the installed versions;
   - (b) a second run spends no turn;
   - (c) a forced failure (a scratch agent-mcp config pointing one backend at a missing binary, run through the
     unit's script with that config) opens one issue and posts once; a second run opens no new issue; restoring
     the config and running again closes it;
   - (d) `agents_list` in a fresh session shows `probes` and no `notice`.

   → verify by the outputs above, recorded as evidence.
   Deps: 4.
   Traps: the forced failure must use a scratch config, never the live one; p510 only with the owner's OK.
   Skills: none.

## Post-merge

1. Step 4 (nixos_config PR), merged by the owner, then step 5.
2. Tick O1, O2 and O4 on #124 with step 5's evidence, then close it.

## Tests

- `node --test test/cli.test.ts test/server.test.ts` → all pass.
- `npm run check` → all pass, 0 fail.
- nixos_config: `shellcheck`, `nix build` of the p620 and razer toplevels, and CI → pass.

## Rollback

- agent-mcp: revert the PR. The flag and fields are additive, so callers that ignore them are unaffected.
- nixos_config: revert the step 4 PR, which restores `agy-guard-probe-auto`, and deploy.

## Deviations

None yet.

## Evidence

## Review triage
