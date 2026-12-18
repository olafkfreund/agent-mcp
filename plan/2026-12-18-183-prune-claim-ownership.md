---
status: draft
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
  | present | `gone` or abandoned | uncommitted, `config-previews/` or `cleanup-previews/` | delete the claim (single-use store) |

  `ENOENT` on the claim at any step means done, and silent.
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
  - The automatic prune writes `agent-mcp: prune left <path> in place (<reason>)` to stderr.
  - `runs prune` (preview) runs the sweep read-only and lists the claims it would keep under a new "left in
    place" heading.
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
     - garbage collection: a claim made between the store scan and the record scan keeps its record;
     - `.gone-` and old `.new-` folders are removed, and a fresh `.new-` folder is kept;
     - a consumed cleanup token whose claim is left stays consumed;
     - a dry run changes nothing.

   → verify by `node --test test/prune-claims.test.ts`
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
     - remove `clearActive`.
   - `prune`:
     - run `sweepClaims` first, and write its `left` lines to stderr in the format given;
     - accept `hooks`.
   - Tests in `test/runs.test.ts`:
     - O1: a confirmed prune paused at each of the three hooks while an automatic prune runs. The claim
       survives, then the confirmed prune finishes;
     - O2: a second item fails its recheck, so nothing is deleted and everything is put back. An abandoned
       claim of the live process is resolved by the next prune once its path is free;
     - O4: an empty and a non-empty folder at the path during rollback, through both callers;
     - O7: pause after a delete, create a run with the same id and its marker, and check that the marker
       survives;
     - O8: a replacement placed before the claim and, in a separate case, after it.

   → verify by `node --test test/runs.test.ts`. Red: the O1 and O7 tests fail on `main`.
   Deps: 1, 2
   Traps:
   - `plant()` (`test/runs.test.ts`, about line 1494) seeds old runs; reuse it.
   - Keep `PruneResult` and the #178 token checks (`checkPruneItem`) unchanged.
   - The nixos_config herdr patch touches `src/runs.ts`: keep edits inside these functions.
   Skills: none

4. **`src/runs.ts`: `pruneFiles` (1978-2000), `batchExpired` (1929-1948), `previewPrune` (about 1780-1822).**
   - `pruneFiles`: pre-check, publish, claim, recheck, then commit and unlink, or put back and release or
     abandon, as in the decisions. The `hooks` from step 3 apply. A dry run only pre-checks.
   - `batchExpired`: the three-step member check.
   - `previewPrune`: add the sweep's read-only `left` list to its result.
   - Tests:
     - O5: the test clock swaps a batch file for a non-expired one during the `expired` call. The
       replacement is kept, and on `main` it is deleted;
     - O5: a symlink to an expired preview is never claimed or followed;
     - O5: the same tests for config and cleanup previews;
     - O5: `useCleanupToken` succeeds on an unexpired token while a prune runs;
     - O6: a member under a foreign live claim, with the path missing, with a final run at the path, and
       with a put-back between steps 1 and 2. The batch is kept each time;
     - O1: an automatic batch prune paused at `afterClaim` while a second prune runs.

   → verify by `node --test test/runs.test.ts`. Red: the O5 swap test and the O6 tests fail on `main`.
   Deps: 3
   Traps: `pruneFileBytes` (`src/runs.ts:1919`) is the only reader. `batchExpired` is also called from
   `previewPrune` and `checkPruneItem`, and all three callers must keep working.
   Skills: none

5. **`src/commands.ts` (388-428), `test/cli.test.ts`.**
   - `runs prune` without `--confirm` prints `left in place: <path> (<reason>)` lines after the item lines,
     before the token.
   - `--confirm` output is unchanged except for the `left` paths it already prints.
   - A CLI test seeds an old-version claim and checks the line.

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

None yet.

## Evidence

## Review triage
