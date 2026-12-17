---
status: approved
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

1. **The end of a run**, in `execute()` just before `await this.finish(run, outcome)` (`src/runs.ts:1027`).
   By then the normal path has stopped leftover processes (`src/runs.ts:1021-1026`), and a stopped run has
   awaited `run.stopping` (the group stop) in the race at `src/runs.ts:997-1000`. It is not called inside
   `finish()`: the event sink drops events once `run.finishing` is set (`src/runs.ts:937`). This covers O1, O2,
   O3 and O4.
2. **Before a transient retry** (`src/runs.ts:1014`). After the `stopGroup` there (its value used as above),
   the old handle's `afterStop()` runs before `run.handle` is cleared; on an error the loop records it on
   `outcome` and breaks instead of retrying. Otherwise the next attempt's `before` would absorb the change.

The returned error is applied by the run's state:

- **Not stopped:** `outcome` becomes `failed` with `error: "agy_settings_changed"` (unless it already is), the
  same as today's in-adapter result.
- **Cancelled or timed out (owner decision, option a):** the state stays `cancelled` / `timed_out`;
  `outcome.error` is set to `agy_settings_changed`. `verdict()` (`src/policy.ts:749-752`) returns
  `reason: outcome.error === "agy_settings_changed" ? "agy_settings_changed" : outcome.status` for a stopped
  run, and the result's `error` is the code (`errorCode` already passes it through, `src/runs.ts:222`).

A stopped run reaches that point with `emptyOutcome(run.stop)`; the error is set on that outcome, so
nothing else of the adapter's discarded outcome comes back.

### Confirming the group is gone (O4)

`stopGroup()` (`src/process-group.ts:31`) signals the members it found in one scan of `/proc` and returns
without saying whether the group is gone. A member forked after that scan, or one that outlives the KILL wait,
can still write after the after-stop check. A scan alone cannot prove the group empty either: a process can
fork and exit between listing `/proc` and reading each PID. So:

- `stopGroup(pgid, startTime, grace, confirm = false)` returns `Promise<boolean>`. Without `confirm` it does
  exactly what it does today (callers that ignore the value, and every non-agy run, are unchanged: same
  timing, same signals) and returns `false`. With `confirm` it is `true` only when `kill(-pgid, 0)` fails with `ESRCH` (no
  process, zombies included, has that group) within the grace after the stop. If the group still exists after
  the first round, it scans again and runs one more round on the members it finds, then probes again. It
  returns `false` when it cannot tell: no leader start time, not Linux, or the group still exists.
- Stop failures are normalized where they happen: every `stopGroup` call whose value is used catches a
  rejection as `false`.
- `RunManager` passes `confirm` and uses the value only for runs whose handle has `afterStop` (agy), so other
  backends keep today's stop and events. For those runs, an unconfirmed stop (the value `false`, or a handle with no recorded PID) adds one
  `cleanup_unverified` error event per run (the code the normal path already uses, `src/runs.ts:1025`), and
  the check still runs. A write after the check is then not covered; that is documented.

### Commands run while starting (O4b)

agy's `start()` takes `before` and then calls `startTransport()`, which can run agy (agent discovery, MCP server
discovery) and then throw before a handle exists (`src/backends/agy.ts:78-88`). `start()` wraps
`startTransport()`: on a throw it runs the same check; if a label changed it emits the warning and throws
`Error("agy_settings_changed")`, which `RunManager` turns into a failed run with that error and never retries
(`src/runs.ts:1001-1012`). Otherwise it rethrows the original error.

The ACP transport starts `agy mcp list` (`configuredServers`, `src/backends/agy-acp.ts:75`) together with
`initialize` (`src/backends/agy-acp.ts:664-666`). If `initialize` fails first, the transport can finish while
discovery still runs, so a discovery write could land after the `done` check and outside the process group.
`startAcp` keeps the discovery promise; `done` awaits its settlement before it builds the outcome, and the
handle exposes it so agy's `afterStop()` awaits it too before fingerprinting. A cancelled or timed-out run can
reach `afterStop()` without waiting for `done` (the stop side of the race at `src/runs.ts:997-1000`), so the
second wait is what covers it. Discovery is bounded: `execFile` with a 10 s timeout and SIGKILL
(`src/backends/agy-acp.ts:77`).

### Not covered

- When the server itself exits, `src/runs.ts:1407-1414` marks a still-running run cancelled without
  `finish()`. Adding a fingerprint there would delay the exit. Out of scope, listed under Risks.
- A process that left the process group (`setsid`, a daemon): accepted gap (owner decision 2).
- agy commands agent-mcp runs before the run's `before` fingerprint: backend probes and the version and
  handshake rechecks of an implement run (`src/runs.ts:975-978`). A change there is in `before` already, so it
  is not reported. O4b covers agent and MCP server discovery inside agy's `start()` only.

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

- O1: a RunManager test with the agy ACP fake: a turn writes `config/hooks.json`, then stalls; the run is
  cancelled. Result `state: cancelled`, `verdict.reason` and `error` `agy_settings_changed`, exactly one
  `agy_settings_changed: hooks.json` warning in `events.ndjson`. Fails on today's code.
- O2: the same with a short `timeout_s`: `state: timed_out`, same reason, error and warning.
- O3: the fake leaves a TERM-trap writer in its group that writes the file only when the group gets SIGTERM,
  after the transport's `done`. The run ends `failed`, `agy_settings_changed`. Fails today.
- O4: `stopGroup(..., confirm)` tests (a member forked on TERM is stopped and the result is `true`; no start
  time or a mismatched one gives `false`); RunManager tests that `afterStop` runs only after the stop promise
  resolves, and that an unconfirmed, rejected or PID-less stop adds one `cleanup_unverified` and still checks.
- O4b: a failed start whose agent discovery writes a watched file rejects with `agy_settings_changed`; an ACP
  start whose `initialize` fails while a delayed `mcp list` writes a watched file still reports the change.
- O5: the existing #149 tests pass, a no-change agy run has no `error` and no warning, a non-agy handle gets
  no new event and `stopGroup` without `confirm` behaves as today, and `npm run check` passes.
- O6: live on p620 after the deploy, scratch HOME and config: a wrapper around the real agy starts, for the
  run transport only, a TERM-trap writer in the run's process group; the run is cancelled once that writer is
  ready, and its result reports `agy_settings_changed`.
