---
status: draft
issue: 60
spec: spec/2026-12-10-60-runs-cleanup.md
tiers:
  1: "standard: moves shared names into src/states.ts, src/git-env.ts and src/deadline.ts across seven files; behaviour-preserving, checked by the whole suite plus a new import-graph test"
  2: "standard: a large mechanical move out of src/runs.ts with re-exports; the check is the unchanged suite and the line count"
  3: "heavy: the read path every caller uses to wait on a run (offsets, partial lines, cursor semantics, deadlines); no existing test covers incremental reads"
  4: "heavy: event durability and ordering against meta writes on the run's write chain"
  5: "heavy: orphan reaping (process groups, worktree locks) with a narrower scan; a missed orphan stays running forever"
  6: "light: CHANGELOG.md and docs/ only, under 40 lines; the check is npm run check"
  7: "standard: measurement and live check by the manager"
coders:
  1: "agy: the owner asked for agy and Codex as implementers; a many-file mechanical move suits agy, and it runs first because every later step imports states.ts"
  2: "codex: large mechanical edit (default routing); needs step 1"
  3: "codex: small tricky logic (default routing); needs step 2, because the reader lands in src/run-store.ts"
  4: "codex: small tricky logic on the run write chain; needs step 2; Codex keeps the runs.ts context from step 3"
  5: "agy: the owner asked for agy as an implementer; reaping is self-contained in reconcile/reap/records; needs step 2"
  6: "agy: docs; needs steps 1-5"
reviewers:
  - "codex (plan): the agent-team plan review"
  - "agy (diff): reviews steps 2, 3 and 4, which Codex implemented"
  - "codex (diff): reviews steps 1, 5 and 6, which agy implemented; the owner asked for both providers"
files:
  - src/states.ts               # new (step 1)
  - src/git-env.ts              # new (step 1)
  - src/deadline.ts             # new (step 1)
  - src/run-schemas.ts          # new (step 2)
  - src/run-store.ts            # new (step 2, reader in step 3)
  - src/process-group.ts        # new (step 2)
  - src/diff.ts                 # new (step 2)
  - src/report.ts               # new (step 2)
  - src/runs.ts
  - src/active.ts
  - src/commands.ts
  - src/notify.ts
  - src/server.ts
  - src/worktrees.ts
  - src/policy.ts
  - src/config.ts
  - test/active.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/follow.test.ts
  - test/states.test.ts         # new (step 1)
  - CHANGELOG.md
  - docs/tools.md
  - plan/2026-12-10-60-runs-cleanup.md
dependencies: []
---

# Plan: Cheaper polling and run-store reads, and a smaller `src/runs.ts`

Line numbers are from main at 6b622a3. Steps run in order, each on the
previous step's tree. Step 2 moves code, so later steps find it by name in
its new module, not by these line numbers.

## Approved decisions (from the spec)

- **The bar for every step.** Nothing a caller sees changes: tool schemas,
  CLI flags and output, result shapes and the run-store files stay the same.
  - The one exception: `runs --active` JSON lines gain `waiting_on` and
    `project_policy`, the fields `runs list` already prints.
  - Existing tests stay unchanged, except where a step names them.
- **Lint** is out of scope (#101). This is one branch: the split first, then
  the speed fixes.
- **No new runtime or dev dependency.**
- **`src/states.ts`** holds the shared names and imports nothing heavy,
  because the status line (`src/active.ts`) must never load `runs.ts`.
- **`summary()`** has one copy, in `states.ts`.
- **`within`** has one exported copy, in `src/deadline.ts`, in the runs.ts
  form: a fallback factory, an immediate return when the deadline is already
  past, and the timer cleared in `finally`.
- **`gitEnv()`** lives in `src/git-env.ts`, and `policy.ts`'s `git()` builds
  on it.
- **Batch methods** stay on `RunManager`. Only their schemas and types move.
  `runs.ts` re-exports every name it exports today.
- **Waiting on a run:**
  - one offset reader per `status()` call, the shared `followEvents` reader;
  - the cursor is still a line count;
  - progress is accumulated as lines arrive;
  - the sleep starts at 25 ms and doubles up to 250 ms while neither
    `meta.json`'s mtime nor the log's size changes, then resets on a change;
  - deadlines behave as today.
- **Event writes coalesce** while a write is in flight: no timer, one
  `appendFile` per flush, the same ordering rules, and `eventLost` logged
  once.
- **`reconcile` has two scopes.**
  - `full` (the default): the constructor, server startup, `runs list` and
    `runs show`.
  - `index`: the `implement` admission. It reads only `active/`, and so does
    its search for a reviewing parent's reviews.
- **`records()`** reads at most 16 metas at a time, in directory order, with
  `report`'s deadline check and its error kept.

## Steps

1. **Shared names.**
   - Create `src/states.ts` with:
     - `RUN_STATES`, `FINAL_STATES` (a Set), `UNFINISHED` (queued, running,
       reviewing, cancelling, in that order), `ACTIVE` and `terminal()`;
     - `WAITING` and `validWaiting`;
     - `BACKENDS` and `KINDS`;
     - `validId` (`/^[A-Za-z0-9_-]{1,128}$/`), `toolName` and `eventType`;
     - the zod `waitSeconds`;
     - `summary()`, moved from runs.ts:449.
   - Create `src/git-env.ts` with `gitEnv()` from runs.ts:371. `policy.ts`'s
     `git()` (176-183) spreads `gitEnv()` and then adds `LC_ALL=C`,
     `GIT_OPTIONAL_LOCKS=0` and the optional `GIT_INDEX_FILE`. Move the
     comment at policy.ts:172 onto `git()`.
   - Create `src/deadline.ts` with `within(task, deadlineAt, fallback,
     now?)`, taken from the `RunManager.within` method (runs.ts:558).
     - That method becomes a one-line call to it, using the manager's clock.
     - `server.ts:305`'s function is removed, and its callers pass
       `() => value`.
   - Replace the copies with imports:
     - **active.ts:** 9, 10, 42-60 (its `summary()`), 65-72;
     - **commands.ts:** 174, 191-193, 254, 408;
     - **notify.ts:** 7, 8;
     - **server.ts:** 32 (the enum from `RUN_STATES`), 179, 434, 549, 564;
     - **worktrees.ts:** 256;
     - **runs.ts:** 26-28, 169-171, 174, 279-285, 449, and the inline array
       at 1612;
     - **config.ts:98:** becomes `waitSeconds.default(20)`.
   - Leave commands.ts:145 and :166 (`{1,64}`, backend names in a hint), each
     with a one-line comment saying they are not run ids.
   - Tests:
     - New `test/states.test.ts`. It walks the static `import` graph of
       `src/active.ts` (read the files, follow relative `./x.ts` imports) and
       asserts it never reaches `src/runs.ts`.
     - Extend the fixture of active.test.ts:107 ("the JSON lines equal runs
       list") with `waiting_on` on a queued run and a `project_policy`, so
       the two outputs are compared with both fields set.
   - → verify: `npm run check` passes. Also confirm that
     `grep -rn '"queued", "running"\|\[A-Za-z0-9_-\]{1,128}' src` finds only
     `src/states.ts`.
   - Traps:
     - active.ts orders its states differently from runs.ts. Keep
       `UNFINISHED` in active.ts's order, because the status line prints in
       that order.
     - The server's zod enum must keep the same eight values in the same
       order, or the tool schema snapshot changes. `npm run schema` and
       `test/schema-check.test.ts` catch this.

2. **Split `src/runs.ts`** (after step 1). Move:
   - **to `src/run-schemas.ts`:** the validators (`name`, `validTier`,
     `validVersion`, `tokenFields`), `runRequestSchema`, `FINDINGS_SCHEMA`,
     `batchRequestSchema`, the batch and run types (81-168) and `Meta` (207);
   - **to `src/run-store.ts`:** `readJson`, `atomicMeta`, `markActive` and
     `clearActive`. It may import only node built-ins, `states.ts` and
     `run-schemas.ts` types;
   - **to `src/process-group.ts`:** `groupMembers`, `signalGroup` and
     `stopGroup`;
   - **to `src/diff.ts`:** `DIFF_CAP`, `captureDiff` and `changedFiles`, with
     `gitEnv` from `git-env.ts`;
   - **to `src/report.ts`:** `progressOf`, and the aggregation body of
     `RunManager.report()` (1610-1655), as `aggregate(metas, since, until)`.
     The method keeps the reading and the deadline handling and calls it.

   `runs.ts` re-exports `runRequestSchema`, `batchRequestSchema`,
   `FINDINGS_SCHEMA`, `captureDiff`, `failureHint`, `resultWire`, and the
   types `Meta`, `RunState` and `RunRequest`. No importer outside `runs.ts`
   changes.

   → verify:
   - `npm run check` passes with no test file changed in this step;
   - `wc -l src/runs.ts` is under 1200;
   - `git diff --stat -- test` is empty for this step.

   Traps:
   - Keep each moved function byte-identical apart from its imports, so the
     diff reads as a move.
   - Don't move `RunManager` methods other than the `report` body.
   - `failureHint` and `resultWire` stay in `runs.ts`: they use `errorCode`
     and `summary`.

3. **Incremental waits** (after step 2).
   - **The shared reader.** Move `followEvents` from active.ts:120 into
     `src/run-store.ts` as a generic reader, `readNewLines(path, cursor,
     onLine, signal?)`.
     - `cursor` is `{ offset, partial }`.
     - It reads appended bytes in 64 KiB chunks and calls `onLine(raw)` for
       each complete line. It holds back an incomplete last line, as today.
     - active.ts's follow view calls it and keeps its own formatting
       (`message_delta` folding, type and name checks).
   - **`progressOf`** (now in `report.ts`) becomes an accumulator:
     `progress()` returns `{ add(line), value() }`, with the same output as
     today for the same lines. `describe()` feeds it every line.
   - **`poll()`** creates one cursor and one accumulator per `status()` call.
     - Its first read starts at offset 0 and counts lines, collecting the
       events from `after_event` up to `after_event + 100`. Later wake-ups
       read only what was appended.
     - Keep the line count, the event list and the progress across
       wake-ups.
     - Before reading `meta.json`, `stat` it and the log. If both mtime and
       size are unchanged since the last wake-up, skip the reads and double
       the sleep, starting at 25 ms, capped at 250 ms and never past `stop`.
       Any change resets it to 25 ms.
     - Return conditions and `Status` fields stay exactly as today.
   - **Tests (red first):**
     - **runs.test.ts:** an event-mode wait on a run whose log grows during
       the wait returns every event once, in order, with correct
       `after_event`. This includes a line split across a 64 KiB chunk and a
       split multibyte character.
     - **runs.test.ts:** an idle `until: "terminal"` wait returns within
       400 ms of the state change, after at least 2 s of idling.
     - **runs.test.ts:** a wait over a 2000-line log with nothing appended
       reads the log once. Count reads with a spy on `run-store`'s reader,
       through an injectable option if needed, so no real timing is
       involved.
     - **follow.test.ts:** the existing cases pass unchanged.
   - → verify: the new tests fail on step 2's tree and pass after. Then
     `npm run check` passes.
   - Traps:
     - `after_event` counts lines, not bytes.
     - A cursor past the end of the log returns no events, as today.
     - `describe()` and `events()` stay one-shot whole-file reads.
     - Don't add `fs.watch`.

4. **Coalesced event writes** (after step 2; Codex continues from step 3).
   - In `execute()`'s `record` (runs.ts:1068-1080 before the split), push
     `JSON.stringify(event) + "\n"` onto a new `Run.pending: string[]`. When
     no flush is queued (a new `Run.flushQueued` flag), chain one onto
     `run.writes`. The flush sets the flag to false, takes every pending
     line, and writes them with one `appendFile`.
   - The `.catch` keeps today's `eventLost` and debug-log behaviour, per
     flush.
   - `finish()` still sets `run.finishing` before awaiting `run.writes`, so
     no event is queued after the final meta.
   - **Tests (red first):**
     - **runs.test.ts:** 200 events recorded from a fake backend while an
       earlier write is held up all land in order, with fewer than 10
       `appendFile` calls. Count with an injected append function.
     - **runs.test.ts:** the existing :2354 (a failed event write) and :3066
       (logged once) pass unchanged.
   - → verify: the new test fails on step 3's tree and passes after. Then
     `npm run check` passes.
   - Traps:
     - The event-write chain and the meta writes share `run.writes`. Don't
       give events a separate chain, or a terminal meta could land before
       its last events.

5. **Index-scope reconcile and parallel `records()`** (after step 2).
   - **`reconcile(options?: Deadline & { scope?: "full" | "index" })`.** The
     default is `full`, which is today's behaviour.
     - In `index` scope, `reap()` builds its orphan list from
       `readdir(stateDir/active)`. It filters with `validId`, reads each
       meta, and keeps the unfinished ones whose owner is gone. It reaps
       them with the same two passes.
     - `reapOne`'s review search reads the index the same way in that scope.
     - Only the `implement` admission (runs.ts:800 before the split) passes
       `scope: "index"`.
     - `this.reaping` dedupes per scope. A `full` reconcile also satisfies
       a concurrent `index` one, never the reverse.
   - **`records()`** reads metas with a fixed pool of 16 workers into an
     array indexed by directory order, then drops the gaps.
     - Before each read, `report`'s deadline check throws
       `deadline_exceeded` as today.
     - The invalid-metadata error stays.
   - **Tests (red first):**
     - **runs.test.ts:** an `index` reconcile reaps an indexed orphan, and
       leaves an unindexed orphan (a queued meta with no `active/` entry,
       owner gone) untouched. A following `full` reconcile reaps it.
     - **runs.test.ts:** an `implement` admission does not read the meta of
       an unrelated finished run. Count with a spy on the meta reader.
     - **runs.test.ts:** `records()` returns runs in directory order with 40
       runs and a slowed meta read.
     - The existing reap tests (:1489, :1615) and prune tests pass
       unchanged.
   - → verify: the new tests fail on step 4's tree and pass after. Then
     `npm run check` passes.
   - Traps:
     - Linux only, as today: `reap()` returns early elsewhere.
     - Never remove an `active/` entry on a read error other than "missing"
       (`sweepActive`'s rule, #37).

6. **Docs.**
   - **`CHANGELOG.md` `## Unreleased`:**
     - "Changed": waits read only new events and back off while idle; event
       lines are written in batches; an `implement` start no longer scans
       the whole run store; `runs list`, `report` and `news` read in
       parallel.
     - "Fixed": `runs --active` JSON lines now carry `waiting_on` and
       `project_policy` like `runs list`.
   - **`docs/tools.md`:** where `run_status` is described, add one sentence:
     a waiting call may see a state change up to 250 ms after it happens.
   - → verify: `npm run check` passes; lines stay at most 80 characters in the
     edited paragraphs.

7. **Measure and live check (manager).**
   - **Measurement.** A scratch script, not committed:
     - it builds a `RunManager` on a temp store holding one `running` run,
       owned by the script's own process, with a 2000-event log copied from
       a real Codex run;
     - it calls `status(id, { after_event: 2000, wait_s: 30, until: "event"
       })` with nothing appended;
     - it prints `rchar` from `/proc/self/io` and `process.cpuUsage()` before
       and after.
     - Run it against main's `src/runs.ts` and this branch's. Record both in
       Evidence.
   - **Appends.** Replay the same 2000 events through the fake backend, and
     record the `appendFile` count on main and on the branch.
   - **Live.** Through `agent-mcp run`, one ask each on codex, agy and claude,
     and one Codex `implement` in a scratch worktree, while `runs --follow`
     runs beside it. The results and verdicts must have the same shape as on
     main.
   - **Build.** `nix build` builds.

## Tests

- `npm run check`: all pass (452 on main, plus the new ones).
- `nix build`: builds.
- Red runs for steps 3, 4 and 5, recorded in Evidence.
- `npm run schema` leaves `schema/` unchanged.

## Rollback

Revert the merge commit. There is no store or config migration, so main's
binary reads a store written by this branch.

## Evidence

## Deviations

None yet.
