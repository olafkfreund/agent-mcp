---
status: approved
issue: 65
intent: intent/2026-12-08-65-dry-run-check.md
---

# Spec: Check whether a run would be admitted, without starting it

## Design

A `dry_run` flag on the existing `run_start` request, handled inside the
existing admission function `prepareRun` (`src/runs.ts:643`). Admission
keeps one code path. A dry run differs from a real run at five points only,
and returns just before the run directory would be made
(`src/runs.ts:772`).

### Input

- `runRequestSchema` (`src/runs.ts:31`) gains `dry_run: z.boolean().optional()`.
- `prompt` becomes optional in the schema. `RunManager.start`
  (`src/runs.ts:491`) refuses a request with no prompt and no `dry_run: true`
  as `invalid_request`, the same as an empty prompt today. A dry run with a
  prompt is accepted; the prompt is not used.
- `run_batch` is unchanged: its schema keeps a required prompt and gets no
  `dry_run`.
- `wait_s` is accepted and ignored by a dry run.

### Where a dry run differs

Every other admission check runs unchanged: the `cwd` and protected paths,
the project policy, the backend default and `backend_required`, the timeout,
the depth, `backend_unavailable`, the `review_by` checks, `binary_not_found`,
the version gate with its `gate` details, `worktree_unsupported`,
`resolveModel` (`role_backend_missing`, `model_not_allowed`), the caps, the
child MCP list and `checkGuards`. An invalid `output_schema` stays an
`invalid_request` from the schema, as today.

| Point | Real run | Dry run |
|---|---|---|
| `reconcile` before `implement` (`src/runs.ts:703`) | runs | skipped: it writes run records |
| Version lookup | as today: `implement` asks the binary, other kinds use the cache | the same (open question 1), so the answer matches |
| `worktree: "new"` | `createWorktree` (`src/worktrees.ts:144`) | the checks before `git worktree add` only (below); nothing is created |
| Workspace for `implement` | `checkWorkspace` takes the worktree lock | the same checks, but the lock is only read (below) |
| After the checks | snapshot, run directory, active marker, queue | none of these; return the answer |
| A refusal | written as a refused run record | not written |

**Worktree checks.** `createWorktree`'s checks before it creates anything
move into an exported `checkWorktreeBase(source, base, config)` in
`src/worktrees.ts`, which `createWorktree` calls first. It creates nothing:
- the base is valid and resolves to a commit (`invalid_base`);
- the source is inside a git repository (`linked_worktree_required`);
- the worktree root's placement passes `place()`'s protected-path check
  (`checkProtected`), without creating missing directories;
- each component of the planned parent path `<root>/<repo>/agent` that
  already exists is a real directory, not a symlink or a file. This is the
  check `mkdirs` makes after creating each component; read-only here, with
  `lstat`. Otherwise `worktree_create_failed`;
- the planned parent passes `checkProtected`.

What the dry run does not predict: failures that depend on the run's own
id or on git at creation time (the target path or `agent/<kind>-<id>`
branch already existing, `git worktree add` failing), and failures of the
configured `worktrees.copy` and `worktrees.symlink` entries, which are
checked only once the worktree exists (for example an entry that git
doesn't ignore there, or one that isn't a regular file or link; an entry
missing in the source is skipped, not refused). For `worktree: "new"`, the dry run checks the
base and the placement only. The real run can still refuse the rest as
`worktree_create_failed`. `docs/tools.md` says so.

A dry run with `worktree` set skips `checkWorkspace`. The new worktree would
be on a fresh `agent/…` branch with an empty index, so that check can't fail
on it.

**Lock check.** `checkWorkspace` (`src/policy.ts:163`) takes an option
`{ probe: true }`. With it, the branch, protected-branch and index checks run
as today, but instead of `acquireLock` it calls a new `lockHeld(gitDir)`,
which mirrors when `acquireLock` would refuse, read-only:
- no directory entry at the lock path (`lstat` gives `ENOENT`, so a
  dangling symlink counts as an entry) → free;
- an entry whose owner can't be read (a symlink, a directory, a full
  buffer, bad JSON: what `removeStaleLock` declines to reap) → held;
- a readable owner that is not gone (`ownerGone`) → held;
- a gone owner with any entry at `<lock>.reap` (checked with `lstat`) other
  than an empty directory older than 60 s → held. `removeStaleLock` can
  only take recovery when it can make that directory, or remove an old
  empty one (the age it uses), so `acquireLock` refuses in every other
  case: a fresh directory (another server's recovery is running), an old
  directory with something in it, or a file or symlink there;
- a gone owner with no `.reap` entry, or an old empty `.reap` directory →
  free: a real run would reap it.

Nothing is unlinked, created or reaped. The owner read moves into a shared
`readLockOwner(lock)`, which `removeStaleLock` also uses. A held lock gives
`worktree_locked`, as a real run would.

### Reply

A dry run answers on `run_start` with no `run_id` and no `state`. Those
fields mean a run exists or was recorded.

```json
{ "dry_run": true, "admitted": true, "backend": "codex", "kind": "review",
  "role": "reviewer", "model": "…", "effort": "medium", "timeout_s": 900,
  "caps": { … }, "would_queue": false, "project_policy": "applied" }
```

```json
{ "dry_run": true, "admitted": false, "reason": "backend_unverified",
  "gate": { "installed_version": "…", "tested_version": "…", "state": "…" } }
```

- **Admitted:** the resolved backend, kind, role, model and effort (from
  `resolveModel`), the timeout and the caps. Optional fields appear when they
  apply: `project_policy`, `worktree: "new"`, `review_by`.
  - `would_queue` is true when this server's queue is non-empty or the run
    would be over `max_concurrent_runs` or a per-backend, per-role or
    per-project cap. It uses the same predicate as `drain()`
    (`src/runs.ts`), moved into a method that both call.
  - It counts this server's runs only. Other sessions' servers are not
    seen.
- **Refused:** the first blocking reason, as the same fixed code a real
  refusal gives, plus `gate` and `project_policy` where they apply.
- `deadline_exceeded`, `server_exiting`, `invalid_request` and
  `preflight_failed` stay the ordinary `{state: "failed", reason}` failures.
  The check itself did not complete.
- **MCP:** a completed dry run, admitted or refused, is not `isError`. The
  check worked, and the answer is the content. `stale_server` is added as
  for any `run_start`.
- The `run_start` output schema and `fallbackText` (`src/server.ts`) gain
  the dry-run shape.

### CLI

`agent-mcp run --dry-run` takes the same flags as `run`. With `--dry-run`,
`--prompt`/`--prompt-file` become optional. The CLI already uses
`--dry-run` for `runs prune` and `worktree clean`.

| Result | Output | Exit code |
|---|---|---|
| Admitted | the reply as JSON | 0 |
| Refused | the reply as JSON | 1 |
| Usage error | — | 2, as today |

The usage text gains the flag.

## Alternatives rejected

- **A separate `run_check` tool.** A second tool surface and a second input
  schema to keep in step with `run_start`. The flag reuses both.
- **A separate checker function that repeats the checks.** It would drift
  from admission. That is the failure the intent's constraint forbids.
- **Take and release the lock in a dry run.** For that moment, a real run
  on the same worktree would be refused with `worktree_locked`, which is a
  side effect.
- **Record dry-run refusals like real ones.** That fills `runs_list` with
  runs that never existed.
- **Reconcile in a dry run.** Reconciling writes records. Without it, a
  lock whose owner is gone still reads as free, because `lockHeld` checks
  `ownerGone`, so the answer is the same.
- **Dry run for `run_batch`** (intent open question 4). A caller can check
  each member. Batches can add it later if asked.
- **`agent-mcp run check`** (intent open question 5). A new subcommand
  would need its own flag parsing; `--dry-run` on `run` reuses it.

## Risks

- **The dry run and the real run could drift at the five points above.**
  Tests pin each one, and a table test compares the dry-run reason with the
  real refusal for the same request.
- **The worktree prediction is partial.** Collisions on the run's own
  target path or branch, and `git worktree add` failures, are only found by
  a real run. They depend on the run id or on git at that moment.
- **A config reload can start queued runs.** Every `run_start`, like
  `agents_list`, reloads a changed config first (`src/server.ts:364`), and
  the reload drains the queue, so a raised cap can start runs that were
  already queued. That is today's behaviour of any of those calls. The
  no-turn promise covers the dry run itself: it never starts a run of its
  own. `docs/tools.md` says so.
- **A "would be admitted" answer is a moment in time.** A run can take the
  lock or a slot right after. This is documented in `docs/tools.md`.
- **A dry `implement` run spawns the backend binary for its version.** That
  is a process spawn, not a model turn, as for a real run.
- **Loosening `prompt` in the schema** could let a prompt-less real run
  through if the check in `start` were missed. A test covers it, and
  `run_batch` keeps its own required prompt.
- **Hosts.** Nothing host-specific changes. The deploy to p620, razer and
  p510 is the usual agent-mcp bump.

## Verification

- **`test/runs.test.ts`:**
  - **Parity table.** For each of `backend_required`, `invalid_timeout`,
    `backend_unavailable`, `review_unsupported`, `binary_not_found`,
    `backend_unverified` (with `gate`), `worktree_unsupported`,
    `protected_branch`, `staged_changes`, `linked_worktree_required`,
    `worktree_locked`, `model_not_allowed` and `invalid_base`, the dry-run
    reason equals the real run's refusal reason.
  - **No side effects.** An admitted dry `implement`, and a refused one,
    leave:
    - no run directory or active marker, and `runs_list` unchanged;
    - no lock file;
    - no worktree or `agent/…` branch, with `worktree: "new"`;
    - the backend fake with no turn started.
  - **Documented gap.** A `worktrees.copy` entry that git doesn't ignore
    (the existing `worktrees.test` fixture) is admitted by the dry run and
    refused by the real run as `worktree_create_failed`. The test pins that
    the gap is the documented one.
  - **Worktree parity.** A symlink at `<root>/<repo>` (the existing
    `worktrees.test` case) gives `worktree_create_failed` for both the dry
    and the real run, and the dry run leaves the symlink's target empty.
  - **Lock state, dry against real.** Each gives the same reason for the
    dry and the real run: a live owner (`worktree_locked`), a dangling
    symlink at the lock path (`worktree_locked`), a gone owner with a fresh
    `.reap` directory, an old non-empty `.reap` directory or a `.reap` file
    (each `worktree_locked`), a gone owner with an old empty `.reap`
    directory, and a gone owner alone (both admitted).
    After the dry run the lock entry and any `.reap` directory are
    unchanged.
  - **`would_queue`.** True when `max_concurrent_runs` is reached, false
    otherwise.
  - **Prompt.** A missing prompt without `dry_run` gives `invalid_request`.
    `run_batch` without a prompt gives `invalid_request`.
- **`test/server.test.ts`:** a dry `run_start` is not `isError`, admitted
  or refused, and has no `run_id`.
- **CLI test:** exit 0 when admitted, 1 when refused, 2 for `--kind`
  missing.
- **Checks:** `npm run check` and `nix build`.
- **After deploy:** a live `agent-mcp run --dry-run` per backend, and one
  `implement` dry run in a worktree locked by a running run.
