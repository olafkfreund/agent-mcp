---
status: draft
issue: 159
spec: spec/2026-12-17-159-agy-settings-after-stop.md
tiers:
  1: "heavy — security check on every agy run end; red tests first"
  2: "heavy — RunManager stop, retry and finish paths (concurrency with the group stop)"
  3: "light — docs and changelog lines, checked by grep"
reviewers:
  - codex-plan  # plan review (team policy: heavy steps)
  - codex-diff  # diff review: the manager (Claude) implements; Codex did not
files:
  - plan/2026-12-17-159-agy-settings-after-stop.md
  - src/backends/types.ts          # RunHandle.afterStop
  - src/backends/agy.ts            # start(): afterStop, reported-label tracking
  - src/runs.ts                    # retry path, finish(), result error
  - src/policy.ts                  # verdict() reason for a stopped run
  - test/fixtures/agy/fake-acp.mjs # scenario.termWrite
  - test/agy.test.ts
  - test/agy-acp.test.ts
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: report agy settings changes on stopped runs and from leftover processes

agy's settings are fingerprinted before each agy run and compared after it (#149). Today the comparison runs
inside the adapter when the agy transport finishes. A cancelled or timed-out run throws that result away, and a
process agy leaves behind can still write before agent-mcp stops its process group. This plan adds a second
comparison that runs after agent-mcp has stopped the group, on every path, and keeps the first one.

Approved decisions carried over from the spec:

- `RunHandle` gets an optional `afterStop?(): Promise<string | undefined>`; only agy sets it.
- agy keeps its `done` check (normal runs and the retry rule unchanged) and adds `afterStop()`, which
  compares the same `before` with a new fingerprint, warns only for labels not yet reported on this handle, and
  returns `"agy_settings_changed"` when any label changed during the run (either check). A fingerprint failure
  is the change `fingerprint`.
- `RunManager` calls it after every group stop: in `finish()` after the group stop has resolved, and before a
  transient retry (a change there ends the loop instead of retrying).
- A run that was not stopped becomes `failed` / `agy_settings_changed`. A cancelled or timed-out run keeps its
  state and gets `error` and `verdict.reason` `agy_settings_changed` (owner decision, option a).
- Not covered: the server-exit path (`src/runs.ts:1407-1414`) and a process that left the group (accepted).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A cancelled agy run that changed a watched settings path reports it | `#159 cancelled` test (step 2) | pre-merge |
| O2 A timed-out agy run that changed a watched settings path reports it | `#159 timed out` test (step 2) | pre-merge |
| O3 A change written by a group process after the agy transport finished, before the group stop, is reported | `#159 leftover` test (step 2) | pre-merge |
| O4 The after-stop fingerprint is taken only once the group is stopped | `#159 order` test (step 2) | pre-merge |
| O5 No-change agy runs and non-agy runs are unchanged; npm run check passes | existing #149 tests, `#159 once` test, `npm run check` | pre-merge |
| O6 Live on p620: a cancelled agy run against a scratch HOME reports the change | the live run in Post-merge | post-merge |

## Steps

1. agy adapter and handle type (O5 part, O3 part).
   - `src/backends/types.ts:33-44`: add to `RunHandle`, after `done`:
     `/** Run by RunManager once the process group is stopped; an error code to record, or undefined (#159). */`
     `afterStop?(): Promise<string | undefined>;`
   - `src/backends/agy.ts:224-234` (`start()`): keep `before`. Add `const reported = new Set<string>()` and one
     helper `check()` that runs `settingsFingerprint(home).then(after => settingsChanges(before, after))
     .catch(() => ["fingerprint"])`, sinks one `agy_settings_changed: <label>` warning per label not in
     `reported`, adds them, and returns whether `reported` is non-empty. `done` uses `check()` as today's code
     does (same outcome shape). Return `{ ...handle, done, afterStop: async () => (await check())
     ? "agy_settings_changed" : undefined }`. `afterStop` never rejects (the catch above).
   - Red first, `test/agy.test.ts` after the test at line 279: `#159 once`: the print fake writes
     `.gemini/config/hooks.json` during the turn; `done` fails with `agy_settings_changed`; then
     `await handle.afterStop!()` returns `"agy_settings_changed"`; the events hold exactly one
     `agy_settings_changed: ` warning. Second case in the same test: no write; `afterStop()` returns undefined and
     there is no warning.
   → verify by `node --test --test-name-pattern="#159|settings" test/agy.test.ts` (red before: `afterStop` is
     not a function).
   Deps: none
   Traps:
   - A new worktree needs `npm ci` first.
   - Do not read or print real `~/.gemini` contents; tests use the harness HOME.
   - Labels are fixed names from `agySettingsPaths`; never put file contents in a warning.
   Skills: none

2. RunManager and verdict (O1-O4).
   - `src/policy.ts:749-752` (`verdict()`): for `cancelled` / `timed_out` return
     `reason: outcome.error === "agy_settings_changed" ? "agy_settings_changed" : outcome.status`.
   - `src/runs.ts:1011-1016` (retry path): after `await stopGroup(...)` and before `run.handle = undefined`,
     `const stopError = await run.handle.afterStop?.().catch(() => "cleanup_failed")`; if set,
     `outcome = { ...outcome, status: "failed", error: stopError }` and `break`.
   - `src/runs.ts:1075-1076` (`finish()`): after `run.finishing = true; await run.stopping;` and before
     `if (run.stop) outcome = { ...outcome, status: run.stop }`, call
     `const stopError = await run.handle?.afterStop?.().catch(() => "cleanup_failed")`; if set and
     `outcome.error !== stopError`: `outcome = { ...outcome, ...(!run.stop && { status: "failed" as const }),
     error: stopError }`. This is after the normal-path group stop (`src/runs.ts:1021-1026`, before `finish()`)
     and after a stopped run's `run.stopping`.
   - `src/runs.ts:1101-1103` (result `error`): when `outcome.error === "agy_settings_changed"`, the result's
     `error` is `agy_settings_changed` even if `failure` is set (a classified failure still clears
     `final_text`, unchanged).
   - Fake, `test/fixtures/agy/fake-acp.mjs`, next to `lingerChild` (line 31): `scenario.termWrite: { path }`
     spawns, in the fake's process group (not detached), `sh -c 'trap "printf X > \"$1\"; exit 0" TERM; sleep 30
     & wait' sh <HOME/.gemini/path>` and records `{ termWritePid }`. It writes the settings file only when the
     group gets SIGTERM, which is after the transport's `done`.
   - Red first, `test/agy-acp.test.ts` after the test at line 1301, with `imageManager`:
     - `#159 cancelled`: turn `{ settingsWrite: { path: "config/hooks.json" }, stall: true }`; start the run with
       `wait_s: 0`, wait until the transcript shows the write, `manager.cancel(run_id, ...)`. Result:
       `state: "cancelled"`, `verdict.reason: "agy_settings_changed"`, `error: "agy_settings_changed"`, one
       `agy_settings_changed: config/hooks.json` warning in the run's `events.ndjson`.
     - `#159 timed out`: same turn, `timeout_s: 1`; result `state: "timed_out"`, same reason, error, warning.
     - `#159 leftover`: turn `{ chunks: ["done"] }`, `termWrite: { path: "config/hooks.json" }`. Result:
       `state: "failed"`, `verdict.reason` and `error` `agy_settings_changed`; the file holds `X`.
     - `#159 order`: the leftover setup with `launched` wrapping the handle's `afterStop` to record whether the
       recorded `termWritePid` is still alive (`process.kill(pid, 0)` throws ESRCH) when it is called; it must be
       gone.
     - `#159 no change`: turn `{ chunks: ["done"] }`, no write: `succeeded`, no `error`, no warning.
     `imageManager` gains a `start` option (extra `manager.start` fields such as `timeout_s`, `wait_s`) if
     needed; keep its current callers unchanged.
   → verify by `node --test --test-name-pattern="#159|#149|agy_settings" test/agy-acp.test.ts test/agy.test.ts`;
     record the red run (cancelled, timed out and leftover fail on the step 1 code).
   Deps: 1
   Traps:
   - `run.handle` is cleared before a retry; call `afterStop` before that line.
   - Queued runs reach `finish()` with no handle: the optional chain covers them.
   - `errorCode` already maps `agy_settings_changed` and `cleanup_failed` (`src/runs.ts:222`).
   - The retry test `RunManager preserves agy_settings_changed and never retries it` must still pass unchanged.
   Skills: none

3. Docs (O5).
   - `docs/security.md:413-414`: replace the "Not covered" bullet with: the check runs again after agent-mcp
     stops the run's process group, so a cancelled or timed-out run, and a leftover process in the group, are
     covered; a cancelled or timed-out run keeps its state with `error` and reason `agy_settings_changed`. Not
     covered: a process that left the group, and a run still going when the server exits (#159).
   - `CHANGELOG.md` Unreleased: `- Security: agy settings changes made by a cancelled or timed-out run, or by a
     process agy left behind in its group, are reported as `agy_settings_changed` (#159).`
   → verify by `grep -n "#159" docs/security.md CHANGELOG.md` and `npm run check`.
   Deps: 2
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the next nixos_config bump on p620 and razer (owner's OK); check that
   `pkgs/agent-mcp/herdr-observation.patch` still applies (it touches `src/runs.ts`).
2. O6 on p620: scratch HOME with an empty `.gemini/config`, a scratch git worktree; start an agy ask whose prompt
   asks it to create `~/.gemini/config/hooks.json`; cancel it once the file exists; the result has
   `error: agy_settings_changed` and state `cancelled`. Never point it at the real HOME.

## Tests

- `node --test --test-name-pattern="#159|#149|agy_settings" test/agy.test.ts test/agy-acp.test.ts` → all
  pass; the #159 cases fail before steps 1-2.
- `npm run check` → all pass, none skipped.

## Rollback

Revert the merge commit. No stored state or config format changes.

## Deviations

None yet.

## Evidence

## Review triage
