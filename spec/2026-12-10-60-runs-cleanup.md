---
status: approved
issue: 60
intent: intent/2026-12-10-60-runs-cleanup.md
---

# Spec: Cheaper polling and run-store reads, and a smaller `src/runs.ts`

Line numbers are from main at 6b622a3 (`src/runs.ts`, 1845 lines).

## Design

The order follows the approved intent: deduplicate and split first, then
make each speed fix in the module it now lives in.

### 1. One home for shared names (O3)

New `src/states.ts`, with no imports at all, not even zod: it is on the
status-line path, and `test/follow.test.ts:237` fails the status line if
anything it loads resolves zod, `config.ts` or `runs.ts`. (active.ts keeps its
own import of `ownerGone` from `policy.ts`.) It holds:

- the run states and their groups:
  - `RUN_STATES`, the eight states (today `STATES` at runs.ts:285);
  - `FINAL_STATES` (the four final states);
  - `UNFINISHED` (queued, running, reviewing, cancelling, in the display
    order active.ts:10 uses);
  - `ACTIVE` and `terminal()`;
  - `WAITING`, the four waiting reasons;
- `BACKENDS` and `KINDS`;
- the regexes `validId`, `toolName` and `eventType`.

The zod `waitSeconds` goes to `src/run-schemas.ts` instead. That module holds
the zod schemas and imports only zod and `states.ts`.

It replaces the copies at:

- **active.ts:** 9, 10, 65-72;
- **commands.ts:** 174, 191-193, 254, 408;
- **notify.ts:** 7, 8;
- **server.ts:** 32 (the zod enum is built from `RUN_STATES`), 179, 434,
  549, 564;
- **worktrees.ts:** 256;
- **runs.ts:** 26-28, 169, 174, 279-285, and the inline array at 1612.

`config.ts:98` imports `waitSeconds` from `run-schemas.ts` and keeps `.default(20)` on top. The
`{1,64}` backend-name checks in commands.ts:145 and :166 are not run ids, so
they stay. Each becomes a one-line comment saying why.

Three more copies move to one place each:

- **The git environment.** `gitEnv()` moves to `src/git-env.ts`.
  `policy.ts`'s `git()` calls it and adds its extra variables, `LC_ALL=C`,
  `GIT_OPTIONAL_LOCKS=0` and the optional `GIT_INDEX_FILE`, on top. The
  misplaced comment at policy.ts:172 moves to the function it describes.
- **`within`.** One exported `within(task, deadlineAt, fallback)` in
  `src/deadline.ts` takes the runs.ts:558 form: a fallback factory, an
  immediate return when the deadline has already passed (the task's
  rejection is swallowed), and the timer cleared in `finally`. `server.ts:305`
  calls it with `() => value`.
- **`summary()`.** `summary()` from runs.ts:449 moves to `src/states.ts`,
  with `validWaiting`, and both runs.ts and active.ts use it. active.ts:41
  says its copy exists "to keep this path light": the status line must not
  load `runs.ts`. `states.ts` imports nothing heavy, so the path stays light.
  This is the one change a caller can see. `runs --active` JSON lines gain
  the `waiting_on` and `project_policy` fields that `runs list` already
  prints for the same run.
  This is the drift the intent names, and active.test.ts:107 ("the JSON lines
  equal runs list") gets a fixture with both fields.

### 2. Split `src/runs.ts` (O4)

Free functions and data move out. `RunManager` stays in `runs.ts` as the run
lifecycle. Methods whose logic moves out become one-line delegates, so
`server.ts`, `commands.ts`, `doctor.ts` and the tests call the same API.

| New module | What moves (runs.ts lines) |
|---|---|
| `src/run-schemas.ts` | the validators 25-31, `runRequestSchema` 32, `FINDINGS_SCHEMA` 62, `batchRequestSchema` 73, the batch and run types 81-171, `Meta` 207 |
| `src/run-store.ts` (light: node built-ins and `states.ts` only) | `readJson` 292, `atomicMeta` 300, `markActive` 307, `clearActive` 313, the event-log reader (section 3) |
| `src/process-group.ts` | `groupMembers` 324, `signalGroup` 339, `stopGroup` 349 |
| `src/diff.ts` | `DIFF_CAP` 373, `captureDiff` 379, `changedFiles` 413 |
| `src/report.ts` | the aggregation in `report()` 1602-1656, as a pure function over `Meta[]`; `progressOf` 185 |

The batch methods (`startBatch`, `batchView`, `batchStatus`) stay on the
class: they use its admission queue and private state, and moving them would
mean exposing that state. Only their schemas and types leave (to
`run-schemas.ts`).

`runs.ts` re-exports every name it exports today, so no importer changes in
this step.

Target: `runs.ts` under 1400 lines, from 1845. `RunManager` alone is 1371
lines (475-1845), so under 1200 would mean moving class methods. That is
rejected below for batch and prune, and the same reason holds for the rest.

### 3. Polling (O1)

**The cost today.** `poll()` (1477-1514) wakes every 25 ms. In `event` mode,
each wake-up:

- reads `meta.json`;
- reads the whole `events.ndjson`;
- splits it into lines;
- runs `progressOf` over every line.

**The change.** Waiting on a run becomes incremental, with an idle backoff:

- **One reader per call.** `poll()` keeps a log reader for the length of one
  `status()` call.
  - The reader is the offset reader that `runs --follow` already uses
    (`followEvents`, active.ts:120). It moves to `run-store.ts` and is shared:
    it holds the byte offset and a partial-line buffer, and reads only new
    bytes in 64 KiB chunks.
  - On the call's first read it reads from offset 0, as today, to reach the
    caller's `after_event`. After that it reads only what was appended.
  - The cursor stays a line count, as today, so `after_event` keeps its
    meaning.
- **Progress counted incrementally.** `progressOf` becomes a small
  accumulator, fed each new line: tool calls counted, last tool and last
  event kept. `describe()` and `events()` read the whole file once per call,
  as today. They are one-shot reads, not loops.
- **Idle backoff.** The sleep starts at 25 ms and doubles up to 250 ms while
  `meta.json`'s mtime and the log's size are both unchanged. It drops back to
  25 ms on any change. A `stat` of each file replaces the `meta.json` read
  when nothing changed.
  - The deadline checks stay as they are, so a wait still ends at `stop`.
  - A state change is seen within 250 ms instead of 25 ms. That is the cost.

The partial last line is still held back, as `log()` does today
(runs.ts:1452-1453), so a half-written line is never parsed.

### 4. Event writes (O2)

Each event is its own `appendFile`, chained on `run.writes` (1072). Instead,
`record()` pushes the line onto `run.pending`. A flush is chained on
`run.writes` only when none is already queued. When the flush runs, it takes
every pending line and writes them in one `appendFile`.

- **Order.** Events recorded before a meta write are in a flush that was
  queued before it, so they still land first. Events recorded after it may
  land in that same earlier flush, which only makes them visible sooner. No
  event is written after the meta that ends the run: `finish()` awaits
  `run.writes` (1188), and `record()` ignores events once `run.finishing` is
  set.
- **Failures.** A failed write still loses only those lines, and is still
  logged once per run (`eventLost`, #67).
- **No timers.** Batching only fills while a write is in flight, so an idle
  run writes each event as soon as it arrives, as today.

### 5. Store scans (O2)

**`reconcile()` comes in two scopes:**

- **Full**, as today: the constructor (526) and server startup (server.ts:884)
  still read every `meta.json` once per process. Only this pass finds:
  - runs from before the active index (#37);
  - a run whose server died between writing its queued meta (896) and its
    index entry (898).
- **Index:** the `implement` admission (800) reaps only runs named in
  `active/`. `reapOne`'s search for a reviewing parent's reviews (1824) reads
  the index in this scope too. Chained reviews are indexed (runs.test.ts:1595).

**`records()` reads in parallel.** It reads metas with at most 16 at a time,
and keeps directory order. `report`'s deadline check before each read and its
invalid-metadata error stay as they are.

## Alternatives rejected

- **`fs.watch` on the run directory instead of polling.** Its behaviour
  differs by platform, it needs a fallback poll anyway, and it does not work
  on some network filesystems. The backoff gives most of the saving.
- **A timer to flush event batches.** It adds latency and a timer to clean up
  on every exit path. Coalescing while a write is in flight needs neither.
- **An index-only `reconcile` everywhere.** It would miss runs from before #37
  and the crash window before `markActive`, and leave them `running` forever.
- **Moving batch and prune out of the class.** Their private state would have
  to be exposed. It's not worth it for code that changes rarely.
- **One shared `readJson`.** The config reader (config.ts:243) handles ENOENT
  and paths differently, so it stays.

## Risks

- **The nixos_config patch** `pkgs/agent-mcp/herdr-observation.patch` touches
  `src/runs.ts`. The split will move its context, so the bump needs the patch
  rebased. That is a separate nixos_config change, checked with
  `git apply --check` before the bump.
- **A caller can now see two new fields.** `runs --active` JSON lines gain
  `waiting_on` and `project_policy` (section 1). They are additions, so a
  reader that ignores unknown fields is unaffected. `--short` output does not
  change.
- **The status line could load more code.** active.ts must import only
  `states.ts` and `run-store.ts`. A test checks that `src/active.ts`'s import
  graph does not reach `runs.ts`.
- **A state change shows up 225 ms later at most** for a waiter that has been
  idle a while. `run_status` and `runs wait` are not latency-critical.
- **Event coalescing could reorder an event against a meta write.** The
  ordering argument is in section 4. The existing tests guard it: event-write
  failure (runs.test.ts:2354, :3066), terminal status with its events (:548),
  and queued-to-running (:598).
- **Index-scope reap misses a run that is in the store but not in `active/`.**
  The next server start, which does a full reap, handles it, as do `runs list`
  and `runs show`, which reconcile with the constructor's full pass.
- **No platform risk.** Nothing here is Linux-specific beyond what already is.

## Verification

- **Each step:** `npm run check` passes (452 tests today), and `nix build`
  builds.
- **No behaviour change (O5):** the existing tests pass unchanged, except the
  active.test.ts:107 fixture (section 1). `git diff --stat` shows no test
  edits elsewhere unless a step names them.
- **New tests:**
  - an event-mode wait over a log that grows while it waits returns every
    event once, in order, across chunk boundaries and a split multibyte
    character;
  - an idle wait backs off and still returns within 250 ms of a state change;
  - many events recorded during a slow write land in order and in fewer
    appends;
  - an index-scope reconcile reaps an indexed orphan, and leaves an unindexed
    one to the full pass;
  - `records()` keeps directory order with parallel reads.
- **Measured (O1, O2):** a recorded Codex run's log (about 2000 events) is
  waited on for 30 s by `agent-mcp run --wait-s`, once with main's binary and
  once with this branch's. The record in the plan's Evidence is the bytes read
  (from `/proc/<pid>/io` `rchar`) and the user+system CPU time, before and
  after. A second measurement is the count of `appendFile` calls for that run
  replayed through a fake backend.
- **Live:** one ask and one implement through each backend, the run results
  compared with main's, and `runs --follow` watched during the implement.
