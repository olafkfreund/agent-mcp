---
status: draft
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
  - src/runs.ts                    # retry path, after-stop call before finish()
  - src/policy.ts                  # verdict() reason for a stopped run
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
  `Error("agy_settings_changed")`, which is never retried.
- `stopGroup()` returns `true` only when a fresh scan after the stop finds no live member; new members found by
  that scan get one more stop round. `false` when it cannot tell (no leader start time, not Linux, members left).
  An unconfirmed stop adds one `cleanup_unverified` warning; the check still runs, and a later write is a
  documented gap.
- `RunManager` calls `afterStop()` after every group stop: before `finish()` (normal end, cancel, timeout) and
  before a transient retry (a change there ends the loop).
- A run that was not stopped becomes `failed` / `agy_settings_changed`. A cancelled or timed-out run keeps its
  state and gets `error` and `verdict.reason` `agy_settings_changed` (owner decision, option a).
- Not covered: the server-exit path (`src/runs.ts:1407-1414`) and a process that left the group (accepted).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A cancelled agy run that changed a watched settings path reports it | `#159 cancelled` test (step 3) | pre-merge |
| O2 A timed-out agy run that changed a watched settings path reports it | `#159 timed out` test (step 3) | pre-merge |
| O3 A change written by a group process after the agy transport finished, before the group stop, is reported | `#159 leftover` test (step 3) | pre-merge |
| O4 The after-stop fingerprint is taken once the group stop is confirmed, else the run says cleanup_unverified | `#159 order` test (step 3) and the step 1 tests | pre-merge |
| O4b A settings change by an agy command run while starting is reported even when the start fails | `#159 failed start` test (step 2) | pre-merge |
| O5 No-change agy runs and non-agy runs are unchanged; npm run check passes | existing #149 tests, `#159 once` and `#159 no change` tests, `npm run check` | pre-merge |
| O6 Live on p620: a cancelled agy run against a scratch HOME reports the change | the live run in Post-merge | post-merge |

## Steps

1. `src/process-group.ts:31-50` (`stopGroup`), confirmed stop (O4).
   - Return type `Promise<boolean>`. Every early `return` that means "nothing could be checked" (`!pgid`,
     invalid pgid, Linux without `startTime`) returns `false`. The non-Linux path returns
     `!signalGroup(pgid, 0)` at the end.
   - After the existing TERM/KILL logic (also when `sameGroup()` was false at the start), Linux scans again
     with `groupMembers(pgid, startTime)`. Empty → `true`. Non-empty (members forked after the first scan) →
     one more round on those members with the same TERM, grace, KILL, give-up wait, then scan again and return
     whether it is empty. Factor the round into a local helper so both rounds share it.
   - Existing callers (`src/runs.ts:995, 1014, 1024, 1061, 1409, 1856`) keep compiling; only 1024 and 1061 use
     the value (step 3).
   - New `test/process-group.test.ts` (Linux only, `skip` elsewhere):
     - a `setsid sh` group whose leader, on TERM, starts a new member in the group (`sleep 30 &`) and exits:
       `stopGroup` returns `true` and the new member is gone (`processIdentity(pid)` undefined or state `Z`);
       red before (returns undefined and the member is alive);
     - `startTime` undefined → `false`; an already-gone group → `true`.
   → verify by `node --test test/process-group.test.ts`.
   Deps: none
   Traps:
   - A new worktree needs `npm ci` first.
   - `kill(pid, 0)` succeeds on a zombie; use `processIdentity` and treat state `Z` as gone, as
     `groupMembers` does.
   - Kill every process a test starts in `t.after`.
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
       `agy agent discovery failed`.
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
   - `src/runs.ts:1061`: `run.stopping` resolves to `stopGroup`'s boolean (type `Promise<boolean>`; the
     `within` fallback still leads to the `stopGroup` call).
   - `src/runs.ts:1011-1016` (retry path): after `if (run.handle) await stopGroup(...)` and before
     `run.handle = undefined`: `const stopError = await run.handle?.afterStop?.().catch(() => "cleanup_failed")`;
     if set, `outcome = { ...outcome, status: "failed", error: stopError }` and `break`.
   - `src/runs.ts:1020-1027`, in `execute()` where `record` is in scope and `run.finishing` is still false:
     - normal path: `stopped` is `await stopGroup(...)`'s value (a reject is `false`), so a member forked after
       the scan also gives `cleanup_unverified`;
     - stopped path (`run.stop` set): `if (run.handle && !(await run.stopping)) record(cleanup_unverified)`;
     - then, before `await this.finish(run, outcome)`:
       `const stopError = await run.handle?.afterStop?.().catch(() => "cleanup_failed")`; if set and
       `outcome.error !== stopError`: `outcome = { ...outcome, ...(!run.stop && { status: "failed" as const }),
       error: stopError }`. `finish()` keeps `status: run.stop` for a stopped run, so the state stays.
     Calling it here, not inside `finish()`, keeps the warnings: `record` drops events once
     `run.finishing` is set (`src/runs.ts:937`).
   - Result `error`: no change. `errorCode` passes `agy_settings_changed` and `cleanup_failed` through
     (`src/runs.ts:222`); agy failures are never classified, so `failure` does not hide it.
   - Fake, `test/fixtures/agy/fake-acp.mjs`:
     - move the `if (spec.settingsWrite)` block (lines 148-160) above the `if (spec.stall)` block (line 134),
       so a stalled turn writes and records first. No current test uses both.
     - `scenario.termWrite: { path }`: on the first `session/prompt` (not in probes), create
       `$HOME/.gemini/config`, spawn in the fake's process group (not detached)
       `sh -c 'trap "printf X > \"$1\"; exit 0" TERM; : > "$2"; sleep 30 & wait' sh <file> <ready>` with
       `<ready>` = `$HOME/.termwrite-ready`, and record `{ termWritePid }`.
   - Tests, red first, `test/agy-acp.test.ts` after the step 2 test. `imageManager` gets an optional
     `request` option merged into `manager.start(...)` (e.g. `kind`, `timeout_s`, `wait_s`); current callers
     unchanged. Cancel tests call `h.manager.start` directly with `wait_s: 0` and keep the `run_id`.
     - `#159 cancelled`: turn `{ settingsWrite: { path: "config/hooks.json" }, stall: true }`, `kind: "ask"`;
       wait until the transcript records the write; `manager.cancel(run_id, ...)`; then `manager.result`.
       `state: "cancelled"`, `verdict.reason` and `error` `agy_settings_changed`, exactly one
       `agy_settings_changed: config/hooks.json` warning in the run's `events.ndjson`.
     - `#159 timed out`: the same turn with `timeout_s: 1`: `state: "timed_out"`, same reason, error, warning.
     - `#159 leftover`: `kind: "ask"`, turn `{ chunks: ["done"] }`, `termWrite: { path: "config/hooks.json" }`;
       the test waits for the ready file before the turn ends (a `delayOn` on the prompt). The `finished`
       callback (on `done`) asserts the settings file is absent then. Result: `failed`,
       `verdict.reason` and `error` `agy_settings_changed`, one warning in `events.ndjson` (from `afterStop`,
       since `done` saw nothing), the file holds `X`.
     - `#159 order`: the leftover setup with `launched` wrapping `handle.afterStop` to record, when called,
       whether `termWritePid` is gone (`processIdentity` undefined or state `Z`): it must be gone, and the file
       must hold `X` at that moment.
     - `#159 retry`: `policy.transient_errors` matching the fake's `rpcErrorOn: "session/prompt"` error text
       (confirm the outcome's error text first), plus `termWrite`. Result `agy_settings_changed`, one launch
       (one `session/prompt` in the transcript), `retried` unset. Red before (the run retries).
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
     run, a leftover process in the group, and agent or MCP discovery are covered; a cancelled or timed-out run
     keeps its state with `error` and reason `agy_settings_changed`. If the group stop cannot be confirmed the
     run's log says `cleanup_unverified` and a later write is not seen. Not covered: a process that left the
     group, and a run still going when the server exits (#159).
   - `CHANGELOG.md` Unreleased: `- Security: agy settings changes made by a cancelled or timed-out run, by a
     process agy left behind in its group, or by agy commands run while starting, are reported as
     `agy_settings_changed` (#159).`
   → verify by `grep -n "#159" docs/security.md CHANGELOG.md` and `npm run check`.
   Deps: 3
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the next nixos_config bump on p620 and razer (owner's OK); check that
   `pkgs/agent-mcp/herdr-observation.patch` still applies (it touches `src/runs.ts`).
2. O6 on p620, all in a scratch folder: scratch `XDG_CONFIG_HOME` and `XDG_STATE_HOME`, a scratch HOME with
   an empty `.gemini/config`, a scratch git repo, and `backends.agy.binary` set to a wrapper script. The
   wrapper starts, in its own process group, the same TERM-trap writer as the `termWrite` fake (writes
   `<scratch HOME>/.gemini/config/hooks.json` on TERM, touches a ready file), then `exec`s the real agy with
   its arguments. Start an agy ask with a prompt that keeps it busy ("count slowly to 200"), wait for the
   ready file, cancel the run, then read its result: `state: cancelled`, `error: agy_settings_changed`.
   Never point it at the real HOME; do not print other settings paths.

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

## Review triage

- codex-plan r1: 7 findings
- codex-plan r1 F1 [blocker] stopGroup is best effort, so O4 is not guaranteed => fixed (spec and intent amended: confirmed stop with a rescan, else cleanup_unverified; step 1)
- codex-plan r1 F2 [blocker] calling afterStop in finish() after run.finishing drops its warnings => fixed (step 3 calls it in execute() before finish())
- codex-plan r1 F3 the O1/O2 fixture never writes: stall returns before settingsWrite => fixed (step 3 moves settingsWrite above stall; cancel tests call manager.start directly)
- codex-plan r1 F4 a failed start (agent or MCP discovery) can still lose a change; retry path dereferences run.handle => fixed (spec amended, O4b, step 2 failed-start check; step 3 uses run.handle?.)
- codex-plan r1 F5 the existing retry test cannot reach the new retry branch => fixed (step 3 `#159 retry` test)
- codex-plan r1 F6 O6 has no reproducible live trigger => fixed (Post-merge 2: wrapper binary with a TERM-trap writer and a ready file)
- codex-plan r1 F7 fixture details: config dir, ready signal, probe isolation, zombie check, ask kind for no-change, line numbers => fixed (step 3 fake and tests; line numbers corrected)
