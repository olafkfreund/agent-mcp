---
status: approved
issue: 65
spec: spec/2026-12-08-65-dry-run-check.md
tiers:
  1: standard # new regression tests in existing files, using existing fixtures (setup, fakeAdapter, git worktrees)
  2: heavy    # the worktree lock read and the worktree-creation split guard the implement-run safety invariant (risk-first: concurrency)
  3: heavy    # changes the shared admission path for every run; a dry-run slip could start a run or leave state
  4: standard # the published run_start input and output schemas, isError and the text reply, with regression tests
  5: standard # CLI flag, exit codes and a store-free manager, with CLI tests
  6: light    # docs and changelog
  7: heavy    # deployment to three hosts and the live check (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-08-65-dry-run-check.md
  - src/policy.ts      # readLockOwner, lockHeld, checkWorkspace probe option
  - src/worktrees.ts   # checkWorktreeBase split out of createWorktree
  - src/runs.ts        # request schema, start, prepare/check, prepareRun dry branch, the shared cap predicate
  - src/server.ts      # run_start output schema, fallbackText
  - src/commands.ts    # run --dry-run
  - src/cli.ts         # usage text
  - test/runs.test.ts
  - test/policy.test.ts
  - test/worktrees.test.ts
  - test/server.test.ts
  - test/cli.test.ts
  - test/fixtures/tool-input-schemas.json  # the published run_start input changes (dry_run, prompt no longer required)
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Check whether a run would be admitted, without starting it

- **Where:** worktree `/mnt/code/Source-home/GitHub/agent-mcp-65`, branch
  `feat/65-dry-run-check`, base `origin/main` c74f20f.
- **Who:** the manager does every step in this session. The steps are
  sequential (each builds on the previous one's helpers), so there is no
  `coders:` handoff.
- **History:** the first draft (c8502b6) had a Codex plan review: NOT READY,
  10 findings, all confirmed. Two were spec gaps, so the spec was reopened
  and re-approved (a6054c7, 3c0a07a). Round 2 (343a1a8): NOT READY, 8
  findings, all confirmed. Three were spec gaps; the owner chose to narrow
  the promise, and the spec was reopened and re-approved (5969dd2,
  cd70777). Round 3 (4649594): NOT READY, 5 findings. One was a spec
  error (a missing copy entry is skipped, not refused), corrected and
  re-approved (61b1648, 3e06a59). This draft fixes the other four; the
  manager checked them against the code (round 4 only if the owner asks).

## Approved decisions (from the spec)

### Input
- `runRequestSchema` (`src/runs.ts:31`) gains `dry_run: z.boolean().optional()`.
- `prompt` becomes optional in that schema.
  - `RunManager.start` returns `{state: "failed", reason:
    "invalid_request"}` when the prompt is absent and `dry_run` isn't
    `true`. A blank prompt stays `invalid_request` through the existing
    refine.
  - A dry run that sends a prompt is accepted; the prompt isn't used.
- **`run_batch`** keeps a required prompt and gets no `dry_run`.
- **`wait_s`** is accepted and ignored by a dry run.

### Admission
One path, `prepareRun` (`src/runs.ts:643`). A dry run differs only here:
1. **`reconcile` before `implement`** (`src/runs.ts:703`): skipped.
2. **The version lookup:** unchanged.
3. **`worktree` set:** `createWorktree` is replaced by
   `checkWorktreeBase`, a new export in `src/worktrees.ts` that
   `createWorktree` calls first. It creates nothing and checks:
   - a valid base that resolves to a commit (`invalid_base`);
   - a source inside a git repository (`linked_worktree_required`);
   - the root placement passes `place()`'s protected-path check, with no
     directory created;
   - every **existing** component of `<root>/<repo>/agent` is a real
     directory, checked with `lstat` (`worktree_create_failed`);
   - the planned parent passes `checkProtected`.

   It does not predict a collision on the run's own target path or branch,
   a `git worktree add` failure, or a failure of a configured
   `worktrees.copy`/`worktrees.symlink` entry (checked only once the
   worktree exists). `checkWorkspace` is skipped.
4. **The `implement` workspace:** `checkWorkspace(..., { probe: true })`
   calls `lockHeld(gitDir)` in place of `acquireLock`, at the same point,
   before the branch checks. `lockHeld` is read-only:

   | At the lock path | Result |
   |---|---|
   | nothing (`lstat` gives `ENOENT`) | free |
   | an entry whose owner can't be read | held |
   | a live owner | held |
   | a gone owner, with any `<lock>.reap` entry other than an empty directory older than 60 s | held |
   | a gone owner, with no `.reap` entry or an old empty `.reap` directory | free |

   "Held" gives `worktree_locked`. Nothing is unlinked, created or reaped.
   The owner read moves into `readLockOwner(lock)`, shared with
   `removeStaleLock`.
5. **After the checks:** no snapshot, run directory, active marker or queue
   entry. A refusal is **not** written as a run record.

Every other check runs unchanged and in today's order, including
`resolveModel`, `capFor`, `childMcp` (`mcp_allowlist_unenforced`,
`delegation_unenforced`), `checkGuards` and `childEnv`.

### Reply (no `run_id`, no `state`)
- **Admitted:**
  - always: `{dry_run: true, admitted: true, backend, kind, role, model,
    timeout_s, caps, would_queue}`;
  - when they apply: `effort`, `project_policy`, `worktree: "new"` and
    `review_by`.
- **Refused:** `{dry_run: true, admitted: false, reason, gate?,
  project_policy?}`, with the same fixed reason a real refusal gives.
- **Ordinary failures:** `deadline_exceeded`, `server_exiting`,
  `invalid_request` and `preflight_failed` stay `{state: "failed", reason}`.
- **`would_queue`:** this server's queue is non-empty, `running >=
  max_concurrent_runs`, or the run's backend, role or project cap is
  reached. It uses `drain()`'s predicate, and counts this server's runs
  only.
- **MCP:** a completed dry run is not `isError`. `stale_server` is added as
  for any `run_start`.
- **No-turn scope:** the dry run never starts a run of its own. A
  `run_start` reloads a changed config first, like `agents_list`, and the
  reload can start already-queued runs; that is today's behaviour and is
  documented, not changed.

### CLI and docs
- **CLI:** `agent-mcp run --dry-run`. The prompt flags are optional with it.
  It prints the reply as JSON.

  | Result | Exit code |
  |---|---|
  | admitted | 0 |
  | refused | 1 |
  | usage error | 2 |
  | other failures | 1, as today |

- **Docs:** `docs/tools.md` covers the flag, the reply, that an "admitted"
  answer is a moment in time, what the worktree check can't predict, and
  the config-reload scope.
  `CHANGELOG.md` gets one entry.

## Steps

1. **The red tests.** Each red test must fail on c74f20f on an assertion,
   not on a load or type error. Name every test with "(#65)".
   - **How to write them:**
     - Compare whole replies with `assert.deepEqual`, or narrow with `"x" in
       reply` before reading a new field, so they type-check against
       today's return type.
     - On c74f20f, `manager.start` refuses the unknown `dry_run` key as
       `invalid_request` (strict schema), so every dry expectation fails on
       an assertion.
     - Compare a dry reply after `JSON.parse(JSON.stringify(reply))`, the
       wire form: `capFor` can return an own `sandbox: undefined`, which the
       wire and `meta.json` drop.
   - **`test/runs.test.ts`, the fixture first.** In `setup` (line 48),
     change `const request: RunRequest = {…}` to `const request = {…}
     satisfies RunRequest`. `request.prompt` then stays a `string` once
     `prompt` is optional, as the `includes` at line 282 needs. This passes
     on c74f20f too.
   - **`test/runs.test.ts`, "a dry run gives the same refusal as a real
     run".** For each case, run the dry run, then the real run with a
     prompt. Assert:
     - the dry reply, in wire form, deep-equals `{dry_run: true, admitted:
       false, reason}`, plus `gate: <the real reply's gate>` for
       `backend_unverified` (nested, as the real reply has it);
     - the real reply has the same `reason` and today's shape.

     The cases:
     - `backend_required`: no backend, no default;
     - `invalid_timeout`: over `max_timeout_s`;
     - `backend_unavailable`: an unknown backend;
     - `review_unsupported`: `review_by` with `ask`;
     - `binary_not_found`: as at line 243;
     - `backend_unverified`: as at 278, with `gate` equal on both;
     - `worktree_unsupported`: `worktree` with `ask`;
     - `linked_worktree_required`: `implement` in a main checkout;
     - `protected_branch`: a linked worktree on `main`;
     - `staged_changes`: a staged file in a linked worktree;
     - `model_not_allowed`: a role with `allowed_models`;
     - `invalid_base`: `worktree: "nope^^"`;
     - `mcp_allowlist_unenforced`: a fake adapter whose `capabilities()`
       returns `mcp_allowlist: "unenforced"`, with a role `child_mcp` list.
   - **`test/runs.test.ts`, "dry and real runs agree on the worktree
     lock"**, linux only, like test 693. A linked worktree. For each lock
     state, run the dry run, assert the lock entry and any `.reap`
     directory are unchanged (same `lstat` type and mtime, same bytes),
     then run the real run. Assert the same reason:
     - a live owner (`{pid: process.pid, start_time: <current>, run_id:
       "other"}`) → `worktree_locked`;
     - a dangling symlink at the lock path → `worktree_locked`;
     - a stale owner (`start_time: "0"`) plus a fresh `<lock>.reap`
       directory → `worktree_locked`;
     - a stale owner plus an old (`utimes` 120 s back) `.reap` directory
       holding a file → `worktree_locked`;
     - a stale owner plus a `.reap` regular file → `worktree_locked`;
     - a stale owner plus an old empty `.reap` directory → the dry run is
       admitted, and the real run is accepted;
     - a stale owner alone → the dry run is admitted, and the real run is
       accepted and reaps it, as today.

     Remove the leftover `.reap` entries in `t.after`.
   - **`test/runs.test.ts`, "dry and real runs agree on a symlink under
     the worktree root".** Set up as `test/worktrees.test.ts:364`, through
     the manager with `worktree: "HEAD"` and `config.worktrees.root`. Both
     give `worktree_create_failed`, and the symlink's target stays empty.
   - **`test/runs.test.ts`, "a dry run does not predict worktree copy
     failures".** Set up as `test/worktrees.test.ts:132` (an unignored
     `plain.txt` in `worktrees.copy`), through the manager with `worktree:
     "HEAD"`. The dry run is admitted; the real run is refused as
     `worktree_create_failed`. A comment names the documented gap. Red on
     c74f20f (the dry run is `invalid_request` there).
   - **`test/runs.test.ts`, "a dry run leaves nothing behind".** An
     admitted dry `implement` in a clean linked worktree, a refused one
     (`staged_changes`), and an admitted dry run with `worktree: "HEAD"`.
     Afterwards:
     - the state dir's `runs/` and active markers are unchanged, and
       `manager.list` is unchanged;
     - there is no lock entry in the worktree's git dir;
     - `git worktree list` and `git branch --list 'agent/*'` are unchanged;
     - the fake adapter's `start` was never called (a counter);
     - the admitted `implement` reply deep-equals `{dry_run: true,
       admitted: true, backend: "agy", kind: "implement", role: "worker",
       model, timeout_s, caps, would_queue: false}`, plus `effort` only if
       the fixture's role sets one, compared in wire form. Take `model` and
       `caps` from what the real run's `meta.json` records for the same
       request.
   - **`test/runs.test.ts`, "would_queue reflects this server's caps"**,
     with `max_concurrent_runs: 1`:
     - with no run, a dry `ask` gives `would_queue: false`;
     - with a slow fake run started (`--sleep`, as at 533), it gives
       `true`.
   - **`test/runs.test.ts`, "a dry run with a past deadline is not
     admitted"**, a **guard** (passes on c74f20f, where `start` checks the
     deadline before parsing): a `deadline()` already past → `{state:
     "failed", reason: "deadline_exceeded"}`.
   - **`test/runs.test.ts`, "a dry run during exit is not admitted"**,
     red: after `manager.shutdown`, a dry request (no prompt) gives
     `{state: "failed", reason: "server_exiting"}`. On c74f20f it is
     `invalid_request`.
   - **`test/runs.test.ts`, "the late rechecks stop a dry admission"**,
     red. A fake adapter whose `version()` waits on a promise the test
     holds. With kind `implement` (which always asks the binary) in a
     clean linked worktree:
     - **Exit, mid-admission:** start a dry run (no prompt) without
       awaiting it. `await Promise.race([versionCalled, started.then(() =>
       "returned")])` and assert the winner is the version call. On c74f20f
       `start` returns `invalid_request` first, so the test fails on that
       assertion, not on a hang. Then call `manager.shutdown(...)`
       **without awaiting it** (it may wait for preparation), release the
       held version, and await both. The reply is `{state: "failed",
       reason: "server_exiting"}`; the lock and `runs/` are unchanged.
     - **Deadline, after the last await:** the manager is built with an
       injected clock (`now`, `src/runs.ts:436`) that the test controls.
       The fake adapter's `capabilities()`, called after the version gate
       and before `checkGuards`, moves that clock past the request's
       deadline. The reply is `{state: "failed", reason:
       "deadline_exceeded"}`. This exercises the final `expired()` check:
       while implementing step 3, temporarily remove that check and
       confirm the test fails (admitted), then restore it. Record that
       under Deviations.
   - **`test/runs.test.ts`, "a prompt is required unless dry_run".** A
     **guard**, passing on c74f20f:
     - `start` without `prompt` → `invalid_request`;
     - `{dry_run: false}` without a prompt → `invalid_request`;
     - `startBatch` without a prompt → `batchFailure("invalid_request")`.
   - **`test/server.test.ts`, near the input tests (~line 105).** "a dry
     run_start is not an error and has no run_id (#65)":
     - `call("run_start", {backend: "claude", kind: "ask", cwd, dry_run:
       true, model: "SENTINEL-model"})`, **with no prompt**, expecting
       `isError` false. On c74f20f the old server refuses the missing prompt
       as an error, so the test fails at the `isError` assertion;
     - `SENTINEL` does not appear in `server.text()` (the model is caller
       text and is left out of the text reply), but
       `structuredContent.model` is `"SENTINEL-model"` when the role has no
       allowlist;
     - the reply has `dry_run: true` and `admitted: true`, and no
       `run_id`;
     - the same for a refused case (`backend: "nope"`), with `admitted:
       false` and a reason.
   - **`test/server.test.ts`, "the published run_start output schema
     rejects malformed dry replies (#65)".**
     - Compile the `outputSchema` that `tools/list` publishes for
       `run_start`, with `Ajv2020` from `ajv/dist/2020.js` (already a
       dependency) and `{strict: false}`.
     - Assert it accepts a real reply, an admitted reply and a refused
       reply taken from the test above.
     - Assert it rejects:
       - `{dry_run: true, admitted: true}` (no resolved fields);
       - `{dry_run: true, admitted: false}` (no reason);
       - an admitted reply with a `run_id` or a `state`;
       - `{reason: "x"}` (no `state`, not a dry run);
       - `{state: "failed", admitted: true}` (an ordinary reply with a dry
         field);
       - a refused dry reply with `refused: true`;
       - an admitted dry reply with `worktree: {path: "/x", branch: "b"}`;
       - `{dry_run: true, admitted: false, reason: "backend_unavailable",
         model: "x"}` (a refused reply with an admitted-only field);
       - an admitted reply with `review: {state: "running"}` (a real-run
         field).
     - On c74f20f, the admitted sample fails the strict schema, so this is
       red on an assertion.
   - **`test/cli.test.ts`**, near line 1016. "run --dry-run exits 0 when
     admitted, 1 when refused, 2 on a usage error (#65)". In the file's
     `home(t)` env:
     - `run --backend agy --kind ask --dry-run --cwd <root>`, no prompt,
       with a fake agy script reporting `agyTestedVersion` and the config of
       the Ctrl-C test (line 1004) → exit 0, and stdout parses with
       `admitted: true`;
     - `--backend nope` → exit 1, with `admitted: false`;
     - `run --dry-run` without `--kind` → exit 2;
     - `run` without `--kind`, no dry run → still exit 1 (today's
       contract, line 32).
   - **`test/cli.test.ts`**, "run --dry-run writes no state and reaps
     nothing (#65)":
     - set up as the admitted case above. With no state dir in the env's
       home, run the dry run, **first assert exit 0 and `admitted: true`**,
       then assert the state dir still doesn't exist;
     - with a state dir holding an active marker and run record for a run
       whose owner is gone, again assert an admitted reply first, then that
       the marker and the record are unchanged.

     Both are red on c74f20f because the admitted assertion fails there.

   → verify, red, on c74f20f before step 2:
   - `npx tsc --noEmit -p tsconfig.test.json` passes;
   - `node --test --test-name-pattern="#65" test/runs.test.ts
     test/server.test.ts test/cli.test.ts`: every new non-guard test fails
     on an assertion, and the guards pass.

   Record the result under Deviations.

   Traps:
   - `git stash` is denied, so run the red check before step 2.
   - `node --test` strips types; the type-check is separate.
   - The Bash hook blocks command lines containing the host-stop word.
   - Fixtures go in the test's temp root.

2. **The helpers.**
   - **`src/policy.ts:42-84`:**
     - Extract the owner read at lines 62-78 into `readLockOwner(lock):
       LockOwner | undefined`. It returns `undefined` exactly where
       `removeStaleLock` returns false today: a full buffer,
       `SyntaxError`, `ENOENT`, `ELOOP`, `EISDIR` and `EAGAIN`. It throws
       other errors. `removeStaleLock` uses it, unchanged in behaviour.
     - Add `lockHeld(gitDir): boolean`:
       - `lock = join(gitDir, "agent-mcp.lock")`;
       - `lstatSync(lock)`: `ENOENT` → false; other errors are thrown;
       - `readLockOwner(lock)` undefined → true;
       - `!ownerGone(owner)` → true;
       - `lstatSync(lock + ".reap")`: `ENOENT` → false (free);
       - an entry that is a directory, older than 60 s
         (`Date.now() - mtimeMs > 60_000`, the comparison at line 57) and
         empty (`readdirSync(reap).length === 0`) → false (free), because
         `removeStaleLock` can `rmdirSync` it and take recovery;
       - any other entry (fresh, non-empty, a file or a symlink) → true
         (held), because `rmdirSync` fails or is skipped, the retried
         `mkdirSync` gets `EEXIST`, and `acquireLock` refuses;
       - a `readdirSync` error on it → true (held).

       Name the 60 s once, as a constant shared with `removeStaleLock`'s
       line 57.
   - **`checkWorkspace` (`src/policy.ts:163`)** gains a last parameter
     `options?: { probe?: boolean }`. At line 181, with `probe`: `if
     (lockHeld(gitDir)) throw new PolicyError("worktree_locked", …)`, with
     the same message as `acquireLock`. Then run the same branch,
     protected-branch and index checks, and return `{ workspace_unverified:
     false }`, with no lock and no release.
   - **`src/worktrees.ts:144-173`:** export
     `checkWorktreeBase({ source, base, config })`.
     - It takes lines 148-154 as they are.
     - It derives `repo` as at lines 161-162.
     - `root = config.worktrees.root ?? worktreeRoot()`, then
       `{ base: at, missing } = await place(root, config)`.
     - Walk `[...missing, repo, "agent"]` from `at`, read-only:
       - each component is `lstat`ed;
       - `ENOENT` ends the walk, because the rest would be created;
       - an existing component that isn't a real directory → `throw
         failed()`, as `mkdirs` does;
       - any other error (such as `ENOTDIR`) is thrown as is, as `mkdir`
         throws it in the real run.

       Parity, not a new reason: when the configured root, or one of its
       parents, is a regular file, the real run fails outside a
       `PolicyError` (`place()`'s `exists` or `mkdirs`'s `mkdir` throws
       `ENOTDIR`), which admission reports as `preflight_failed`. The dry
       walk throws the same error and gives the same reason. Codex round 3
       expected `worktree_create_failed` here; that would make the dry run
       disagree with the real one, so the plan keeps parity, and the test
       below pins it.
     - `checkProtected` the walked full path `join(realpath(at), …all
       parts)`.
     - It returns `{ top, common, base_commit, repo }`.

     `createWorktree` calls it first and keeps the rest, from line 155,
     unchanged.
   - **Tests:**
     - `test/policy.test.ts`: `lockHeld` for each row of the table above,
       and the lock entry unchanged after each.
     - `test/worktrees.test.ts`: `checkWorktreeBase` refuses
       `invalid_base`, a protected root and a symlink at `<root>/myrepo`,
       with a regular file at the root and at a parent of the root giving
       the same outcome as `createWorktree` (compare the two, not a fixed
       reason),
       and creates no directory under a missing root.

   → verify: `node --test test/policy.test.ts test/worktrees.test.ts`
   passes, including the existing lock and worktree tests; `npx tsc
   --noEmit`.

   Traps:
   - `place()` checks the planned path before any directory exists; that
     check stays.
   - `lockHeld` must not take the `.reap` directory.
   - Reasons stay fixed codes; never put a path in an error message.

3. **The admission branch** (`src/runs.ts`).
   - **Schemas:**
     - `runRequestSchema`, line 35: `prompt: z.string().refine(…).optional()`,
       plus `dry_run: z.boolean().optional()`.
     - `batchRequestSchema`, line 69: in its `.extend`, `prompt:
       runRequestSchema.shape.prompt.unwrap()`, so a batch prompt stays
       required.
     - Lines 547 and 1058 build their requests with a prompt, so
       `runRequestSchema.parse` there is unaffected.
   - **Types.** Add a `DryReply` union:
     - admitted: `{ dry_run: true; admitted: true; state?: undefined;
       reason?: undefined; backend; kind; role; model; effort?; timeout_s;
       caps; would_queue; project_policy?; worktree?: "new"; review_by? }`;
     - refused: `{ dry_run: true; admitted: false; state?: undefined;
       reason: string; gate?; project_policy? }`.

     The `state?: undefined` and `reason?: undefined` members keep the
     existing reads of `started.state` and `started.reason` type-checking
     on `start`'s wider result: `test/runs.test.ts:260` and `:385`, and
     `src/commands.ts:142`. Run `npx tsc --noEmit -p tsconfig.test.json`
     to confirm, and narrow at any caller it still flags, with `"dry_run"
     in started`.
     - `prepareRun` returns `Run | refusal | DryReply | undefined`.
     - `prepare` (line 634), used by `startBatch` (549) and the chained
       review (1062), keeps returning only `Run | refusal | undefined`.
       After `prepareRun`, it throws `new Error("dry run outside start")`
       if the result has `dry_run`; this is unreachable, because neither
       caller sets it.
     - Add `private async check(...)`, with the same `preparing++/--`,
       returning the full union, for `start` only.
   - **`start` (line 491):**
     - after the parse, `if (!request.data.dry_run && request.data.prompt
       === undefined) return {state: "failed", reason:
       "invalid_request"}`;
     - for a dry request, call `check` and return its result as is when
       it has `dry_run`; the ordinary failures keep today's handling;
     - real requests call `prepare` as today.
   - **`prepareRun`:** read `const dry = request.dry_run === true`.
     - **Line 703:** `if (kind === "implement" && !dry) await
       this.reconcile(...)`.
     - **Lines 739-743, the worktree:** when `dry`, `await
       checkWorktreeBase({ source: cwd, base: request.worktree, config })`,
       and skip line 744's `checkWorkspace`.
     - **Otherwise:** `checkWorkspace(kind, cwd, config, owner, dry ? {
       probe: true } : undefined)`.
     - **Lines 750-758:** build the `RunSpec` in both modes with `prompt:
       prompt ?? ""`. A dry spec never reaches an adapter's `start`;
       comment it. `childMcp`, `checkGuards` and `childEnv` then run for
       both.
     - **After line 758:** when `dry`:
       - `if (expired()) return;`
       - `if (this.closed) return { reason: "server_exiting" };`
       - return the admitted `DryReply`, before the snapshot and `mkdir`.
     - **The catch and refusal path (catch at line 794, refusal at
       806-823):** keep the
       `expired`, `closed` and ordinary-failure returns. Then, when `dry`,
       return `{ dry_run: true, admitted: false, reason, ...(gate && {
       gate }), ...(project_policy && { project_policy }) }` before
       `this.refuse`. The `finally` is unchanged; in a dry run, `made`,
       `release`, `marked` and `created` are never set.
   - **`drain()`:** move the `free` closure into `private fits(backend:
     string, role: string, project?: Run["project"]): boolean`, which
     `drain` calls with `run.meta.request.backend`, `run.spec.role` and
     `run.project`. Add `private wouldQueue(…) = this.queue.length > 0 ||
     this.running >= policy.max_concurrent_runs || !this.fits(…)`.
   - **The admitted reply carries no `cwd` and no prompt.**

   → verify:
   - step 1's `runs.test` tests pass;
   - all of `test/runs.test.ts` and `test/worktrees.test.ts` pass;
   - `npx tsc --noEmit`, and `npx tsc --noEmit -p tsconfig.test.json`.

   Traps:
   - The check order must not change for real runs; the existing refusal
     tests guard it.
   - `expired()` is re-checked before the dry success, as the real path
     does after its awaits.

4. **The MCP reply** (`src/server.ts`).
   - **`outputSchemas.run_start` (line 113):**
     - `state` becomes optional;
     - add `dry_run: z.literal(true).optional()`, `admitted:
       z.boolean().optional()`, `backend`, `kind`, `role`, `model`,
       `effort` and `review_by` as `maybe`, `timeout_s: count`, `caps:
       z.record(z.string(), z.unknown()).optional()` and `would_queue:
       z.boolean().optional()`;
     - `worktree` becomes `z.union([runResult.worktree.unwrap(),
       z.literal("new")]).optional()`, or the equivalent for its current
       type. The `oneOf` below pins which form each shape may carry.
   - **`.meta({ oneOf: [...] })`**, following `batchOutput` (line 80):
     Each branch lists the keys it may carry with `propertyNames: { enum:
     [...] }`, so a field from another shape fails. `C` below is the keys
     every reply may carry: `stale_server`, `ignored_input` and `finished`
     (`ignoredInput`, line 74).
     - **ordinary:** `{ required: ["state"], properties: { worktree: {
       type: "object" } }, propertyNames: { enum: [...C, "run_id", "state",
       "reason", "result", "refused", "gate", "worktree", "review",
       "project_policy"] } }`;
     - **admitted:** `{ properties: { dry_run: { const: true }, admitted: {
       const: true }, worktree: { const: "new" } }, required: ["dry_run",
       "admitted", "backend", "kind", "role", "model", "timeout_s", "caps",
       "would_queue"], propertyNames: { enum: [...C, "dry_run", "admitted",
       "backend", "kind", "role", "model", "effort", "timeout_s", "caps",
       "would_queue", "project_policy", "worktree", "review_by"] } }`;
     - **refused:** `{ properties: { dry_run: { const: true }, admitted: {
       const: false } }, required: ["dry_run", "admitted", "reason"],
       propertyNames: { enum: [...C, "dry_run", "admitted", "reason", "gate",
       "project_policy"] } }`.

     Write the three lists once as constants next to the schema, so a
     field added later to the strict object has to be placed in a branch:
     the ajv test's accepted samples catch a missing one.

     The zod side keeps the
     fields optional; only the published JSON Schema enforces the shapes,
     which is why step 1 tests it with ajv.
   - **`isError` (line 386):** unchanged. A dry reply has neither `refused`
     nor `state`. Add a one-line comment.
   - **`fallbackText` (line 680):** before the generic head, when
     `output.dry_run`:
     - admitted: `admitted: <kind> as <role> on <backend>, timeout
       <timeout_s>s`, plus `, would queue` when it applies. The model is
       left out: it can be caller text (`resolveModel` accepts any model
       when the role has no allowlist), and `safeName` allows paths. It
       stays in the structured reply;
     - refused: `refused: <reason>`, plus the existing
       `backend_unverified` and project hints;
     - then `reconnect`.

     `backend` is a configured adapter id (a real run refuses any other),
     and `kind` and `role` are enums.
   - **`test/fixtures/tool-input-schemas.json`:** regenerate with
     `UPDATE_TOOL_SCHEMAS=1 node --test test/server.test.ts`, then check
     with `git diff` that only `run_start` changed: `dry_run` added and
     `prompt` dropped from `required`.

   → verify: `node --test test/server.test.ts` passes, including step 1's
   two tests and the size checks: < 3000 bytes per input schema, and the
   1,000-byte budget at `test/server.test.ts:211` (about 978 bytes for
   `run_start` after the change, from 958). If it doesn't fit, stop and
   ask; don't drop the field.

5. **The CLI** (`src/commands.ts`, `src/cli.ts:20`).
   - **`runOnce` (line 107):**
     - `parse` gains `"dry-run": { type: "boolean" }`;
     - it refuses both `--prompt` and `--prompt-file` in any mode, and
       requires exactly one without `--dry-run`;
     - it reads `--prompt-file` only when it is given;
     - the request gets `dry_run: values["dry-run"] || undefined` and the
       optional prompt.
   - **With `--dry-run`:**
     - `manage({ reconcileOnStart: false, createStore: false })`, as `runs
       news` does (line 227), so nothing reconciles or creates the store;
     - after `manager.start`, `print(started)`;
     - return 0 when `"admitted" in started && started.admitted`, else 1;
     - keep the `backend_unverified` stderr hint;
     - return before the signal handlers and the status loop.
   - **`runCommand` (line 84):** keep the single JSON line. Return 2
     instead of 1 for a `UsageError` when `args.includes("--dry-run")`.
     Ordinary `run` keeps exit 1 (test line 32).
   - **Usage (`src/cli.ts:20`):** add a line,
     `run --dry-run [--backend X] --kind K [--cwd D] [--role R] […]`, with
     the prompt flags optional, and keep the existing `run` line.

   → verify: `node --test test/cli.test.ts`.

6. **Docs.**
   - **`docs/tools.md`, under `run_start`:**
     - the `dry_run` input, and that the prompt is optional with it;
     - the two reply shapes, and that a dry run isn't `isError`;
     - `would_queue` counts this server only;
     - an "admitted" answer is a moment in time;
     - what the worktree check can't predict;
     - `run --dry-run` and its exit codes in the CLI section.
   - **`CHANGELOG.md`:** one entry under Unreleased.
   - No host names, user names or paths.

   → verify: `npm run check`.

7. **Ship and deploy.**
   1. `npm run check` (all), `nix build`. Then commit, push, open the PR
      linking the three artifacts, and get the Codex diff review. Wait for
      CI with polls of 60 s or more, then merge.
   2. nixos worktree off `origin/main`, `nix flake update agent-mcp`. Build
      the p620, razer and p510 toplevels, PR, CI, merge.
   3. **#80's live check, in the same deploy.** Before the switch, record
      this session's agent-mcp server pid. Don't reconnect afterwards.
   4. Bus `read_new`, then the heads-up. p620: `nix-env --set` plus
      `AGENT_BUS_ANNOUNCED=1 switch-to-configuration switch`. razer and
      p510: `nix copy` plus ssh. Then `systemctl --failed` and the bus
      "Done".
   5. **#80, continued:** at least 2 minutes after the switch, with no
      reconnect, `agents_list` shows `stale: true` with the hint, and a
      `runs_list` call still works. Then reconnect with `/mcp`.
   6. **Live check for #65:**
      - `agent-mcp run --dry-run --kind ask --backend <each of codex, agy,
        claude>` gives an admitted or refused answer, and `agent-mcp runs
        list` gains no run;
      - one `implement` dry run in a linked worktree while a real
        `implement` holds its lock gives `worktree_locked`.

      Comment the results on #65 and #80.
   → verify: as listed. 0 failed units on each host.
   Traps:
   - Before the live checks, confirm `docs/tools.md` states the config
     reload scope.
   - The claude backend shows `doctor: unverified` after 2.1.339. Its dry
     run should say `backend_unverified`, which is itself a live check.
     Don't run the probe without the owner.

## Tests

- `npm run check`: all tests pass, plus the type-check and lint.
- `nix build`: succeeds. There are no dependency changes, so `npmDepsHash`
  is unchanged.

## Rollback

- **The code:** revert the merge commit in agent-mcp. The change adds an
  optional input field and optional output fields, and existing callers
  don't send `dry_run`.
- **Per host:**
  - p620: `nix-env -p /nix/var/nix/profiles/system --rollback` plus
    `switch-to-configuration switch`, announced on the bus;
  - razer and p510: the same over ssh;
  - then `/mcp` reconnect.
- **The pin:** revert the nixos flake-lock bump PR.

## Deviations

- **Step 1 red, on c74f20f** (the source unchanged, tests added):
  `npx tsc --noEmit -p tsconfig.test.json` passed.
  - `node --test --test-name-pattern="#65" test/runs.test.ts`: 11 tests;
    9 failed on `AssertionError` (each reply was `invalid_request`), and
    the two guards passed (past deadline, prompt required).
  - `test/server.test.ts`: both failed on assertions (the prompt was
    required; the published schema required `state`).
  - `test/cli.test.ts`: both failed on assertions (`invalid_input`).
- **Mutation check (step 1's late-recheck test):** with the dry path's
  final `if (expired()) return;` removed, "the late rechecks stop a dry
  admission" failed; restored, it passes.
- **`start` calls `check` for every request**, not `prepare` for real
  ones. Both run `prepareRun` with the same counter; `prepare` only adds
  the dry-run guard that the batch and chained-review callers need.
- **Four existing test assertions narrow with `!("dry_run" in started)`**
  (`test/runs.test.ts` worktree and default-wait tests), as step 3 allows
  for callers the type-check flags.
- **Shared helpers not named in the plan:** `checkBranchAndIndex` in
  `src/policy.ts` (the branch, protected-branch and index checks, shared by
  the probe and the real path, unchanged), and `fits` / `wouldQueue` as
  planned.
- **`createWorktree` runs `checkWorktreeBase` whole**, including its
  read-only placement walk, before its own `place` and `mkdirs`. The same
  checks run twice; behaviour is unchanged, and the existing worktree tests
  pass.
- **CLI usage:** a separate `run --dry-run` line rather than a flag on the
  existing `run` line.
- **One timing flake** while running four suites together: "cancel lets the
  graceful cancel run before signalling the group" failed once at
  `test/runs.test.ts:143`. It passed 3/3 alone and in the full `npm run
  check` (381/381). The test doesn't involve this change.
- **Codex diff review (gpt-6.2-astra): NOT READY, 5 findings.** All
  confirmed; the fixes:
  1. **A partial clone could fetch during a dry run** (a missing base
     object was lazily fetched, writing a pack). The dry path's git calls
     (`checkWorktreeBase` with `offline: true`, and the probe's branch and
     index checks) set `GIT_NO_LAZY_FETCH=1` (`OFFLINE` in `src/policy.ts`).
     A real run is unchanged. A dry run therefore refuses a base that isn't
     local yet (`invalid_base`) where a real run would fetch it; documented.
     Test: "checkWorktreeBase offline never fetches into a partial clone",
     which fails with `offline: false`.
  2. **A server older than #65 drops `dry_run`**, so a dry request with a
     prompt would start a real run there. `docs/tools.md` says to send a dry
     run without a prompt (an old server then refuses it as
     `invalid_request`), and how to tell that a server supports it.
  3. **Lock permissions:**
     - `lockHeld` now checks that the git dir is writable (`accessSync
       W_OK|X_OK`), so an unwritable dir fails both paths as
       `preflight_failed`, tested;
     - a `.reap` directory whose contents can't be read stays "held"
       (recovery could still remove it if empty), as a `shortcut:` comment
       and in the docs.
  4. **`would_queue` with a non-empty queue:** it follows the approved
     formula (true whenever this server's queue is non-empty), which can
     report true for a run that the scheduler would start ahead of a
     capped waiting run. Documented as such; no spec change.
  5. **Tests tightened:**
     - `sameRefusal` asserts that the real run is a recorded refusal
       (`state`, `reason`, `refused`, `run_id`);
     - the stale-lock cases assert that the real run was accepted and not
       refused;
     - "a dry run leaves nothing behind" now compares the admitted settings
       with the real run's `meta.json`, as step 1 says.
  - After the fixes: `npm run check` 382/382, `nix build` OK.
