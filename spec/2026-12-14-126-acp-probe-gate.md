---
status: approved
issue: 126
intent: intent/2026-12-14-126-acp-probe-gate.md
---

# Spec: Refuse agy runs on a version whose ACP permission probe failed

## Decisions on the intent's open questions

Taken as recommended when the intent was approved (2026-12-14):

1. Every agy ACP run kind is refused on a failed probe.
2. A failed probe refuses the run. A missing probe gives a warning. The missing case becomes a refusal once #124
   re-probes automatically.
3. Time-boxed check for an agy setting. **Done on 2026-12-14; it found the cause and a fix**, adopted below as layer 1.

## What the time-boxed check found

The cause and the experiment are recorded in the private advisory (GHSA-hv86-54q5-chw2). For this spec:

- agent-mcp's ACP child shares the owner's interactive agy CLI settings, and agy 1.5.30 lets those settings
  answer some permission questions before agent-mcp sees them.
- `agy acp --cli_dir_name <dir>` gives the session its own CLI settings directory under the app data directory.
  The login is unaffected. With `--cli_dir_name agent-mcp-child` (tested through a scratch wrapper), agy 1.5.30
  passed the ACP probe, denied what the probe expects denied, and still read a workspace file and answered. The new
  directory held only `cache` and `log`.

## Design

### Layer 1, isolation (O1, O3): `src/backends/agy-acp.ts`

- Both ACP launches pass `--cli_dir_name agent-mcp-child` right after `acp`:
  - the run start (`argv`, line 241);
  - the handshake (line 128).

  agent-mcp's child then never reads the owner's interactive agy settings, whatever they allow.
- The directory name is a constant, not a config option. agent-mcp writes nothing into it.
- The `print` transport is unchanged. It already passes its own `--settings`.

### Layer 2, probe gate (O1, O2, O4): `src/runs.ts`, `src/probes.ts`, `src/doctor.ts`

- `doctor --probe` records the ACP probe under its own key, `agy-acp-isolated`, for the version. Older
  agent-mcp releases write only `agy-acp`, so they can never change the result this gate reads (codex-plan r1 F3).
  The `agy-acp` key is no longer written or read.
- **Admission.** After the handshake check, for a backend with `adapter.handshake` (agy on ACP), read
  `probeFor(probes["agy-acp-isolated"], installed)`:
  - **failed** (`ok: false`): refuse every kind with a new reason, `acp_probe_failed`. The `gate` is
    `{ installed_version, state: "failed" }`. `allow_unverified` doesn't lift it.
  - **missing:** admit as today, add a `warning` event `acp_unprobed` to the run, and print one stderr warning per
    server and version. An `agy-acp` record tested the old, non-isolated launch, so it proves nothing about the new
    one, pass or fail.
  - **passed:** admit, no warning.
- **Recovery.** `doctor --probe`'s own probe run is exempt from this one check, so a failed result can be replaced
  by a new probe (codex-plan r1 F1). Nothing else is exempt.
- **The caller is told how to clear it.** The CLI and MCP renderers that print the `doctor --probe` hint for
  `backend_unverified` print it for `acp_probe_failed` too (codex-plan r1 F2).
- **`doctor` without `--probe`** reports the recorded state:
  - failed → `fail acp-probe … agy runs are refused until doctor --probe passes`;
  - missing → `warn acp-probe not probed for this launch; run doctor --probe --backend agy`;
  - passed → `ok`.

### Docs and advisory (O5)

- `docs/security.md`:
  - agy ACP children use their own CLI settings directory, so the owner's agy allow rules don't apply to them;
  - the read-only guarantee is checked by the ACP probe, and a failed probe refuses agy runs;
  - the table rows at lines 175 and 328 name both conditions.
- `docs/tools.md`: add `acp_probe_failed` to the refusal reasons, and the `acp_unprobed` warning.
- `docs/config.md`, `### transport`: one sentence on the isolated settings directory.
- `CHANGELOG.md`: a Security entry.
- GHSA-hv86-54q5-chw2: fill in the patched version and the cause, and publish only with the owner's OK.

## Alternatives rejected

- **The gate alone:** it would refuse agy on 1.5.30 until the agy CLI changes, stopping agy reviews, while
  isolation fixes the cause.
- **Isolation alone:** a future agy could fail the probe for another reason. The gate catches that.
- **Changing the owner's interactive agy settings in nixos_config:** that would change interactive agy use, and
  any future setting could reopen the gap.
- **`--dangerously-skip-permissions` or `--sandbox`:** the first approves everything. The second restricts the
  terminal but leaves agent-mcp's permission answers out of the loop.

## Risks

- **Something agy reads from the CLI settings directory is lost for the child.** The candidates are `model`,
  `trustedWorkspaces`, plugins, the MCP schema cache, and the image root (`brain/`, which `agy-acp.ts:228` reads
  under the app data directory). Verification runs every kind and one child-MCP call under isolation.
- **Old probe records:** after the upgrade, no `agy-acp-isolated` record exists yet. agy then runs with a
  warning until `doctor --probe` passes. That is today's behaviour plus a warning, not a refusal, so nothing stops
  working. The plan's post-merge step runs the probe.
- **Hosts:** none directly. nixos_config picks this up through the flake bump that also lifts #3704's hold.

## Verification

- **O1:**
  - **Unit tests:**
    - admission refuses `ask`, `review` and `implement` on agy ACP with `acp_probe_failed` when the isolated record
      failed;
    - admits on an isolated pass;
    - admits with an `acp_unprobed` warning when the isolated record is missing;
    - both ACP launches carry `--cli_dir_name agent-mcp-child`.
  - **Live:** `agent-mcp doctor --probe --backend agy` on 1.5.30 → `acp-probe` ok, recorded under `agy-acp-isolated`.
- **O2:** a unit test refuses with `allow_unverified: true`.
- **O3:**
  - `npm run check` passes.
  - Codex and Claude regression: the dry-run matrix (backend × kind × role × tier, and role-table pairs) admits the
    same set before and after.
  - Live under isolation: one agy `ask`, one `review`, one `implement` in a scratch worktree, and one run that calls
    a child MCP server (`llm-index`). All succeed.
  - Live under isolation: the advisory's reproduction → `denied_actions`, content not returned.
- **O4:** `doctor` without `--probe` prints `fail`, `warn` or `ok` for the three states (unit test, plus live
  output).
- **O5:**
  - `grep` shows the new sentences in `docs/security.md` and `docs/config.md`, and `acp_probe_failed` in
    `docs/tools.md`.
  - The advisory has the patched version (checked with `gh api`).
