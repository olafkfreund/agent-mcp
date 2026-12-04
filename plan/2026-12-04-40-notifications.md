---
status: draft
issue: 40
spec: spec/2026-12-04-40-notifications.md
# coders: none. The manager implements it in order; it changes the run lifecycle (src/runs.ts) that #36 and #38 also touch.
tiers:
  1: standard   # config section and loosening rule
  2: heavy      # runs a program from the server on every finished run: env allowlist, timeout, once-only across exit paths
  3: standard   # the notice line in every tool reply
  4: light      # docs
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-04-40-notifications.md
  - src/config.ts
  - src/configure.ts
  - schema/config.schema.json
  - src/runs.ts
  - src/notify.ts               # new: build argv and env, spawn with a timeout
  - src/server.ts
  - test/config.test.ts
  - test/configure.test.ts
  - test/notify.test.ts         # new
  - test/runs.test.ts
  - test/server.test.ts
  - docs/config.md
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Completion notifications

Approved decisions: off by default, `notify-send` as the documented example
and turned on for p620 and razer by nixos_config; every started run in any
final state, from the server that finished it, never from reconcile and never
for refusals; no built-in bus posting; a notice line in the next tool reply,
once per run.

## Steps

1. **Config** (`src/config.ts`, `src/configure.ts`, schema, docs/config.md).
   - `notifications`: strict, `prefault({})`: `on_finish` optional array of
     1-16 non-empty strings; `timeout_s` int 1-60, default 10.
   - `safeChange`: any change to `notifications.on_finish` is loosening;
     `timeout_s` changes are safe.
   - Tests: valid and invalid values; loosening rows.
   - Check: `npm run check`.
2. **`announce` and the command** (`src/runs.ts`, new `src/notify.ts`).
   - `src/notify.ts`: `fields(meta)` returns validated `{ run_id, backend,
     kind, state }` (UUID pattern; backend `^[a-z]{1,16}$`; kind and state
     from their enums; else `?`); `argv(template, fields)` replaces
     `{run_id}`, `{backend}`, `{kind}`, `{state}` in each element (plain
     `replaceAll`, no other expansion); `env(fields, source = process.env)`
     copies only `PATH`, `HOME`, `USER`, `LANG`, `DISPLAY`,
     `WAYLAND_DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` and
     adds `AGENT_MCP_RUN_ID`, `AGENT_MCP_BACKEND`, `AGENT_MCP_KIND`,
     `AGENT_MCP_STATE`; `runOnFinish(command, fields, timeoutS)` spawns
     detached with `stdio: "ignore"`, kills the process group after the
     timeout, logs one fixed stderr line on error or non-zero exit, never
     throws, isn't awaited by callers.
   - `RunManager`: `private announced = new Set<string>()` and
     `private announce(meta)`: return if announced, refused or `review_of`;
     add the id; if `config.notifications.on_finish`, `runOnFinish`; call
     `this.onFinished?.(fields)` (a constructor option for the server, §3).
   - Call sites, each right after the final record is written:
     `finish()` when not chained (`src/runs.ts:709`), `followReview()` after
     its final write (`:760`), `dispose()`'s `run_store_failed` fallback
     (`:815`), `abandon()` both branches (`:900`). Not `reapOne`.
   - Tests (`test/notify.test.ts`, `test/runs.test.ts`): a fake command
     script records argv and env to a file: once per run on success,
     failure, cancel, server exit, and a chained review (parent only, one
     call); never on a refusal or a reconciled orphan; the env holds exactly
     the allowlist plus the four variables (a planted
     `ANTHROPIC_API_KEY` and the prompt are absent); placeholders replaced;
     a hanging command killed after `timeout_s: 1`; a failing command
     changes no verdict.
   - Check: `npm run check`.
   - Traps: `announce` must never throw into the run lifecycle (wrap the
     callback); run it after the record write so a crash before it loses
     only a notification.
3. **The notice line** (`src/server.ts`).
   - The server passes `onFinished` to the manager (both are built in
     `serve()`) and keeps a queue of at most 20 field sets (oldest dropped).
   - The `tool(...)` wrapper in `createServer`, after the handler returns:
     drain the queue except an entry whose `run_id` equals the reply's
     `run_id`; add `finished: [...]` to `structuredContent` and append
     `agent-mcp: run <id> <state> (<backend> <kind>)` lines to the text
     content. Every tool's output schema gains `finished` (optional array of
     the four strings).
   - Tests (`test/server.test.ts`): a run started and finished; the next
     `agents_list` (or any tool) carries it once in both forms; a
     `run_status` about that run doesn't; the cap of 20.
   - Check: `npm run check`.
4. **Docs** (`docs/config.md`, `docs/tools.md`, `docs/security.md`,
   `CHANGELOG.md`): the setting with the `notify-send` example, what the
   command gets and never gets, the `finished` field and line.
   - Check: `npm run check`.

## Tests

`npm run check`, `nix build`; live on p620 after deploy (a desktop
notification and the notice line).

## Rollback

Revert the merge commit; a config with `notifications` must drop it.

## Deviations

None yet.
