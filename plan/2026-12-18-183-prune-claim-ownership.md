---
status: approved
issue: 183
spec: spec/2026-12-18-183-prune-claim-ownership.md
coders:
  1: codex  # heavy, short, tricky fs logic; another provider named: the owner wants Codex as a coder
  2: agy    # independent once step 1 is done (passes its own sweep tests); another provider named: the owner wants agy as a coder
  3: codex  # heavy and long, after steps 1-2; another provider named: the owner wants Codex as a coder
tiers:
  1: "heavy — put-back guards against overwriting data, and owner liveness is the proof that lets another pass delete"
  2: "heavy — the sweep deletes or restores other passes' claims: concurrency and deletion"
  3: "heavy — both prune paths claim, commit and delete under concurrency"
  4: "heavy — automatic file prune and batch eligibility decide deletion under concurrency"
  5: "standard — preview and confirm output in one command file, with CLI tests"
  6: "light — documentation and one follow-up issue, checked by a read"
reviewers:
  - codex-plan  # plan review (team policy: Codex reviews plans)
  - agy-plan    # the owner asked for agy and Codex on this task
  - agy-diff    # diff review of steps 1, 3, 4, 5 and 6 (Codex and Claude implement them)
  - codex-diff  # diff review of steps 2, 4, 5 and 6 (agy and Claude implement them)
files:
  - plan/2026-12-18-183-prune-claim-ownership.md
  - src/policy.ts
  - test/policy.test.ts
  - src/cleanup.ts
  - test/cleanup.test.ts
  - src/prune-claims.ts       # new: owner records and the claim sweep
  - test/prune-claims.test.ts # new
  - src/runs.ts
  - test/runs.test.ts
  - src/commands.ts
  - test/cli.test.ts
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: prune claims carry an owner, so no pass deletes another pass's unchecked claim

This plan carries over every decision of the approved spec. A worker can implement it without opening the
intent or the spec.

## Decisions carried over

- **Claims.** A claim keeps its name, `.pruning-<id>-<uuid>[.json]`, made by one `rename` within the item's
  own folder. The `<uuid>` names an owner record at `<stateDir>/prune-owners/<uuid>/`:
  - `owner.json` holds `{ pid, start_time, created_at }` and is written once (`wx`, mode 0600);
  - `committed` is empty, made with `wx`: "delete my claims";
  - `abandoned` is empty, made with `wx`: "I am done; a sweep may resolve what is left".
- **Publish.** `mkdir prune-owners/.new-<uuid>`, write `owner.json`, then `rename` the folder to
  `prune-owners/<uuid>`. Make claims only after that rename. If it fails, make none.
- **Commit.**
  - `pruneConfirmed` has one uuid per token. It commits once, after every item has passed its recheck.
  - The automatic prune uses one uuid per item. It commits after that item's recheck.
- **Release.** When every claim of a pass has been deleted or put back, rename `prune-owners/<uuid>` to
  `.gone-<uuid>` and `rm -r` it.
- **Abandon.** A pass left with unresolved claims writes `abandoned`, keeps its record and reports each
  claim. Examples: a taken path at put-back, or a failed delete.
- **Reading records.** Read `owner.json`, `committed` and `abandoned` with `lstat` and `O_NOFOLLOW`. A
  symlink, a non-regular file, or any error other than `ENOENT` counts as unreadable.
- **`ownerState(owner)`** in `src/policy.ts` returns:
  - `alive`: the pid has the recorded start time and is not a zombie;
  - `gone`: the start time is valid, and the process is missing, has a different start time, or is a
    zombie;
  - `unknown`: the start time is null or malformed, the host is not Linux, or `/proc` could not be read.

  `ownerGone` stays as it is.
- **The sweep** replaces the leftover rule (`src/runs.ts:2013-2015`). It scans `runs/`, `batches/`,
  `config-previews/` and `cleanup-previews/`, taking every entry whose name matches the claim pattern,
  whatever its type. For each claim:

  | Owner record | State | Marker | Action |
  |---|---|---|---|
  | absent | — | — | `lstat` the claim again: `ENOENT` → silent; otherwise older version → report, keep |
  | unreadable or malformed | — | — | report, keep |
  | present | `alive`, not abandoned | — | skip, silent |
  | present | `unknown`, not abandoned | — | report, keep |
  | present | `gone` or abandoned | committed | delete the claim |
  | present | `gone` or abandoned | uncommitted, `runs/` or `batches/` | put back; if the path is taken, report and keep |
  | present | `gone` or abandoned | uncommitted, `config-previews/` or `cleanup-previews/` | same inode at the path → unlink the claim name; otherwise report and keep (single-use store: never put back, never deleted) |

  `ENOENT` on the claim at any step means done, and silent.
- **Directory guards.** Before the sweep reads a store, `prune-owners/`, or a `<uuid>` folder, it checks
  with `lstat` that the folder is a real folder and not a symlink, as `pruneFiles` already does
  (`src/runs.ts:1983-1985`). If the check fails, it skips that folder and reports it, and touches nothing
  outside.
- **Garbage collection.** A record is removed only when its owner is `gone` or abandoned, and a fresh read
  of all four stores, started after that, succeeds and finds no claim with its uuid. A failed read, or a
  passed deadline, keeps the record. Leftovers:
  - `.gone-*` folders are removed at once;
  - `.new-*` folders older than one hour are removed.
- **`putBackFile(claim, path)`.** It runs `link`. On `EEXIST` it `lstat`s both names:
  - the same `dev`/`ino`: it unlinks the claim;
  - the claim gives `ENOENT`: done;
  - anything else: the path is taken, and the claim is kept.

  Then it runs `unlink(claim)`.
- **`putBackDir(claim, path)`.** It `lstat`s the path:
  - `ENOENT`: it runs `rename`. A code comment names the accepted empty-folder window;
  - the path exists: it `lstat`s the claim. `ENOENT` means done; otherwise the path is taken, and the claim
    is kept. `ENOTEMPTY` or `ENOTDIR` from the rename are handled the same way.

  The bare `rename(claimed, dir)` at `src/runs.ts:2036` uses `putBackDir`.
- **Automatic file prune.**
  1. Pre-check with `pruneFileBytes` and the store's `expired` rule. A file that is not expired is never
     claimed.
  2. Publish a record, then claim the file.
  3. Read the claim again with `pruneFileBytes` and apply `expired` to its content.
  4. On pass: commit, unlink, release. On fail: `putBackFile`, release; if the put-back is refused,
     abandon.

  The by-path `readJson` (`src/runs.ts:1995`) goes. A dry run does step 1 only.
- **`batchExpired`.** For each member:
  1. Read its meta: unfinished → not expired.
  2. Read `runs/` once per batch. A `.pruning-<member>-*` this pass does not hold → not expired.
  3. If `runs/<member>` was missing in step 1 but is listed now, read its meta again and apply step 1.

  A claim this pass holds keeps the rule at `src/runs.ts:1941-1945`.
- **Active index.** Prune no longer calls `clearActive` (`src/runs.ts:1880`, `2041`). `sweepActive` removes a
  stale marker at the next reconcile. `indexedRecords` already skips missing runs.
- **Reporting.**
  - The automatic prune writes `agent-mcp: prune left <path> in place (<reason>)` to stderr. That covers
    claims the sweep keeps, and claims the same pass fails to put back or delete. Each goes out as it
    happens, in that pass.
  - `runs prune` (preview) runs the sweep read-only through a new `RunManager.previewClaims()`, which returns
    `{ path, reason }[]`. `previewPrune` keeps its `PruneItem[]` return type and its callers.
  - The claims are printed under one heading line, `left in place:`, after the `would prune …` summary line
    and before the token, as `  <printable(path)> (<reason>)`. With no claims, nothing is printed.
  - `--confirm` adds the claims it abandons to `left`.
  - The token format and the other output lines are unchanged.
- **Hooks.**
  - `pruneConfirmed` and `prune` take `hooks: { afterClaim?, afterCheck?, afterCommit? }`.
  - The sweep takes `hooks: { afterObserve? }`.
  - A kill is simulated by writing the on-disk state it leaves, never by throwing from a hook.
- **Approved decisions.**
  - Accept the empty-folder window.
  - A sweep finishes a dead owner's committed claims.
  - Claims from older versions are reported, never deleted.
  - `src/worktrees.ts` gets only the safer `putBackFile`, by sharing the function (no edit there).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 No prune pass deletes or moves another live pass's claim | `test/runs.test.ts` paused-pass tests (step 3, step 4) | pre-merge |
| O2 A claim is deleted only by its committed pass or after a proven-dead committed owner | `test/runs.test.ts` and `test/prune-claims.test.ts` seeded kill states (steps 2, 3) | pre-merge |
| O3 Death only on positive proof; unknown or unreadable owners are reported and kept | `test/policy.test.ts` and `test/prune-claims.test.ts` owner cases (steps 1, 2) | pre-merge |
| O4 Put-back never replaces a file or a non-empty folder, and a crash leaves no unresolvable second name | `test/cleanup.test.ts` and `test/runs.test.ts` put-back cases (steps 1, 3) | pre-merge |
| O5 The automatic prune claims and rechecks batch and preview files without following symlinks | `test/runs.test.ts` file-swap tests (step 4) | pre-merge |
| O6 A batch is kept while a member is hidden under a live pass's claim | `test/runs.test.ts` batch tests (step 4) | pre-merge |
| O7 Pruning never removes another run's active marker | `test/runs.test.ts` marker test (step 3) | pre-merge |
| O8 Paused, killed, replacement, empty-folder and two-sweep cases all pass | `npm run check` (all steps) | pre-merge |

## Steps

1. **`src/policy.ts` (21-44), `test/policy.test.ts`, `src/cleanup.ts` (91-104), `test/cleanup.test.ts`.**
   - Add `ownerState(owner): "alive" | "gone" | "unknown"`, built on `processIdentity`, as in the decisions.
     Leave `ownerGone` unchanged.
   - Rewrite `putBackFile` and `putBackDir` as in the decisions, keeping their `PutBack` return type
     (`{ ok: true }` or `{ left }`). Add a `done` reason only if a caller needs it; otherwise `ENOENT`
     returns `{ ok: true }`.
   - Tests:
     - `ownerState` for: the test process (`alive`); a spawned child, after it exits and is reaped
       (`gone`); the test pid with a wrong start time (`gone`); `start_time: null` and a malformed one
       (`unknown`);
     - `putBackDir` with an empty folder at the path, a non-empty one, and no path;
     - `putBackFile` with a file at the path, two links to one inode, and a missing claim.

   → verify by `node --test test/policy.test.ts test/cleanup.test.ts`. Red: the `putBackDir` empty-folder
   test fails on `main`.
   Deps: none
   Traps: `src/worktrees.ts:516,611,620` call `putBackFile`, so run `node --test test/worktrees.test.ts` too.
   No new dependency.
   Skills: none

2. **`src/prune-claims.ts` (new), `test/prune-claims.test.ts` (new).**
   - Owner records: `publishOwner(stateDir)` returns `{ uuid, commit(), abandon(), release() }`, and
     `readOwner(stateDir, uuid)` returns `absent`, `unreadable` or `{ owner, committed, abandoned }`.
   - `sweepClaims(stateDir, { dryRun, hooks, deadline })` returns `{ resolved, left: { path, reason }[] }`.
     It implements the sweep table, the single-use rule, garbage collection and the leftovers exactly as in
     the decisions. The four store folder names match `pruneFolders` (`src/runs.ts:65`) plus
     `cleanup-previews` (`src/cleanup.ts:14`). Export one constant listing them.
   - Tests:
     - every table row, with seeded on-disk state;
     - unreadable `owner.json` (mode 0000, and a symlink);
     - an absent record where the claim vanishes during `afterObserve` (silent);
     - two sweeps interleaved through `afterObserve`: each claim is resolved once, and nothing is reported
       in error;
     - a committed uuid shared by three items of one token, with one claim already gone. The sweep deletes
       the other two, then collects the record;
     - a symlinked store folder and a symlinked `<uuid>` folder, each pointing at an outside folder that
       holds a claim-named entry and an `owner.json`. Nothing outside is read, deleted or moved;
     - garbage collection: a claim made between the store scan and the record scan keeps its record;
     - `.gone-` and old `.new-` folders are removed, and a fresh `.new-` folder is kept;
     - a consumed cleanup token whose claim is left stays consumed;
     - a dry run changes nothing.

   → verify by `node --test test/prune-claims.test.ts`. Red: the module does not exist on `main`, so the
   behaviour it adds is proven red through step 3's O1 test, which `main`'s leftover rule fails.
   Deps: 1
   Traps: no import from `src/runs.ts` (that would be a cycle: `runs.ts` imports this module). Use
   `ownerState` and the put-backs from step 1. Every fs read uses `lstat`/`O_NOFOLLOW`.
   Skills: none

3. **`src/runs.ts`: `pruneConfirmed` (1825-1891), `pruneRuns` (2002-2048), `prune` (1955-1975).**
   - `pruneConfirmed`:
     - publish one owner before claiming;
     - call `afterClaim` and `afterCheck`;
     - commit after all checks, then call `afterCommit`, then delete;
     - on rollback, use the put-backs. Abandon if any `left`, otherwise release;
     - remove the `clearActive` call.
   - `pruneRuns`:
     - remove the leftover rule;
     - one owner per item: claim, recheck, commit, delete, release;
     - put back with `putBackDir`, and abandon on `left`;
     - when `rm` of a committed claim fails: abandon, and report it on stderr. The existing test "a run
       prune can't remove is not counted, and a later pass clears the leftover claim"
       (`test/runs.test.ts:1828-1844`) must still pass: the next prune in the same live process sweeps that
       abandoned, committed claim;
     - remove `clearActive`.
   - `prune`:
     - run `sweepClaims` first, and write its `left` lines to stderr in the format given;
     - accept `hooks`.
   - Update the assertion at `test/runs.test.ts:1646`: `active/old` now survives `pruneConfirmed`. Assert
     that it exists, and that the next `sweepActive` (through `reconcile`) removes it.
   - Tests in `test/runs.test.ts`:
     - O1: a confirmed prune paused in `afterClaim` while an automatic prune runs. The claim survives, then
       the confirmed prune finishes. This fails on `main`. Repeat it with `afterCheck` and `afterCommit`;
     - O2: a second item fails its recheck, so nothing is deleted and everything is put back. An abandoned
       claim of the live process is resolved by the next prune once its path is free;
     - O4: an empty and a non-empty folder at the path during rollback, through both callers;
     - O7: in `afterClaim`, which exists on `main`, create a run folder with the same id and its
       `active/<id>` marker. Let `pruneConfirmed` finish, and check that the marker survives. On `main`,
       `clearActive` at `src/runs.ts:1880` removes it. Repeat it for the automatic path with the new
       `afterClaim`;
     - O8: for both paths, an eligible replacement placed before the claim and, in a separate case, after
       it;
     - reporting: a put-back refused in an automatic pass writes its `prune left … in place` line to stderr
       in that same pass.

   → verify by `node --test test/runs.test.ts`. Red, on `main` with only the test added: the O1
   `afterClaim` test and the O7 confirmed-path test fail.
   Deps: 1, 2
   Traps:
   - `plant()` (`test/runs.test.ts`, about line 1494) seeds old runs; reuse it.
   - Keep `PruneResult` and the #178 token checks (`checkPruneItem`) unchanged.
   - The nixos_config herdr patch touches `src/runs.ts`: keep edits inside these functions.
   Skills: none

4. **`src/runs.ts`: `pruneFiles` (1978-2000), `batchExpired` (1929-1948), new `previewClaims()`.**
   - `pruneFiles`: pre-check, publish, claim, recheck, then commit and unlink, or put back and release or
     abandon, as in the decisions. The `hooks` from step 3 apply. A dry run only pre-checks.
   - `batchExpired`: the three-step member check.
   - `previewClaims()`: the sweep in dry-run mode, returning its `left` list. `previewPrune` is unchanged.
   - Tests:
     - O5 (fails on `main`): an expired config preview. The test clock, which the preview `expired` rule
       calls between the read and the unlink (`src/runs.ts:1964`), swaps the file for an unexpired preview
       with the same id. The replacement is kept; on `main` it is deleted;
     - O5: the same swap for a batch file, made in the new `afterClaim` hook. The batch `expired` rule never
       asks the clock. The recheck keeps the replacement;
     - O5: a file swapped for a symlink to an expired preview after the pre-check, in `afterClaim`. The
       target is never read, and the symlink is put back. A symlink already there before `readdir` is
       skipped on `main` too, so that case alone proves nothing;
     - O5: the same for a cleanup preview;
     - O5: `useCleanupToken` succeeds on an unexpired token while a prune runs;
     - O6 (fails on `main`): a member already hidden under a foreign live claim, with `runs/<member>`
       missing. The batch is kept;
     - O6: the same with a final run at `runs/<member>`, and with the claim put back between steps 1 and 2
       through a new `batchExpired` test hook;
     - O1: an automatic batch prune paused at `afterClaim` while a second prune runs.

   → verify by `node --test test/runs.test.ts`. Red, on `main` with only the test added: the O5
   config-preview clock swap and the O6 already-hidden member.
   Deps: 3
   Traps: `pruneFileBytes` (`src/runs.ts:1919`) is the only reader. `batchExpired` is also called from
   `previewPrune` and `checkPruneItem`, and all three callers must keep working.
   Skills: none

5. **`src/commands.ts` (388-428), `test/cli.test.ts`.**
   - `runs prune` without `--confirm` calls `manager.previewClaims()`. When it returns claims, it prints the
     `left in place:` heading and one `  <printable(path)> (<reason>)` line per claim. These go after the
     `would prune …` summary line (`src/commands.ts:404`) and before `printToken`, even when there are no
     items. With no claims, nothing extra is printed.
   - `--confirm` output is unchanged except for the `left` paths it already prints.
   - CLI tests:
     - two old-version claims: one heading and two lines, in that place;
     - no claims: output byte-for-byte as before.

   → verify by `node --test test/cli.test.ts`
   Deps: 4
   Traps: the token format and the other lines stay byte-for-byte the same, and the existing CLI tests must
   pass unchanged.
   Skills: none

6. **Docs and the follow-up issue.**
   - `docs/tools.md` and `docs/security.md` (prune section): owner records, the sweep, and the reporting of
     older claims.
   - `CHANGELOG.md`: older `.pruning-*` folders are now reported, not deleted.
   - File an issue for `sweepActive`'s check-then-unlink window (`src/runs.ts:2102-2115`), and link it in
     the PR.

   → verify by reading `git diff docs CHANGELOG.md`, and `gh issue view <n>`.
   Deps: 5
   Traps: none
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config. Refresh the herdr patch if it no longer applies. Build and deploy p620
   and razer; p510 needs the owner's OK.
2. On each host, run `agent-mcp runs prune` (preview only) and report any "left in place" claims to the
   owner, who decides whether to remove them.

## Tests

- `npm run check` passes: lint, both typechecks, and every `node --test` file.
- Each red test named in steps 1, 3 and 4 fails on `main` (`git stash` the source change and keep the test)
  before the fix.

## Rollback

Revert the merge commit. Owner records in `prune-owners/` are then ignored. The old leftover rule deletes
any `.pruning-*` folders, as it does today. File claims and `prune-owners/` stay behind and can be removed by
hand.

## Deviations

- Step 2: `afterObserve` runs once, after the store scan and before any owner is read, so tests can also seed a claim with no claims present. A second hook, `afterOwnerRead(claimPath)`, runs per claim after its owner state is read and before the sweep acts, as the decisions describe for `afterObserve`. The manager added it, with a test for a claim another sweep finishes in that window.
- Step 4: the O6 put-back-between-reads test mocks the manager's `meta` reader with `t.mock.method`, instead of adding a `batchExpired` test hook. That adds no test-only API, and the window it covers is the same.

## Evidence

- 1: `node --test test/policy.test.ts test/cleanup.test.ts test/worktrees.test.ts` → 59 pass, 0 fail
- 1: `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npx oxlint --type-aware --deny-warnings src test scripts` → clean
- 1 red: `node --test --test-name-pattern="empty folder already" test/cleanup.test.ts` with `src/cleanup.ts` from 3c06352 → 0 pass, 1 fail
- 2: `node --test test/prune-claims.test.ts` → 13 pass, 0 fail
- 2: `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npx oxlint --type-aware --deny-warnings src test scripts` → clean
- 2 red: `node --test test/prune-claims.test.ts` without `src/prune-claims.ts` (as at 006dab4) → fails, module not found; behaviour red is step 3's O1 test
- 3: `node --test test/runs.test.ts test/prune-claims.test.ts test/cleanup.test.ts test/worktrees.test.ts` → 314 pass, 0 fail
- 3: `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npx oxlint --type-aware --deny-warnings src test scripts` → clean
- 3 red: `node --test --test-name-pattern="preserves a confirmed claim during afterClaim|confirmed prune preserves the active marker" test/runs.test.ts` with `src/runs.ts` from 8e5379f → 0 pass, 2 fail
- 4: `node --test test/runs.test.ts test/prune-claims.test.ts test/cleanup.test.ts test/worktrees.test.ts test/cli.test.ts` → 382 pass, 0 fail
- 4: `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npx oxlint --type-aware --deny-warnings src test scripts` → clean
- 4 red: `node --test --test-name-pattern="swapped for a fresh one|hidden under another" test/runs.test.ts` with `src/runs.ts` from ab9e90e → 0 pass, 2 fail
- 5: `node --test test/cli.test.ts` → 60 pass, 0 fail (the #178 test pins the no-claim output byte for byte; the #183 test pins the heading and two claim lines)
- 5: `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npx oxlint --type-aware --deny-warnings src test scripts` → clean
- 6: docs/tools.md
- 6: docs/security.md
- 6: CHANGELOG.md
- 6: `gh issue view 185 --json state -q .state` → OPEN (sweepActive check-then-unlink window)
- O1: `node --test --test-name-pattern="preserves a confirmed claim|paused prune's batch claim" test/runs.test.ts` → pass (3 hooks, run folder and batch file)
- O2: `node --test test/prune-claims.test.ts test/runs.test.ts` → pass (seeded dead committed and uncommitted owners, partly deleted token, rollback, abandoned claim resolved once its path is free)
- O3: `node --test test/policy.test.ts test/prune-claims.test.ts` → pass (alive, gone, unknown, absent, malformed, unreadable)
- O4: `node --test test/cleanup.test.ts test/runs.test.ts` → pass (empty and non-empty folder at the path through both callers, two links to one inode)
- O5: `node --test --test-name-pattern="swapped for a fresh one|claim no longer holds|symlink swapped|fresh by the time|stays usable" test/runs.test.ts` → pass
- O6: `node --test --test-name-pattern="hidden under another|foreign claim exists|put back between its reads" test/runs.test.ts` → pass
- O7: `node --test --test-name-pattern="preserves the active marker" test/runs.test.ts` → pass (confirmed and automatic)
- O8: `npm run check` → 904 pass, 0 fail, 1 skipped; lint and both typechecks clean (after the diff review fixes)
- O2: `node --test --test-name-pattern="commit made after|dry run reports a dead" test/prune-claims.test.ts` with `src/prune-claims.ts` from 639d4a8 → 0 pass, 2 fail; after the fix → pass

## Review triage

- codex-plan r1: 9 findings
- codex-plan r1 F1 [blocker] O1/O2 contradict the spec's abandonment and single-use deletion => fixed (intent O1/O2 name abandonment; single-use claims are kept and reported, owner decision 2026-12-18)
- codex-plan r1 F2 O7 has no pause point after deletion; the test at test/runs.test.ts:1646 expects the marker gone => fixed (c63a440)
- codex-plan r1 F3 the batch clock-swap red test cannot fail on main => fixed (c63a440)
- codex-plan r1 F4 red tests rely on hooks that main lacks => fixed (c63a440)
- codex-plan r1 F5 symlinked store and owner folders are not guarded => fixed (c63a440)
- codex-plan r1 F6 the previewPrune return change breaks its callers => fixed (c63a440)
- codex-plan r1 F7 no partly deleted multi-item token fixture => fixed (c63a440)
- codex-plan r1 F8 failed put-back or delete in the same pass is not reported => fixed (c63a440)
- codex-plan r1 F9 the "left in place" heading placement is unspecified => fixed (c63a440)
- agy-plan r1: 6 findings
- agy-plan r1 F1 the batch clock-swap red test cannot fail on main => fixed (c63a440)
- agy-plan r1 F2 the previewPrune return change breaks its callers => fixed (c63a440)
- agy-plan r1 F3 removing clearActive breaks test/runs.test.ts:1646 => fixed (c63a440)
- agy-plan r1 F4 O7 needs no afterDelete hook; use afterClaim => fixed (c63a440)
- agy-plan r1 F5 a failed rm in pruneRuns must abandon and report => fixed (c63a440)
- agy-plan r1 F6 the "left in place" placement is ambiguous => fixed (c63a440)
- agy-diff r1: 4 findings
- agy-diff r1 F1 the sweep reads `committed` before owner death or abandonment, so a commit made in between is missed and a half-deleted run is put back => fixed (re-read the record after the owner is settled; test "a commit made after the sweep's first owner read")
- agy-diff r1 F2 a dry run counts a dead owner's uncommitted run or batch claim as resolved without checking whether its path is taken => fixed (read-only path check; test "a dry run reports a dead owner's claim whose path is taken")
- agy-diff r1 F3 the CLI test depends on readdir order => fixed (the sweep scans each store in name order)
- agy-diff r1 F4 two sweeps removing one committed folder can each stop on ENOENT and leave it partly removed => fixed (`rm` with `force: true`)
- codex-diff r1: 5 findings
- codex-diff r1 F1 [blocker] the same stale `committed` read as agy-diff r1 F1 => fixed (same change)
- codex-diff r1 F2 `putBackDir` renames a file claim over a path made after its free-path check => fixed (`putBackDir` puts a non-folder claim back with `putBackFile`, which never replaces; the test checks the result, but the race itself needs a pause point the test cannot reach)
- codex-diff r1 F3 the same dry-run gap as agy-diff r1 F2 => fixed (same change)
- codex-diff r1 F4 two sweeps can both count one put-back as resolved => rejected: `resolved` is a count for logs and tests only; no decision reads it, and the claim itself is resolved once
- codex-diff r1 F5 docs/security.md misstates reused pids and implies the preview moves items => fixed (reworded)
