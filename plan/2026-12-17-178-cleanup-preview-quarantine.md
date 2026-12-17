---
status: approved
issue: 178
spec: spec/2026-12-17-178-cleanup-preview-quarantine.md
coders:
  2: codex  # independent once step 1 is done (passes its own runs tests); another provider named: the owner wants Codex as a coder
  3: agy    # independent once step 1 is done (passes its own worktree tests); another provider named: the owner wants agy as a coder
tiers:
  1: "heavy — the single-use token gates deletion, and the put-back primitives guard rollback"
  2: "heavy — deletion and concurrency: the confirm claims runs with the same names the server's prune uses"
  3: "heavy — deletion: removes worktrees and drops records under locks taken across many worktrees"
  4: "standard — flags, output and usage errors in two files, with CLI tests"
  5: "light — documentation only (no code or config files), checked by the docs link test and a read"
reviewers:
  - codex-plan  # plan review (team policy: Codex reviews plans)
  - codex-diff  # diff review of steps 1, 3, 4 and 5 (Claude and agy implement them)
  - agy-diff    # diff review of steps 1, 2, 4 and 5 (Claude and Codex implement them); the owner wants agy as a reviewer
files:
  - plan/2026-12-17-178-cleanup-preview-quarantine.md
  - src/cleanup.ts
  - test/cleanup.test.ts
  - src/runs.ts
  - test/runs.test.ts
  - src/worktrees.ts
  - test/worktrees.test.ts
  - src/commands.ts
  - src/cli.ts
  - test/cli.test.ts
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - docs/onboarding.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: preview, confirm and quarantine for runs prune and worktree clean

This plan carries over every decision of the approved spec, revision 5
(`spec/2026-12-17-178-cleanup-preview-quarantine.md`). Out of scope: dirty-worktree removal (#182) and
claim ownership between prune passes (#183).

## Decisions carried over

### The token

- **Storage.** The token lives at `<state>/cleanup-previews/<uuid>.json`.
  - The directory is mode 0700. The file is mode 0600, written with the `wx` flag.
  - It is parsed with a strict Zod schema `{ kind: "runs-prune" | "worktree-clean", created_at, items }`.
- **Lifetime.** A token is valid for 10 minutes, with 60 s of clock skew allowed.
- **Validation.** The token must be a UUID v4, and its directory must not be a symlink.
- **Single use.**
  - Open the file with `O_RDONLY | O_NOFOLLOW` and keep the descriptor.
  - `fstat` must show a regular file whose inode matches what `lstat` gives for the path.
  - Unlink the path, and go on only if the unlink succeeded.
  - Parse the token from the open descriptor.
  - A refused confirm has still used its token.
- **No token when there is nothing to do.** A preview with nothing to remove writes no token.
- **Expiry.** The server's prune removes token files older than 10 minutes, through `pruneFiles`.

### Bindings

| Item | Bound to |
|---|---|
| run | id, `dev`, `ino`, and `finished_at` (or `created_at` when that is absent) |
| batch | id, and the sha256 of its bytes; at check and recheck it must also pass the current expiry rule (old, and no member run unfinished, `src/runs.ts:1785-1795`) |
| config preview | id, and the sha256 of its bytes |
| worktree to remove | record `run_id`, path, sha256 of the record bytes, `HEAD`, reason (`merged` or `abandoned`) |
| record to drop | record `run_id`, path, and the sha256 of its bytes |

The run cutoff is worked out again at confirm time. Only listed items are ever removed.

### runs prune

**Preview.** `runs prune` and `runs prune --dry-run` print:

- one line per item: `would prune run <id> (finished <ISO>)`, `would prune batch <id>`,
  `would prune preview <id>`;
- the count line, `would prune <n> runs, <m> batches, <k> previews`;
- `token <uuid> (valid 10 minutes)`;
- `agent-mcp runs prune --confirm <uuid>`.

**Confirm.** `--confirm <token>` runs three phases:

1. **Check.** Check every item against its binding. Any failure exits 1 with
   `agent-mcp runs prune: <id>: <reason>; nothing was removed`.
2. **Move aside.** Rename each item in its own folder, using one fresh `randomUUID()` per confirm:
   - a run folder becomes `.pruning-<id>-<uuid>`;
   - a batch or config preview file becomes `.pruning-<id>-<uuid>.json`.

   Then check each claim again against its binding. A rename that fails for any reason, ENOENT included,
   or a failed recheck, puts back every claim made so far, the failing one included. The confirm then exits
   1 with `nothing was removed`, or with `<id>: left at <claim path>` for each claim that could not go back.
3. **Delete.** Delete each claim, then call `clearActive` for runs. Print
   `pruned <n> runs, <m> batches, <k> previews`. A failed delete does not stop the others. If any failed,
   exit 1 with `pruned <n> of <total>`, and `<id>: left at <claim path>` for each one that failed.

**Putting a claim back.**

- A file goes back with `link(claim, path)`, then `unlink(claim)`. If `link` fails with EEXIST, the claim
  stays and is reported.
- A run folder goes back with `rename(claim, path)`. If a non-empty folder is in the way, the claim stays
  and is reported the same way. An empty folder in the way is replaced. That is the one exception.

**Unchanged.** The server's `prune()`, `pruneRuns` and the leftover rule (`src/runs.ts:1835-1838`) stay as
they are.

**Usage error.** `--confirm` together with `--dry-run`.

### worktree clean

**Preview.** `worktree clean` and `worktree clean --dry-run` print today's lines, then the token. The keep
rules are unchanged, except for one: the preview reads the lock with the read-only `lockHeld(gitDir)`
(`src/policy.ts:69`), not with the existence of the lock file (`src/worktrees.ts:316-318`). So a stale lock
is listed for removal, and only a live lock reads as `in use`.

**Confirm.** `--confirm <token>` runs three phases:

1. **Check.**
   - Take each lock with `acquireLock` (`src/policy.ts:322`), in path order. A lock that cannot be taken
     makes the confirm refuse, and the confirm never removes that lock.
   - Under the locks, run the identity check, and check `HEAD`, that the worktree is clean
     (`git status --porcelain --untracked-files=all` is empty), and that the reason still holds.
   - Rename every listed record to `.pruning-<run_id>-<uuid>.json` in the records folder: the record of
     each worktree to remove, and each record to drop. Then check its bytes again, and for a record to drop,
     its rule too.
   - Any failure releases the locks this confirm took, puts the records back with no replace, and exits 1.
2. **Remove.** For each worktree:
   - Run the identity check again just before removal: git dir, common dir, branch, marker and `HEAD`. A
     different worktree moved into the path fails it. That counts as a failed removal: the worktree is
     kept, and its record goes back.
   - Run `git worktree remove -- <path>` (no `--force`), then `git branch -d`, then delete that worktree's
     claimed record.
   - If `git worktree remove` fails, put the record back with no replace, and go on to the next one.
   - If git removed the worktree but its claimed record can't be deleted, the worktree still counts as
     removed. Report the claim path, exit 1 at the end, and go on. The same applies to a record to drop.
3. **Drop.** Delete the claimed records of the records to drop. Print `removed`, `dropped` and
   `removed <n> worktrees`.
   - If any removal failed, exit 1 with `removed <n> of <total>`, and `<path>: <reason>` for each failure.
   - A record that could not be put back is reported with its claim path.
   - Every lock this confirm still holds is released before it exits.

**Known gap (spec).** A worktree moved with plain `git` between the last identity check and
`git worktree remove` is not caught. The docs say so.

**Breaking change.** Plain `runs prune` and `worktree clean` now only preview, and exit 0.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Without a token both commands delete nothing, list every item and print a token for that list | preview tests in test/runs.test.ts, test/worktrees.test.ts and test/cli.test.ts: state folder (minus the new token file) and worktrees byte-equal; token mode 0600; no token when nothing to remove | pre-merge |
| O2 With the token exactly the listed items go; any change, gone item, newer run or expired token removes nothing and says why | token tests in test/cleanup.test.ts; refusal and happy-path tests in test/runs.test.ts and test/worktrees.test.ts | pre-merge |
| O3 Each run, batch, preview and dropped record is moved aside and checked again; nothing is deleted unless all pass, otherwise all go back; worktrees are checked under their locks and removed only once all pass | rollback and no-replace tests in test/runs.test.ts and test/worktrees.test.ts | pre-merge |
| O4 A worktree with uncommitted or untracked work is never removed | test/worktrees.test.ts: dirty worktree never listed, and one made dirty between check and removal is refused by git | pre-merge |
| O5 Running runs and in-use worktrees are never removed | test/runs.test.ts and test/worktrees.test.ts state-change and outside-lock tests | pre-merge |
| O6 docs and --help describe the flow and the token's lifetime | node --test test/package.test.ts, plus a read of the changed docs and node src/cli.ts --help | pre-merge |

## Steps

1. **`src/cleanup.ts` (new) and `test/cleanup.test.ts` (new).**

   Exports:
   - `CLEANUP_TOKEN_MS = 600_000`;
   - `saveCleanupToken(stateDir, kind, items)`, which returns the uuid;
   - `useCleanupToken(stateDir, uuid, kind)`, which returns the token or a reason
     (`token unknown, used or expired` or `token is for <kind>`);
   - `putBackFile(claim, path)` and `putBackDir(claim, path)`, which return `{ ok: true }` or
     `{ left: claim }`.

   Tests:
   - save and use;
   - reuse is refused;
   - of two concurrent `useCleanupToken` calls, exactly one wins;
   - a wrong-kind use still uses up the token;
   - a token expires at 10 min + 1 ms;
   - skew within 60 s is accepted;
   - a malformed id, a symlinked token file and a symlinked directory are refused;
   - the file is mode 0600 and the directory 0700;
   - `putBackFile` onto an existing file keeps both and returns `left`;
   - `putBackDir` onto a non-empty folder does the same.

   Red check (heavy): before the code exists, the concurrent-use test and the `putBackFile` collision test
   fail. Record the failing run as the `1 red:` evidence line.

   → verify by `node --test test/cleanup.test.ts` and `npm run lint`
   Deps: none
   Traps:
   - No token-shaped string in fixtures (the gitleaks `secrets` job, #175).
   - Use `randomUUID` from `node:crypto`.
   - Follow `src/configure.ts:186-213` for directory creation and the skew window.

   Skills: none
2. **`src/runs.ts` and `test/runs.test.ts`.**

   Code:
   - Add `previewPrune()`, which returns the bound items and changes nothing (no store creation, no
     reconcile).
   - Add `pruneConfirmed(token, hooks?)`, which runs the three phases. `hooks` is test-only, e.g.
     `afterClaim(id)`, used to inject a recheck failure or a delete failure.
   - Add the token-file expiry to `prune()` (1769-1797) through `pruneFiles` (1800-1822), with a
     `created_at` predicate.
   - Keep `prune()` as the server's entry point (`src/server.ts:945`, `:951`), with the same behavior.

   Tests, next to 1494-1650 and 2983-3100:
   - **Preview:** the state folder is byte-equal before and after, except for the new token file.
   - **Happy path:** exactly the listed runs, batches and previews go. A run that became old after the
     preview stays.
   - **Refusals:** a new inode; a listed run whose `finished_at` changed while it stays expired; a larger
     `retain_days`; a removed run; a run that is no longer final; a changed batch. Each removes nothing and
     names the item.
   - **Rollback:** the recheck fails on the 3rd of 4 runs. All three claims are back at their paths with
     the same inode, and the output says `nothing was removed`.
   - **Vanished item:** the 3rd of 4 run folders is removed after the check, so its rename fails with
     ENOENT. The first two claims go back, the 4th is untouched, and nothing is removed.
   - **Batch rule:** a listed batch whose member run becomes unfinished after the preview (bytes
     unchanged) makes the confirm refuse, while another eligible run stays and nothing is deleted.
   - **No replace:** a batch file put back over a replacement keeps the replacement, and the claim path is
     reported.
   - **Partial delete:** a delete is made to fail after phase 2 (a 0555 subfolder inside one run, skipped
     as root), with a later batch claim present. The batch is still deleted, and the output reports
     `pruned <n> of <total>` and the run's claim path.
   - **Expiry:** a token older than 10 minutes is removed by `prune()`, and a fresh one is kept.
   - **Regression:** the existing tests at 1536 and 1619 still pass.

   → verify by `node --test test/runs.test.ts` and `npm run lint`
   Deps: 1
   Traps:
   - The herdr patch in nixos_config edits the import hunk at the top of `src/runs.ts`. Add new imports on
     their own line below the existing ones, and don't reorder or rewrap existing import lines.
   - Keep the lazy `import("./configure.ts")` inside `prune` (1775), because of an import cycle.
   - Don't change the leftover rule (1835-1838). That belongs to #183.

   Skills: none
3. **`src/worktrees.ts` and `test/worktrees.test.ts`.**

   Code:
   - `cleanWorktrees` (281-295) returns `{ entries, items }`, where `items` holds the bindings for each
     `would remove` and `would drop`.
   - Move `cleanOne`'s identity check (327-339) into a helper.
   - The preview reads locks with `lockHeld(gitDir)` (`src/policy.ts:69`), in place of the lock-file check
     at 316-318.
   - Add `cleanConfirmed({ token, stateDir, config, now, hooks? })`. `now` is the same test clock that
     `cleanWorktrees` takes, so the age rule gives the same answer in both phases. `hooks` is test-only.
   - Update the test helper `cleaning()` (`test/worktrees.test.ts:193-209`):
     - `clean(options)` runs the preview with `options.days`. When `dryRun` is not set, it confirms the
       token (if one was written) with the same `now`.
     - It returns the preview's entries, with each `would remove` or `would drop` replaced by the confirm's
       outcome, so `outcome()` and every `kept` assertion keep working.
     - The stale-lock case at 258-260 still expects `removed`.

   Tests, next to 211-400:
   - **Preview:** the worktrees and the records folder are byte-equal.
   - **Happy path:** a clean merged worktree is removed and its branch goes via `-d`. A preview with only
     stale records drops exactly that record.
   - **Refusals:** a new commit, an edited file, a re-added path, and a record changed before the confirm.
     Each removes nothing.
   - **Outside lock:** a lock held from outside on the 2nd worktree. The confirm takes the 1st lock,
     refuses, releases its own lock, and leaves the outside lock file in place.
   - **Replaced record:** a record replaced after the check is not deleted. This applies both to a record to
     drop and to the record of a worktree to remove.
   - **Partial failure:** the 2nd of 3 removals fails, with a stale record also listed. The 1st and 3rd are
     removed, the 2nd keeps its record, the stale record is dropped, and every lock is released.
   - **Stale lock:** a worktree with a stale lock is listed by the preview and removed by the confirm. One
     with a live lock is `kept (in use)`.
   - **Swapped worktree:** in the hook between the check and the removal, move the listed worktree away
     with `git worktree move`. Then move another clean worktree from the same repository into its path.
     Both worktrees survive, and the output reports the failed removal.
   - **Record unlink fails:** a worktree's record unlink fails after git removed the worktree (make the
     records folder 0555 in the hook; skipped as root). The worktree counts as removed, the claim path is
     reported, later items still run, every lock is released, and the exit is 1.
   - **Made dirty:** a worktree made dirty after the check (an injected hook between check and remove) is
     refused by git. The output says `removed <n> of <total>`, the file is still there, and the locks are
     released.
   - **Regression:** a dirty worktree is never listed, and the existing tests still pass.

   → verify by `node --test test/worktrees.test.ts` and `npm run lint`
   Deps: 1
   Traps:
   - Never `--force`, never `git branch -D`.
   - The comment at 356 stays true.

   Skills: none
4. **`src/commands.ts` (380-393, 528-547), `src/cli.ts` (32, 36) and `test/cli.test.ts`.**

   Code:
   - Add `--confirm <token>` to both commands.
   - The preview prints its lines and the token.
   - Usage error for `--confirm` together with `--dry-run`.
   - The exit-1 messages from the spec.

   Tests:
   - Update the tests at 1308 (plain prune now previews), 1405, and 1672 (which expects `^pruned` from
     plain prune; it becomes a preview, then a confirm).
   - Add a preview-then-confirm end-to-end test for each command, and a test that reuses a token.

   → verify by `node --test test/cli.test.ts` and `npm run check`
   Deps: 2, 3
   Traps: a preview with nothing to prune must not create the run store (`createStore: !dryRun` at 384
   stays false for a preview). It writes a token file only when there is something to remove.
   Skills: none
5. **Docs.** `CHANGELOG.md` puts the breaking change first. The other files:
   - `docs/tools.md` (598-655);
   - `docs/config.md` (352-357, 424);
   - `docs/security.md` (174): the tokens, the leftover race (#183), and the plain-`git` gap before
     removal;
   - `docs/onboarding.md` (483-494);
   - `skills/agent-mcp-delegate/SKILL.md:52`.

   → verify by `node --test test/package.test.ts`, and by reading each changed section and
   `node src/cli.ts --help` for the token's lifetime, the breaking change and the leftover race.
   Deps: 4
   Traps: heading anchors are checked (#175). Keep existing anchors, or update the links to them.
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config. Refresh the herdr patch if it no longer applies, build p620 and razer,
   and deploy. Then on p620 run `agent-mcp doctor` and the previews of `agent-mcp runs prune` and
   `agent-mcp worktree clean`.

## Tests

- `npm run check`: lint, both type checks and every test must pass.
- By hand, with one temporary state dir for all three calls:
  1. Seed it the way `plant()` does in `test/runs.test.ts:1494`: write
     `<tmp>/agent-mcp/runs/manual-1/meta.json` as
     `{"run_id":"manual-1","state":"succeeded","created_at":<ms 40 days ago>,"finished_at":<ms 40 days ago>}`.
     The default `retain_days` of 30 makes it eligible.
  2. `XDG_STATE_HOME=<tmp> agent-mcp runs prune`, then `--confirm <token>`, then the same token again.

  Expected: the preview lists the run, then `pruned 1 runs, …`, then `token unknown, used or expired`.

## Rollback

Revert the merge commit and redeploy the previous nixos_config bump. The previous version never reads or
removes what this one leaves behind:

- Files in `<state>/cleanup-previews/` are inert tokens. Delete them by hand.
- `.pruning-*.json` file claims in the batches, config-previews and worktree records folders are left by a
  failed confirm, and may be the only copy of a file. Keep them. Inspect each one and move it back by hand
  if its original name is free. Never delete them unread.
- The previous version's prune still deletes leftover `.pruning-*` run folders.

## Deviations

None yet.

## Evidence

- 1: `node --test test/cleanup.test.ts` → 8 pass, 0 fail
- 1: `npx oxlint --type-aware --deny-warnings src/cleanup.ts test/cleanup.test.ts` → exit 0
- 1 red: `node --test test/cleanup.test.ts` → test failed (before src/cleanup.ts existed: the module was not found)
- 1: src/cleanup.ts
- 2: `node --test test/runs.test.ts` → 245 pass, 0 fail
- 2 red: `node --test test/runs.test.ts` → 229 pass, 16 fail (the new tests against src/runs.ts at 3fcf043)
- 2: src/runs.ts
- 3: `node --test test/worktrees.test.ts` → 31 pass, 0 fail
- 3 red: `node --test test/worktrees.test.ts` → 0 pass, 1 fail (SyntaxError: '../src/worktrees.ts' does not provide an export named 'cleanConfirmed', at 3fcf043)
- 3: src/worktrees.ts
- 4: `npm run check` → exit 0; 861 tests, 861 pass, 0 fail
- 4: src/commands.ts
- 5: `node --test test/package.test.ts` → 8 pass, 0 fail
- 5: `node src/cli.ts --help` → shows `prune --confirm <token>` (token valid 10 minutes) and `clean --confirm <token>`
- 5: docs/tools.md
- 1: `npm run check` → exit 0; 862 tests, 862 pass, 0 fail (after the codex-diff r1 fixes)
- O1: `node --test test/cli.test.ts` → the runs prune and worktree clean preview tests pass: a preview removes nothing, prints a token, and writes none when empty (in the 862-test `npm run check`)
- O2: `node --test test/cleanup.test.ts test/runs.test.ts test/worktrees.test.ts` → token reuse, expiry, wrong kind, symlink and FIFO refusals, and every listed-item change refusal pass (in the 862-test `npm run check`)
- O3: `node --test test/runs.test.ts test/worktrees.test.ts` → rollback on the 3rd of 4, vanished item, no-replace put back, replaced records and partial-failure tests pass (in the 862-test `npm run check`)
- O4: `node --test test/worktrees.test.ts` → a dirty worktree is never listed, and one made dirty after the check is refused by git (in the 862-test `npm run check`)
- O5: `node --test test/runs.test.ts test/worktrees.test.ts` → live lock, outside lock and run-state change tests pass (in the 862-test `npm run check`)
- O6: `node --test test/package.test.ts` → 8 pass, 0 fail; docs/tools.md, docs/security.md and `node src/cli.ts --help` read for the token lifetime, the breaking change and the leftover race
## Review triage
- codex-plan r1: 9 findings
- codex-plan r1 F1 [blocker] the patch loses changes that are staged but reverted in the working tree (read-tree HEAD + add -A ignores the real index); dirty submodules are not covered => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F2 [blocker] the lock does not stop an editor or git writing after the patch is checked; --force then deletes unsaved work => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F3 [blocker] ctime age does not prove a claim is abandoned; a paused confirm can lose a claim, a failed rollback looks like a committed delete, and rollback can overwrite a replacement file => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F4 the server's pruneFiles unlinks the original path without claiming or rechecking it, so it can delete a replacement file => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F5 git() (src/policy.ts:241-250) decodes output as text, trims the final newline and has a buffer limit; git add -A writes untracked contents into the repository's object store at preview => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F6 worktree `would drop` records have no binding or confirm path => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F7 rollback and lock tests miss the 3rd claim, an external lock owner, a failed 2nd patch write and a partial delete's message => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F8 single use needs the descriptor kept open with O_NOFOLLOW before the unlink; test a symlinked file and a refused confirm consuming its token => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F9 test/cli.test.ts:1672 is missed; there is no npm test script (use node --test test/package.test.ts); a link check alone does not prove O6 => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r2: 9 findings
- codex-plan r2 F1 [blocker] a second server, or a crash, can delete a server claim before it is checked; checking expiry twice can accept a different file that also qualifies => rejected: a race in today's code (src/runs.ts:1835-1838), out of the narrowed scope, filed as #183
- codex-plan r2 F2 [blocker] the index copy loses the index timestamp (src/policy.ts:362-368 keeps it), so a same-size edit can be missed; line-ending normalization can make different bytes produce the same patch => rejected: spec revision 3 has no patches; dirty-worktree removal moved to #182, which carries this finding
- codex-plan r2 F3 [blocker] after the move, a process with its cwd inside the worktree can create a file; HEAD and identity are checked only before the move => rejected: spec revision 3 has no move and no --force; git still refuses a dirty tree, and #182 carries this finding
- codex-plan r2 F4 a record-only confirm drops by path after the check, so it can delete a replacement record => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r2 F5 .inflight recovery needs ownership rules (a live confirm with no claims yet, only ESRCH proves death, a malformed marker); rename can replace an empty folder; a crash between link and unlink leaves two names => rejected: spec revision 3 has no .inflight markers; claim ownership is #183, which carries this finding
- codex-plan r2 F6 a failure after the move strands moved worktrees, records and locks; a later clean can drop the record of a moved worktree; Rollback calls leftover claims inert though prune deletes them => rejected: spec revision 3 has no move; worktrees are removed in place as today and a failed removal leaves the rest untouched
- codex-plan r2 F7 git apply refuses an empty patch, so an untracked-only, unstaged-only or staged-only worktree cannot be restored with the documented commands (needs --allow-empty) => rejected: spec revision 3 has no patches (#182)
- codex-plan r2 F8 O1 byte-equal state contradicts the new token; O2 lacks a changed timestamp on a listed run; step 3 lacks the failed second move test; a read-only parent blocks the rename, not the delete => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r2 F9 GIT_SAFE disables hooks and fsmonitor only, not filters, and preview should use OFFLINE; test/worktrees.test.ts:196-216 helper expects an array and needs migrating in step 3 => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3: 8 findings
- codex-plan r3 F1 [blocker] a listed item that vanishes after the check (ENOENT on rename) does not roll the confirm back => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3 F2 [blocker] the record of a worktree to remove is deleted by path after removal, so a replacement record can be deleted => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3 F3 the plan's batch binding omits the current expiry rule (member runs unfinished), which the spec requires => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3 F4 a failure during delete or removal leaves later claims and records unaccounted for => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3 F5 directory put back with rename replaces an empty folder, so no-replace is not general => rejected: spec revision 3 and 4 state this exception explicitly; the folder is in agent-mcp's own 0700 state store and holds nothing
- codex-plan r3 F6 the helper migration breaks the stale-lock test: a dry run reads any lock as in use, so a preview-first clean never lists a stale-locked worktree; cleanConfirmed has no test clock => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3 F7 step 1 implements the single-use deletion gate and the rollback primitives, so it is heavy, with a failing-before check => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r3 F8 Rollback says the previous version's prune removes token files and file claims; it does not => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r4: 4 findings
- codex-plan r4 F1 a different clean worktree moved into a listed path after the identity check is removed, since git worktree remove addresses the path => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r4 F2 Rollback tells the owner to delete .pruning-*.json claims, which a failed confirm may leave as the only copy of a record => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r4 F3 a failed record unlink after git removed the worktree, or of a stale record, has no specified outcome => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r4 F4 the manual token-reuse check runs on an empty store, where a preview writes no token => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-diff r1: 6 findings
- codex-diff r1 F1 runs prune --confirm created and chmodded the run store before checking the token (src/commands.ts:393) => fixed (6acf4e0)
- codex-diff r1 F2 a lock that cleanConfirmed could not release was dropped silently (src/worktrees.ts:501-504) => fixed (6acf4e0)
- codex-diff r1 F3 useCleanupToken blocked on a FIFO at a token path (src/cleanup.ts:59) => fixed (6acf4e0)
- codex-diff r1 F4 worktree preview probes could lazily fetch objects in a partial clone (no OFFLINE) => fixed (6acf4e0)
- codex-diff r1 F5 the worktree clean refusal printed a path without escaping control characters (src/commands.ts:590) => fixed (6acf4e0)
- codex-diff r1 F6 docs said the next pass deletes every leftover claim and that put back never replaces; file claims stay, and an empty run folder is replaced => fixed (6acf4e0)
- agy-diff r1: not obtained (run f25206db failed: reason agy_settings_changed, error agy_settings_changed)
