---
status: approved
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
   - `binary.ts`: export `resolveOnPath(name, env)`, the PATH walk plus
     `realpathSync` from `:5-14`. `pinnedBinary` uses it.
   - `staleness.ts`: export
     `staleness({ name, env, ttlMs = 30_000, now = Date.now })`, returning
     `{ stale(): boolean }`.
     - It resolves at construction. If that fails, `stale()` is permanently
       false.
     - Later calls re-resolve at most once per `ttlMs`.
   - `ServeOptions` (`:171-179`) gains `launcherName?: string` (default
     `agent-mcp`) and `staleTtlMs?: number`. Both are plain values, because
     the test fixture passes options as JSON to a child process
     (`test/server.test.ts:52-56`).
   - Wire it through `Context` (`:181-188`), created in `serve` (`:538`).
   - `agents_list` (`:297-325`): add `server: { version, stale }`,
     including on the failure branch, and extend
     `outputSchemas.agents_list` (`:50-64`).
   - `run_start` (`:327-329`): spread `stale_server: true` when stale, and
     extend `outputSchemas.run_start` (`:65`).
   - `fallbackText` (`:505-532`): append the reconnect hint when
     `output.stale_server` or `output.server?.stale` is set.
   - Log once to stderr (`log`, `:168`).
   - Test (`test/server.test.ts`):
     - Start the server with `PATH` set to a temporary directory holding a
       symlink `agent-test-launcher` → executable A,
       `launcherName: "agent-test-launcher"` and `staleTtlMs: 0`. The first
       `agents_list` shows `stale: false`.
     - Re-point the symlink to executable B. `agents_list` then shows
       `stale: true`, and a `run_start` carries `stale_server: true` and
       the hint.
     - With `staleTtlMs: 60_000`, the re-point is not seen before expiry.
     - With no such launcher on `PATH`, `stale` stays false.
     - Allow the multiline hint in the text helper at `:88-90`.

   → Verify: `node --test test/server.test.ts`.

   Trap: leave the input schemas untouched (agy's size budget, #17).
2. **Re-resolve `pinnedBinary` (`src/binary.ts:20-34`).**
   - If `pinned` is set but `existsSync(pinned)` is false, clear it and
     resolve again.
   - Test (`test/binary.test.ts`, new):
     - Pin a temporary executable, delete it, and put another under the
       same name on `PATH`. The new path is returned.
     - If both are missing, it throws `backend binary not found`.

   → Verify: `node --test test/binary.test.ts`.
3. **Config hot-reload (`src/config.ts`, `src/server.ts`, `src/runs.ts`).**
   - **Agreed design detail.** The spec says `loadConfig` "returns the list
     of files it read". It is implemented as an exported
     `configFiles(env)`, which `loadConfig` itself uses to build its list
     (`config.ts:176-178`). The path logic lives in one place, so the
     reloader and the loader can't disagree, and `loadConfig`'s callers
     don't change.
   - **One immutable setup pair.**
     - `RunManager` replaces its separate `config` and `adapters` fields
       (`runs.ts:229-230, 254-255`) with `private setup: { config,
       adapters }`.
     - `useConfig(config, adapters)` replaces the pair in one assignment.
       It never mutates a map in place.
     - `prepare` reads `this.setup` once, **before its first await**
       (`:315`, ahead of `:326`), and uses that config and adapter map
       throughout. This fixes the pairing of old policy with a new adapter.
   - **Retry policy is fixed at dequeue.**
     - In `drain` (`:408`), each run copies
       `this.setup.config.policy.transient_errors` into
       `Run.transientErrors`.
     - `execute` (`:467`) and `finish` (`:518`) use that copy, not
       `this.config`.
     - `max_concurrent_runs` is read from the current setup in `drain`.
   - **`ConfigSource` in `serve`.** It holds `{ config, adapters, mtimes,
     checkedAt, error? }`. `refresh()`:
     - returns at once if the last check was less than `configTtlMs` ago
       (default 2000; `ServeOptions.configTtlMs` is a plain number for
       tests);
     - otherwise stats `configFiles()`;
     - on a change, calls `loadConfig()` and fully builds
       `backendAdapters(new)`, or keeps the injected
       `ServeOptions.adapters`. Only then does it swap its own pair, call
       `manager.useConfig(...)` and log `config reloaded`;
     - on `ConfigError`, keeps the old pair, sets
       `error = "invalid_config"`, logs once, and clears the error on the
       next valid load.
   - **Refresh at tool entry.**
     - `agents_list`, `run_start`, `config_preview` and `config_apply`
       call `source.refresh()` first.
     - Each then takes one snapshot,
       `const { config, adapters } = source.current()`, and uses it for
       the whole call, across awaits.
     - Every `config` and `adapters` captured in `createServer`
       (`:153-156`, `:300-325`, `:327-329`, `:377-408`) is replaced by that
       per-call snapshot.
     - `run_status`, `run_result`, `run_send`, `run_cancel` and `runs_list`
       don't depend on policy and need no refresh.
   - `agents_list` adds `server.config_error` while the file is invalid.
   - Tests:
     - `test/server.test.ts`, with a temporary `XDG_CONFIG_HOME` and
       `configTtlMs: 0`:
       - Rewrite `config.json` with `backends.claude.enabled: false`. The
         **next call, `run_start`**, returns `backend_unavailable`.
       - Write invalid JSON. `agents_list` shows
         `config_error: "invalid_config"`, and the previous config still
         applies.
       - A valid file clears the error.
     - `test/runs.test.ts`:
       - **Reload during prepare.** Use an adapter whose `version()` blocks
         on a promise. While it blocks, call
         `useConfig(newConfig, newAdapters)`, then release it. The run uses
         the old adapter instance (asserted through a call marker) and the
         old policy.
       - **Retry policy at dequeue.** Reload with changed
         `transient_errors` while one run is running and one is queued.
         The running run keeps the old patterns; the queued run gets the
         new ones.
     - `test/config.test.ts`: `configFiles` with and without
       `AGENT_MCP_CONFIG`.

   → Verify: `node --test test/server.test.ts test/runs.test.ts test/config.test.ts`.

   Traps:
   - Never apply part of a config: build first, then swap.
   - Tests must not touch the real `~/.config`.
4. **Refusals (`src/runs.ts`, `src/server.ts`).**
   - **Lock release and record retention are separate.**
     - `prepare`'s `finally` (`:386-391`) keeps releasing the workspace
       lock for every request it did not accept (`release?.()`), exactly
       as today.
     - The record is decided apart from that. A new private
       `refuse(runDir, meta)` writes the directory (`mkdir` 0700,
       `atomicMeta`). It is called only for a policy reason.
     - After that write, if `expired() || this.closed`, it removes the
       directory and answers `deadline_exceeded` or `server_exiting`. A
       refusal is never published after the caller timed out or shutdown
       began.
     - `deadline_exceeded`, `server_exiting` and `invalid_request` never
       write a record.
   - **Record shape.** It fills the fields `Meta` (`:75-95`) already
     requires:
     - `run_id`;
     - `request: { backend, kind, cwd, role, timeout_s }`, using the role
       and timeout resolved so far, or the defaults;
     - `model`: the resolved model if known, else `""`;
     - `state: "failed"`, `reason`, `refused: true`, and `gate` if any;
     - `created_at` and `finished_at`, both set to now;
     - `owner: this.owner` and `server_id: this.serverId`.

     `caps` becomes optional in `Meta` only, with a comment that refused
     records have none. Started runs always set it at `:360-365`. No
     prompt, environment or config is written, and `events.ndjson` is not
     created.
   - **Reporting.** `report()` (`:718-730`) skips records with
     `refused: true` **before** validation. The malformed-record check
     (`test/runs.test.ts:383`) still throws for other bad records.
   - **Gate** (`:336-340`). Build `gate` from `installed`,
     `adapter.testedVersion` and `gateState(...)`. Keep each version only
     if it matches `^[0-9A-Za-z.+_-]{1,64}$`.
   - **`start`** (`:296-312`). A refusal returns `{ run_id, state:
     "failed", reason, refused: true, gate? }`.
   - **`run_result`.**
     - `toResult` (`:680-685`) carries `refused` and `gate`.
     - The `run_result` handler (`server.ts:353-356`) falls back to the
       stored `meta.reason` when there is no verdict, so every refusal
       explains itself. `result()` and `get()` expose `reason` for that.
   - **`runs_list`.** `summary` passes on `refused` only, not `gate`; `gate`
     is on `run_result`. Extend `outputSchemas` for `run_start`,
     `run_result` and the `runs_list` items.
   - **`isError`, scoped per tool**, in `tool()` (`server.ts:249-279`):
     - `run_start`: set when the answer has `refused: true`, or has
       `state: "failed"` and no `run_id`.
     - `run_status`, `run_result`, `run_send` and `run_cancel`: set only
       when `reason === "not_found"`.
     - Never set for a started run that ended as failed.
   - **Hint.** In `fallbackText` (`:530`), for `backend_unverified` the hint
     names `agent-mcp doctor --probe --backend <id>`. The id comes from
     the validated request, and only if it matches `safeName`; otherwise
     the hint is generic.
   - **Existing tests to update, not weaken:**
     - `test/runs.test.ts:177, 187`: assert that the run **executed**,
       meaning it reached a terminal state with the fake backend's answer,
       not just that a `run_id` is present.
     - `test/runs.test.ts:179, 183, 185` compare with `refused`. Update
       `refused` to the new shape, and assert `refused: true` and `gate`.
     - `test/cli.test.ts:706-714`: `invalid_timeout` now has a `run_id` and
       a record. Assert the id, the extra list entry and the unchanged exit
       code.
     - `test/server.test.ts:83`: the helper takes an expected `isError` for
       each call, instead of always asserting false.
   - **New tests:**
     - `test/runs.test.ts`:
       - An unverified fake adapter refuses with a `run_id`, and its
         `meta.json` has `refused: true` and `gate`. No file under the run
         directory contains the prompt text.
       - A version `"1.0 evil"` is dropped from `gate`.
       - **Late refusal:** a version lookup that resolves after the
         deadline and then fails the gate leaves no directory, and the
         answer is `deadline_exceeded`.
       - **Failure after the lock:** an `implement` refused by
         `checkGuards` (`:356`) after `checkWorkspace` took the lock
         releases the lock and keeps the record. A second `implement` on
         the same worktree is not refused as locked.
       - `list()` shows the refused record with `refused: true`.
       - `report()` over a range that includes a refusal does not throw
         and does not count it.
     - `test/server.test.ts`:
       - a `run_start` refusal gives `isError: true`, with
         `structuredContent.reason` and `run_id`;
       - `run_result` on it gives `reason` and no `isError`;
       - `run_status` on an unknown id gives `isError: true`;
       - a finished failed run gives no `isError`.

   → Verify: `npm run check` (this step touches tests in three files).
5. **Doctor (`src/doctor.ts:190`).**
   - The precondition becomes `checks.some((c) => c.backend === backend &&
     c.status === "fail" && c.check !== "guard" && c.check !==
     "guard-probe")`.
   - **Update `test/cli.test.ts:248-251`.** A missing `guard` now lets the
     model turn run and write a probe record. Assert that.
   - **Keep the blocking coverage.** Add a case where a check other than a
     guard fails, for example a missing backend binary. Assert `not probed:
     fix the failed checks first` and that no turn ran.
   - **New case.** A failing `guard-probe` with an untested version still
     runs the model probe, and still reports `guard-probe` as `fail`.

   → Verify: `node --test test/cli.test.ts`.
6. **Docs.**
   - `docs/tools.md`: `server`, `stale_server`, `gate`, `refused`, `isError`
     for each tool, and refusal records.
   - `docs/config.md:14-16`: config reloads on the next call; an invalid
     file is ignored and reported.
   - `docs/security.md`:
     - refusal records hold metadata only;
     - the staleness check reads `PATH` only;
     - a reload never makes policy looser than a restart would.
   - `CHANGELOG.md` `## Unreleased`: one entry per behaviour.

   → Verify: every command in the changed sections runs as written, and
   the links resolve.

## Tests

- `npm run check` passes: typecheck plus every `node --test` suite.
- `nix build` succeeds. `npmDepsHash` is unchanged, since no dependencies
  change.
- Live on p620, built from this branch (`nix build`, then
  `result/bin/agent-mcp`). Run the checks in this order, all with one
  isolated `XDG_STATE_HOME=$(mktemp -d)` that starts empty:
  1. **Refusal first, before any probe is recorded.** Run
     `result/bin/agent-mcp run --backend agy --kind ask …` with an
     `AGENT_MCP_CONFIG` overlay that sets
     `backends.agy.allow_unverified: false`. It returns
     `backend_unverified` with `gate` (installed 1.5.22) and a `run_id`.
     `result/bin/agent-mcp runs show <id>` shows it.
  2. **Doctor, same state.** `result/bin/agent-mcp doctor --probe --backend
     agy` reaches the model probe despite the failing guard probe, and
     records the result.
  3. **Stale.** A small MCP client script starts `result/bin/agent-mcp
     serve` with `PATH` holding a temporary directory with a symlink
     `agent-mcp` → `result/bin/agent-mcp`. Re-point the symlink to the
     installed 0.1.0, wait 31 s for the 30 s cache, and call
     `agents_list`. It reports `server.stale: true`.

## Rollback

Revert the PR, and bump the nixos_config pin back if it was already
deployed. Nothing migrates, with one exception: an older build's
`runs report` throws on refusal records, because their `model` may be
empty. After rolling back, list them with this command:

```sh
grep -l '"refused":true' "${XDG_STATE_HOME:-$HOME/.local/state}"/agent-mcp/runs/*/meta.json
```

Then delete those run directories.

## Deviations

- **Step 4, `src/commands.ts`** (not in `files:`). Because refusals now
  carry a `run_id`, `agent-mcp run` would have waited on them and printed
  them without `gate`. It now prints a refusal at once, with `refused` and
  `gate`, and its hint names `doctor --probe --backend <id>`.
  `agent-mcp runs show` also prints `gate` (agy diff review). Found by
  Codex's step 4 report; fixed by the manager.
- **Step 4, `cwd` in refusal records.** A refusal before `cwd` is resolved
  (the version gate, depth, timeout) records `cwd: ""`, not the caller's raw
  string, because `runs_list` is shared across sessions (the no-echo
  design). A refusal after resolution records the resolved path. Manager
  fix.
