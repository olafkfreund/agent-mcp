---
status: approved
issue: 124
spec: spec/2026-12-14-124-reprobe-on-version-change.md
coders:
  2: codex   # independent of step 1 (reads records only, own test file); the owner wants Codex coding on agent-mcp
tiers:
  1: "heavy — concurrency: two callers must not spend two turns; also new selection logic in doctor"
  2: "standard — a new read-only field and notice in agents_list, structured and text, with tests"
  3: "light — docs, CLI usage text and changelog, checked by per-file greps and the link check"
  4: "heavy — replaces a host unit that spends model turns and files issues, in nixos_config"
  5: "heavy — live verification on p620 and razer after the deploy; no code"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer)
  - agy-diff    # agent-team diff review by a provider that implemented nothing here; the owner wants agy reviewing
files:
  - src/doctor.ts
  - src/probes.ts
  - src/commands.ts
  - src/cli.ts
  - src/server.ts
  - test/cli.test.ts
  - test/probes.test.ts
  - test/server.test.ts
  - docs/install.md
  - docs/tools.md
  - docs/onboarding.md
  - CHANGELOG.md
  - plan/2026-12-14-124-reprobe-on-version-change.md
dependencies: []
---

# Plan: re-probe a backend by itself after its CLI version changes

Approved spec decisions, carried over, with the details Codex's plan review (r1) asked for:

- **`doctor --probe-if-changed`:** it runs only the probes whose result for the installed version is missing.
  - The model probe: not for the adapter's tested version, and not for a handshake backend.
  - The guard probe: when `policy.guard_probe` names a command. A guard result counts only when it names this
    version: the `versions` entry for it, or a legacy top-level `guard` whose own `version` matches.
  - The isolated ACP probe (`ACP_PROBE_KEY`), for handshake backends.
  - A record evicted from the eight-version store counts as missing.
- **Results:**
  - A recorded result, passed or failed, is never probed again in this mode.
  - A probe that **cannot run** is reported `fail` with its reason and records nothing, so a later call retries.
    That covers a refusal, a run that did not start, a binary that changed, a model turn that ends `quota_exhausted`,
    `auth_required` or `backend_failed`, a guard command that cannot launch (a spawn error, as opposed to a
    non-zero exit), and a backend with no readable version. Only a completed probe records a result, as today.
  - A disabled backend keeps today's check line, `backend warn disabled in config`. The check type has no `skip`,
    so the spec's "reported as skip" appears in `probed`.
- **One turn at a time:** a per-backend lock, `probe-<backend>.lock`, is taken before the record is read and held
  until the result is written. It uses the same mkdir lock and stale expiry as `probes.json.lock`. A second caller
  that finds it held does not probe: it reports `fail` ("another probe is running") and spends nothing. At most
  one turn is spent per backend per version change. An evicted version counts as a change.
- **Output:**
  - The check lines and exit codes are as for `doctor --probe`: 1 when any check fails, else 0.
  - `--json` adds `probed: [{ backend, version, result, probes: [{ kind, result }] }]`. Here `version` is `null`
    when unknown, and `result` is `probed`, `not_run` or `skipped`. Each probe's `result` is `ok`, `failed`,
    `not_run` or `recorded`.
  - `doctor` and `doctor --probe` without the flag are unchanged.
- **`agents_list`:**
  - Every returned backend gets `probes: { model, guard, acp? }`, each value `ok`, `failed`, `missing` or
    `not_needed`. `probes` is required; `acp` appears only for handshake backends. The rules are as above, with
    `not_needed` for a tested version, for a handshake backend's model, and for a missing guard command.
  - When an enabled backend has `missing` or `failed`, `server.notice` is set. It names the backend and version and
    gives `agent-mcp doctor --probe-if-changed`, or `agent-mcp doctor --probe --backend <x>` for a failure.
  - The notice is also a line in the text answer (`fallbackText`). The `doctor` field and the reconnect hint are
    unchanged.
- **nixos_config `agent-mcp-reprobe`:** an owner user unit replacing `agy-guard-probe-auto`.
  - It is on when `dev.agentMcp && autoProbe` (`autoProbe` defaults to true, as today).
  - It is queued `--no-block` after Home Manager activation when a CLI version changed, never failing activation,
    and runs daily from a timer.
  - It runs `agy-guard-probe` only when agy is enabled in agent-mcp's config and the marker does not name the
    installed version, at most once per version per day.
  - Then it runs `agent-mcp doctor --probe-if-changed --json`.
  - For each failed or `not_run` backend, it opens one issue per host, backend and version, titled
    `<host>: <backend> <version|unknown> probe failed`, with the existing de-duplication. The issue carries the
    check lines and the repair command. It posts one bus line per new issue, with the identity
    `agent-mcp-reprobe-<host>`, through the `agent-bus-mcp` package as `modules/nix/guarded-upgrade.nix:76` does.
  - A later run where that backend passes closes every open issue with the `<host>: <backend> ` prefix, with the
    passing output.
  - If gh or the bus is unavailable, it writes the report to the journal, and the next run tries again.
- **Docs:**
  - `docs/install.md` (doctor section) and the `src/cli.ts` usage text: the flag.
  - `docs/tools.md` (`agents_list`): `probes` and `notice`.
  - `docs/onboarding.md`: automatic re-probing where the nixos_config unit is installed, and the manual command
    elsewhere.
  - `CHANGELOG.md`.

Steps 1 and 2 are independent (step 2 only reads records), so step 2 goes to Codex while the manager does step 1.
Steps 3 to 5 are sequential and stay with the manager.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 probes run by themselves after a version change | step 1 tests; step 5: version changed, record absent before, present after, no command typed | post-merge |
| O2 a failing or unrunnable probe reaches the owner once | step 1 tests; step 4 script test; step 5 forced failure: one issue, one post, closed on pass | post-merge |
| O3 a session sees a missing probe at once | step 2 tests, structured and text | pre-merge |
| O4 at most one turn per backend per version; disabled is skipped | step 1 tests incl. concurrency; step 5: one turn across two runs | post-merge |
| O5 nothing that works today breaks | npm run check and the step 1 snapshot; step 4 host builds and CI | post-merge |

## Steps

1. `src/probes.ts`, `src/doctor.ts`, `src/commands.ts`:
   - `src/probes.ts`: export `withProbeLock(stateDir, backend, task)` (per-backend mkdir lock, the same stale
     expiry as `locked`) and `guardFor(record, version)`, which returns a guard result only when it names
     `version`. `doctor`'s existing stale check (`src/doctor.ts:255-260`) uses `guardFor` too, so its output is
     unchanged.
   - `src/doctor.ts`: add `probeIfChanged?: boolean` to `DoctorOptions` (`:147`). In the per-backend loop
     (`:198-330`), decide per probe as described above. Under `probeIfChanged`:
     - wrap the decision and the probe in `withProbeLock`;
     - classify cannot-run outcomes as `fail` with no record (guard: spawn error versus non-zero exit, from
       `exec`'s rejection; model: `refused`, `unstarted`, `binary_changed`, and the reasons `quota_exhausted`,
       `auth_required`, `backend_failed`);
     - collect `probed`.

     `--probe` keeps today's recording.
   - `src/commands.ts:59`: the `--probe-if-changed` flag. `--json` prints `{ checks, probed }` only with the flag.
   - Tests, using the fake adapter (it counts turns) and a scratch state dir:
     - `test/cli.test.ts`, each through the CLI with `--json` and the exit status, and with `--backend`:
       - (a) a missing record is probed and recorded;
       - (b) recorded ok and recorded failed are not probed: 0 turns;
       - (c) a new version is probed; a downgrade to a recorded version is not; to an evicted version it is;
       - (d) a disabled backend gives the warn line and `probed` `skipped`;
       - (e) `quota_exhausted` and a guard command that cannot launch give exit 1, `not_run`, no record, then a
         later call that succeeds records it;
       - (f) an unreadable version gives `version: null`, `not_run` and exit 1;
       - (g) a legacy record (top-level guard for an older version, model ok for this one) probes the guard only,
         with 0 model turns;
       - (h) two overlapping calls on one missing record spend 1 turn: one probes, the other reports "another probe
         is running";
       - (i) a snapshot: text, JSON and exit status of `doctor` and `doctor --probe` on fixed passing and failing
         states equal `main`'s.
     - `test/probes.test.ts`: `withProbeLock` exclusion and stale expiry; `guardFor` on legacy and per-version
       records.

   → verify by `node --test test/cli.test.ts test/probes.test.ts` and `npm run check`.
   - 1 red: tests (a), (e), (g) and (h) fail before the source change.

   Deps: none.
   Traps:
   - `recordProbe` takes `probes.json.lock` itself, so do not hold that lock across a turn; the new per-backend
     lock is separate.
   - The ACP record lives under `ACP_PROBE_KEY`.
   - Never a real CLI in tests.

   Skills: none.
2. `src/server.ts`:
   - Every returned backend in `agents_list` (`:499-536`) gets `probes`, and `server` gets `notice`, by the rules
     above. It reads `readProbes(stateDir())`, already read there; an unreadable file means `missing`. Use
     `guardFor` from step 1 if it is merged first, else the same rule inline.
   - The output schema (`:118-140`) gets `probes` required and `notice` optional.
   - `fallbackText` (`:762-794`) adds the notice as a line before the reconnect hint.
   - Tests in `test/server.test.ts`, checking both the structured and the text answer:
     - a missing guard → `guard: "missing"` and a notice with `--probe-if-changed`, the backend and the version;
     - a failed ACP record → `acp: "failed"` and the `--probe --backend agy` notice;
     - everything recorded → no notice, and `probes` still present;
     - a disabled backend → no notice;
     - a stale server → the reconnect hint and the `doctor` field are unchanged.

   → verify by `node --test test/server.test.ts` and `npm run check`.
   Deps: none.
   Traps: the output schema is strict.
   Skills: none.
3. Docs and usage:
   - `src/cli.ts:17`: `doctor [--backend X] [--json] [--probe | --probe-if-changed]`, plus one line of help;
   - `docs/install.md` (doctor section, near `:52`): the flag, what it probes, and that it never repeats a recorded
     result;
   - `docs/tools.md` (`agents_list`): `probes` and `notice`;
   - `docs/onboarding.md` (step 2, "Check"): automatic re-probing where the nixos_config unit is installed, and
     `agent-mcp doctor --probe-if-changed` by hand elsewhere;
   - `CHANGELOG.md` (Unreleased).

   → verify by `agent-mcp --help` (built) showing the flag, and for each of `docs/install.md`, `docs/onboarding.md`
   and `CHANGELOG.md` separately, `grep -c "probe-if-changed" <file>` ≥ 1. Also `grep -c '"notice"\|notice'
   docs/tools.md` ≥ 1 and the link check.
   Deps: 1, 2.
   Traps: none.
   Skills: none.
4. nixos_config, in a worktree on branch `feat/agent-mcp-reprobe` (no issue number, so CI's plan check does not
   look for a nixos_config plan), after this PR is merged:
   - bump `agent-mcp`;
   - add `home/development/agent-mcp-reprobe.sh`, and its unit, timer and activation in
     `home/development/agent-mcp.nix`, enabled by `dev.agentMcp && autoProbe`, with the old unit's hardening;
   - remove `agy-guard-probe-auto` from `home/development/antigravity-config.nix` and keep its `autoProbe` option;
   - add `home/development/agent-mcp-reprobe-test.sh`. It runs the script with fake `agent-mcp`,
     `agy-guard-probe`, `gh` and bus commands on `PATH`, and asserts:
     - activation queues without blocking and exits 0 when `systemctl` fails;
     - a failure opens one issue with the repair command and one bus line;
     - a second failure opens nothing and posts nothing;
     - a pass closes the issue with the passing output;
     - with `gh` or the bus failing, the report is in the journal output and the run exits 0;
     - agy disabled → no `agy-guard-probe` call;
     - the marker already current → no `agy-guard-probe` call.

   The PR links this plan.
   → verify by `shellcheck` on both scripts, `bash home/development/agent-mcp-reprobe-test.sh` → all pass, `nix
   build` of the p620 and razer toplevels, and CI.
   Deps: 1, 2, 3, and this PR merged.
   Traps:
   - the agent-mcp patches in nixos_config must still apply;
   - the owner must be able to read what the bus package needs. If not, drop the bus line, keep the issue, and
     record a deviation;
   - no secrets in an issue body.

   Skills: nixos-standards.
5. Live, after the step 4 PR is merged and deployed to p620 and razer with the bus steps:
   - (a) before the deploy, record the CLI versions and that `probes.json` lacks a record for the version the
     deploy brings (the agent-mcp bump changes no CLI, so force one: remove the current version's records for one
     backend from a copy, and run the unit with that scratch state);
   - (b) after the unit runs, the record is present and the journal shows the probe, with no command typed;
   - (c) a second run: `agent-mcp runs list` shows no new probe run, so one turn in total;
   - (d) a downgrade case: a scratch state with a record for version A only, the fake version set to A, gives 0
     turns; with version B, unrecorded, it gives 1 turn;
   - (e) a forced failure: a scratch agent-mcp config with one backend pointed at a missing binary, run through the
     unit's script, opens one issue and one bus line; a second run adds none; restoring the config closes the
     issue;
   - (f) a fresh session's `agents_list` shows `probes` and no `notice`.

   → verify by the outputs above, recorded as evidence.
   Deps: 4.
   Traps: scratch state and config only, never the live ones; p510 only with the owner's OK.
   Skills: none.

## Post-merge

1. Steps 4 and 5. The owner merges the step 4 PR.
2. Tick O1, O2, O4 and O5 on #124 with steps 4 and 5's evidence, then close it.

## Tests

- `node --test test/cli.test.ts test/probes.test.ts test/server.test.ts` → all pass.
- `npm run check` → all pass, 0 fail.
- nixos_config: `shellcheck`, the script test, the p620 and razer toplevel builds, and CI → pass.

## Rollback

- agent-mcp: revert the PR. The flag and fields are additive.
- nixos_config: revert the step 4 PR, which restores `agy-guard-probe-auto`, and deploy.

## Deviations

- Step 1: the lock is `tryProbeLock(stateDir, backend)`, which returns a release, not `withProbeLock(..., task)`: the
  probes sit at three places in doctor's backend loop, so doctor holds the lock across them and releases it in a
  `finally`.
- Step 1: the probe lock is touched every 20 s while held, since a turn outlasts the 60 s stale expiry; a second
  caller still never waits.
- Step 1: "cannot run" also covers `backend_unavailable` and `timed_out`, which say nothing about the version either.
- Step 1: tests (a)-(h) call `doctor()` with the counting fake adapter and assert the same `probed` array the CLI
  prints; the CLI test covers the flag, `--json` shape, `--backend` and exit status. (i) compares `doctor --json`
  with and without the flag on one state, and the existing doctor tests keep `doctor` and `--probe` unchanged.
- Step 2 (Codex): the manager replaced Codex's inline guard rule with `guardFor` from step 1, and leaves a backend
  whose version cannot be read out of the notice, so a host without that CLI gets no permanent notice.

- Step 4 (nixos_config #3722, merged as 17b09329d): the unit runs `doctor --probe-if-changed` per backend
  (`--backend <x>`), so each backend gets its own exit status, issue and repair line.
- Step 4: the repair line says `doctor --probe` for a failure found now or recorded earlier, else
  `--probe-if-changed`; the first live run gave the wrong one for a recorded failure, fixed with a test.
- Step 4: its diff review was by Codex (run d704b4fa, NOT READY, 6 findings), since the manager implemented it; all
  fixed in nixos_config ef7c7c166: `agy-guard-probe` runs with `AGY_PROBE_NO_ISSUE=1`; a disabled backend closes
  nothing; an open issue's body is updated when the repair changes; empty doctor output gives `unknown`; the
  `agent` account gets no bus line; the bus line is sent once, with the issue (the docs no longer promise a retry).
- Step 5 (e): besides the missing binary, a recorded failure was also forced. Test issues are titled with the host
  label `p620-scratch` (nixos_config #3725, #3726, both closed by the run that passed).

## Evidence

- 1: `node --test test/cli.test.ts test/probes.test.ts` (probe-if-changed, tryProbeLock, guardFor) → 6 new tests pass
- 1 red: `node --test --test-name-pattern="probe-if-changed|tryProbeLock|guardFor" test/cli.test.ts test/probes.test.ts` → fail 2 (SyntaxError: no export named 'guardFor') on the source before the change
- 1: `npm run check` → 580 tests, 580 pass, 0 fail
- 2: agent-mcp run dfc6e3ff (codex, tier standard, gpt-6.2-sol) → succeeded
- 2: `node --test test/server.test.ts` → 64 pass, 0 fail
- 2: `npm run check` → 580 tests, 580 pass, 0 fail
- O3: `node --test test/server.test.ts` → 64 pass, 0 fail
- 3: `node src/cli.ts --help | grep -c probe-if-changed` → 1
- 3: `grep -c probe-if-changed docs/install.md docs/onboarding.md CHANGELOG.md` → 1 each; `grep -c notice docs/tools.md` → 2
- 3: `link check` → links ok
- 1: `npm run check` (after the agy-diff r1 fixes) → 581 tests, 581 pass, 0 fail

- 4: nixos_config 17b09329d (PR #3722)
- 4: `bash home/development/agent-mcp-reprobe.test.sh` → all passed (24 cases); `shellcheck` on both scripts → clean
- 4 red: `bash agent-mcp-reprobe.test.sh` against the script before the review fixes → 4 failed
- 4: `nix build` of the p620 and razer toplevels → both exit 0; PR #3722 CI → all checks pass
- 5: p620 and razer switched to 17b09329d → 0 failed units each; `journalctl --user -u agent-mcp-reprobe` on each
  → queued by activation, claude, codex, agy ok; `systemctl --user list-timers agent-mcp-reprobe.timer` → daily
- 5 red: `AGENT_MCP_CONFIG=<codex binary missing> agent-mcp-reprobe run` → codex unknown failed (1), issue filed
- O1: `agent-mcp-reprobe run` with the codex 0.177.4 record removed (scratch) → before none, after a 0.177.4 record
- O2: forced failure through the deployed script → one issue (#3726), one bus line; second run → "already open";
  restored config → "closed #3726: codex passes"
- O4: second run → record `at` unchanged; back to a recorded version → `at` unchanged (no turn)
- 5: (f) fresh `agent-mcp serve` `agents_list` → probes for codex, agy, claude all ok or not_needed, notice null
- O5: Codex and agy asks via agent-mcp (runs 4157c6c7, d9a33aee) → succeeded; both hosts 0 failed units

## Review triage

- codex-plan r1: 8 findings
- codex-plan r1 F1 [blocker] an unrunnable probe (quota, guard launch failure) would be recorded failed and never retried => fixed (plan: cannot-run classes, test e)
- codex-plan r1 F2 [blocker] two automatic callers can spend two turns on one missing result => fixed (plan: per-backend probe lock, test h; eviction counts as a change)
- codex-plan r1 F3 the notice misses the text answer; probes should be required => fixed (plan step 2: fallbackText, schema, both representations tested)
- codex-plan r1 F4 the guard predicate accepts a stale legacy guard => fixed (plan: guardFor requires the version, test g)
- codex-plan r1 F5 unknown version and disabled backends have no defined JSON or issue identity => fixed (plan: version null, `unknown` in the title, prefix-based close, test d and f)
- codex-plan r1 F6 step 4 cannot show activation, disabled agy, outage and duplicate behaviour => fixed (plan step 4: script test with fakes, effective enablement)
- codex-plan r1 F7 the evidence would not prove O1, O4 or O5 => fixed (plan step 5 a-d; O5 moved to post-merge)
- codex-plan r1 F8 CLI usage and doctor docs are outside the plan; the grep is too weak => fixed (plan step 3: src/cli.ts, docs/install.md, per-file greps)
- agy-diff r1: not obtained (agy run ba8c4c55 failed: denied_actions, empty answer; it tried a shell command)
- agy-diff r2: 4 findings
- agy-diff r2 F1 [blocker] a throw while the probe lock is held leaks the lock and its heartbeat => fixed (doctor loop in try/finally; test "releases the probe lock when a check throws")
- agy-diff r2 F2 the ACP cannot-run message interpolates an unsanitised error => fixed (same /^[a-z_]{1,40}$/ check as the model branch)
- agy-diff r2 F3 --probe with --probe-if-changed prints an empty probed => fixed (usage error, exit 2; tested)
- agy-diff r2 F4 the usage text lacks the step's one line of help => fixed (src/cli.ts help line)
