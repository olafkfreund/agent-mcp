---
status: approved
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

## Plan review

Codex (gpt-6.2-astra) reviewed this draft: NOT READY, 6 findings, all
confirmed against the code. The rules below are part of the plan and
override the steps where they differ.

1. **The timeout outlives the server.** `runOnFinish` starts a small
   detached supervisor (`process.execPath` with an inline script and the
   argv and timeout as arguments) in its own process group. The supervisor
   starts the command in a new process group, kills that whole group (TERM,
   then KILL after 2 s) when `timeout_s` passes, and exits. The server never
   waits for it, so `process.exit` after shutdown leaves the deadline in
   force. Test through the child-process server harness: close the client
   while a run finishes, observe the hook run once, and check that a
   TERM-ignoring grandchild is dead by the deadline even when its leader
   exited first.
2. **The executable.** `on_finish[0]` must be a bare command name (no `/`)
   or an absolute path; `./hook` and `hooks/finish` fail validation. Tests
   for both rejections and both accepted forms.
3. **Backend membership.** `fields()` takes the set of configured adapter
   ids; a well-formed but unknown id becomes `?` in argv, environment, the
   structured notice and the text line (tested in all four).
4. **The notice queue.** A tool reply that is final (not `inputRequired`)
   takes the whole queue and emits every entry except one whose id is the
   reply's own `run_id`, which is dropped, not kept. An `inputRequired`
   reply leaves the queue untouched. Test: terminal `run_status` for run A,
   then `agents_list` doesn't announce A. The shared test helper accepts
   multiline text for these replies.
5. **Every final write announces once.** Tests force the `dispose()`
   fallback (make `final.md` unwritable while `meta.json` stays writable)
   and expect one announcement matching the stored `run_store_failed`
   record; distinguish a graceful cancel from a forced `abandon()` at
   shutdown; and cover `abandon()`'s reviewing-parent branch.
6. **The failure log.** A missing executable and a non-zero exit each
   produce exactly one `agent-mcp: on_finish failed` line on stderr, with no
   executable, argument or child output in it.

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

- **Where runs are announced.** Instead of four call sites, `announce()` is
  called from `dispose()` (every run the server owns passes there once,
  after its final record: a normal end, a chained review's parent through
  `followReview()`, and the `run_store_failed` fallback) and from both
  branches of `abandon()` (server exit). A per-run set keeps it to once.
- **A notice the reply already covered.** A run's final record is written
  just before it is announced, so a `run_status` can show it final first.
  The server remembers runs a reply showed as final (bounded at 100) and
  drops their late notice, so an unrelated reply never repeats them.
- **Tests.** The queue cap of 20 has no test of its own. "A reconciled orphan
  is never announced" is by construction (`reapOne` has no announce path)
  rather than a test; the refusal case is tested.

Diff review (Codex gpt-6.2-astra, NOT READY, 7 findings; 6 fixed, 1 accepted
as a documented limit):

- A run is announced only after its final record was written (a
  `persisted` flag set by each final write): a hook never reports a state
  `meta.json` doesn't hold. Test, red without the flag.
- Only a reply that carries a verdict, a result or a refusal marks a run as
  reported; a tool error naming the run (a read past its deadline) no longer
  hides its later notice.
- The command's `PATH` keeps only absolute entries, and the supervisor runs
  in `/`, so a bare command name can't resolve inside a checkout.
- Reported runs are remembered for 10 minutes instead of the last 100, so a
  late notice can't be evicted and shown again.
- Tests added: the server closes its client during a run, the hook runs once
  with `cancelled`, and its TERM-ignoring grandchild dies by the deadline
  after the server has exited; a reviewing parent alone is announced on exit.
- The published config schema describes the `on_finish[0]` rule (JSON
  Schema can't express it; the server enforces it).
- Accepted limit: a hook that fails after the server has exited is killed by
  its supervisor but nothing logs `on_finish failed`, since no process with a
  log is left. Documented in `docs/security.md`.

