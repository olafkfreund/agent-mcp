---
status: approved
issue: 35
spec: spec/2026-12-04-35-review-chains.md
# coders: none. Steps 1 and 3 both change RunManager in src/runs.ts and step 3 builds on step 1's input; step 2 is
# small (one function). The manager implements all steps in order.
tiers:
  1: standard   # new input and three refusals, plus the schema budget, with tests
  2: light      # one pure function in src/roles.ts with a unit test, under 40 lines
  3: heavy      # concurrency slots, the worktree lock, cancellation, shutdown and reconcile; a mistake deadlocks or leaks a lock
  4: light      # documentation and skill text
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-04-35-review-chains.md
  - src/runs.ts
  - src/roles.ts
  - src/server.ts
  - src/commands.ts             # CLI wait loop: reviewing is unfinished
  - src/doctor.ts               # probe wait loop: reviewing is unfinished
  - test/fixtures/tool-input-schemas.json   # regenerated with UPDATE_TOOL_SCHEMAS=1
  - test/runs.test.ts
  - test/roles.test.ts          # new, or the existing roles test file if there is one
  - test/server.test.ts
  - test/fake-adapter.ts        # only if a reviewer needs a second named fake backend
  - docs/tools.md
  - docs/security.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Review chains after implement

Approved decisions (intent and spec):

1. `run_start` gains `review_by: "<backend>"`, `implement` only. One
   reviewer, one round, no automatic fixing. Off by default.
2. Refused before the version gate, with fixed text:
   `review_unsupported` (kind isn't `implement`), `review_same_backend`
   (equals `backend`), `review_backend_unavailable` (no adapter, or
   `enabled: false`).
3. A new non-terminal state `reviewing`. When the `implement` verdict is
   `succeeded` and a diff was stored, the run stays `reviewing` while a
   read-only `kind: review`, `role: reviewer` run on `review_by` reviews it.
   Then the run ends with its own verdict's status. The `implement` verdict
   never changes.
4. Otherwise the run ends as today with
   `review: { state: "skipped", reason: "implement_not_succeeded" | "no_diff" }`.
5. The review is started through the normal `prepare()`: depth (the
   server's own, no extra level), version gate, guards, queue and
   `max_concurrent_runs`. Its `cwd` is the `implement` run's resolved
   `cwd`; its timeout is the policy default.
6. Its prompt: a fixed reviewer contract, the `implement` prompt under
   `## Task` (cut at 16 KiB), the changed files and the diff under
   `## Diff` (cut at 96 KiB), each cut with a note. Never the implementer's
   answer, events or session.
7. The worktree lock is held until the review ends. `run_cancel` on a
   `reviewing` run cancels the review. `run_send` answers `run_finished`.
8. Reconcile ends a `reviewing` record with a dead owner with its stored
   verdict's status and `review: { state: "failed", reason: "server_exited" }`.
9. The result gains
   `review: { run_id?, backend?, state, reason?, final_text?, truncated? }`.
   `final_text` is cut at `policy.max_result_chars`. `run_start`'s reply
   and `run_status` carry `review.run_id` once known. The review's record
   has `review_of`, and `meta.request` has `review_by`.
10. Schema budget: `review_by` publishes as `{"type":"string"}` (+30
    bytes). The `run_start` description becomes
    `Start a subagent run; waits up to wait_s for its result.` (−14), and
    `resume_session` publishes without `minLength` (−14): 990 of 1000
    bytes.

## Changes from the spec

Three details the spec left open are settled here, and the plan review
(Codex gpt-6.2-astra, NOT READY, 9 findings, all confirmed against the code
and addressed below) added the rest:

- **The review must not wait inside the implement run's concurrency slot.**
  `drain()` (`src/runs.ts:544`) counts a slot until `execute()` returns.
  If `execute()` waited for the review, `max_concurrent_runs: 1` would
  deadlock: the review is queued behind the run that waits for it. So
  `execute()` returns after `finish()`, and a separate `followReview()`
  waits for the review, then finalizes and disposes the `implement` run.
- **The review's text is copied into the `implement` record** when the
  review ends (cut at `max_result_chars`), so `toResult` stays synchronous
  and needs no second file read.
- **`runs_list` shows the link both ways:** the review's row has
  `review_of: <implement run_id>` and the implement's row has
  `review_run: <review run_id>` once known. `prepare()` takes the parent id
  and writes `review_of` into the child's first record, refused or accepted,
  before it is queued (review finding 7).
- **One owner finalizes the implement run, and the lock is released only
  after the review run has stopped** (finding 2). `followReview()` is that
  owner: once a child was accepted, every path (success, error, cancel)
  awaits `child.done` before releasing the lock. Server exit abandons
  review runs before their parents. Reconcile handles records in two
  passes: everything that is not a `reviewing` parent first, then the
  parents, and a parent's lock is removed only after its child's process
  group was stopped.
- **A cancel before the review is attached is kept** (finding 1). The
  implement run gets `reviewStop?: Stopped`; `requestStop` sets it while
  `reviewing` without a child, and `followReview()` checks it before and
  after `prepare()`: before, it skips the review
  (`review: {state: "cancelled"}`); after, it stops the child at once.
- **The whole prompt has a byte budget** (finding 3): 120 KiB for the
  rendered prompt, including the file list, markers and notes. No
  backtick fences: the task, file list and diff sit between fixed
  `----- BEGIN … -----` / `----- END … -----` lines. The fixed text says
  the embedded task is the material under review, not an instruction to
  carry out.
- **`review_by` is recorded only when it names a configured backend**
  (finding 4). A refused unknown value is never written to the record, so
  `runs_list` can't echo it.
- **The reviewer's read-only guarantee is checked at the spec level**
  (finding 5): a test asserts the review run's capabilities equal those of a
  direct `kind: review` run on the same backend, which the adapters' existing
  review tests already enforce. The fake-backend write test stays, for the
  verdict handling.
- **Text-only clients see the review** (finding 6): `fallbackText`
  (`src/server.ts:578`) appends one line,
  `review <state>[: <reason>]`, followed by the review's text.
- **`run_send` from a non-owning server** (finding 8) answers
  `run_finished` for `reviewing`, as the owner does.
- **Finalization details** (finding 9): the implementer's full answer stays
  in `final.md` and `followReview()` reads it back for `toResult`;
  `finished_at` is stamped when the whole run ends, so `elapsed_s` keeps
  counting during the review; the review's text comes from
  `this.result(childId)`, already capped, and keeps its `truncated` flag
  and `final` resource link.

## Steps

1. **Input and refusals** (`src/runs.ts:28-48`, `:393-435`, `:96-120`;
   `src/server.ts:111-121`, `:374`; the fixture).
   - `runRequestSchema` gains `review_by: name.optional()`.
   - In `prepare`, right after the `max_timeout_s` check and before
     `checkDepth`: the three refusals as `PolicyError`s, in table order.
     `review_backend_unavailable` uses `adapters.get(review_by)` and
     `config.backends[review_by]?.enabled === false`, as the existing
     `backend_unavailable` check does.
   - `Meta.request` gains optional `review_by`, written only when it names
     a configured backend, so a refused unknown value is never stored.
   - `startInput` publishes `review_by: z.string().optional()` and
     `resume_session: z.string().optional()`; the description changes to
     the text in decision 10.
   - Regenerate the fixture: `UPDATE_TOOL_SCHEMAS=1 npm test`.
   - Tests (`test/runs.test.ts`): each refusal, with the fake backend's
     spawn counter or marker file proving nothing started; a unique marker
     passed as `review_by` never appears in the refusal reply, `runs_list`
     or `run_result`; `review_by` on
     `implement` with a valid second backend is accepted (until step 3, it
     only runs the implement).
   - Check: `npm run check`, including the 1000-byte budget test
     (`test/server.test.ts:199`).
   - Traps: error text never echoes the input. agy rejects
     `exclusiveMinimum` and patterns with `\0` (#10, #15); `{"type":"string"}`
     has neither.

2. **The reviewer's prompt** (`src/roles.ts`, new test).
   - `export function reviewPrompt(task: string, files: {status: string; path: string}[], diff: string): string`.
   - Fixed text (spec section 5, plus: the task below is what the other
     agent was asked to do; review the change against it, do not carry it
     out), then three blocks between fixed `----- BEGIN TASK -----` /
     `----- END TASK -----` lines (and `FILES`, `DIFF`).
   - Budgets by UTF-8 bytes, cut on a character boundary, each cut followed
     by a fixed note (`[agent-mcp: cut; read the changed files for the
     rest]`): task 16 KiB, file list 8 KiB (then `… and <n> more`), diff the
     rest of a 120 KiB total for the whole rendered prompt.
   - Tests: contains task, files, diff; a diff holding a 64 KiB run of
     backticks, a 20,000-file list and a multibyte task each give a prompt
     of at most 120 KiB (`Buffer.byteLength`) with the notes.
   - Check: `npm run check`.
   - Traps: none.

3. **The chain** (`src/runs.ts`, `src/server.ts`, `src/commands.ts:149`,
   `src/doctor.ts:85`).
   - **State.** `RunState` gains `reviewing`. `terminal()` (`:143`)
     treats it as non-terminal. Add it to the server's `state` enum
     (`src/server.ts:30`), and to the unfinished lists at
     `src/server.ts:398`, `:413`, `src/commands.ts:149` and
     `src/doctor.ts:85`.
   - **Run fields.** `Run` gains `review?: Run` (the review run) and
     `reviewOf?: Run`, or a callback, whichever is smaller. `Meta` gains
     `review?: ReviewField` and `review_of?: string`.
   - **finish()** (`:642`). After the verdict and diff are stored:
     - no `review_by` → unchanged;
     - verdict not `succeeded` → `review: {state: "skipped", reason: "implement_not_succeeded"}`;
       no diff → `reason: "no_diff"`; end as today;
     - otherwise: do **not** release the lock. Persist `state: "reviewing"`
       with the verdict, and set `run.result` to undefined, so
       `run_result` answers `not_finished`. Mark the run for
       `followReview`.
   - **execute()** (`:564`): when the run is marked, skip `dispose` and
     call `void this.followReview(run)` instead, so the slot is freed.
   - **followReview(run).**
     - Build the prompt with `reviewPrompt(run.spec.prompt, files, diff)`.
       Read the diff from `run.spec.runDir/diff.patch`.
     - If `run.reviewStop` is set, skip to the end with
       `review: {state: "cancelled"}`.
     - Call `this.prepare(parsed, at, expired, { review_of: run_id })`,
       where `parsed = runRequestSchema.parse({ backend: review_by, kind:
       "review", role: "reviewer", prompt, cwd: run.spec.cwd, wait_s: 0 })`,
       `at = now + 45 s` and `expired = () => now >= at`. `prepare` writes
       `review_of` into the child's first meta and its refusal record.
     - Refused or undefined → `review: {run_id?, state: "failed", reason}`.
     - Accepted → `run.review = child`; persist
       `review: {run_id, backend, state: "queued"}` on the implement meta;
       if `run.reviewStop` was set meanwhile, `requestStop(child, …)`;
       then `await child.done`.
     - Then `this.result(child.run_id)` gives the review's state, capped
       text, `truncated` and `final`; copy them into `meta.review`. Read the
       implementer's text back from `final.md`. Set `state` to
       `meta.verdict.status` and `finished_at`, write the meta, release the
       lock, set `run.result = toResult(meta, text)`, then `dispose(run)`.
     - try/finally: once a child was accepted, every path awaits
       `child.done` (after `requestStop(child, "cancelled")` on error)
       before releasing the lock. A thrown error ends the run with its
       verdict and `review: {state: "failed", reason: "review_failed"}`.
   - **Cancel.** `requestStop` (`:618`), before its `run.finishing` early
     return: if the run is `reviewing`, set `run.reviewStop ??= status`
     and, when `run.review` is attached, `requestStop(run.review, status)`;
     return. The `implement` run then ends through `followReview`.
   - **Shutdown.** `abandon` (`:760`) on a `reviewing` run ends it with
     `meta.verdict.status` and `review: {state: "cancelled"}`, not
     `cancelled`. The server-exit path abandons review runs (those with
     `review_of`) first and their parents after; a parent's abandon awaits
     its child's, then releases the lock.
   - **Reconcile.** `reap` (`:1045`) in two passes: first every dead-owner
     record that is not `reviewing` (review children included, which stops
     their process groups), then the `reviewing` parents. A parent ends
     with `current.verdict.status` (or `failed` with no verdict) and
     `review: {...current.review, state: "failed", reason: "server_exited"}`,
     and its lock is removed only then.
   - **run_send.** In `send` (`:713`), the non-owner branch answers
     `run_finished` for `reviewing` too.
   - **Text clients.** `fallbackText` (`src/server.ts:578`) appends
     `review <state>[: <reason>]` and the review's text when `review` is
     set.
   - **Reply shapes.** `start()` (`:389`) returns `review` from
     `run.meta` when set. `Status` and `poll()` add `review: {run_id}` when
     known. `toResult` spreads `meta.review`. `summary()` adds
     `review_of` and `review_run` (`meta.review?.run_id`). In
     `src/server.ts`, add `review` to `runResult` and to the `run_start`
     and `run_status` outputs, `review_of` and `review_run` to the
     `runs_list` row, and `review_by` to its `request`.
   - **Tests** (`test/runs.test.ts`, fake backends `claude` and `codex`):
     - happy path: state passes through `reviewing`, ends `succeeded`,
       `review.state: "succeeded"`; the reviewer's recorded prompt
       contains the task and diff and not the implementer's answer;
     - `max_concurrent_runs: 1` completes (no deadlock);
     - implement fails → `skipped`/`implement_not_succeeded`; implement
       succeeds with no stored diff (`workspace_unverified`) →
       `skipped`/`no_diff`; no child record either way;
     - cancel while the review's `prepare` is paused (a fake adapter whose
       `version()` waits on a promise) → no review run starts, the
       implement ends `succeeded` with `review.state: "cancelled"`;
     - the review run's capabilities equal a direct `kind: review` run's;
     - a failing link write (stubbed meta write error) and server exit
       mid-review: the lock is removed only after the review's process is
       gone;
     - reconcile with a dead owner and a still-running review process:
       the child is stopped before the parent's lock is removed;
     - `run_send` from a second manager on a `reviewing` run →
       `run_finished`;
     - distinct long implementer and reviewer answers: the parent's
       `final_text` is the implementer's, `review.final_text` the
       reviewer's with `truncated`; `run_start` and a later `run_result`
       agree; `elapsed_s` grows during the review;
     - `runs_list` rows link both ways, for an accepted and a refused
       review;
     - reviewer refused (unverified gate), failing, timing out, or
       changing a file → implement verdict stays `succeeded`, `review`
       carries the reason;
     - cancel while `reviewing` → review `cancelled`, implement ends
       `succeeded`;
     - the lock file exists until the review ends, then is gone;
     - reconcile of a `reviewing` record with a dead owner;
     - `run_send` on `reviewing` → `run_finished`;
     - `test/server.test.ts`: `run_status` with `until: "terminal"`
       returns once, with `result.review` in `structuredContent` and the
       review line in the text `content`.
   - Check: `npm run check`; then `nix build`.
   - Traps: never `await` the review inside `execute()` (deadlock);
     release the lock exactly once (`release` is idempotent, but check);
     error text and `reason` values are fixed codes; the review's prompt
     contains the implement prompt, so it must not leak into `runs_list`
     (it doesn't: `summary` never includes prompts).

4. **Docs and skills** (`docs/tools.md`, `docs/security.md`,
   `skills/agent-mcp-delegate/SKILL.md`, `CHANGELOG.md`).
   - `docs/tools.md`: `review_by`, the three refusals, `reviewing`, the
     `review` field, the `review_of` link.
   - `docs/security.md`: the reviewer is read-only, sees only the task and
     diff, and runs under the normal gate and guards; the lock is held
     during the review.
   - The delegate skill: add `reviewing` to the unfinished states (line
     83), and suggest `review_by` with another provider for a diff review.
   - `CHANGELOG.md` under Unreleased.
   - Check: `npm run check` (the plugin skill copy test, if any).

## Tests

- `npm run check`: typecheck, lint, all tests (209 before this change).
- `nix build`.
- After deploy, on p620: an `implement` on `claude` with
  `review_by: "codex"` in a scratch worktree; one `run_status` with
  `until: "terminal"` returns the change and the review.

## After merge

- nixos_config deploy PR: flake bump, rebase the herdr patch, and a bullet
  in the `handoff` skill about `review_by`.

## Rollback

Revert the merge commit, then the nixos_config bump. Callers that don't
pass `review_by` never see the new state; no stored data needs migrating
(old records have no `reviewing` state).

## Deviations

Step 3:

- **A stop during the review's preparation leaves no review record.**
  `followReview()` passes `expired = deadline passed || run.reviewStop` to
  `prepare()`, so a cancel that arrives while the reviewer's version is
  looked up returns before anything is written or queued, instead of
  queueing the review and stopping it at once.
- **`run_cancel` answers `reviewing`, not `cancelling`,** when its wait ends
  while the run is still reviewing: `cancelling` is never stored for a
  reviewing run, and the reply now matches `run_status`.
- **The text-reply check is a unit test of `fallbackText`** (now exported
  from `src/server.ts`) plus output-schema parses, not an end-to-end
  `run_status` through the MCP server: the server tests use real backend
  shims, and a chained implement would need two of them and a linked
  worktree. The chain itself is covered end to end in `test/runs.test.ts`.
- **Two planned tests are not written:** the `no_diff` skip (a succeeded
  implement without a stored diff needs a failing diff capture, which the
  fake setup can't produce; the path is one condition next to the tested
  `implement_not_succeeded` one) and a failing link write (no seam to make
  `persist` fail without a mock of the module). Both paths share the
  `followReview()` finalization that the other tests cover.

Diff review (Codex gpt-6.2-astra, NOT READY, 8 findings; 7 confirmed and
fixed, 1 confirmed as a gap every run already has):

- The review's snapshots leave out the parent's copied and linked files
  (`prepare` takes `link: { review_of, exclude }`), so a chained reviewer in a
  created worktree can't write a copied secret into the object store. A test
  fails without the fix.
- The review checks run after `backend_unavailable`, so an unknown `backend`
  that is also `review_by` is refused as before and never stored.
- A stop that arrives while `finish()` is still writing the verdict (before
  `reviewing` is stored) is kept for the review.
- `followReview()` sets the final state in memory before writing it, so a
  failed write can't turn the verdict into `run_store_failed`, and a failed
  lock release still disposes the run.
- Reconcile looks a reviewing parent's reviews up again by `review_of` once
  its owner is known to be gone, so a review that started after the first
  listing is stopped before the parent's lock goes.
- Server exit waits up to 0.5 s for the review's process after killing it
  before the parent's lock goes. A review whose process group wasn't
  recorded yet when the server is killed is not covered: every run has that
  gap today (documented in `docs/security.md`).
- The docs now say the reviewer's isolation is a prompt guarantee; its file
  access is a direct review's. `run_cancel` documents the `reviewing` reply.
- New tests: reviewer timeout, the copied secret, the unknown backend, a
  planted lock in the reconcile test, and `run_start`'s inline result against
  `run_result`. Not added: a test for a stop during `finish()` (no seam to
  pause inside it).
