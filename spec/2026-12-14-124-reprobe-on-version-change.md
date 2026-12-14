---
status: approved
issue: 124
intent: intent/2026-12-14-124-reprobe-on-version-change.md
---

# Spec: re-probe a backend by itself after its CLI version changes

## Design

Two parts: a mode in agent-mcp that probes only what is missing, and one owner unit in nixos_config that calls it
after every deploy and once a day, and reports the result.

### agent-mcp: `doctor --probe-if-changed`

A new flag on `agent-mcp doctor` (`src/commands.ts` `doctorCommand`, `src/doctor.ts` `DoctorOptions`).

- For each enabled backend (or the one named by `--backend`), it reads the installed version and the record for
  that version in `probes.json` (`probeFor` in `src/probes.ts`).
- It runs only the probes whose result is **missing** for that version:
  - the model probe, unless the version is the adapter's tested version;
  - the guard probe, when `policy.guard_probe` has a command for the backend;
  - the isolated ACP probe (`ACP_PROBE_KEY`), for a backend with a handshake (agy).
- A result that is already recorded, passed or failed, is not probed again. A failed result is re-probed only by
  an explicit `doctor --probe`.
- A disabled backend (`backends.<id>.enabled: false`) is skipped and reported as `skip`.
- A probe that cannot run is reported as `fail` with the reason. Examples: a backend that is not installed, logged
  out, or out of quota. Nothing is recorded, so the next call tries again.
- Output and exit codes match `doctor --probe`: 1 when any check fails, else 0. `--json` gives
  `{ checks, probed: [{ backend, version, probes: [...] }] }`, so a caller can tell what was spent.
- Without the new flag, `doctor` and `doctor --probe` behave exactly as today.

At most one model turn is spent per backend per version. A probe that could not run is retried on the next call,
which the unit below makes at most once a day.

### agent-mcp: `agents_list` shows missing probes

Each backend in `agents_list` (`src/server.ts`) gains a `probes` object:

```json
{ "model": "ok", "guard": "missing", "acp": "ok" }
```

- Each value is `ok`, `failed`, `missing` or `not_needed`.
- `acp` is present only for a backend with a handshake.
- The values come from the same records as `doctor`.

When an enabled backend has a `missing` or `failed` value, the response's `server` gains `notice`. It names the
backend and version and gives the command: `agent-mcp doctor --probe-if-changed`, or `doctor --probe --backend <x>`
for a failed result. Every MCP client sees it: Claude Code, Codex and agy. The existing `doctor` field is unchanged.

### nixos_config: one re-probe unit for all three CLIs

`agent-mcp-reprobe` is an owner user unit. It replaces `agy-guard-probe-auto`
(`home/development/antigravity-config.nix`, #3440) and covers every backend. It is enabled where agent-mcp is
installed (`dev.agentMcp`).

- **When it runs:**
  - after Home Manager activation, when the version of any of `claude`, `codex` or `agy` differs from the last run
    (queued with `--no-block`, as today);
  - once a day from a timer.
- **agy's guard probe first:** doctor's agy guard check only reads the marker that `agy-guard-probe` writes
  (`~/.cache/agy-implement/probed`). So when the marker does not name the installed version, the unit runs
  `agy-guard-probe` first, at most once per version per day. This fixes the gap seen on 2026-12-14: the old unit
  skipped any version it had tried before, so a downgrade or a lifted hold never got a probe.
- **Then the agent-mcp mode:** it runs `agent-mcp doctor --probe-if-changed --json`.
- **Reporting:**
  - For each backend that fails or cannot run, it opens one issue per host, backend and version, titled
    `<host>: <backend> <version> probe failed`. It uses the de-duplication `agy-guard-probe` already has (no new
    issue while one with that title is open).
  - It posts one line to the agent bus.
  - When a later run passes for that host and backend, it closes the open issue with the passing output.
- **What it never does:** run as root, include secrets in an issue, or run on a host or backend that is off.

### Documentation

- `docs/tools.md` (doctor section): the new flag, the `agents_list` `probes` object and the `notice`.
- `docs/onboarding.md`: one sentence saying that probes rerun by themselves where the nixos_config unit is
  installed, and by hand elsewhere.
- `CHANGELOG.md`: an entry under Unreleased.

## Alternatives rejected

- **Keep one script per CLI in nixos_config:** today's agy-only unit is exactly what missed Claude, Codex and the
  agy downgrade. A new backend would need a new script.
- **Probe on every `doctor` call, or inside `run_start`:** this spends model turns in the user's path, and a run
  would wait on a probe.
- **Re-probe failed results automatically:** a version that fails stays failed until something changes. An
  automatic retry spends a turn a day for nothing. The issue names the explicit command instead.
- **Only a status-line notice:** Codex and agy sessions would not see it.

## Risks

- **Cost:** one model turn per backend per new version, plus at most one retry a day while a probe cannot run.
- **Login or quota failures** make the probe fail to run. These are reported, not hidden, and retried daily.
- **gh or bus unavailable:** the report is written to the unit's journal and tried again on the next run.
- **Hosts:** p620 and razer run agent-mcp. p510 gets the unit only where `dev.agentMcp` is on, and needs the
  owner's OK for any build or deploy.
- **Replacing `agy-guard-probe-auto`:** the new unit must keep its guarantees. It runs as the owner and
  hardened (`NoNewPrivileges`, `ProtectSystem=strict`, `ReadWritePaths` for the home and runtime directories), and
  it never fails activation.

## Verification

- **O1.**
  - Unit tests with fake adapters cover `--probe-if-changed`: it probes a missing result, skips a recorded one and
    probes a new version. A downgrade to a version without a record is probed; one with a record is not.
  - Live on p620: after a deploy that changes a CLI version, the unit's journal shows the probe and `probes.json`
    gains the record, with no command typed.
- **O2.**
  - A unit test: a probe that cannot run returns `fail` and records nothing.
  - Live: running the unit with one backend made to fail (a scratch config pointing at a missing binary) opens one
    issue and posts once. A second run opens no second issue, and a passing run closes it.
- **O3.** Unit tests on `agents_list`: a missing guard result gives `probes.guard: "missing"` and a `notice` naming
  the command; with everything recorded there is no `notice`.
- **O4.**
  - Unit tests: a recorded version spends no turn, and a disabled backend is skipped.
  - Live: two unit runs in a row spend one turn in total.
- **O5.**
  - `npm run check` passes.
  - `doctor` and `doctor --probe` print the same lines and return the same exit codes as before on the same state
    (snapshot test).
  - p620 and razer build.
