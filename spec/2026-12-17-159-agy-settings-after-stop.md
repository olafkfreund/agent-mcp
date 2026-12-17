---
status: draft
issue: 159
intent: intent/2026-12-17-159-agy-settings-after-stop.md
---

# Spec: report agy settings changes on stopped runs and from leftover processes

## Design

### One more check, after the group is stopped

`RunHandle` (`src/backends/types.ts:33`) gets one optional member:

```ts
/** Checks run once the process group is stopped; returns an error code to record, or undefined. */
afterStop?(): Promise<string | undefined>;
```

Only agy sets it. Codex and Claude handles do not, so they pay nothing (constraint).

### agy (`src/backends/agy.ts:224-234`)

`start()` keeps its `before` fingerprint and its check when `done` settles: that check keeps today's behaviour for
normal runs and keeps a settings change out of the transient retry (`src/runs.ts:1011`). It adds `afterStop()`,
which fingerprints again, compares with the same `before`, and:

- emits an `agy_settings_changed: <label>` warning only for labels not already reported on this handle, so the
  event log does not repeat the `done` check's lines;
- returns `"agy_settings_changed"` if any label changed at any point of the run (from either check), else
  undefined. A fingerprint failure counts as the change `fingerprint`, as today.

### RunManager (`src/runs.ts`)

`afterStop()` is called after every place agent-mcp has stopped the run's process group, and before the result
is written:

1. **The end of a run** (`finish()`, `src/runs.ts:1066`). The normal path stops leftover processes at
   `src/runs.ts:1021-1026` before calling `finish()`, and a stopped run awaits `run.stopping` (the group stop)
   on `finish()`'s first line. Right after that first `await run.stopping`, `finish()` calls
   `run.handle?.afterStop?.()`. This covers O1, O2, O3 and O4.
2. **Before a transient retry** (`src/runs.ts:1014`). After the `stopGroup` there, the old handle's
   `afterStop()` runs; on an error the loop records it on `outcome` and breaks instead of retrying. Otherwise
   the next attempt's `before` would absorb the change.

The returned error is applied by the run's state:

- **Not stopped:** `outcome` becomes `failed` with `error: "agy_settings_changed"` (unless it already is), the
  same as today's in-adapter result.
- **Cancelled or timed out (owner decision, option a):** the state stays `cancelled` / `timed_out`;
  `outcome.error` is set to `agy_settings_changed`. `verdict()` (`src/policy.ts:749-752`) returns
  `reason: outcome.error === "agy_settings_changed" ? "agy_settings_changed" : outcome.status` for a stopped
  run, and the result's `error` is the code (`errorCode` already passes it through, `src/runs.ts:222`).

A stopped run reaches `finish()` with `emptyOutcome(run.stop)`; `finish()` sets the error on that outcome, so
nothing else of the adapter's discarded outcome comes back.

### Confirming the group is gone (O4)

`stopGroup()` (`src/process-group.ts:31`) signals the members it found in one scan of `/proc` and returns
without saying whether the group is gone. A member forked after that scan, or one that outlives the KILL wait,
can still write after the after-stop check. So:

- `stopGroup()` returns `Promise<boolean>`: `true` only when a fresh scan after the stop finds no live member
  of the group. If the fresh scan finds new members, it stops them once more (one extra round, bounded by the
  same grace) and scans again. It returns `false` when it cannot tell: no leader start time, not Linux, or
  members still alive. Existing callers ignore the value or already treat a reject as unverified, so they keep
  working.
- Before `afterStop()`, `RunManager` uses that value. When it is `false`, the run's event log gets a
  `cleanup_unverified` warning (the code the normal path already uses, `src/runs.ts:1025`), once per run, and
  the check still runs. A write after the check is then not covered; that is documented.

### Commands run while starting (O4b)

agy's `start()` takes `before` and then calls `startTransport()`, which can run agy (agent discovery, MCP server
discovery) and then throw before a handle exists (`src/backends/agy.ts:78-88`). `start()` wraps
`startTransport()`: on a throw it runs the same check; if a label changed it emits the warning and throws
`Error("agy_settings_changed")`, which `RunManager` turns into a failed run with that error and never retries
(`src/runs.ts:1001-1012`). Otherwise it rethrows the original error.

### Not covered

- When the server itself exits, `src/runs.ts:1407-1414` marks a still-running run cancelled without
  `finish()`. Adding a fingerprint there would delay the exit. Out of scope, listed under Risks.
- A process that left the process group (`setsid`, a daemon): accepted gap (owner decision 2).

## Alternatives rejected

- **Move the whole check into RunManager, and drop the adapter's `done` check.** One place, but the retry
  decision at `src/runs.ts:1011` reads the adapter's outcome before the group is stopped, so a settings change
  would no longer stop a retry without extra plumbing. More change for the same result.
- **Fingerprint again at the next agy run's start and compare with the last run's after-fingerprint.** It
  would report the change on the wrong run, and two servers or hosts share no state for it.
- **Mark a stopped run with a change `failed` (option b).** The owner chose a.

## Risks

- A stopped run now waits for one more fingerprint (a few small files and directory trees under HOME) after
  the group stop. Bounded by the same fingerprint code as today's after-check.
- The server-exit path above stays unreported; the next run's `before` absorbs a change made then.
- Duplicate warnings if the label tracking is wrong: covered by a test that counts the lines.
- p620 and razer get it at the next deploy.

## Verification

- O1: a RunManager test with the agy fake: the fake writes a watched settings file, then the run is cancelled.
  Result `state: cancelled`, `verdict.reason: agy_settings_changed`, `error: agy_settings_changed`, one
  `agy_settings_changed: <label>` warning in `events.ndjson`. Fails on today's code (reason `cancelled`, no
  warning).
- O2: the same with a short `timeout_s` and a fake that sleeps: `state: timed_out`, same reason and error.
- O3: the fake starts a child in its process group that writes the settings file after the transport's
  `done`, before the group stop. The run ends `failed`, `agy_settings_changed`. Fails today.
- O4: covered by O3 (the write lands after `done` and is still seen) plus a check that `afterStop` is called
  only after the group stop resolved (call order recorded in the test).
- O5: the existing #149 tests (`test/agy.test.ts:288`, `test/agy-acp.test.ts:1164-1310`) still pass, a
  no-change agy run's result has no `error`, the event log has no duplicate warning lines, and `npm run check`
  passes.
- O6: live on p620 after the deploy, with a scratch HOME: an agy run whose prompt makes it write a watched
  settings path, cancelled after the write, reports `agy_settings_changed`.
