---
status: draft
issue: 29
spec: spec/2026-12-03-29-diagnosable-refusals.md
coders:
  1: coder    # staleness module and wiring: routine
  2: coder    # pinnedBinary re-resolve: a few lines
  3: codex    # config hot-reload: shared mutable state across manager, adapters and server; tricky
  4: codex    # refusal records and isError: run-store edge cases (deadline, shutdown, cleanup)
  5: coder    # doctor precondition: a one-line filter plus a test
  6: coder    # docs and changelog
tiers:
  1: standard   # new logic in a new module, with a regression test
  2: light      # one file, about 10 lines, existing test file
  3: heavy      # policy config reload: a wrong swap could loosen or mix policy mid-run
  4: standard   # local logic in runs.ts and server.ts, with tests
  5: light      # one condition plus a test
  6: light      # documentation
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - agy       # diff review: the only provider that implements no step
files:
  - plan/2026-12-03-29-diagnosable-refusals.md
  - src/staleness.ts
  - src/server.ts
  - src/binary.ts
  - src/config.ts
  - src/runs.ts
  - src/doctor.ts
  - src/cli.ts
  - test/server.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
  - test/config.test.ts
  - test/binary.test.ts
  - test/fake-server.ts
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Stale servers and unexplained refusals

## Approved decisions (from the spec; implement without reopening them)

- **Stale detection.**
  - At startup, resolve `agent-mcp` on the server's `PATH` to a real path.
    That is the launcher path. If nothing is found, detection is off.
  - Re-resolve at most every 30 s. A different real path means the server
    is stale.
  - Report it, never refuse, exit or restart:
    - `agents_list` gains `server: { version, stale, config_error? }`.
    - `run_start` results gain `stale_server: true`, only when stale,
      refusals included.
    - The text fallback adds the line `hint: agent-mcp was upgraded;
      reconnect this client to use it (Claude Code: /mcp → agent-mcp →
      Reconnect)`.
    - The server logs one stderr line the first time it notices.
- **`pinnedBinary`.** Re-resolve only when the pinned file no longer
  exists.
- **Config hot-reload.**
  - `loadConfig` reports the files it read.
  - Before `agents_list`, `run_start`, `config_preview` and
    `config_apply`, at most every 2 s, compare the files' `mtimeMs` (a
    missing file counts as 0).
  - On a change, reload:
    - **Valid:** call `manager.useConfig(config)` and replace the entries
      of the shared adapters map with `backendAdapters(config)`. Do not
      replace injected (`ServeOptions.adapters`) adapters. Log
      `config reloaded`.
    - **Invalid:** keep the old config and report
      `server.config_error: "invalid_config"` until a valid load.
  - Runs in flight keep their `Run.adapter` and `Run.spec`.
- **Refusals.**
  - `run_start` answers with no started run, and the `not_found` answers of
    `run_status`, `run_result`, `run_send` and `run_cancel`, set
    `isError: true`. `structuredContent` is unchanged.
  - `backend_unverified` adds
    `gate: { installed_version?, tested_version?, state }`.
    - Each version is kept only if it matches `^[0-9A-Za-z.+_-]{1,64}$`.
    - `state` is `unverified` or `failed`.
    - The hint names `agent-mcp doctor --probe --backend <id>`.
- **Refusal records.**
  - When the request parsed, a refusal keeps a run directory: `meta.json`
    with `state: "failed"`, `reason`, `refused: true`, the request
    metadata (backend, kind, cwd, role, timeout_s) and `gate`.
  - No prompt, environment or config is written. `events.ndjson` is empty.
  - `run_start` returns that `run_id`.
  - `deadline_exceeded` and `server_exiting` still remove the directory.
  - `runs_list` items and `run_result` carry `refused: true`.
- **Doctor.** The model-probe precondition (`src/doctor.ts:190`) ignores
  checks named `guard` and `guard-probe`. Guard failures are still
  printed, and `implement` is still refused.
- **Constraints.**
  - Error text never echoes caller input, config contents, environment
    values or account data (the no-echo design at `src/server.ts:91`).
  - Subscription logins only.

## Steps

Each step ends with `npm run check` passing. Implementers never stage,
commit, push or deploy; the manager commits each step.

1. **Staleness (`src/staleness.ts` new, `src/server.ts`).**
   - Export
     `staleness(resolve = () => resolveOnPath("agent-mcp", process.env), now = Date.now)`,
     returning `{ stale(): boolean }`. It caches for 30 s, resolves at
     construction, and is permanently false if the first resolution fails.
   - Reuse the PATH walk and `realpathSync` from `src/binary.ts:5-14`:
     export a small `resolveOnPath(name, env)` from `binary.ts`, and have
     `pinnedBinary` use it.
   - Wire it through `Context` (`src/server.ts:181-188`), created in
     `serve` (`:538`). Add an optional `ServeOptions.launcher` resolver for
     tests.
   - `agents_list` (`:297-325`): add `server: { version, stale }`, and
     extend `outputSchemas.agents_list` (`:50-64`), including on the
     failure branch.
   - `run_start` (`:327-329`): spread `stale_server: true` when stale.
     Extend `outputSchemas.run_start` (`:65`).
   - `fallbackText` (`:505-532`): append the reconnect hint when
     `output.stale_server` or `output.server?.stale` is set.
   - Log once to stderr (`log`, `:168`).
   - Test (`test/server.test.ts`): a server whose injected launcher
     resolver changes its answer between two calls reports `stale: true`,
     `stale_server: true` and the hint. With no launcher, `stale` is false.

   → Verify: `node --test test/server.test.ts`.

   Trap: keep the input schemas untouched (agy's size budget, #17).
2. **`pinnedBinary` re-resolve (`src/binary.ts:20-34`).**
   - If `pinned` is set but `existsSync(pinned)` is false, clear it and
     resolve again.
   - Test (`test/binary.test.ts`, new): pin a temporary executable, delete
     it, put another on `PATH` under the same name, and get the new path.
     If both are missing, it throws `backend binary not found`.

   → Verify: `node --test test/binary.test.ts`.
3. **Config hot-reload (`src/config.ts`, `src/server.ts`, `src/runs.ts`).**
   - `config.ts:176-177`: export `configFiles(env)`, returning the list
     `loadConfig` reads. `loadConfig` uses it, and its behaviour is
     otherwise unchanged.
   - `server.ts`: a `ConfigSource` in `serve` holding `{ config, mtimes,
     checkedAt, error? }` with `current()`, which checks mtimes at most
     every 2 s and reloads as decided.
   - `Context.config` becomes a getter backed by the source. Every
     `config.` read inside `createServer` (`:153`, `:156`, `:301-325` and
     the config tools) must read it at call time, not capture it.
   - `runs.ts:229, 254`: `config` becomes non-readonly, with
     `useConfig(config: Config)` setting it. `prepare` already copies it
     once into a local (`:315`), so keep that.
   - The adapters map is shared by reference with the manager; reload
     replaces its entries in place. Skip this when `ServeOptions.adapters`
     was passed.
   - `agents_list` adds `server.config_error` while invalid.
   - Tests:
     - `test/server.test.ts`: with an `XDG_CONFIG_HOME` temp dir, start a
       server, rewrite `config.json` with `backends.claude.enabled: false`
       (and bump its mtime), and the next `run_start` for claude returns
       `backend_unavailable`. Write invalid JSON, and `agents_list` shows
       `config_error: "invalid_config"` while the previous config still
       applies.
     - `test/config.test.ts`: `configFiles` with and without
       `AGENT_MCP_CONFIG`.

   → Verify: `node --test test/server.test.ts test/config.test.ts`.

   Traps:
   - A reload must never apply part of a config. Build the new config and
     adapters fully, then swap them.
   - Tests must not touch the real `~/.config`.
4. **Refusals (`src/runs.ts`, `src/server.ts`).**
   - `runs.ts:314-392` `prepare`:
     - On a refusal reason other than `deadline_exceeded` and
       `server_exiting`, after the request parsed, write `runDir` with
       `meta.json`. Use `atomicMeta`, mode 0700/0600 as for started runs.
     - The meta: `state: "failed"`, `reason`, `refused: true`, `request:
       { backend, kind, cwd, role, timeout_s }` (cwd as given, role as
       requested or defaulted), `model: ""`, and `created_at` and
       `finished_at` set to now.
     - Make `caps` and `owner` optional in `Meta` (`:75-95`) only if the
       types require it. Check `reconcile` (`:779-801`) and `summary`
       ignore terminal refused records.
     - Return `{ reason, run_id, gate? }`.
   - `start` (`:296-312`): pass `run_id` and `gate` through.
   - The gate (`:336-340`): build `gate` from `installed`,
     `adapter.testedVersion` and `gateState(...)`, filtering versions by
     the regex.
   - `Meta` gains `refused?: true` and `gate?`. `summary` and `toResult`
     (`:680-685`) pass `refused` and `gate` on. Extend `outputSchemas`
     for `run_start`, `run_result` and `runs_list` items.
   - `server.ts` `tool()` (`:249-279`): set `isError: true` when the
     output has `state === "failed"` and either no `result` (for
     `run_start`) or `reason === "not_found"`. Keep `structuredContent`.
     Do not set it for a started run that finished as failed: that is
     `run_result` with a verdict.
   - `fallbackText` (`:530`): for `backend_unverified`, the hint becomes
     `run \`agent-mcp doctor --probe --backend <id>\`` using
     `gate`-independent text. The backend id comes from the validated
     request, not echoed raw. Use the id only if it matches the existing
     `safeName`.
   - Tests:
     - `test/runs.test.ts`:
       - an unverified fake adapter (`testedVersion` ≠ installed) refuses
         with `run_id`, a `meta.json` with `refused: true` and `gate`, and
         no file containing the prompt text under `runDir`;
       - a version `"1.0 evil"` is dropped from `gate`;
       - `deadline_exceeded` leaves no directory;
       - `list()` shows the refused record.
     - `test/server.test.ts`: `run_start` refusal → `isError: true` with
       `structuredContent.reason`; `run_status` on an unknown id →
       `isError: true`.

   → Verify: `node --test test/runs.test.ts test/server.test.ts`.

   Trap: existing tests asserting `run_start` refusals without `run_id`
   may need updating. Update them, do not weaken them.
5. **Doctor (`src/doctor.ts:190`).**
   - The precondition becomes `checks.some((c) => c.backend === backend &&
     c.status === "fail" && c.check !== "guard" && c.check !==
     "guard-probe")`.
   - Test (`test/cli.test.ts`, next to `:224`): with a failing guard probe
     and an untested version, `doctor({ probe: true })` runs the model
     probe (the fake adapter records it) and still reports `guard-probe`
     `fail`.

   → Verify: `node --test test/cli.test.ts`.
6. **Docs.**
   - `docs/tools.md`: `server`, `stale_server`, `gate`, `refused`,
     `isError`, and refusal records.
   - `docs/config.md:14-16`: config reloads on the next call; an invalid
     file is ignored and reported.
   - `docs/security.md`: refusal records hold metadata only; staleness
     reads `PATH` only; reload never makes policy looser than a restart
     would.
   - `CHANGELOG.md` `## Unreleased`: one entry per behaviour.

   → Verify: every command in the changed sections runs as written; links
   resolve.

## Tests

- `npm run check` passes: typecheck plus every `node --test` suite.
- `nix build` succeeds. `npmDepsHash` is unchanged, since there are no
  dependency changes.
- Live on p620, built from this branch (`nix build`, then `result/bin/agent-mcp`):
  - **Stale:** start `result/bin/agent-mcp serve` through a small MCP
    client script with `PATH` holding a temporary directory with a symlink
    `agent-mcp` → build A. Re-point the symlink to the installed 0.1.0, and
    `agents_list` reports `server.stale: true`.
  - **Doctor:** `result/bin/agent-mcp doctor --probe --backend agy` reaches
    the model probe on agy 1.5.22 despite the failing guard probe.
  - **Refusal:** an agy `ask` through `result/bin/agent-mcp run` with an
    `AGENT_MCP_CONFIG` overlay setting `allow_unverified: false` returns
    `backend_unverified` with `gate` and a `run_id`, and
    `agent-mcp runs show <id>` displays it. Skip this if the probe in the
    previous check verified 1.5.22; then use a fake version through the
    unit test only.

## Rollback

Revert the PR. Nothing migrates. Refusal records are ordinary run
directories, and an older server reads them as failed runs (its `Meta` reads
ignore unknown fields). Bump the nixos_config pin back if it was already
deployed.

## Deviations

None yet.
