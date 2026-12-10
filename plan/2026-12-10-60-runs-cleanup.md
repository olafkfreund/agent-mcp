---
status: approved
issue: 60
spec: spec/2026-12-10-60-runs-cleanup.md
tiers:
  1: "standard: moves shared names into src/states.ts, src/run-schemas.ts, src/git-env.ts and src/deadline.ts across eight files; behaviour-preserving, checked by the whole suite and the status line's no-zod test (test/follow.test.ts:237)"
  2: "standard: a large mechanical move out of src/runs.ts with re-exports; the check is the unchanged suite and the line count"
  3: "heavy: the read path every caller uses to wait on a run (offsets, partial lines, the final snapshot, deadlines)"
  4: "heavy: event durability and ordering against meta writes on the run's write chain, including the store-failure exit"
  5: "heavy: orphan reaping (process groups, worktree locks) with a narrower scan and serialized passes; a missed orphan stays running forever"
  6: "light: CHANGELOG.md and docs/tools.md only, under 40 lines; the check is npm run check"
  7: "standard: measurement and live checks by the manager"
coders:
  1: "agy: the owner asked for agy and Codex as implementers; a many-file mechanical move suits agy, and it runs first because every later step imports states.ts"
  2: "codex: large mechanical edit (default routing); needs step 1"
  3: "codex: small tricky logic (default routing); needs step 2, because the reader lands in src/run-store.ts"
  4: "codex: small tricky logic on the run write chain; needs step 3's tree, and Codex keeps the runs.ts context"
  5: "agy: the owner asked for agy as an implementer; reaping is self-contained in reconcile/reap/records; needs step 4's tree"
  6: "agy: docs; needs steps 1-5"
reviewers:
  - "codex (plan): the agent-team plan review"
  - "agy (diff): reviews steps 2, 3 and 4, which Codex implemented"
  - "codex (diff): reviews steps 1, 5 and 6, which agy implemented; the owner asked for both providers"
files:
  - src/states.ts               # new (step 1)
  - src/run-schemas.ts          # new (step 1, filled in step 2)
  - src/git-env.ts              # new (step 1)
  - src/deadline.ts             # new (step 1)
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
  - test/follow.test.ts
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
- **`src/states.ts`** holds the shared plain names and imports nothing, not
  even zod. The status line (`src/active.ts`) loads it, and
  `test/follow.test.ts:237` fails if anything on that path resolves zod,
  `config.ts` or `runs.ts`. `active.ts` keeps its own `ownerGone` import from
  `policy.ts`.
- **`src/run-schemas.ts`** holds the zod schemas, `waitSeconds` included. It
  imports only zod and `states.ts`.
- **`summary()`** has one copy, in `states.ts`.
- **`within`** has one exported copy, in `src/deadline.ts`, in the runs.ts
  form: a fallback factory, an immediate return when the deadline is already
  past, and the timer cleared in `finally`.
- **`gitEnv()`** lives in `src/git-env.ts`, and `policy.ts`'s `git()` builds
  on it.
- **The split.** Batch methods stay on `RunManager`; only their schemas and
  types move. `runs.ts` re-exports every name it exports today. Target:
  under 1400 lines (the class alone is 1371).
- **Waiting on a run:**
  - one offset reader per `status()` call, the shared `followEvents` reader;
  - the cursor is still a line count;
  - progress is accumulated as lines arrive;
  - the sleep starts at 25 ms and doubles up to 250 ms while neither
    `meta.json`'s mtime nor the log's size changes, then resets on a change;
  - deadlines behave as today.
- **Event writes coalesce** while a write is in flight: no timer, one
  `appendFile` per flush, the same ordering rules, and `eventLost` logged
  once per run.
- **`reconcile` has two scopes.**
  - `full` (the default): the constructor, server startup, `runs list` and
    `runs show`.
  - `index`: the `implement` admission. It reads only `active/`, and so does
    its search for a reviewing parent's reviews.
- **`records()`** reads at most 16 metas at a time, in directory order, with
  `report`'s deadline check and its error kept.

## Steps

1. **Shared names.**
   - **`src/states.ts`**, with no imports:
     - `RUN_STATES` (the eight states in the order of the server's zod enum
       at server.ts:32), `FINAL_STATES` (a Set), `UNFINISHED` (queued,
       running, reviewing, cancelling, in active.ts:10's order), `ACTIVE` and
       `terminal()`;
     - `WAITING` and `validWaiting`;
     - `BACKENDS` and `KINDS`;
     - `validId` (`/^[A-Za-z0-9_-]{1,128}$/`), `toolName` and `eventType`;
     - `summary()`, moved from runs.ts:449.
   - **`src/run-schemas.ts`**, with `waitSeconds` (`z.number().min(0).max(50)`)
     only, for now. It imports zod and `states.ts`. Step 2 fills it.
     - runs.ts:27 and server.ts:179 import `waitSeconds` from it.
     - config.ts:98 becomes `waitSeconds.default(20)`, imported from it.
   - **`src/git-env.ts`**, with `gitEnv()` from runs.ts:371.
     - `policy.ts`'s `git()` (176-183) spreads `gitEnv()`, then adds
       `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0` and the optional `GIT_INDEX_FILE`,
       then spreads `extra` last, as today.
     - Move the comment at policy.ts:172 onto `git()`.
   - **`src/deadline.ts`**, with `within(task, deadlineAt, fallback, now?)`,
     taken from the `RunManager.within` method (runs.ts:558).
     - That method becomes a one-line call to it, using the manager's clock.
     - `server.ts:305`'s function is removed, and its callers pass
       `() => value`.
   - Replace the copies with imports:
     - **active.ts:** 9, 10, 42-47 (its `summary()`), 65-72;
     - **commands.ts:** 174, 191-193, 254, 408;
     - **notify.ts:** 7, 8;
     - **server.ts:** 32 (the enum from `RUN_STATES`), 434, 549, 564;
     - **worktrees.ts:** 256;
     - **runs.ts:** 26, 28, 169-171, 174, 279-285, 449, and the inline array
       at 1612.
   - Leave as they are, each with a one-line comment:
     - commands.ts:145 and :166 (`{1,64}`, backend names in a hint, not run
       ids);
     - runs.ts:1740 (the `.pruning-` claim-name pattern, not a run id).
   - **Test.** Extend the fixture of active.test.ts:107 ("the JSON lines
     equal runs list") with `waiting_on` on a queued run and a
     `project_policy`, so the two outputs are compared with both fields set.
     The existing follow.test.ts:237 is the status line's import check.
   - → verify:
     - `npm run check` passes, including follow.test.ts:237;
     - `grep -rnE "\"queued\", \"running\"|'queued', 'running'" src` matches
       only `src/states.ts`;
     - `grep -rn '\^\[A-Za-z0-9_-\]{1,128}\$' src` matches only
       `src/states.ts`.
   - Traps:
     - Keep `UNFINISHED` in active.ts's order: the status line prints in that
       order.
     - The server's zod enum keeps the same eight values in the same order.
       `test/schema-check.test.ts` and `npm run schema` catch a change.

2. **Split `src/runs.ts`** (after step 1). Move:
   - **to `src/run-schemas.ts`:** the validators (`name`, `validTier`,
     `validVersion`, `tokenFields`), `runRequestSchema`, `FINDINGS_SCHEMA`,
     `batchRequestSchema`, the batch and run types (81-168, `WaitingOn`
     included) and `Meta` (207);
   - **to `src/run-store.ts`:** `readJson`, `atomicMeta`, `markActive` and
     `clearActive`. It may import only node built-ins, `states.ts` and
     `run-schemas.ts` types;
   - **to `src/process-group.ts`:** `groupMembers`, `signalGroup` and
     `stopGroup`;
   - **to `src/diff.ts`:** `DIFF_CAP`, `captureDiff` and `changedFiles`, with
     `gitEnv` from `git-env.ts`;
   - **to `src/report.ts`:** `progressOf`, and the aggregation in
     `RunManager.report()`, from the map and terminal filter (1607-1609) to
     1652, as `aggregate(metas, since, until)`. The method keeps the reading
     and the deadline wrapper (1654) and calls it.

   `runs.ts` re-exports `runRequestSchema`, `batchRequestSchema`,
   `FINDINGS_SCHEMA`, `captureDiff`, `failureHint`, `resultWire`, and the
   types `Meta`, `RunState`, `RunRequest` and `WaitingOn`. No importer outside
   `runs.ts` changes.

   → verify:
   - `npm run check` passes;
   - `git diff --stat HEAD~1 -- test` is empty for this step;
   - `wc -l src/runs.ts` is under 1400;
   - `nix build` builds.

   Traps:
   - Keep each moved function byte-identical apart from its imports, so the
     diff reads as a move.
   - Don't move `RunManager` methods other than the `report` body.
   - `failureHint` and `resultWire` stay in `runs.ts`.

3. **Incremental waits** (after step 2).
   - **The shared reader.** Move `followEvents` from active.ts:120 into
     `src/run-store.ts` as `readNewLines(path, cursor, onLine, signal?)`.
     - `cursor` is `{ offset, partial }`, and the reader takes an optional
       read limit.
     - It reads appended bytes up to the limit (default: the size it stats)
       in 64 KiB chunks, and calls `onLine(raw)` for each complete line. It
       holds back an incomplete last line.
     - active.ts's follow view calls it and keeps its own formatting.
   - **`progressOf`** (now in `report.ts`) becomes an accumulator:
     `progress()` returns `{ add(line), value() }`, with the same output as
     today for the same lines. `describe()` feeds it every line.
   - **`poll()`** creates one cursor, one line count and one accumulator per
     `status()` call.
     - Its first read starts at offset 0 and counts lines, collecting the
       events from `after_event` up to `after_event + 100`. Later wake-ups
       read only what was appended.
     - **Each wake-up, in this order:** check `stop`; `stat` `meta.json` and
       the log; if both mtime and size are unchanged since the last
       wake-up, skip the reads. Otherwise read meta, then read the log.
     - **The final snapshot.** When the meta read shows a terminal state,
       stat the log again *after* that read and drain to that size before
       returning. A writer appends its last events before it publishes the
       terminal meta, so this read sees them.
     - An unchanged wake-up still refreshes `elapsed_s` from the clock, and
       returns at `stop` with today's fields (`mode === "terminal"` calls
       `update` as today).
     - A missing log reads as empty, as `log()` does today: refusals have
       none. A missing meta returns `undefined` (unknown run), as today.
     - **Sleep:** 25 ms after a change. Otherwise double the last sleep, up
       to 250 ms. Never sleep past `stop`. Put the rule in one exported pure
       function, `nextDelay(previousMs, changed)`.
     - Return conditions and `Status` fields stay exactly as today.
   - **Tests** (the red ones go first, on step 2's tree):
     - **Red, runs.test.ts (Linux only):** an `event`-mode wait with
       `after_event` 2000 on a running run whose 2000-line log does not
       change for 2 s reads less than 2× the log's size. Measure with the
       `rchar` delta of `/proc/self/io` around the call. Today it re-reads
       the whole log every 25 ms.
     - **Red, runs.test.ts:** `nextDelay` doubles from 25 to a 250 ms cap
       and resets to 25 on a change. It does not exist on step 2's tree.
     - **Red, runs.test.ts:** a terminal state published together with a
       last appended event returns that event. The test appends the event,
       then writes the terminal meta, between two wake-ups.
     - **Compatibility (green before and after), runs.test.ts:**
       - successive event-mode calls, each passing the previous
         `after_event`, on a log growing between calls, return every event
         once and in order. This includes a line split across a 64 KiB chunk
         and a split multibyte character;
       - an idle `until: "terminal"` wait returns within 400 ms of the state
         change after 2 s of idling. This is the spec's 250 ms bound plus
         scheduling slack.
     - **follow.test.ts:** all existing cases pass unchanged.
   - → verify: the red tests fail on step 2's tree and pass after. Then
     `npm run check` passes and `nix build` builds.
   - Traps:
     - `after_event` counts lines, not bytes.
     - A cursor past the end of the log returns no events.
     - `describe()` and `events()` stay one-shot whole-file reads.
     - Don't add `fs.watch`.

4. **Coalesced event writes** (after step 3).
   - **First, a seam with today's behaviour.** Add a constructor option
     `appendEvents?: (path, text) => Promise<void>`, defaulting to
     `appendFile`, and route `record()`'s write through it, one call per
     event as now. Write the red test (below) and run it: it fails with 200
     calls.
   - **Then coalesce.** `record()` pushes `JSON.stringify(event) + "\n"`
     onto `run.pending`. When `run.flushQueued` is false, it sets it and
     chains one flush onto `run.writes` with `.then`, as today. The flush:
     1. sets `flushQueued = false` and takes the pending lines into a local
        batch (so lines recorded during the write queue a new flush);
     2. awaits `appendEvents(path, batch.join(""))`;
     3. catches only that append's failure, with today's `eventLost` and
        debug-log rule.

     Because the flush hangs off `.then`, a rejected predecessor (a failed
     meta write) still rejects the chain, as today.
   - **`dispose()`** (runs.ts:1291), which publishes a terminal meta outside
     `finish()`, first awaits `run.writes.catch(() => {})`.
   - **Tests** (the red ones go first, on the seam):
     - **Red:** 200 events recorded while the first append is held by the
       test land in order, with fewer than 10 `appendEvents` calls.
     - **Ordering:** hold an append; record more events during it; then end
       the run. The terminal `meta.json` is not written until the last flush
       has settled, and the log holds every event. The same for the
       store-failure exit through `dispose()`.
     - The existing :2354 (a failed event write; a failed meta write still
       ends the run) and :3066 (logged once) pass unchanged.
   - → verify: the red test fails on the seam and passes after. Then
     `npm run check` passes and `nix build` builds.
   - Traps:
     - Events and meta writes share `run.writes`. Don't give events their
       own chain.
     - Don't put the `.catch` on the chain itself, or it swallows a failed
       meta write.

5. **Index-scope reconcile and parallel `records()`** (after step 4).
   - **A read seam first.** Add a constructor option `readMeta?: (id) =>
     Promise<Meta | undefined>`, defaulting to today's `meta()` read. Use it
     for every meta read in `records()`, `reap()`, `reapOne()` and
     `sweepActive()`. Write the red tests against it.
   - **`reconcile(options?: Deadline & { scope?: "full" | "index" })`.** The
     default is `full`, which is today's behaviour.
     - In `index` scope, `reap()` lists `readdir(stateDir/active)`. A
       missing `active/` is empty; any other error throws.
     - It keeps names that pass `validId` and whose run directory is a real
       directory (`lstat`), and accepts a meta only when
       `meta.run_id === name`, the same checks `records()` applies.
     - It takes the unfinished runs whose owner is gone, and reaps them in
       the same two passes.
     - `reapOne`'s review search uses the same scope and checks. If that
       read fails, it throws before the parent's lock is released.
     - Only the `implement` admission (runs.ts:800 before the split) passes
       `scope: "index"`.
   - **Passes never overlap.** All reaps run on one promise chain,
     `this.reaping`.
     - A request joins a pass that is queued but not started, if it has the
       same scope, or if it is `index` and the pass is `full`.
     - Otherwise it chains a new pass after the current one.
     - A caller's deadline ends only that caller's wait, as `within` does
       today. The pass itself keeps running, and the chain still tracks it.
   - **`records()`** reads metas with a fixed pool of 16 workers into an
     array indexed by directory order, then drops the gaps.
     - Before each read, `report`'s deadline check throws
       `deadline_exceeded` as today.
     - The invalid-metadata error stays.
   - **Tests** (red first, with `reconcileOnStart: false`):
     - **Red:** an `implement` admission does not read the meta of 50
       unrelated finished runs (`readMeta` call count).
     - **Red:** with reads held and released out of order, `records()` peaks
       above 1 and at most 16 concurrent reads, and returns the runs in
       directory order.
     - **Index scope:**
       - an `index` reconcile reaps an indexed orphan, and leaves an
         unindexed orphan (a queued meta with no `active/` entry, owner
         gone) untouched; a following `full` reconcile reaps it;
       - an indexed entry whose meta names another `run_id` is skipped;
       - a failed review rescan leaves the reviewing parent's lock in place.
     - **Ordering:** with a reap held, an `index` request then a `full` one,
       and the reverse order, each reap each orphan exactly once. The `full`
       caller still finds the unindexed orphan.
     - The existing reap tests (:1489, :1615) and prune tests pass unchanged.
   - → verify: the red tests fail on the seam and pass after. Then
     `npm run check` passes and `nix build` builds.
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
   - → verify: `npm run check` passes, and the edited paragraphs keep lines at
     most 80 characters.

7. **Measure and live checks (manager)**, as the spec requires.
   - **CLI measurement.** Build main's binary (6b622a3) and this branch's
     with `nix build`.
     - With each binary, run one Codex ask that produces about 2000 events
       (a long numbered list) through `agent-mcp run --wait-s 50`.
     - Sample the CLI process's `/proc/<pid>/io` `rchar` until it exits, and
       take user+system CPU from `/usr/bin/time`.
     - Record both in Evidence.
   - **Supplement.** A scratch script, not committed:
     - it builds a `RunManager` on a temp store with one `running` run, owned
       by the script, and a 2000-event log copied from a real Codex run;
     - it calls `status(id, { after_event: 2000, wait_s: 30, until: "event",
       deadlineAt: now + 35_000 })`, keeping a referenced timer alive during
       the wait;
     - it prints the `rchar` and `process.cpuUsage()` deltas.
     - Run it against main's source and the branch's.
   - **Appends.** Replay the same 2000 events through the fake backend with
     the `appendEvents` seam counting calls, on the branch. On main the count
     is one per event.
   - **Live.** Through `agent-mcp run`, on each of codex, agy and claude:
     - one ask;
     - one `implement` in a scratch worktree, with `runs --follow` running
       beside it.

     The results and verdicts must have the same shape as on main.
   - **Build.** `nix build` builds. Every step above also ran it.

## Tests

- `npm run check`: all pass (452 on main, plus the new ones).
- `nix build` after each step: builds.
- Red runs for steps 3, 4 and 5, recorded in Evidence.
- `npm run schema` leaves `schema/` unchanged.

## Rollback

Revert the merge commit. There is no store or config migration, so main's
binary reads a store written by this branch.

**At the deploy bump** (nixos_config, after merge): the split moves
`pkgs/agent-mcp/herdr-observation.patch`'s context in `src/runs.ts`. Run
`git apply --check` on the merge commit, and rebase the patch in the same
nixos_config PR if it fails.

## Evidence

- 1: implemented by agy (`gemini-4-hydrogen-medium`, tier standard), run e791f0d3; reviewed and checked by the manager.
- 1: `npm run check` → 452 pass, 0 fail (manager rerun), incl. follow.test.ts:237 (no zod on the status line).
- 1: both step 1 greps → match only `src/states.ts`.
- 1: `nix build` → builds.
- 2: implemented by Codex (`gpt-6.2-sol`, medium, tier standard), run f97bf6b8; the manager restored 45 blank lines it had deleted to meet the line target.
- 2: `npm run check` → exit 0, 452 pass (manager rerun); `npm run schema` and `git status --porcelain schema test` → no change.
- 2: `nix build` → exit 0 (new files staged first).
- 2: `wc -l src/runs.ts` → 1444 (from 1845).
- 3: implemented by Codex (`gpt-6.2-astra`, high, tier heavy), run 027a0d21; the manager added an inode comparison to the change check.
- 3 red: `node --test --test-name-pattern='incremental wait' test/runs.test.ts` on 9749aa7 with the new tests → read 35267909 bytes for a 464000-byte log; nextDelay is not a function (manager rerun)
- 3: `npm run check` → exit 0, 457 pass (manager rerun); `nix build` → exit 0.
- 4: implemented by Codex (`gpt-6.2-astra`, high, tier heavy), run 7b36598f.
- 4 red: `node --test --test-name-pattern='a burst of 200 events' test/runs.test.ts` on a32a534 plus the per-event seam → expected fewer than 10 appends, got 200 (manager rerun)
- 4: `npm run check` → exit 0, 460 pass (manager rerun); `nix build` → exit 0.
- 5: implemented by agy (`gemini-4-neon-high`, tier heavy), run 4a75784a.
- 5 red: `node --test --test-name-pattern='implement admission does not read unrelated finished runs|records reads metas concurrently up to 16 in directory order' test/runs.test.ts` on 4ea00b6 plus the readMeta seam → expected no finished run reads, got 50; expected 2..16 concurrent reads, got 1 (manager rerun)
- 5: `npm run check` → exit 0, 467 pass (manager rerun); `nix build` → exit 0.
- 6: implemented by agy (`gemini-4-hydrogen-low`, tier light), run cefdb2ff.
- 6: `npm run check` → 467 pass (agy); edited lines at most 80 characters (manager).
- 7: `agent-mcp run --backend codex --kind ask --wait-s 0` (1779 events, under strace) → event-log reads: main 1308 opens, ~62.7 MB; branch 238 opens, ~108 KB
- 7: `agent-mcp run --backend codex --kind ask --wait-s 0`, twice each, no strace → user+sys CPU main 5.67 s and 5.64 s, branch 4.80 s and 4.69 s; wall time unchanged (~37 s)
- 7: event appends for the same 1779-event run (strace) → main 1779, branch 701
- 7: `agent-mcp run --wait-s 50` → the run finishes inside `start()`'s wait, so the poll loop runs once on both; both read every run's meta once at startup (the full scan, by design)
- 7: live, branch binary → ask succeeded on codex, agy and claude; implement succeeded on codex, agy and claude, each adding only LIVE60.txt with nothing staged
- 7: `runs --follow <id>` and bare `runs --follow` → same output on main and branch (30/29 and 50/50 lines over the same window)
- 7: `nix build` → exit 0 at f3fdb90
- review fixes: new tests fail before the fix (manager): sibling test "the pass must not fail while a sibling reap still runs"; sweep test `actual: []` (both markers cleared)
- review fixes: `npm run check` → 469 pass; `nix build` → exit 0 (manager)

## Review triage

- codex-plan r1: 9 findings
- codex-plan r1 F1 [blocker] zod in states.ts breaks the status-line no-zod test => fixed (spec/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F2 [blocker] runs.ts under 1200 lines is unreachable => fixed (spec/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F3 index reap drops the identity checks => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F4 overlapping full and index reconciles => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F5 the final poll snapshot can miss the last event => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F6 flush failure boundary and dispose() underspecified => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F7 red tests already pass on main or use a seam main lacks => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F8 step 7 narrowed the spec's verification => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-plan r1 F9 line ranges, WaitingOn, the grep and the patch rebase => fixed (plan/2026-12-10-60-runs-cleanup.md)
- codex-diff r1 (steps 1, 5, 6): NOT READY, 3 findings
- codex-diff r1 F1 [high] a failed reap rejects the pass while sibling reaps still run => fixed (src/runs.ts settleAll; test "a failing reap waits for its sibling reaps")
- codex-diff r1 F2 [medium] sweepActive clears markers without the index identity checks => fixed (src/runs.ts sweepActive; test "the index sweep keeps entries")
- codex-diff r1 F3 [low] the coalescing test cannot see a redundant index pass => fixed (test/runs.test.ts sentinel run)
- agy-diff r1 (steps 2, 3, 4): not obtained, `denied_actions` (it ran shell commands in a read-only ask); retried once with "do not run shell commands"
- agy-diff r2: READY, 2 findings; run marked `modified_workspace` because the manager edited src/runs.ts during it
- agy-diff r2 F1 [minor] dispose() can let events land after the terminal meta => fixed (src/runs.ts dispose drains run.writes again)
- agy-diff r2 F2 [nit] redundant `stopped` in poll() => fixed (src/runs.ts)

## Deviations

- Step 2: `src/runs.ts` is 1444 lines, not under 1400. The spec's figure was
  the planner's arithmetic error: the class keeps about 1310 lines after the
  moves, and about 130 lines of imports, types and helpers stay above it.
  Codex reached 1399 by deleting 60 blank separator lines; the manager
  restored the 45 that were not inside moved blocks, because a target met by
  deleting whitespace measures nothing. The owner is asked to accept 1444.
- Step 2: `src/run-schemas.ts` also imports `isAbsolute` (node:path) and
  `schemaCheck` from `policy.ts`, which `runRequestSchema`'s refinements use.
  The rule "only zod and states.ts" existed to keep the status line light;
  `active.ts` does not import `run-schemas.ts` (follow.test.ts:237 passes).
- Step 3: red test (c), the final event published with the terminal meta,
  passed on step 2's tree: the old poll re-read the whole log after reading
  a terminal meta. It stays as a guard for the new incremental reader, which
  would miss that event without the final drain.
- Step 3: the unchanged-wake-up check compares the inode as well as mtime and
  size (manager): `atomicMeta` renames a new file in, so a same-size rewrite
  within one mtime tick is still seen.
- Step 7: the CLI measurement uses `--wait-s 0`. With `--wait-s 50`, `start()`
  holds until the run ends and the poll loop runs once, so the plan's command
  measured startup and the backend's pipe, not waiting. `rchar` was dropped as
  the metric because it counts the Codex pipe; event-log bytes come from an
  strace of the log's file descriptors instead. The scratch `RunManager`
  script was not needed: step 3's red test measures the idle wait.
- Review fixes: `dispose()` drains `run.writes` both first, as step 4
  specified, and again before the terminal meta write, because the handle
  can emit while it stops. No dedicated test: forcing a handle to emit
  during `stopping` needs a new seam. `src/runs.ts` ends at 1574 lines; the
  under-1400 check belonged to step 2 (1444), and steps 3 to 5 added the
  new reader, coalescing and reconcile logic.
