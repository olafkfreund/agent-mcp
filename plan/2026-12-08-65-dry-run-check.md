---
status: draft
issue: 65
spec: spec/2026-12-08-65-dry-run-check.md
tiers:
  1: standard # new regression tests in existing files, using existing fixtures (setup, fakeAdapter, git worktrees)
  2: heavy    # the worktree lock read and the worktree-creation split guard the implement-run safety invariant (risk-first: concurrency)
  3: heavy    # changes the shared admission path for every run; a dry-run slip could start a run or leave state
  4: standard # the published run_start output schema, isError and the text reply, with regression tests
  5: light    # one CLI flag, the usage line, with the cli test
  6: light    # docs and changelog
  7: heavy    # deployment to three hosts and the live check (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-08-65-dry-run-check.md
  - src/policy.ts      # readLockOwner, lockHeld, checkWorkspace probe option
  - src/worktrees.ts   # checkWorktreeBase split out of createWorktree
  - src/runs.ts        # request schema, start, prepareRun dry branch, the shared cap predicate
  - src/server.ts      # run_start output schema, isError, fallbackText
  - src/commands.ts    # run --dry-run
  - src/cli.ts         # usage text
  - test/runs.test.ts
  - test/policy.test.ts
  - test/worktrees.test.ts
  - test/server.test.ts
  - test/cli.test.ts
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

## Approved decisions (from the spec)

### Input
- `runRequestSchema` (`src/runs.ts:31`) gains `dry_run: z.boolean().optional()`.
- `prompt` becomes optional in that schema.
  - `RunManager.start` (`src/runs.ts:491`) returns `{state: "failed",
    reason: "invalid_request"}` when the prompt is absent and `dry_run` isn't
    `true`. An empty or blank prompt stays `invalid_request` through the
    existing refine.
  - A dry run that sends a prompt is accepted; the prompt isn't used.
- **`run_batch`** keeps a required prompt and gets no `dry_run`.
- **`wait_s`** is accepted and ignored by a dry run.

### Admission
One path, `prepareRun` (`src/runs.ts:643`). A dry run differs at five
points only:
1. **`reconcile` before `implement`** (`src/runs.ts:703`): skipped.
2. **The version lookup:** unchanged. `implement` asks the binary; the other
   kinds use the cache.
3. **`worktree` set:** only `checkWorktreeBase(source, base, config)` runs,
   a new export in `src/worktrees.ts` that `createWorktree` calls first. It
   checks that:
   - the base is valid and resolves to a commit (`invalid_base`);
   - the source is inside a git repository (`linked_worktree_required`);
   - the root placement passes `place()`'s protected-path check, with no
     directory created.

   `checkWorkspace` is then skipped.
4. **`implement` workspace:** `checkWorkspace(kind, cwd, config, owner,
   { probe: true })` runs the branch, protected-branch and index checks. In
   place of `acquireLock` it calls a new `lockHeld(gitDir)`:
   - it reads the lock through a new `readLockOwner(lock)`, shared with
     `removeStaleLock`;
   - the lock is held when it exists and `!ownerGone(owner)`, which gives
     `worktree_locked`;
   - nothing is unlinked, created or reaped.
5. **After the checks:** no snapshot, run directory, active marker or queue
   entry. A refusal is **not** written as a run record.

Every other check runs unchanged, in today's order. An invalid
`output_schema` stays `invalid_request` from the schema.

### Reply (no `run_id`, no `state`)
- **Admitted:**
  - always: `{dry_run: true, admitted: true, backend, kind, role, model,
    effort?, timeout_s, caps, would_queue}`;
  - when they apply: `project_policy`, `worktree: "new"`, `review_by`.
- **Refused:** `{dry_run: true, admitted: false, reason, gate?,
  project_policy?}`, with the same fixed reason a real refusal gives.
- **Ordinary failures:** `deadline_exceeded`, `server_exiting`,
  `invalid_request` and `preflight_failed` stay `{state: "failed", reason}`.
- **`would_queue`:** this server's queue is non-empty, `running >=
  max_concurrent_runs`, or the run's backend, role or project cap is
  reached. It uses the same predicate as `drain()`, moved into a method that
  both call. It counts this server's runs only.
- **MCP:** a completed dry run is not `isError`. `stale_server` is added as
  for any `run_start`. The `run_start` output schema and `fallbackText` gain
  the shape.

### CLI and docs
- **CLI:** `agent-mcp run --dry-run`, with `--prompt`/`--prompt-file`
  optional when it is set. It prints the reply as JSON. Exit 0 when
  admitted, 1 when refused, 2 on a usage error.
- **Docs:** `docs/tools.md` documents the flag, the reply and that an
  "admitted" answer is a moment in time. `CHANGELOG.md` gets one entry.

## Steps

1. **The red tests** (`test/runs.test.ts` unless named). Each must fail on
   c74f20f on an assertion, not on a load or type error.
   - **The call.** The tests call `manager.start({...request, dry_run:
     true})`. On c74f20f the strict schema refuses the unknown key as
     `invalid_request`, so every expectation of `dry_run: true` fails on
     `assert`. Name each test with "(#65)".
   - **Parity table** ("dry run gives the same refusal as a real run").
     For each case, run the dry run first and then the real run, and assert
     the same `reason`. Build each case from the file's existing fixtures:
     - `backend_required`: no backend, no default;
     - `invalid_timeout`: over `max_timeout_s`;
     - `backend_unavailable`: an unknown backend;
     - `review_unsupported`: `review_by` with `ask`;
     - `binary_not_found`: as at test 243;
     - `backend_unverified`: as at 278, with `gate` equal on both;
     - `worktree_unsupported`: `worktree` with `ask`;
     - `linked_worktree_required`: `implement` in a main checkout;
     - `protected_branch`: a linked worktree on `main`;
     - `staged_changes`: a staged file in a linked worktree;
     - `model_not_allowed`: a role with `allowed_models`;
     - `invalid_base`: `worktree: "nope^^"`.

     The dry-run reply has no `run_id`, `state` or `refused`. The real one
     keeps today's shape.
   - **"a dry run leaves nothing behind".** An admitted dry `implement` in a
     clean linked worktree, and a refused one (`staged_changes`), plus an
     admitted dry run with `worktree: "HEAD"`. After them:
     - the state dir's `runs/` and active markers are unchanged, and
       `manager.list` is unchanged;
     - there is no `agent-mcp.lock` in the worktree's git dir;
     - `git worktree list` and `git branch --list 'agent/*'` are unchanged;
     - the fake adapter's `start` was never called (wrap it with a
       counter);
     - the admitted reply equals `{dry_run: true, admitted: true, backend,
       kind: "implement", role: "worker", model, timeout_s, caps,
       would_queue: false}`, compared field by field, with `effort` only
       if the fixture's role sets it.
   - **"a dry run reads the lock without taking or reaping it"**, linux
     only, like test 693:
     - a lock owned by this live process (`run_id: "other"`, a current
       `start_time`) → `worktree_locked`, and the file is unchanged;
     - a stale lock (`start_time: "0"`) → admitted, and the lock file is
       still there, byte for byte.
   - **"would_queue reflects this server's caps"**, with
     `max_concurrent_runs: 1`:
     - with no run active, a dry `ask` gives `would_queue: false`;
     - with a slow fake run started (`--sleep`, as at 533), it gives
       `true`.
   - **"a prompt is required unless dry_run"**:
     - `start` without `prompt` → `invalid_request`;
     - `{dry_run: false}` without a prompt → `invalid_request`;
     - `startBatch` without a prompt → `batchFailure("invalid_request")`.

     The first passes on c74f20f too: it is a guard.
   - **`test/server.test.ts`, near the run_start input tests.** "a dry
     run_start is not an error and has no run_id (#65)":
     - for an admitted case and a refused case (`backend_unavailable`),
       `isError` is absent and `structuredContent.dry_run === true`;
     - there is no `run_id`, and the text contains `admitted` or the
       reason;
     - the reply validates against `outputSchemas.run_start`, which
       `server.test` already checks for every reply.
   - **`test/cli.test.ts`.** "run --dry-run exits 0 when admitted and 1
     when refused (#65)": in the file's `home(t)` env, with `--kind ask
     --dry-run` and no prompt.
     - With the fake agy backend that the existing run tests use (line 1016)
       and a verified probe → exit 0, and stdout parses with `admitted:
       true`.
     - With `--backend nope` → exit 1 and `admitted: false`.
     - `run --dry-run` without `--kind` → exit 2.

   → verify, red, on c74f20f before step 2:
   - `npx tsc --noEmit -p tsconfig.test.json` passes, so the tests
     type-check;
   - `node --test --test-name-pattern="#65" test/runs.test.ts
     test/server.test.ts test/cli.test.ts`: every new test fails on an
     assertion, except the prompt guard.

   Record the result under Deviations.

   Traps:
   - `git stash` is denied, so run the red check before step 2.
   - `node --test` strips types; the type-check is separate.
   - Untyped extra keys in the `start` input are fine, because it takes
     `unknown`.
   - The Bash hook blocks command lines containing the host-stop word.
   - Fixtures go in the test's temp root.

2. **The helpers**, in `src/policy.ts` and `src/worktrees.ts`.
   - **`src/policy.ts:42-84`:**
     - extract lines 62-78 into `readLockOwner(lock): LockOwner |
       undefined`. It returns `undefined` for what `removeStaleLock` treats
       as "not stale" today: a full buffer, `SyntaxError`, `ENOENT`,
       `ELOOP`, `EISDIR` and `EAGAIN`. Other errors are thrown.
     - `removeStaleLock` uses it, with no change in behaviour.
     - add `lockHeld(gitDir): boolean`: the lock path is
       `join(gitDir, "agent-mcp.lock")`. Return false when
       `!existsSync(lock)`. Otherwise read the owner, and return `!owner ||
       !ownerGone(owner)`, so an unreadable lock counts as held, as
       `acquireLock` would refuse it.
   - **`checkWorkspace` (`src/policy.ts:163`)** gains a last parameter
     `options?: { probe?: boolean }`. With `probe`:
     - when `lockHeld(gitDir)`, throw `worktree_locked`;
     - otherwise run the same branch, protected-branch and index checks;
     - return `{ workspace_unverified: false }`, with no lock and no
       release.

     The type `Workspace` already allows that shape for the read-only
     kinds.
   - **`src/worktrees.ts:144-170`:**
     - export `checkWorktreeBase({ source, base, config })`. It holds the
       checks at lines 148-154, and computes the root as
       `config.worktrees.root ?? worktreeRoot()`. It runs `place(root,
       config)`, which checks the planned path and creates nothing.
       - When the root exists, it also runs `checkProtected(await
         realpath(root), config)`.
       - It returns `{ top, common, base_commit, root }`.
     - `createWorktree` calls it first and keeps the rest from line 155.
       The behaviour is unchanged: `place` and `checkProtected(rootReal)`
       run again after `mkdirs`, as today.
   - **Tests:**
     - `test/policy.test.ts`: `lockHeld` is false for no lock, true for a
       live owner and false for a stale owner, and the lock file stays.
     - `test/worktrees.test.ts`: `checkWorktreeBase` refuses `invalid_base`
       and a protected root, and creates no directory under a missing
       root.

   → verify: `node --test test/policy.test.ts test/worktrees.test.ts`
   passes, including the existing lock and worktree tests; `npx tsc
   --noEmit`.

   Traps:
   - `place()` checks the planned path before any directory exists. That is
     the protection; don't move `mkdirs` ahead of it.
   - `removeStaleLock`'s `.reap` serialisation stays in `removeStaleLock`.
     `lockHeld` takes no `.reap` dir, because it changes nothing.
   - Reasons stay fixed codes; never put a path in an error message.

3. **The admission branch** (`src/runs.ts`).
   - **`runRequestSchema`, line 35:** `prompt: z.string().refine(...).optional()`.
     Add `dry_run: z.boolean().optional()`.
   - **`batchRequestSchema`, line 69:** after `.pick`, `.extend` with `prompt:
     runRequestSchema.shape.prompt.unwrap()`, so a batch prompt stays
     required. Its `run_start` input, `startInput` in `src/server.ts`,
     spreads `runRequestSchema.shape` and gets both changes automatically.
   - **`start` (line 491):** after the parse,
     `if (!request.data.dry_run && request.data.prompt === undefined)
     return {state: "failed", reason: "invalid_request"}`.
   - **`RunSpec.prompt`** stays a `string`. Build the spec only for a real
     run, which has a prompt by then. Use `prompt!` with a one-line comment
     naming the check in `start`.
   - **`prepareRun`:** read `const dry = request.dry_run === true`.
     - **Line 703:** `if (kind === "implement" && !dry) await
       this.reconcile(...)`.
     - **Lines 734-738, the worktree:** when `dry`, `await
       checkWorktreeBase({ source: cwd, base: request.worktree, config })`,
       with no `createWorktree`, and skip `checkWorkspace`.
     - **Otherwise:** `checkWorkspace(kind, cwd, config, owner, dry ? {
       probe: true } : undefined)`.
     - **After `checkGuards` (line 754):** when `dry`, return `{ dry_run:
       true, admitted: true, backend, kind, role, ...model, timeout_s,
       caps, would_queue: this.wouldQueue(backend, role, project), plus
       project_policy, worktree: "new" and review_by when they apply }`.
       This comes before `childEnv`, the snapshot and `mkdir`.
     - **The catch and refusal path:** when `dry` and the reason is a
       `PolicyError` reason that isn't one of the four ordinary failures,
       return `{ dry_run: true, admitted: false, reason, gate?,
       project_policy? }` before `this.refuse`. The `finally` block is
       unchanged. In a dry run, `made`, `release`, `marked` and `created`
       are never set, so it does nothing.
   - **`drain()`:** move the `free` closure into `private fits(backend,
     role, project): boolean`, used by `drain` through `run.meta.request.backend`,
     `run.spec.role` and `run.project`. Add `wouldQueue(backend, role,
     project) = this.queue.length > 0 || this.running >=
     policy.max_concurrent_runs || !this.fits(...)`.
   - **`start`'s reply:** when `prepared` has `dry_run`, return it as is,
     without `wait_s` or a `run_id`. Adjust the `"reason" in prepared`
     branch so a refused dry reply, which has `reason`, isn't turned into
     `{state: "failed"}`. Check `dry_run` first.

   → verify:
   - step 1's `runs.test` tests pass;
   - all of `test/runs.test.ts` and `test/worktrees.test.ts` pass;
   - `npx tsc --noEmit`.

   Traps:
   - The order of checks must not change for real runs; the existing
     refusal tests guard it.
   - `startBatch` calls `prepare`, never with `dry_run`.
   - `expired()` and `this.closed` handling stay, so a dry run past its
     deadline gives `deadline_exceeded`.
   - The admitted reply must not include `cwd` (resolved paths are
     recorded, but `runs_list` is the only place that shows them; keep the
     reply minimal) or the prompt.

4. **The MCP reply** (`src/server.ts`).
   - **`outputSchemas.run_start` (line 113):**
     - make `state` optional;
     - add `dry_run: z.literal(true).optional()`, `admitted:
       z.boolean().optional()`, `backend`, `kind`, `role`, `model` and
       `effort` as `maybe`, `timeout_s: count`, `caps: z.record(z.string(),
       z.unknown()).optional()` and `would_queue: z.boolean().optional()`.
       Reuse `review_by: maybe` and the existing `worktree` and `gate`
       fields if their types fit. Otherwise add `worktree` as
       `z.union([runResult.worktree, z.literal("new")])`.
     - add `.meta({ oneOf: [{ required: ["state"] }, { required:
       ["dry_run", "admitted"] }] })`, following `batchOutput` (line 80),
       so a real reply still must carry `state`.
   - **`isError` (line 386):** unchanged. A dry reply has no `refused` and
     no `state`, so it is never an error. Add a test-backed comment.
   - **`fallbackText` (line 680):** when `output.dry_run`, return
     `admitted: <backend> <kind> as <role>, model <model>, timeout
     <timeout_s>s${would_queue ? ", would queue" : ""}`, or `refused:
     <reason>` plus the existing `backend_unverified` and project hints.
     Then append `reconnect`.

   → verify: `node --test test/server.test.ts` passes, including step 1's
   test and the existing schema-conformance checks.

   Traps:
   - agy drops a tool whose published schema passes its size budget (#17).
     These are output schemas, which agy doesn't size, but keep the
     additions minimal.
   - The text never echoes caller input. `backend` is printed only when it
     matches `safeName`, as the hint does.

5. **The CLI** (`src/commands.ts:107-160`, `src/cli.ts:20`).
   - `parse` gains `"dry-run": { type: "boolean" }`.
   - When it is set:
     - skip the "exactly one of `--prompt` and `--prompt-file`" check, but
       still refuse both;
     - pass `dry_run: true` and the optional prompt;
     - print `started`, and return 0 when `started.admitted === true`,
       else 1. A refused `backend_unverified` keeps the stderr hint.
   - Usage line 20: `run [--backend X] --kind … [--dry-run] (--prompt P |
     --prompt-file F)`.
   → verify: `node --test test/cli.test.ts`.
   Traps:
   - Don't wait or poll for a dry run.
   - The signal handlers and keep-alive are harmless, but return before
     the status loop.

6. **Docs.**
   - `docs/tools.md`, under `run_start`:
     - the `dry_run` input;
     - the two reply shapes, and that a dry run isn't `isError`;
     - `would_queue` counts this server only;
     - an "admitted" answer is a moment in time;
     - `run --dry-run` in the CLI section.
   - `CHANGELOG.md`: one entry under Unreleased.
   - No host names, user names or paths.
   → verify: `npm run check`, which runs the doc checks.

7. **Ship and deploy.**
   1. `npm run check` (all), `nix build`. Then commit, push, open the PR
      linking the three artifacts, and get the Codex diff review. Wait for
      CI with polls of 60 s or more, then merge.
   2. nixos worktree off `origin/main`, `nix flake update agent-mcp`. Build
      the p620, razer and p510 toplevels, PR, CI, merge.
   3. Bus `read_new`, then the heads-up. p620: `nix-env --set` plus
      `AGENT_BUS_ANNOUNCED=1 switch-to-configuration switch`. razer and
      p510: `nix copy` plus ssh. Then `systemctl --failed` and the bus
      "Done".
   4. **#80's live check, in the same deploy:**
      - record this session's server pid before the switch;
      - don't reconnect, and wait at least 2 minutes;
      - `agents_list` shows `stale: true` with the hint, and the tools
        still work.
   5. **Live check for #65:** after a `/mcp` reconnect:
      - `agent-mcp run --dry-run --kind ask --backend <each of codex, agy,
        claude>` gives the admitted or refused answer with no new run in
        `agent-mcp runs list`;
      - one `implement` dry run in a linked worktree while a real
        `implement` holds its lock gives `worktree_locked`.
      Comment the results on #65.
   → verify: as listed. 0 failed units on each host.
   Traps:
   - The claude backend shows `doctor: unverified` after 2.1.339. Its dry
     run should say `backend_unverified`, which is itself a useful live
     check. Don't run the probe without the owner.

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

None yet.
