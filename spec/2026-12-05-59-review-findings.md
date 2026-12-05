---
status: approved
issue: 59
intent: intent/2026-12-05-59-review-findings.md
---

# Spec: Fix the review findings

Approved intent decisions (2026-12-05):

1. **Codex trust:** a new owner setting, `backends.codex.trust_cwd`, off by
   default, plus detection.
2. **Codex reviews with a schema:** they run as an ordinary read-only turn
   under the reviewer contract.
3. **Probes:** one record per version, and a backend binary is looked up
   again when its PATH lookup changes.
4. **Redaction:** the prompt is redacted only in free text, only when it is
   at least 32 characters, and never in paths or session ids.

The intent's constraints apply throughout:
- nothing loosens by default;
- subscription logins only;
- error text never echoes input;
- refusal reasons keep their meaning;
- every fix has a regression test that fails before it;
- the efficiency and simplification work waits for #60.

## Design

### 1. Council review with Codex (`src/backends/codex.ts`)

A Codex `review` with an `output_schema` and no `review_target` runs as an
ordinary turn: `turn/start`, or `exec` without the `review` subcommand.
- Its prompt and `outputSchema` are passed as for an `ask`.
- The sandbox stays `read-only` (`sandboxFor` already returns it for every
  non-implement kind).
- The reviewer contract is already in `developerInstructions` (`spec.instructions`).

With a `review_target`, Codex's native review is the only way to run it,
so `review_target` together with `output_schema` still throws
`UnsupportedError` (`:590`). `run_batch` already refuses `review_target`
(`review_target_unsupported`), so a batch never reaches that case.

The batch code (`src/runs.ts:526`) is unchanged.

**Test:** a Codex adapter test with a fake app-server and a fake exec
binary, the pattern the existing Codex tests use. A `review` with a schema
sends `turn/start` with `outputSchema` and never `review/start`. The exec
argv has no `review` and includes `--output-schema`. `review_target` plus
a schema is still refused.

### 2. Probes per version and a fresh binary lookup

**`src/probes.ts`:**
- `BackendProbe` gains `versions?: Record<string, { ok?: boolean; at:
  number; guard?: … }>`, keeping at most the 8 most recent entries.
- `recordProbe` writes the top-level fields as today, for older readers,
  and also adds or updates the `versions[version]` entry. A probe of a new
  version no longer drops the record for the old one.
- `gateState(version, tested, record)` reads `record.versions?.[version]`,
  or the top level when that is the same version.
- The guard check reads the same per-version entry.

**`src/binary.ts` `pinnedBinary`:**
- A configured absolute path is pinned as now.
- For a bare name, the PATH lookup runs again at most every 5 s. When the
  real path changes, the new file is used.
- This keeps the "the version that is checked is the program that runs"
  rule (`binary.ts:1`). Each call returns one real path, and the gate
  checks that path's version.

**`src/runs.ts`:** the version cache (`versions`, `:404`, `:815`) is keyed
by the resolved path as well as the adapter. A change of binary is seen at
once, not after `VERSION_TTL_MS`.

**Result:** after a backend updates itself, runs move to the new binary.
- If the new version is unverified, runs are refused, as they are for a
  freshly started server.
- The documented fix, `agent-mcp doctor --probe --backend <id>`, then
  works without a reconnect.
- If a probe of the new binary fails, no older record is removed.

**Tests:**
- `recordProbe` for 2.1.337 keeps 2.1.336 verified.
- `gateState` reads per-version entries, and an old file with only
  top-level fields still works.
- A changed PATH resolution switches `pinnedBinary` to the new real path.
- A `RunManager` test whose adapter's binary changes sees the new version
  without waiting for the TTL.

### 3. Codex in untrusted directories

**The setting (`src/config.ts`, the Codex backend settings):**
- `trust_cwd: boolean`, default `false`.
- When it is `true`, Codex runs pass `projects."<cwd>".trust_level =
  "trusted"`:
  - in exec mode, as `-c projects.<cwd as a TOML quoted key>.trust_level="trusted"`;
  - in app-server mode, in `thread/start`'s `config` map.

  `cwd` is the run's resolved real path, quoted with `JSON.stringify`,
  which is valid TOML for a basic string.
- `config_apply` treats `false → true` as loosening, which needs the
  owner's consent (`src/configure.ts` `safeChange`).
- The docs warn that trust loads the repository's own `.codex/config.toml`.
- In spike step 1 the plan checks by hand that the app-server's `config`
  map accepts this key. If it doesn't, app-server mode uses the same `-c`
  override at launch.

**Detection:**
- **`tool_calls` in results.** `execute()`'s `record()` counts
  `tool_call` events. The result (`ResultFields`, `outputSchemas`
  `runResult`, `docs/tools.md`) gains `tool_calls: number`, so a caller can
  see that an `ask` used no tools. The verdict is unchanged, because an
  ask may need none.
- **A `tools` doctor check (`src/doctor.ts`).**
  - The model probe (`:81`) writes a random nonce to `probe.txt` in its
    temporary directory and asks the backend to reply with the file's
    content.
  - A reply that contains the nonce means `ok tools`.
  - Otherwise the line is `warn tools: the backend could not read files
    in an untrusted directory`. For Codex it adds: set
    `backends.codex.trust_cwd`, see `docs/config.md`.
  - **This narrows intent decision 1** ("fails the gate"). The probe stays
    pass/fail on the turn itself, and `tools` is a warning.
    - Failing the gate would refuse every Codex run on hosts that keep the
      default, including Codex reviews, which work untrusted.
    - The warning names the cause, and `tool_calls` shows it per run.
  - The nonce is not secret, and the check never prints the reply.

**Tests:**
- exec argv and `thread/start` params carry the override only when
  `trust_cwd` is true;
- a cwd containing `"` or `.` is quoted correctly;
- `tool_calls` counts tool events;
- the doctor `tools` line is ok when the nonce comes back and warns when it
  doesn't;
- `config_apply` reports `trust_cwd: true` as loosening.

### 4. Redaction (`src/runs.ts:373-381, 976-992`)

- `redactPrompt` applies only when the prompt is at least 32 characters.
- It applies to `structured_output` string values and keys, as now.
- `changed_files` paths and `session_id` are never redacted.

**Test:** with the prompt `test`, `test/runs.test.ts` keeps its path and
the session id is unchanged. A prompt of 32 or more characters echoed in
`structured_output` is still replaced.

### 5. Leftover processes (`src/runs.ts` `execute`)

After `handle.done` settles normally, `execute` calls
`stopGroup(run.meta.pgid, run.meta.pgid_start_time, SHORT_GRACE_MS)` before
`finish()` takes its final snapshot.
- `SHORT_GRACE_MS` is 2 000 ms.
- `stopGroup` already checks the group's identity, so a reused pgid is
  never signalled.

**Test:** an implement child that leaves a background `sleep` in its group
finds the group gone after the run, and the final snapshot is taken after
the group stopped.

### 6. The project cap per repository (`src/project.ts`)

- `inspectProject` also runs `git rev-parse --git-common-dir`.
- The project key is the real path of that directory, shared by every
  linked worktree of one repository.
- The policy file is still read at the top level of the cwd, and created
  worktrees still read it from the source checkout (#38 decision 4).

**Test:** with `max_concurrent_runs: 1`, a run in a linked worktree waits
while a run in the main checkout of the same repository is running.

### 7. Store and limits

- **Event writes.** `record()` in `execute()` chains the event append with
  `.catch(() => {})`, so a failed event write never fails `persist` or
  `finish`. The meta writes keep failing loudly.
- **`runs_list` deadline.** On deadline, `list()` signals it instead of
  returning `[]` (`src/runs.ts:1351`). `runs_list` then replies with the
  optional `reason` its output schema already has (`src/server.ts:518`):
  `{ runs: [], reason: "deadline_exceeded" }`. The CLI `runs list` prints
  the reason to stderr and exits 1.
- **Timeout limits.** The config `seconds` type and every `timeout_s`
  input are capped at 2 147 483 s, so `setTimeout` can't overflow. A
  larger value fails validation with the existing fixed reasons.

**Tests:** one per bullet.

### 8. Security hardening

- **`config_apply` models (`src/configure.ts:69-71`).** A role's `model`
  change is safe only when the new model is in that role's
  `allowed_models` after the change. Otherwise it is loosening.
- **Review prompt markers (`src/roles.ts:35`).** The markers carry a
  random 16-hex nonce: `----- BEGIN DIFF 3f9a… -----`. The head line
  names the nonce, so a forged `END` line without it doesn't close the
  block.
- **git hook overrides (`src/runs.ts` `changedFiles`, `captureDiff`).**
  These calls take the same hook-disabling `-c` options as `policy.ts`'s
  `git()`, reused rather than duplicated.

**Tests:**
- a model outside `allowed_models` is reported as loosening;
- a diff containing `----- END DIFF -----` stays inside the block;
- `changedFiles` passes `core.hooksPath` and `core.fsmonitor` overrides
  (argv check).

### 9. Docs and pruning

- **`docs/security.md:272`** says that a stale server exits once idle
  under Claude Code, matching `docs/tools.md:75` and `src/server.ts:844`.
- **`docs/tools.md`:**
  - `tool_calls`;
  - findings for Codex reviews;
  - the `runs_list` `reason`.
- **`docs/config.md`:** `trust_cwd` and its warning.
- **`CHANGELOG.md`.**
- **`prune`** also removes:
  - `batches/*.json` and `sessions/*.json` older than `retain_days` (by
    mtime);
  - expired `config-previews/*.json`.

  It keeps the dry-run count, now split by kind.

## Alternatives rejected

- **Refuse `findings` for Codex.** Council review would stay half-working
  (intent decision 2).
- **Mark the server stale when a backend binary changes.** Only Claude Code
  restarts a stale server (intent decision 3).
- **Always trust the cwd.** It would let repository config run code
  (intent decision 1).
- **Make the doctor `tools` check fail the gate.** It would block Codex
  reviews, which work untrusted. See §3.
- **Count tools in the verdict.** An ask may legitimately need no tools.

## Risks

- **Re-resolving the binary.** A backend that updates mid-session now
  refuses runs until its new version is probed, where today it silently
  kept the old binary. Doctor names the fix, and the fix now works.
- **Stopping the process group after a normal exit.** A child that
  deliberately started a long-lived daemon loses it. agent-mcp runs are not
  meant to leave processes behind, so this is documented.
- **`trust_cwd`** is off by default. The owner who sets it accepts that
  repository `.codex/config.toml` files load.
- **Hosts:** p620, razer and p510 after the deploy. The probe file keeps
  its top-level fields, so older binaries still read it.

## Verification

- `npm run check`, with the new tests listed in each section. Each test
  fails on `main` first.
- `nix build`.
- **Live, after the deploy:**
  - a `run_batch` review with `findings: true` across Codex, agy and
    Claude returns `structured_output` from all three;
  - a Codex `ask` in an untrusted repository shows `tool_calls: 0`;
  - with `trust_cwd: true`, the same ask reads the file;
  - `doctor` shows the `tools` line;
  - after `doctor --probe` of a new Claude version, an existing session
    still runs Claude without a reconnect.
