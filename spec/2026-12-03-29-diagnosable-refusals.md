---
status: approved
issue: 29
intent: intent/2026-12-03-29-diagnosable-refusals.md
---

# Spec: Stale servers and unexplained refusals

## Design

Four changes, each small, in the files that already own the behaviour.

### 1. A stale server reports itself (`src/server.ts`, new `src/staleness.ts`)

- **What "stale" means.** At startup the server resolves `agent-mcp` on its
  own `PATH` to a real path and remembers it as the launcher path. Under Nix
  that is `/nix/store/<hash>-agent-mcp-<v>/bin/agent-mcp`. On later calls it
  resolves again. A different real path means a newer build is installed
  than the one running: the server is stale.
- **No launcher at startup.** If `agent-mcp` is not on `PATH` at startup (for
  example a development checkout run by path), detection is off and never
  reports stale.
- **Caching.** The check is cached for 30 s, like the backend version cache
  (`src/runs.ts:118`), so it costs one `realpath` walk at most every 30 s.
- **Where it shows.**
  - `agents_list` gains `server: { version, stale }`, where `version` is the
    running `package.json` version.
  - `run_start` results gain `stale_server: true`, only when stale, on every
    answer, refusals included.
  - The text fallback adds one line: `hint: agent-mcp was upgraded; reconnect
    this client to use it (Claude Code: /mcp → agent-mcp → Reconnect)`.
  - The server logs one stderr line the first time it notices.
- **It does not refuse, exit or restart.** On 2026-12-03 Claude Code did not
  restart a stdio server that was stopped: the session's tools went to
  "failed to connect" until a manual reconnect. Exiting by itself would turn
  a stale server into a dead one. That is why #28 step 2 is dropped for
  Claude Code; see "Alternatives rejected".

### 2. Backend binaries and config are picked up again

- **`pinnedBinary` (`src/binary.ts:20-34`).** It re-resolves when the pinned
  file no longer exists, for example after garbage collection removed the
  old store path. A pin that still exists is kept, so the program that the
  version gate checked is the program that runs. `implement` still asks the
  binary for its version on every run (`src/runs.ts:333`).
- **Config hot-reload.**
  - `loadConfig` (`src/config.ts:176`) returns the list of files it read.
  - `serve` keeps a `ConfigSource` holding the current config, the files'
    `mtimeMs` values (missing counts as 0) and the time of the last check.
  - Before `agents_list`, `run_start`, `config_preview` and `config_apply`,
    at most once every 2 s, it compares the mtimes. On a change it calls
    `loadConfig` again:
    - **Valid:** replace the config in the `RunManager` (new
      `manager.useConfig(config)`), replace the entries of the shared
      adapters map with `backendAdapters(config)`, and log
      `config reloaded`.
    - **Invalid:** keep the old config. `agents_list` reports
      `server.config_error: "invalid_config"` (fixed code, no file
      contents) until a valid file loads.
  - Runs already queued or running keep the adapter and spec they were
    created with (`Run.adapter`, `Run.spec`), so a reload never changes a
    run in flight. `max_concurrent_runs` and `transient_errors` take effect
    for the next run started from the queue.
  - Adapters injected through `ServeOptions.adapters` (tests) are never
    replaced.
  - `createServer` reads the config through the source instead of a
    captured constant.
  - `docs/config.md:14-16`, which says to restart, is rewritten.

### 3. Refusals are tool errors with evidence (`src/runs.ts`, `src/server.ts`)

- **Tool errors.** A `run_start` that returns without a run that started
  (`state: "failed"` from `start()` or `prepare()`), and the `not_found`
  answer of `run_status`, `run_result`, `run_send` and `run_cancel`, set
  `isError: true` on the tool result. `structuredContent` stays as it is,
  so callers that read `reason` keep working.
- **Version-gate detail.** A `backend_unverified` refusal adds
  `gate: { installed_version, tested_version, state }`:
  - `state` is `unverified` or `failed` (from `gateState`).
  - Each version is kept only if it matches `^[0-9A-Za-z.+_-]{1,64}$`,
    otherwise dropped, so CLI output cannot inject text.
  - The text hint names the command:
    `agent-mcp doctor --probe --backend <id>`.
- **A record of each refusal.** When the request parsed (so not
  `invalid_request`), `prepare` writes the run directory with `meta.json`
  in `state: "failed"`, `reason` and `refused: true`, holding the
  same request metadata a started run records (backend, kind, cwd, role,
  timeout_s) and the `gate` detail. It is not deleted after the refusal.
  - `run_start` returns its `run_id`, so `run_result`, `runs_list` and
    `agent-mcp runs` show it.
  - No prompt, environment or config is written. `events.ndjson` stays
    empty.
  - Exception: a refusal caused by the deadline (`deadline_exceeded`) or by
    shutdown (`server_exiting`) is not a policy decision, so its directory
    is still removed as today.
- `runs_list` items gain `refused: true` when set.

### 4. `doctor --probe` no longer deadlocks on a failed guard (`src/doctor.ts:190`)

- The precondition that skips the model probe ignores checks named `guard`
  and `guard-probe`. Guards gate `implement` only (`src/policy.ts:361`), and
  the version probe is a read-only one-turn `ask`.
- The guard failure is still printed as `fail`, and `checkGuards` still
  refuses `implement` exactly as today.

### Output schema changes (all additive, all optional)

| Tool | New field |
|---|---|
| `agents_list` | `server: { version, stale, config_error? }` |
| `run_start` | `stale_server`, `gate` |
| `run_result` | `refused`, `gate` |
| `runs_list` items | `refused` |

Docs:
- `docs/tools.md`: the fields, `isError`, and refusal records.
- `docs/config.md`: hot-reload.
- `docs/security.md`: refusal records hold metadata only, and the staleness
  check reads only `PATH`.
- `CHANGELOG.md`: the `Unreleased` section.

## Alternatives rejected

- **Exit when stale and idle (#28 step 2).** Claude Code did not restart a
  stopped server on 2026-12-03, so this leaves a broken session. Revisit
  only if a client is shown to respawn, and then as an opt-in.
- **Refuse new runs while stale.** The old build still works in most cases,
  and the warning reaches the caller anyway. Refusing would stop work
  without fixing anything.
- **Compare the running `package.json` version with the installed one.**
  Builds of the same version differ (fifteen `0.0.0` servers here were
  different store paths), so only the real path catches them.
- **Watch the config with `fs.watch`.** It needs inotify, handles editors
  that swap files badly, and needs cleanup on shutdown. An mtime check per
  call is enough for a file that changes a few times a month.
- **Report config changes without reloading.** It is simpler, but leaves
  `config_apply`'s "restart to use" step, which the intent removes.
- **A daemon with a thin shim (#42).** It solves staleness structurally,
  but it is large. It stays on the roadmap, to decide after this ships.

## Risks

- **Hot-reload races a run that is being prepared.** `prepare` reads
  `this.config` once into a local variable (`src/runs.ts:315`), so a run
  sees one config throughout. A reload between two runs is the intended
  behaviour.
- **A reload loosens policy.** Only a file the owner writes can do that;
  `config_apply` already asks for consent before writing. The reload does
  not make anything looser than a restart would.
- **More run directories.** Refusals now leave records. A caller looping on
  a refusal could write many small directories until #33 adds retention.
  Each record is a single `meta.json`, about 1 KB.
- **False "stale" when `PATH` changes** within the server's own environment.
  `PATH` is fixed at spawn, so this can only follow a change of the launcher
  the `PATH` points to, which is the case we want to report.
- **Hosts:** p620, razer and p510 after the nixos_config pin bump. Sessions
  still on old builds will not show the new flag until they reconnect once.

## Verification

- **Unit tests:**
  - `test/server.test.ts`:
    - stale detection with an injected launcher resolver: `agents_list`
      shows `stale: true`, `run_start` carries `stale_server`, and the text
      hint is present;
    - `isError` on a policy refusal and on `not_found`;
    - config hot-reload changes `enabled` for the next `run_start`, and an
      invalid file keeps the old config and reports `config_error`.
  - `test/runs.test.ts`:
    - a `backend_unverified` refusal returns a `run_id`, a record with
      `refused: true` and `gate`, and no prompt text on disk;
    - `deadline_exceeded` leaves no directory;
    - a version containing spaces is dropped from `gate`.
  - A `pinnedBinary` test: the pinned file deleted, then re-resolved.
  - `test/cli.test.ts`: doctor with a failing guard probe still runs the
    model probe.
- **Suite:** `npm run check` and `nix build` pass.
- **Live, on p620 with the new build:**
  - Start a server, then point `PATH` at a different `agent-mcp` and call
    `agents_list`. It shows `stale: true`.
  - With agy 1.5.22 and the failing guard probe,
    `agent-mcp doctor --probe --backend agy` reaches the model probe.
  - An agy `ask` refused by the gate on a config without
    `allow_unverified` returns `gate` and a `run_id` that
    `agent-mcp runs show` displays.
