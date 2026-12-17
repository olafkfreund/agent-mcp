---
status: approved
issue: 159
spec: spec/2026-12-17-159-agy-settings-after-stop.md
tiers:
  1: "heavy — process-group stop is shared by every run's cleanup (concurrency)"
  2: "heavy — security check on every agy run end and failed start; red tests first"
  3: "heavy — RunManager stop, retry and finish paths (concurrency with the group stop)"
  4: "light — docs and changelog lines, checked by grep"
reviewers:
  - codex-plan  # plan review (team policy: heavy steps)
  - codex-diff  # diff review: the manager (Claude) implements; Codex did not
files:
  - plan/2026-12-17-159-agy-settings-after-stop.md
  - src/process-group.ts           # stopGroup returns whether the group is confirmed gone
  - src/backends/types.ts          # RunHandle.afterStop
  - src/backends/agy.ts            # start(): afterStop, reported labels, failed-start check
  - src/backends/agy-acp.ts        # done waits for MCP discovery to settle
  - src/runs.ts                    # retry path, after-stop call before finish()
  - src/policy.ts                  # verdict() reason for a stopped run
                                   # (RunManager also gets a test-only stopGroup option, step 3)
  - test/process-group.test.ts     # new
  - test/fixtures/agy/fake-acp.mjs # settingsWrite before stall; termWrite; agentsWrite
  - test/agy.test.ts
  - test/agy-acp.test.ts
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: report agy settings changes on stopped runs and from leftover processes

agy's settings are fingerprinted before each agy run and compared after it (#149). Today the comparison runs
inside the adapter when the agy transport finishes. A cancelled or timed-out run throws that result away, a
process agy leaves behind can still write before agent-mcp stops its process group, and a start that runs agy
(discovery) and then fails is never compared. This plan adds a comparison after agent-mcp has stopped the
group, on every path, plus one on a failed start, and keeps today's comparison.

Approved decisions carried over from the spec:

- `RunHandle` gets an optional `afterStop?(): Promise<string | undefined>`; only agy sets it.
- agy keeps its `done` check (normal runs and the retry rule unchanged) and adds `afterStop()`, which compares
  the same `before` with a new fingerprint, warns only for labels not yet reported on this handle, and returns
  `"agy_settings_changed"` when any label changed during the run (either check). A fingerprint failure is the
  change `fingerprint`.
- A failed start (`startTransport()` throws) is checked too: a change turns the throw into
  `Error("agy_settings_changed")`, which is never retried. The ACP transport's `done` waits for its `agy mcp
  list` discovery to settle, so a discovery write is seen even when `initialize` fails first.
- `stopGroup()` gets a `confirm` flag (default `false`: today's behaviour, returns `false`); RunManager passes
  it only for agy handles. With it, `stopGroup()` returns `true` only when `kill(-pgid, 0)` fails with `ESRCH` within the grace after the stop
  (no process of the group is left, zombies included). If the group still exists after the first round, one
  more round runs on a fresh scan. `false` when it cannot tell: no leader start time, not Linux, or the group
  still exists. Every `stopGroup` call whose value is used catches a rejection as `false`.
- For agy runs only (a handle with `afterStop`), an unconfirmed stop, or a handle with no recorded PID, adds one
  `cleanup_unverified` error event per run; the check still runs, and a later write is a documented gap. Other
  backends keep today's events.
- `RunManager` calls `afterStop()` after every group stop: before `finish()` (normal end, cancel, timeout) and
  before a transient retry (a change there ends the loop).
- A run that was not stopped becomes `failed` / `agy_settings_changed`. A cancelled or timed-out run keeps its
  state and gets `error` and `verdict.reason` `agy_settings_changed` (owner decision, option a).
- Not covered: the server-exit path (`src/runs.ts:1407-1414`), a process that left the group (accepted), and
  agy commands run before the run's `before` fingerprint (probes; an implement run's version and handshake
  rechecks, `src/runs.ts:975-978`). O4b covers agent and MCP server discovery inside agy's `start()` only.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A cancelled agy run that changed a watched settings path reports it | `#159 cancelled` test (step 3) | pre-merge |
| O2 A timed-out agy run that changed a watched settings path reports it | `#159 timed out` test (step 3) | pre-merge |
| O3 A change written by a group process after the agy transport finished, before the group stop, is reported | `#159 leftover` test (step 3) | pre-merge |
| O4 The after-stop fingerprint is taken once the group stop is confirmed, else the run says cleanup_unverified | step 1 tests, `#159 order` and `#159 unconfirmed` tests (step 3) | pre-merge |
| O4b A settings change by agy's agent or MCP server discovery inside start() is reported even when the start fails | `#159 failed start` test (step 2) | pre-merge |
| O5 No-change agy runs and non-agy runs are unchanged; npm run check passes | existing #149 tests, `#159 once` and `#159 no change` tests, `npm run check` | pre-merge |
| O6 Live on p620: a cancelled agy run against a scratch HOME reports the change | the live run in Post-merge | post-merge |

## Steps

1. `src/process-group.ts:31-50` (`stopGroup`), confirmed stop (O4).
   - Signature `stopGroup(pgid, startTime, grace, confirm = false): Promise<boolean>`. Without `confirm`, the
     body is today's code unchanged and every exit returns `false`. The rest of this step is the `confirm` path.
   - Early returns where nothing can be checked (`!pgid`, invalid pgid, Linux
     without `startTime`) return `false`. Non-Linux keeps its signalling and returns `false` at the end
     (intent O4: not confirmable there).
   - Linux: factor today's TERM / wait / KILL / give-up sequence into a local `round(members)`. Run it on the
     first scan (skip the signals when `sameGroup()` is already false, as today). Then `gone()` polls
     `!signalGroup(pgid, 0)` (ESRCH) every 25 ms up to `grace` (at least 200 ms). If not gone: scan again with
     `groupMembers`, run `round` on those members, and poll `gone()` once more. Return its value.
     `signalGroup` already maps ESRCH to `false` and throws on other errors; a throw rejects `stopGroup`
     (callers that use the value catch it, step 3).
   - Existing callers (`src/runs.ts:995, 1409, 1856`) pass no `confirm`, ignore the value and behave as today.
   - New `test/process-group.test.ts` (Linux only, `skip` elsewhere), every spawned process killed in `t.after`:
     - fork on TERM: a `setsid sh -c` group whose leader traps TERM, starts `sleep 30 &` in the group, writes its
       PID to a file, and exits. `stopGroup` returns `true`; that PID is gone (`processIdentity(pid)` undefined
       or state `Z`). Red before: returns `undefined`, the sleep is alive.
     - a member that ignores TERM and KILL cannot be faked; instead a group whose leader start time does not
       match (`startTime: "0"`) → `false`, and `startTime` undefined → `false`.
     - an already-gone group (spawn, wait for exit, reap) → `true`.
     - without `confirm`, the fork-on-TERM group gives `false` and the same signals as today (a control that
       the default path is unchanged).
   → verify by `node --test test/process-group.test.ts`.
   Deps: none
   Traps:
   - A new worktree needs `npm ci` first.
   - `kill(pid, 0)` succeeds on a zombie; `processIdentity` state `Z` counts as gone in the test helper. The
     group probe `kill(-pgid, 0)` also sees zombies, so `gone()` waits for the reaping; agent-mcp's own leader
     is reaped by Node, orphans by init.
   Skills: none

2. agy adapter and handle type (O3 part, O4b, O5 part).
   - `src/backends/types.ts:33-44`: add to `RunHandle`, after `done`:
     `/** Run by RunManager once the process group is stopped; an error code to record, or undefined (#159). */`
     `afterStop?(): Promise<string | undefined>;`
   - `src/backends/agy.ts:224-234` (`start()`): keep `before`. Add `const reported = new Set<string>()` and a
     helper `check()` that runs `settingsFingerprint(home).then(after => settingsChanges(before, after))
     .catch(() => ["fingerprint"])`, sinks one `agy_settings_changed: <label>` warning per label not yet in
     `reported`, adds them, and returns `reported.size > 0`. `done` uses `check()` with today's outcome shape.
     Return `{ ...handle, done, afterStop: async () => (await check()) ? "agy_settings_changed" : undefined }`;
     `afterStop` never rejects.
   - Failed start: wrap `await startTransport(spec, sink)` in `try`; in `catch (error)`,
     `if (await check()) throw new Error("agy_settings_changed"); throw error;`.
   - `src/backends/agy-acp.ts:663-666` (`flow`): start discovery before the flow,
     `const discovery = configuredServers(binary, spec.cwd, env); discovery.catch(() => {});`, use it in the
     `Promise.all`, and in `done` (`src/backends/agy-acp.ts:712`) `await discovery.catch(() => {})` right after
     `await flow`, so the outcome (and agy's `done` check) comes after discovery has ended. `startAcp` returns
     the handle with an extra `discovery: Promise<unknown>` (agy-internal, not on `RunHandle`), and agy's
     `afterStop()` awaits `handle.discovery?.catch(() => {})` before `check()`: a stopped run can reach
     `afterStop()` without `done` having run (the stop side of the race, `src/runs.ts:997-1000`).
     Discovery is bounded by `execFile`'s 10 s timeout (`src/backends/agy-acp.ts:77`).
   - Fake, `test/fixtures/agy/fake-acp.mjs`: `scenario.mcpListWrite: { path, ms }`: in the `mcp list` branch
     (line 18), wait `ms`, write `$HOME/.gemini/<path>`, then answer as today; and `scenario.rpcErrorOn ===
     "initialize"` answers `initialize` with the RPC error (the branch at line ~195).
   - Fake, `test/fixtures/agy/fake-acp.mjs` before the `plain` subcommand table (line 22):
     `scenario.agentsWrite: { path }`: when `process.argv[4] === "agents"`, create
     `$HOME/.gemini/<path>` (with its folder) with `X`, and exit 1.
   - Red first:
     - `test/agy.test.ts` after the test at line 279, `#159 once`: the print fake writes
       `.gemini/config/hooks.json` during the turn; `done` fails with `agy_settings_changed`;
       `await handle.afterStop!()` returns `"agy_settings_changed"`; the events hold exactly one
       `agy_settings_changed: ` warning. Second case: no write; `afterStop()` returns undefined, no warning.
     - `test/agy-acp.test.ts` after the test at line 1301, `#159 failed start`: harness with
       `agentsWrite: { path: "config/hooks.json" }` and a spec with `agent: "x"`: `start()` rejects with
       `agy_settings_changed`, one warning. Without `agentsWrite` it still rejects with
       `unknown agy agent: x` (the fake lists its agents and exits 0; only the write differs).
     - `test/agy-acp.test.ts`, `#159 acp discovery`: ACP harness with a non-`inherit` `child_mcp` (so discovery
       runs), `rpcErrorOn: "initialize"`, `mcpListWrite: { path: "config/hooks.json", ms: 300 }`: `done` is
       `failed` with `agy_settings_changed` and one `agy_settings_changed: hooks.json` warning. Red before: the
       outcome is the handshake failure and no warning.
     - `test/agy-acp.test.ts`, `#159 stopped during discovery` (RunManager, via `imageManager` with a short
       `killAfterMs`): `mcpListWrite: { path: "config/hooks.json", ms: 800 }`, `kind: "ask"`; cancel at once
       (`wait_s: 0`). Result `cancelled`, `error` and `verdict.reason` `agy_settings_changed`, one warning. Red
       before (no wait for discovery in `afterStop`).
   → verify by `node --test --test-name-pattern="#159|settings" test/agy.test.ts test/agy-acp.test.ts`
     (red before: `afterStop` is not a function; the failed start rejects with the discovery error).
   Deps: none
   Traps:
   - Do not read or print real `~/.gemini` contents; tests use the harness HOME.
   - Warning labels are fixed names from `agySettingsPaths`; never put file contents in one.
   Skills: none

3. RunManager and verdict (O1-O4).
   - `src/policy.ts:749-752` (`verdict()`): for `cancelled` / `timed_out` return
     `reason: outcome.error === "agy_settings_changed" ? "agy_settings_changed" : outcome.status`.
   - Every `stopGroup` call in this step passes `confirm: !!run.handle?.afterStop` (agy only).
   - `src/runs.ts:1057-1063` (`stopHandle`): `run.stopping` resolves to `stopGroup`'s boolean, with
     `.catch(() => false)` on the chain, so the awaits at `src/runs.ts:997-1000, 1067, 1075` never see a
     rejection. Type `Promise<boolean> | undefined`.
   - One helper inside `execute()`, next to `record`: `unconfirmed()` records
     `{ type: "error", text: "cleanup_unverified" }` once per run (a flag on the closure).
   - `src/runs.ts:1011-1016` (retry path): for a handle without `afterStop`, keep today's
     `await stopGroup(...)` exactly (a rejection still propagates and no second attempt starts). For an agy
     handle, `const confirmed = await stopGroup(..., true).catch(() => false);` then, if
     `run.handle?.afterStop`: `if (!confirmed || !run.meta.pgid) unconfirmed();`
     `const stopError = await run.handle.afterStop().catch(() => "cleanup_failed");` and if set,
     `outcome = { ...outcome, status: "failed", error: stopError }` and `break`. All before
     `run.handle = undefined`.
   - `src/runs.ts:1020-1027`, in `execute()` before `await this.finish(run, outcome)` (`record` is in scope and
     `run.finishing` is still false):
     - normal path: keep today's `stopped` expression and `cleanup_unverified` event for every backend, but
       for agy runs take `stopGroup`'s value (`.then((value) => value, () => false)`); for other runs keep
       today's meaning (resolved means stopped).
     - then, if `run.handle?.afterStop`: on the stopped path (`run.stop` set) call `unconfirmed()` when
       `!(await run.stopping)`; on either path call it when `!run.meta.pgid`. Then
       `const stopError = await run.handle.afterStop().catch(() => "cleanup_failed")`; if set and
       `outcome.error !== stopError`: `outcome = { ...outcome, ...(!run.stop && { status: "failed" as const }),
       error: stopError }`. `finish()` keeps `status: run.stop` for a stopped run, so the state stays.
     - `cleanup_unverified` is written once per run: the normal path's existing event and `unconfirmed()` share
       the flag.
   - Result `error`: no change. `errorCode` passes `agy_settings_changed` and `cleanup_failed` through
     (`src/runs.ts:222`); agy failures are never classified, so `failure` does not hide it.
   - Fake, `test/fixtures/agy/fake-acp.mjs`:
     - move the `if (spec.settingsWrite)` block (lines 148-160) above the `if (spec.stall)` block (line 134),
       so a stalled turn writes and records first. No current test uses both.
     - `scenario.termWrite: { path }`: on the first `session/prompt` (so probes never start it), create
       `$HOME/.gemini/config`, spawn in the fake's process group (not detached)
       `sh -c 'trap "printf X > \"$1\"; exit 0" TERM; : > "$2"; sleep 30 & wait' sh <file> <ready>` with
       `<ready>` = `$HOME/.termwrite-ready`, with `stdio: "ignore"` and `.unref()` like `lingerChild`, record
       `{ termWritePid }`, and wait (poll, 2 s cap) until the ready file exists before handling the prompt any
       further.
     - `turn.promptError: true`: after the `termWrite` readiness wait, reply to that `session/prompt` with an RPC
       error instead of running the turn (the adapter turns it into `agy acp request failed: session/prompt`;
       confirm that text in the control run first).
   - Tests, red first, `test/agy-acp.test.ts` after the step 2 test. `imageManager` gets an optional
     `request` option merged into `manager.start(...)` (e.g. `kind`, `timeout_s`, `wait_s`); current callers
     unchanged. Its `finished` callback also receives the adapter outcome, and a new optional
     `wrap(handle) => RunHandle` replaces the handle it returns. `RunManager` gets a test-only constructor option
     `stopGroup` (default: the real one) used at the step 3 call sites. Cancel tests call `h.manager.start`
     directly with `wait_s: 0` and keep the `run_id`.
     - `#159 cancelled`: turn `{ settingsWrite: { path: "config/hooks.json" }, stall: true }`, `kind: "ask"`;
       wait until the transcript records the write; `manager.cancel(run_id, ...)`; then `manager.result`.
       `state: "cancelled"`, `verdict.reason` and `error` `agy_settings_changed`, exactly one
       `agy_settings_changed: hooks.json` warning in the run's `events.ndjson`.
     - `#159 timed out`: the same turn with `timeout_s: 2`; the test asserts the transcript recorded the write
       before reading the result: `state: "timed_out"`, same reason, error, warning.
     - `#159 leftover`: `kind: "ask"`, turn `{ chunks: ["done"] }`, `termWrite: { path: "config/hooks.json" }`.
       The `finished` callback (on the adapter's `done`) only records, into test variables, that it ran, whether
       the settings file exists, and the outcome's `error`; the test asserts after the result: ran, absent, no
       error.
       Result: `failed`, `verdict.reason` and `error` `agy_settings_changed`, exactly one warning in
       `events.ndjson` (from `afterStop`, since `done` saw nothing), the file holds `X`.
     - `#159 order`: the leftover setup with the injected `stopGroup` running the real stop, then holding its
       promise on a gate the test controls. While held: `afterStop` (wrapped through `wrap`) has not run. After
       release: it ran, `termWritePid` was gone (`processIdentity` undefined or state `Z`) and the file held `X`
       when it ran, and the result is `agy_settings_changed`.
     - `#159 unconfirmed`: three cases, each a separate run, each with exactly one `cleanup_unverified` error in
       `events.ndjson` and the change still reported: (a) the injected `stopGroup` runs the real stop and
       returns `false`; (b) it runs the real stop and rejects; (c) `wrap` returns the handle with
       `pid: undefined` (so no group is recorded or stopped) and the `finished` callback writes
       `.gemini/config/hooks.json` after `done`. A handle without `afterStop` (wrap deletes it) under (a) gets no
       `cleanup_unverified` beyond today's and no `confirm` (O5).
     - `#159 non-agy retry stop rejects`: a handle without `afterStop` (wrap deletes it), a transient error as
       in `#159 retry`, and the injected `stopGroup` rejecting: no second launch (one `session/prompt`), as
       today.
     - `#159 retry`: `policy.transient_errors: ["agy acp request failed: session/prompt"]` (the fixed text the
       adapter emits for a failed RPC), turn `{ promptError: true }`. Control without `termWrite`: the first
       adapter outcome's `error` is that text, two launches (two `session/prompt` records) and `retried: true`,
       proving the pattern matches. With `termWrite`: one launch, `agy_settings_changed`, `retried` unset. Red before.
     - `#159 no change`: `kind: "ask"`, turn `{ chunks: ["done"] }`: `succeeded`, no `error`, no
       `agy_settings_changed` or `cleanup_unverified` warning.
   - The existing `RunManager preserves agy_settings_changed and never retries it` test stays unchanged and
     passes.
   → verify by `node --test --test-name-pattern="#159|#149|agy_settings" test/agy-acp.test.ts test/agy.test.ts`;
     record the red run (cancelled, timed out, leftover, retry fail on the step 2 code).
   Deps: 1, 2
   Traps:
   - `run.handle` is cleared before a retry; call `afterStop` before that line.
   - Queued runs never reach `execute()`; failed starts have no handle. Both are covered by the optional chain
     and step 2.
   - Keep `afterStop` before `finish()`: inside it, `record` drops events.
   Skills: none

4. Docs (O5).
   - `docs/security.md:414-415`: replace the "Not covered" bullet with: the check runs again after agent-mcp
     stops the run's process group, and on a start that fails after running agy, so a cancelled or timed-out
     run, a leftover process in the group, and agy's agent or MCP server discovery inside a start that then fails
     are covered; a cancelled or timed-out run
     keeps its state with `error` and reason `agy_settings_changed`. If the group stop cannot be confirmed the
     run's log says `cleanup_unverified` and a later write is not seen. Not covered: a process that left the
     group, a run still going when the server exits, and agy commands run before the run's first fingerprint
     (probes, an implement run's version and handshake rechecks) (#159).
   - `CHANGELOG.md` Unreleased: `- Security: agy settings changes made by a cancelled or timed-out run, by a
     process agy left behind in its group, or by agy's agent or MCP server discovery during a failed start, are
     reported as
     `agy_settings_changed` (#159).`
   → verify by `grep -n "#159" docs/security.md CHANGELOG.md` and `npm run check`.
   Deps: 3
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the next nixos_config bump on p620 and razer (owner's OK); check that
   `pkgs/agent-mcp/herdr-observation.patch` still applies (it touches `src/runs.ts`).
2. O6 on p620, all in a scratch folder: scratch `XDG_CONFIG_HOME` and `XDG_STATE_HOME`, a scratch HOME with
   an empty `.gemini/config`, a scratch git repo, and `backends.agy.binary` set to a wrapper script. When its
   arguments are the run transport (`acp` with no probe-only flags, or the print transport's prompt arguments,
   as recorded by an argv log like #148's), the wrapper starts, as its own child (same process group), a
   TERM-trap writer that writes its own process group ID into `<scratch HOME>/.gemini/config/hooks.json` on TERM
   and touches `ready-<pgid>`; then it `exec`s the real agy with its arguments. Any other invocation just
   `exec`s agy. Start an agy ask with a prompt that keeps it busy ("count slowly to 200"), read the run's
   recorded `pgid` from its `meta.json`, wait for `ready-<that pgid>`, cancel the run, then read its result:
   `state: cancelled`, `error: agy_settings_changed`, and `hooks.json` holds that pgid. Never point it at the
   real HOME; do not print other settings paths.

## Tests

- `node --test test/process-group.test.ts` → all pass; the new-member case fails before step 1.
- `node --test --test-name-pattern="#159|#149|agy_settings" test/agy.test.ts test/agy-acp.test.ts` → all
  pass; the #159 cases fail before steps 2-3.
- `npm run check` → all pass, none skipped.

## Rollback

Revert the merge commit. No stored state or config format changes.

## Deviations

None yet.

## Evidence

- 1 red: `node --test test/process-group.test.ts` on the old src → 4 fail (stopGroup returns undefined, not true/false)
- 1: `node --test test/process-group.test.ts` → pass 4, fail 0
- 1: test/process-group.test.ts
- 2 red: `node --test --test-name-pattern="#159" test/agy.test.ts test/agy-acp.test.ts` on the old src → 3 fail (#159 once, failed start, ACP discovery)
- 2: `node --test --test-name-pattern="#159|settings" test/agy.test.ts test/agy-acp.test.ts` → pass 20, fail 0
- O4b: `node --test --test-name-pattern="#159 a failed start|#159 ACP waits" test/agy-acp.test.ts` → pass 2
- 3 red: `node --test --test-name-pattern="#159" test/agy-acp.test.ts` with steps 1-2 only → 11 of the 12 step 3 tests fail (the no-change test passes; the non-agy retry test needs the injected stop the old manager ignores)
- 3: `node --test --test-name-pattern="#159" test/agy-acp.test.ts` → pass 14, fail 0
- O1: `#159 a cancelled agy run that changed agy's settings reports it and keeps its state` → pass
- O2: `#159 a timed_out agy run that changed agy's settings reports it and keeps its state` → pass
- O3: `#159 a change written by a process left in the group after done is reported` → pass
- O4: `#159 afterStop runs only once the group stop has resolved, with the leftover writer gone`, `#159 an unconfirmed group stop (resolves false|rejects)`, `#159 a handle with no PID is unconfirmed and still checked` → pass
- O5: `#159 an agy run that changes nothing`, `#159 a handle without afterStop keeps today's stop and events`, existing #149 tests → pass
- 4: `grep -n "#159" docs/security.md CHANGELOG.md` → CHANGELOG.md:6, docs/security.md:418, 423
- 4: `npm run check` → pass 807, fail 0, skipped 0
- O5: `npm run check` → pass 807, fail 0, skipped 0
- 3: after codex-diff r1: `npm run check` → pass 809, fail 0, skipped 0
- 3 red: `#159 stopGroup with confirm never signals a group whose leader did not match, even after that leader exits` and `#159 a cancel during an agy retry's cleanup ...` on the code before the r1 fixes → both fail (the second: error `agy acp request failed: session/prompt`, not `agy_settings_changed`)
- 3: after codex-diff r2: `npm run check` → pass 809, fail 0, skipped 0
- 3 red: `#159 a cancel during an agy retry's cleanup ...` with the `if (run.stop) break` guard removed → fails (error `agy acp request failed: session/prompt`, not `agy_settings_changed`)
- 1: after codex-diff r3: `npm run check` → pass 809, fail 0, skipped 0
- 1: after codex-diff r4: `npm run check` → pass 809, fail 0, skipped 0

## Review triage

- codex-plan r1: 7 findings
- codex-plan r1 F1 [blocker] stopGroup is best effort, so O4 is not guaranteed => fixed (spec and intent amended: confirmed stop with a rescan, else cleanup_unverified; step 1)
- codex-plan r1 F2 [blocker] calling afterStop in finish() after run.finishing drops its warnings => fixed (step 3 calls it in execute() before finish())
- codex-plan r1 F3 the O1/O2 fixture never writes: stall returns before settingsWrite => fixed (step 3 moves settingsWrite above stall; cancel tests call manager.start directly)
- codex-plan r1 F4 a failed start (agent or MCP discovery) can still lose a change; retry path dereferences run.handle => fixed (spec amended, O4b, step 2 failed-start check; step 3 uses run.handle?.)
- codex-plan r1 F5 the existing retry test cannot reach the new retry branch => fixed (step 3 `#159 retry` test)
- codex-plan r1 F6 O6 has no reproducible live trigger => fixed (Post-merge 2: wrapper binary with a TERM-trap writer and a ready file)
- codex-plan r1 F7 fixture details: config dir, ready signal, probe isolation, zombie check, ask kind for no-change, line numbers => fixed (step 3 fake and tests; line numbers corrected)
- codex-plan r2: 7 findings
- codex-plan r2 F1 [blocker] a scan can miss a member that forks and exits mid-scan; non-Linux could return true => fixed (spec amended: confirmation is kill(-pgid, 0) ESRCH, non-Linux false; step 1)
- codex-plan r2 F2 [blocker] retry path drops the stop result; rejections skip afterStop; no-PID handles; keep other backends unchanged => fixed (step 3: catch at source, unconfirmed() for agy handles only, retry path, `#159 unconfirmed` test)
- codex-plan r2 F3 rpcErrorOn does not cover session/prompt, so the retry test cannot fail the prompt => fixed (step 3: `turn.promptError` after writer readiness, control run proves the retry)
- codex-plan r2 F4 the leftover test's callback assertion can be masked; the fake must wait for writer readiness => fixed (step 3: record in callback, assert after the result; fake waits for the ready file)
- codex-plan r2 F5 the O6 ready file can come from a probe => fixed (Post-merge 2: writer only on the run transport, ready file and content keyed by the run's recorded pgid)
- codex-plan r2 F6 the failed-start control expects the wrong error => fixed (step 2: `unknown agy agent: x`)
- codex-plan r2 F7 startup coverage boundary (probes, version and handshake rechecks before the baseline) => fixed (spec Not covered, O4b narrowed to discovery in start(); docs and changelog wording narrowed)
- codex-plan r3: 8 findings
- codex-plan r3 F1 [blocker] ACP MCP discovery can outlive a failed initialize and write after both checks => fixed (spec amended; step 2: done awaits discovery, `#159 acp discovery` test)
- codex-plan r3 F2 [blocker] the retry control cannot retry: the adapter emits a fixed error text => fixed (step 3: pattern `agy acp request failed: session/prompt`, control asserts it)
- codex-plan r3 F3 the no-PID test cannot write; launched cannot replace the handle => fixed (step 3: `wrap` hook, write in `finished`, real stop before forced false)
- codex-plan r3 F4 the warning label is hooks.json, not config/hooks.json => fixed (step 3 assertions)
- codex-plan r3 F5 the order test can pass before confirmation; rejection path untested => fixed (step 3: gated stop promise; rejected-stop case)
- codex-plan r3 F6 the stricter stop changes every caller, against O5 => fixed (spec and step 1: `confirm` flag, agy only)
- codex-plan r3 F7 the leftover writer's lifetime and the finished callback contract => fixed (step 3: stdio ignore and unref; finished gets the outcome and records that it ran)
- codex-plan r3 F8 the spec's Verification omits O4b and disagrees on O6 => fixed (spec Verification rewritten)
- codex-plan r4: 2 findings
- codex-plan r4 F1 a stopped ACP run can reach afterStop before MCP discovery writes => fixed (spec amended; step 2: afterStop awaits the handle's discovery promise; `#159 stopped during discovery` test)
- codex-plan r4 F2 normalizing the retry stop's rejection for every backend lets a non-agy run retry with its group alive => fixed (step 3: non-agy retry path unchanged; `#159 non-agy retry stop rejects` test)
- codex-diff r1: 3 findings
- codex-diff r1 F1 a leader seen with the wrong start time was forgotten, so after it exits the second scan could signal another group => fixed (process-group: a foreign leader returns false at once; new process-group test)
- codex-diff r1 F2 a cancel during an agy retry's cleanup cleared the handle, skipping the final check => fixed (runs: break before clearing the handle when run.stop is set; `#159 a cancel during an agy retry's cleanup` test)
- codex-diff r1 F3 the non-agy retry test could pass without reaching the injected stop => fixed (the test waits for the injected rejection before counting launches)
- codex-diff r2: 3 findings
- codex-diff r2 F1 a foreign leader was acted on only after the first scan and round, so a leader exiting in between still let the scan signal its group => fixed (process-group: `confirm && foreign` returns before any scan; the exit-in-between ordering has no deterministic test, the code path is one early return)
- codex-diff r2 F2 the cancel-during-retry test could pass without the run.stop guard: its write could land before the retry check read the file => fixed (the writer waits for the first afterStop to resolve and the test asserts it saw nothing; fails with the guard removed)
- codex-diff r2 F3 the non-agy retry test could count a final-cleanup stop as the retry stop => fixed (a distinct killAfterMs marks the retry's stop; the test asserts the first stop used it)
- codex-diff r3: 1 finding
- codex-diff r3 F1 a scan that itself saw a foreign leader returned the same empty list as an empty group, so a PGID reused between the identity read and the scan could still be signalled later => fixed (groupMembers returns null on a mismatch; a confirmed stop ends on null from either scan; the reuse race has no deterministic test)
- codex-diff r4: 1 finding
- codex-diff r4 F1 the /proc walk read the leader again and could trust a reused ID's new leader (the same loop is on main) => fixed (the walk returns null when it sees the leader with another start time; PID reuse has no deterministic test)
