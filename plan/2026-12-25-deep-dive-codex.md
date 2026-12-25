---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
spec: spec/2026-12-25-deep-dive-codex.md
tiers:
  1: "heavy — an error outside the guard ends the server and every run in it; shared by three backends"
  2: "heavy — signals a process group outside any run; that a foreign group is never signalled has no test of its own"
  3: "heavy — changes how the tool rules, a security boundary, are built"
  4: "standard — local event and usage mapping with tests"
  5: "standard — two timers around existing requests, with tests"
  6: "standard — capability answers and two admission checks, with tests"
  7: "standard — new event mapping with a test"
  8: "standard — a small cache in the shape of two existing ones, with tests"
  9: "light — documentation"
reviewers:
  - codex  # diff review, by a provider other than the implementer
files:
  - intent/2026-12-25-deep-dive-codex.md
  - spec/2026-12-25-deep-dive-codex.md
  - plan/2026-12-25-deep-dive-codex.md
  - src/backends/codex.ts
  - src/runs.ts
  - src/server.ts
  - test/codex.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/fake-adapter.ts
  - docs/adapters.md
  - docs/security.md
  - docs/tools.md
  - skills/agent-mcp-delegate/SKILL.md
dependencies: []
---

# Plan: the Codex adapter fails one run at a time, cleans up after itself and reports what happened

Line numbers are at 5b0a273; search for the named function when they have moved. `codex.ts` means `src/backends/codex.ts`.

## Decisions carried from the spec

- **Guard:** `launch()` returns `guarded(handle)`, the existing #224 catch as a function. The deferred completion after an
  approval reply runs through it. No backstop in `record()`.
- **Line limit:** 64 MiB (`64 * 1024 * 1024` characters) for one output line, on every backend. Over it: `backend_event_unhandled`.
- **Inspections** stop their process group with the existing `stopGroup()`, 500 ms grace, errors ignored. The leader's start
  time is read in the same turn in which `connect()` resolves, so the process id is still the child's own.
- **Tool discovery** uses one app-server for all ruled servers, asked in turn, with 15 s times the number of servers. Every row check stays.
- **exec usage** is input, output and their sum, or nothing when one is missing.
- **Retries** are warnings with fixed text: `backend_retrying` (app-server, once per turn), `backend_error_reported` (exec, each
  event). exec writes its `error` event once, when the run has ended as failed.
- **Start limits:** 30 s for `initialize`, 300 s for the thread's reply; error `backend_start_timeout`. No limit for `turn/start`.
- **Capabilities with a spec:** a native review has `steer: false`; a review target has `output_schema: false`; an exec review
  without a schema has `resume: false`. Admission refuses with `output_schema_unsupported` and `resume_unsupported`, checked
  after the fork check, so a fork that was refused as `fork_unsupported` keeps that reason.
- **Sub-agents** show as events. Their tokens are not counted.
- **Listing:** `describe()` is kept for 60 s per adapter in `RunManager.info()`; the probe and agy's handshake stay live. A
  failed listing, and one without models, is not kept, so a login never shows late. The Codex probe uses a listing that is
  under way.
- **Review usage:** documentation only.
- **Changelog:** no step edits `CHANGELOG.md`; the manager writes it at merge time, as for the other packages of this deep dive.

## Items

| Item | Where |
|---|---|
| gap-adapter-protocol-fuzz:0, codex:1 | step 1 |
| codex:0 | step 2 |
| codex:2 | step 3 |
| codex:3, design:4 (the same finding), codex:7 | step 4 |
| codex:6 | step 5 |
| codex:4, design:3 | step 6 |
| codex:5, events | step 7 |
| codex:5, token usage | deferred: needs a live recording, or it may count tokens twice |
| performance:7, server-api:11 (the same finding for Codex) | step 8 |
| gap-usage-accounting-e2e:2, documentation | step 9 |
| gap-usage-accounting-e2e:2, live probe | deferred: costs a live run, which is the owner's decision |

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A Codex record that cannot be handled after an approval reply, and an output line over the limit on any backend, fail only their own run | tests of step 1 | pre-merge |
| O2 No process of a finished inspection's group is left | test of step 2 | pre-merge |
| O3 One discovery app-server for several ruled servers, and every earlier refusal | test of step 3 and the unchanged #114 tests | pre-merge |
| O4 A codex exec run that reports input and output tokens also has total_tokens | tests of step 4 | pre-merge |
| O5 A warning while Codex retries, an error event only when the run failed | tests of step 4 | pre-merge |
| O6 A Codex that does not answer ends the run as backend_start_timeout | test of step 5 | pre-merge |
| O7 Impossible combinations refused at admission, a review's steer is unsupported | tests of step 6 | pre-merge |
| O8 Codex sub-agents show as events | test of step 7 | pre-merge |
| O9 One listing a minute, and one app-server for probe and listing together | tests of step 8 | pre-merge |
| O10 The documents name the missing usage | reading docs/adapters.md and docs/tools.md | pre-merge |

## Steps

Write each step's test first and see it fail. `node --test` runs the TypeScript files as they are. After each step also run
`npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json`. In `test/codex.test.ts`, use the existing `harness()`, `ruled()`, `setup`,
`first`, `review`, `approvals` and `execEvents`. Steps 1, 2 and 3 are heavy: keep the failing run of each one's test on the old
code for its `red` line under Evidence.

1. `codex.ts:318-334,386-406,436,596-601` (gap-adapter-protocol-fuzz:0, codex:1): the guard and the line limit → verify by
   `node --test --test-name-pattern='deep dive guard' test/codex.test.ts`.
   Change: in `launch()`, move the `try`/`catch` around `receive(message)` into `function guarded(handle: () => void)`, which
   returns at once when `unhandled` is set; call `guarded(() => receive(message))` and add `guarded` to the returned object. In
   `answer()`, wrap the last line of the write callback: `rpc.guarded(() => { if (!terminal && !approvalTimers.size && completedTurn) completeTurn(completedTurn); })`.
   In `readLines()`, add the parameters `onTooLong: () => void` and `maxChars = MAX_LINE_CHARS`, count `piece.length` before the push, reset
   the count in `emit()`, and over the limit drop the parts, call `onTooLong` once and ignore all later data. `launch()` passes
   `() => guarded(() => { throw new Error("backend output line too long"); })`.
   Tests: (a) `approvals.slice(0, 8)`, the note `pause stdin`, the approval request with a 1 MiB id, then a `turn/completed` with
   status `failed` and an error; the sink throws on the first `error` event. Expect `failed`, `backend_event_unhandled` and the thrown text in
   `diagnostic`. (b) `readLines()` with a limit of 5 characters: the line before is delivered, nothing after, one callback.
   (c) `launch()` of `/bin/sh -c "head -c 70000000 /dev/zero | tr '\0' x; exec sleep 60"`: ends by SIGTERM with one
   `backend_event_unhandled` event.
   Docs: `docs/adapters.md:35-37` (the `launch` bullet): handling that runs later than the record goes through `guarded`, and a line may hold 64 MiB.
   Deps: none
   Traps: on the old code test (a) never ends, because `finish()` dies before `shutdown()`: let a 5 s timer
   `process.kill(-handle.pid, "SIGKILL")`, and clear it after `done`. The existing `readLines()` test (`test/codex.test.ts:963`) needs the
   new argument. `launch()` also serves Claude and agy: run `test/claude.test.ts` and `test/agy.test.ts` once. In test (c), stop
   the child's group in `t.after` (`child.signalGroup("SIGKILL")`): without the fix its `sleep` would outlive a failed test.
   Skills: none
2. `codex.ts:1079-1097` (codex:0): stop what an inspection left behind → verify by
   `node --test --test-name-pattern='deep dive inspection' test/codex.test.ts`.
   Change: as the next statement after `await connect()`, `const startTime = rpc.pid ? processIdentity(rpc.pid)?.start_time : undefined`; in the
   `finally`, after `await rpc.closed`, `await stopGroup(rpc.pid, startTime, INSPECT_KILL_MS).catch(() => false)` with
   `INSPECT_KILL_MS = 500`. Import `processIdentity` from `../policy.ts` and `stopGroup` from `../process-group.ts`.
   Test (Linux only): `recorded.slice(0, threadStart)` with the fake flags `--grandchild <pid file>` and `--sleep 1000`; after
   `describe()` the pid in the file is not alive.
   Docs: `docs/security.md:581-587`: the same cleanup, best effort, after a Codex probe, listing, quota read and tool discovery.
   Deps: none
   Traps: without `--sleep` the grandchild may be stopped before it has written its pid. The start time must be read while the
   leader lives, or `stopGroup()` refuses. Kill the grandchild in `t.after` so that a failing test leaves nothing.
   Put no `await` between `connect()` and the read: Node collects an exited child only in a later turn of the event loop, so
   until then the id cannot belong to another process, and the start time read is the child's own. Do not signal the group
   by any other means than `stopGroup()`: its identity checks (#159) are what keep a reused group id safe.
   Skills: none
3. `codex.ts:1052-1074` (codex:2): one discovery session → verify by `node --test --test-name-pattern='deep dive discovery|#114|#146' test/codex.test.ts`.
   Change: check `listed.has(server)` for all ruled servers first. Then, only when `ruled.length`, one `inspect()` whose `read` asks
   `statusRows(rpc.request, { serverName, detail: "toolsAndAuthOnly" })` for each server in turn and returns a `Map` of rows, with
   `timeoutMs: (options.discoveryTimeoutMs ?? 15_000) * ruled.length` and the same `.catch`. Then loop over the map with the existing row
   checks, `toolAllowed` filter, `enabled.set` and `overrides.push`.
   Test: rules on `allowed` and `nested`: exactly two `app-server` launches, the run has the right `enabled_tools` for both, and it succeeds.
   Docs: `docs/security.md:311`: "the servers' tools are discovered first, by one app-server in the run's own launch context".
   Deps: 2 (the same function's cleanup)
   Traps: the row checks throw their own messages, so keep them outside the session's `.catch`. No rules must still mean no discovery
   (`test/codex.test.ts:1258`). Keep every check: one row, `row.name === server`, `toolsError`, `pluginId`, `environmentId`.
   That one app-server answers the status request for several servers in turn is checked against the fake only (no recording
   holds it); the inventory check of the run's own thread before the first turn (`checkThreadTools`) stays the second line.
   Skills: none
4. `codex.ts:647-650,702-706,757-763,901-1002` (codex:3, design:4, codex:7): exec usage and retry warnings → verify by
   `node --test --test-name-pattern='deep dive (exec|retries)|#89' test/codex.test.ts`.
   Change: `execUsage(raw)` returns the three fields when `input_tokens` and `output_tokens` are finite, else `undefined`; use it in
   `turn.completed`. App-server: a flag `retrying`, reset in `startTurn()`; both `error` handlers emit
   `{ type: "warning", text: "backend_retrying" }` once when `willRetry` is true. exec: `turn.failed` sets `error` and `turnFailed`
   and emits nothing; `error` sets `error` and emits the warning `backend_error_reported`; in the `closed` handler, after `status` is known,
   `if (status === "failed" && error) child.guarded(() => sink({ t: Date.now(), type: "error", text: error! }))`.
   Tests: `execEvents` gives `{10, 2, 12}`; two retried errors in one turn give one `backend_retrying` and a succeeded run; exec with a
   reconnect then success has a warning and no error; exec with only `error` events and exit 1 has the last message as its error and
   exactly one `error` event, last.
   Docs: none; the warnings are only in the event log, like `output_held_open`.
   Deps: 1 (`guarded`)
   Traps: never put the backend's message in a warning. `usage: {}` now gives no usage event (`test/codex.test.ts:984`). The
   app-server uses `turnId` to filter, so test notifications need the turn's real ids.
   Skills: none
5. `codex.ts:520-523,800-819,1017,1194`, `src/runs.ts:294` (codex:6): start limits → verify by
   `node --test --test-name-pattern='deep dive start' test/codex.test.ts`.
   Change: a helper `bounded(work, ms, message)`: `Promise.race` with an unref'd timer that rejects, cleared in `finally`. Wrap
   `rpc.initialize()` and the thread reply with it, message `backend_start_timeout`; the existing `.catch` finishes the run.
   `START_LIMITS = { initializeMs: 30_000, threadMs: 300_000 }` is the default of a new last parameter of `startAppServer()`, set
   for tests through a `startLimits` option of `codexAdapter()`. Add `"backend_start_timeout"` to the fixed list in `errorCode()`.
   Tests: `initialize.slice(0, 1)` with 200 ms, and `[...initialize, recorded[threadStart]]` with 200 ms for the thread: both end
   `failed` with `backend_start_timeout`. Add a row for the code to the table at `test/runs.test.ts:1347`.
   Docs: `docs/tools.md:502` with the meaning in brackets (Codex did not answer its first requests in time and no turn ran;
   retried only when listed in `transient_errors`), and the error list in `skills/agent-mcp-delegate/SKILL.md:116`.
   Deps: none
   Traps: `harness()` must pass `startLimits` on. A timer that is not cleared would later fail a healthy run. A fork whose reply timed out has no
   session id, so an owner who lists this code in `transient_errors` gets a second copy on the retry; no turn ran in the first.
   This is the retry rule of #202 as it stands (`src/runs.ts:1284-1289` skips a fork only when its session is known): do not
   change that rule here.
   Skills: none
6. `codex.ts:880,1109-1113`, `src/runs.ts:903-906` (codex:4, design:3): honest capabilities → verify by
   `node --test --test-name-pattern='deep dive (steer|refusal)' test/codex.test.ts test/runs.test.ts`.
   Change: `const native = spec?.kind === "review" && !spec.output_schema`, then `steer: app && !native`,
   `resume: app || !native`, `output_schema: !spec?.review_target`, `images: app && !native`. In `send()`, add `active.review` to the
   refusing condition. In `prepare()`, after the fork check:
   `if (spec.output_schema && !able.output_schema) throw new PolicyError("output_schema_unsupported", …)` and
   `if (spec.resume_session && !able.resume) throw new PolicyError("resume_unsupported", …)`.
   Tests: the capability answers for each combination, with and without a schema, on both transports; a steer sent during a replayed native
   review rejects with `UnsupportedError` and writes no `turn/steer`; in `test/runs.test.ts`, a fake adapter with `output_schema: false,
   resume: false` is refused with the two reasons, with `dry_run` and without, and `start()` is never called; with `fork: false`
   as well, a fork request still answers `fork_unsupported`.
   Docs: `docs/tools.md:159-160` (refused as `output_schema_unsupported`), `:403` (a Codex native review, for the whole run), `:466` (the two
   reasons).
   Deps: none
   Traps: keep the checks in `start()` (`:1178-1185`) and their tests. `capabilities()` without a spec must answer as before, because
   `agents_list` uses it. `RunManager.send()` reads `capabilities(run.spec).steer` (`src/runs.ts:1641`), so in a native review run a
   steer of a later follow-up turn is refused too: that is the decision, say it in `docs/tools.md:403`.
   Skills: none
7. `codex.ts:682-700` (codex:5, events): sub-agent events → verify by `node --test --test-name-pattern='deep dive sub-agents' test/codex.test.ts`.
   Change: on `item/completed` with `item.type === "subAgentActivity"`, sink
   `{ t, type: "subagent", name: safeToolName(item.agentPath), status: safeToolName(item.kind) }`; add `collabAgentToolCall` to the item types
   of the tool events. Import `safeToolName` from `../states.ts`.
   Test: a started and completed `collabAgentToolCall`, and two activities on the run's thread, one with the path `bad name\n!`: one tool call
   and result, `/root/scout` with `started`, and `unknown` with `completed`.
   Docs: `docs/security.md:364-372`: with `allow_delegate`, Codex's sub-agents show as `subagent` events; their own tool calls and tokens are not reported.
   Deps: none
   Traps: the shapes come from `ThreadItem.ts` and `SubAgentActivityKind.ts`, not from a recording: say so in the test's name or comment.
   Do not touch the thread filter at `:626` or the usage code.
   Skills: none
8. `src/runs.ts:249-252,418,1049-1062`, `src/server.ts:353-366,560`, `codex.ts:1104-1153` (performance:7, server-api:11): the
   listing → verify by `node --test --test-name-pattern='deep dive listing' test/codex.test.ts test/runs.test.ts`.
   Change: `RunManager.info(adapter): Promise<BackendInfo>` beside `version()`: a `WeakMap` entry with `key` (path and
   `fileIdentity`), `until` (`INFO_TTL_MS = 60_000`) and the promise of `adapter.describe()`; a rejection, or a listing with no
   models, removes its own entry.
   `describeBackend()` takes the manager and calls `manager.info(adapter)` where it calls `adapter.describe()`. In the Codex adapter keep the
   running `describe()` promise in `describing` and clear it when it settles; `probe()` skips its own `inspect()` when
   `await describing?.then(() => true, () => false)` is true.
   Tests: with `--sleep 1000`, `probe()` and `describe()` together launch one `app-server`, and a later `probe()` launches another; in
   `test/runs.test.ts`, with a set clock: a failed listing and one without models are asked again, a second call within the
   minute is not, one after it is.
   Docs: `docs/tools.md:69-80`: models, efforts, modes and agents can be up to a minute old; availability is read at each call.
   Deps: 2 (both change what an inspection does)
   Traps: `manager.describe()` exists and is about a run: do not reuse the name. `info()` can throw at once when the binary is missing, so keep the
   `Promise.resolve().then(…)` around it. For the clock, build a second `RunManager` with `now` and let `setup()`'s own manager do the teardown.
   `test/codex.test.ts:859` must pass unchanged: probe and listing one after the other still use two sessions. Run `test/server.test.ts` once.
   The probe shares a listing only while that listing is still under way when `--version` has answered; otherwise it opens its own
   session as before, so the test needs `--sleep`.
   Skills: none
9. `docs/adapters.md:57` (after the Claude paragraph), `docs/tools.md:819-823` (gap-usage-accounting-e2e:2): missing usage → verify by
   `grep -n 'no usage' docs/adapters.md docs/tools.md` and reading both.
   Change: Codex 0.178 sends no token usage for a native review (a `review` without `output_schema`, which includes every chained
   `review_by: codex`), so such a run records none and lowers `observed_runs`; a review with `output_schema` runs as an ordinary turn and has
   usage. The tokens of Codex sub-agents are not counted either.
   Deps: 7
   Traps: write "0.178, from one recording", not "Codex never". The text must contain the words "no usage" for the check.
   Skills: none

## Post-merge

1. The manager writes `CHANGELOG.md` under `## Unreleased`: the three new values (`backend_start_timeout`,
   `output_schema_unsupported`, `resume_unsupported`), the 64 MiB limit of one output line on every backend, `total_tokens` for
   `codex exec` runs, the retry warnings, `subagent` events for Codex, the listing kept for a minute in `agents_list`, and that a
   steer in a Codex native review run is `unsupported`.
2. Open follow-ups for the owner, each needs one live Codex run: a run with sub-agents (does the parent's total contain theirs,
   and is `subAgentActivity` sent as a completed item?), a native review (does usage arrive, and under which turn id?), and a
   start with tool rules on two MCP servers (does one app-server answer for both?).

## Tests

- After each step: its check and the two type checks.
- After step 8, one file at a time: `node --test test/codex.test.ts`, `test/server.test.ts`, `test/claude.test.ts`, `test/agy.test.ts`,
  `test/agy-acp.test.ts` and `test/runs.test.ts`: 0 failures. The last one takes long. Then `npm run lint`.
- The full suite runs once, by the manager, when the packages are merged. On a loaded machine a test can hit its own time limit: run it
  again alone before looking for a cause.

## Rollback

Revert the merge. No stored format changes: older versions read the new records, and unknown reasons and event texts are plain strings.

## Deviations

- Step 2: the start time is read as the first statement inside the `try`, not directly after `await connect()`. It is the same turn, with no
  `await` between; a read of `/proc` that throws now still shuts the app-server down instead of leaving it running.
- Step 2, after review: `inspect()` holds a ref'd timer while it stops the group. Without it a leftover process made `agent-mcp doctor`
  exit with 13 and no report, because `stopGroup()` waits on unref'd timers.
- Step 7, after review: `docs/security.md` says that sub-agent events exist on the app-server transport only.
- Step 8, after review: a test in `test/server.test.ts` covers that `agents_list` uses the kept listing. It needs the new option
  `numberListings` in `test/fake-adapter.ts`, which numbers each listing. Both files were added to `files:`.
- Step 9, after review: the docs name Codex 0.172, not 0.178 as the step says: the one recording of a native review is from 0.172.0. They
  also say that a follow-up on a native review has usage, and that nobody checked whether a parent's total includes its sub-agents.
- Step 4, open for the owner, code as planned: an exec run that is cancelled or times out while Codex reconnects no longer logs Codex's
  message, only `backend_error_reported`; before, `runs why` showed it. Writing the kept message whenever the run did not succeed
  would restore it, but O5 and the spec allow an `error` event only for a failed run.

## Evidence

- 1: `node --test --test-name-pattern='deep dive guard' test/codex.test.ts` → 3 pass, 0 fail. `node --test test/codex.test.ts` → 117 tests,
  116 pass, 0 fail, 1 skipped; `test/claude.test.ts` 41 pass, `test/agy.test.ts` 31 pass, `test/agy-acp.test.ts` 149 pass, 0 fail each.
  `npm run lint` and both type checks → exit 0.
- 1 red: the same check on the old code → 0 pass, 3 fail: (a) uncaught `Error: SENTINEL deferred`, the run ended only by the test's 5 s
  SIGKILL; (b) `seen: ['ok', '123456789', 'later', '1234567', 'last'], tooLong: 0`, expected `seen: ['ok'], tooLong: 1`; (c) `'still open'`
  after 20 s, expected `signal: 'SIGTERM'`.
- 2: `node --test --test-name-pattern='deep dive inspection' test/codex.test.ts` → 1 pass, 0 fail. `node --test test/codex.test.ts` → 118
  tests, 117 pass, 0 fail, 1 skipped. `npm run lint` and both type checks → exit 0.
- 2 red: the same check on the old code → 0 pass, 1 fail: `the grandchild outlived the inspection`, `true !== false`.
- 3: `node --test --test-name-pattern='deep dive discovery|#114|#146' test/codex.test.ts` → 10 pass, 0 fail. `node --test test/codex.test.ts` →
  119 tests, 118 pass, 0 fail, 1 skipped. `npm run lint` and both type checks → exit 0.
- 3 red: `node --test --test-name-pattern='deep dive discovery' test/codex.test.ts` on the old code → 0 pass, 1 fail: `one discovery and one run`,
  `3 !== 2`.
- 4: `node --test --test-name-pattern='deep dive (exec|retries)|#89' test/codex.test.ts` → 5 pass, 0 fail. `node --test test/codex.test.ts` → 122 tests,
  121 pass, 0 fail, 1 skipped. `npm run lint` and both type checks → exit 0.
- 5: `node --test --test-name-pattern='deep dive start' test/codex.test.ts` → 1 pass, 0 fail. `node --test test/codex.test.ts` → 123 tests,
  122 pass, 0 fail, 1 skipped; `test/runs.test.ts` 321 pass, 0 fail. `npm run lint` and both type checks → exit 0.
- 6: `node --test --test-name-pattern='deep dive (steer|refusal)' test/codex.test.ts test/runs.test.ts` → 3 pass, 0 fail (0 pass, 3 fail before the
  change). `node --test test/codex.test.ts` → 125 tests, 122 pass, 0 fail, 2 cancelled by their time limit at load 33, 1 skipped; those two
  run alone → 2 pass. `test/runs.test.ts` 322 pass, 0 fail. `npm run lint` and both type checks → exit 0.
- 7: `node --test --test-name-pattern='deep dive sub-agents' test/codex.test.ts` → 1 pass, 0 fail (0 pass, 1 fail before the change: no
  events at all). `node --test test/codex.test.ts` → 126 tests, 125 pass, 1 skipped, 0 fail. Lint and both type checks pass.
- 8: `node --test --test-name-pattern='deep dive listing' test/codex.test.ts test/runs.test.ts` → 2 pass, 0 fail (0 pass, 2 fail before the
  change: `2 !== 1` app-server sessions, `manager.info is not a function`). `test/codex.test.ts` 126 pass, 1 skipped; `test/server.test.ts` 72,
  `test/claude.test.ts` 41, `test/agy.test.ts` 31, `test/agy-acp.test.ts` 149, `test/runs.test.ts` 323 pass, 0 fail. `npm run lint` and both
  type checks → exit 0.
- 9: `grep -n 'no usage' docs/adapters.md docs/tools.md` → exit 0, one match in each file (docs/adapters.md:63, docs/tools.md:830). `npm run lint`
  → exit 0; `npx tsc --noEmit` and `npx tsc --noEmit -p tsconfig.test.json` → exit 0. No source file changed, so no test file was run.
- 9 red: the same grep on the old text → exit 1, no lines.
- After review: `node --test test/codex.test.ts` → 127 tests, 126 pass, 1 skipped; `test/server.test.ts` 73 pass, `test/doctor.test.ts` 3 pass, 0 fail
  each. `npm run lint` and both type checks → exit 0. Red: the top-level inspection on the code before the fix → exit code 13; the
  `agents_list` test with `adapter.describe()` in `src/server.ts` → `listing-2`, expected `listing-1`.

## Review triage

- codex-plan r1: not obtained (quota_exhausted; weekly quota used up until 2026-12-27 16:23)

None yet.
- claude-diff r1: 7 findings
- claude-diff r1 F1 Step 2 breaks `agent-mcp doctor` when a Codex probe or listing leaves a process behind: the command exits with code 13 and prints no report. `stopGroup()` waits on unref'd timers, and plain doctor holds no ref'd handle while it awaits `adapter.probe()` and `ad => fixed (review fixes commit)
- claude-diff r1 F2 Step 4 drops the backend's message for an exec run that is cancelled or timed out while Codex reconnects. The `error` event is now written only when the status is `failed`, and a cancelled run has no `error` in its outcome, so the log holds only `backend_error => open: The behaviour is real, but it is what the approved spec and plan prescribe: one error event when the run has ended as failed (plan decision 'Retries', O5). Reversing that is the owner's decision, so the code is unchanged. The plan's Deviations names the loss a
- claude-diff r1 F3 The new sentence says that with `allow_delegate` Codex's sub-agents show as `subagent` events. That holds only on the app-server transport. In exec mode (`profile_mode: "exec"` or a role with a profile) the adapter reports nothing for sub-agents, although the  => fixed (review fixes commit)
- claude-diff r1 F4 No test covers that `agents_list` goes through `manager.info(adapter)`. Outcome O9 ("one listing a minute") is proven only for `RunManager.info()` called directly and for the Codex probe; the one-line wiring in `describeBackend()` can be reverted without any t => fixed (review fixes commit)
- claude-diff r1 F5 The new text attributes the observation to the wrong Codex version. Both docs say "Codex 0.178 sends no token usage for a native review ... from one recording" (docs/adapters.md:62-63, docs/tools.md:830). The only recording that shows this was made with Codex  => fixed (review fixes commit)
- claude-diff r1 F6 "A native Codex review records no usage ... so it is not counted here" (and docs/adapters.md:63 "Such a run records no usage") is not true for a native review run that takes a follow-up. The follow-up runs as an ordinary turn, so the run records that turn's us => fixed (review fixes commit)
- claude-diff r1 F7 "The tokens of Codex sub-agents are not counted either" (also docs/tools.md:831, and docs/security.md:376-377 from step 7) is written as a fact, but only half of it was checked. What is shown: the adapter drops `thread/tokenUsage/updated` for any thread other  => fixed (review fixes commit)
- claude-diff r2: 1 findings
- claude-diff r2 F1 The fixes for the review findings changed two files that the approved plan does not cover: test/server.test.ts and test/fake-adapter.ts. The plan's `files:` list was not extended. The Deviations section mentions 'a server test' but never the new `numberListing => fixed (review fixes commit)
- codex-diff r1: not obtained (quota_exhausted until 2026-12-27 16:23)
