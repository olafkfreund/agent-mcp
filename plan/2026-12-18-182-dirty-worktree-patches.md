---
status: approved
issue: 182
spec: spec/2026-12-18-182-dirty-worktree-patches.md
coders:
  1: codex   # heavy and long (capture and comparison); the owner asked for Codex and agy as coders
  2: agy     # independent of step 1 (its own module and test file); the owner asked for agy as a coder
  4: codex   # heavy and long (the confirm phases); a fresh read costs less than carrying it
  5: codex   # heavy and long (crash recovery); owner moved it from the manager on 2026-12-18
  6: agy     # docs edits only; the owner asked for agy as a coder (the manager files the issue)
tiers:
  1: "heavy — byte-exact capture of uncommitted work, before a forced deletion"
  2: "heavy — the process check guards a forced deletion; /proc edge cases"
  3: "standard — schema, flag and preview wiring, with regression tests"
  4: "heavy — irreversible --force removal, batch barrier, durability"
  5: "heavy — crash recovery and concurrency"
  6: "standard — three docs files (over the light limit), checked by npm run check and a read"
reviewers:
  - codex-plan  # plan reviewer (team policy)
  - agy-plan    # the owner asked for agy reviews too
  - agy-diff    # diff review of the Codex steps (1, 4)
  - codex-diff  # diff review of the agy and manager steps (2, 3, 5, 6)
files:
  - plan/2026-12-18-182-dirty-worktree-patches.md
  - src/worktree-patches.ts
  - src/process-scan.ts
  - src/worktrees.ts
  - src/commands.ts
  - src/cli.ts
  - test/worktree-patches.test.ts
  - test/process-scan.test.ts
  - test/worktrees.test.ts
  - test/cli.test.ts
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: opt-in removal of dirty agent worktrees, with the work saved as patches first

**Gate.** Implementation starts after PR #186 (#183) is merged and this branch is rebased onto `main`. Every
step builds on #186's `cleanConfirmed`, `putBackFile`, `acquireLock` and `ownerState`.

## Summary of approved decisions (spec, approved fd8c3db)

**Owner decisions.**
- Refuse while a same-uid process holds the tree (cwd, root, an fd, or a writable mapping), or when
  `/proc` can't tell. Other users' processes, and same-uid processes the kernel won't let us inspect
  (EACCES or EPERM on their `cwd`, `root`, `fd` or `maps`: non-dumpable, extra capabilities, another user
  namespace), are not seen. The owner confirmed this on 2026-12-18, and widened it from non-dumpable only
  during step 2 ("Skip and document").
- Refuse ignored files.
- Keep the patches until the owner deletes them.
- The flag is `--include-dirty`.

**Default unchanged.** Without the flag, everything is byte-identical, including ignored-only trees, which
go to a follow-up issue. `--include-dirty` with `--confirm` is a usage error.

**What is saved:** index entries (stage 0), and every non-ignored file with its git type and mode
(100644, 100755, 120000) and its bytes.
- **Not saved:** other permission bits, ownership, timestamps, empty folders.
- **Refused:**
  - unmerged entries;
  - assume-unchanged or skip-worktree entries;
  - gitlinks or `.gitmodules`;
  - any `.git` below the root;
  - FIFOs, sockets and devices;
  - ignored files;
  - a patch over 64 MiB.

**Locations.**
- The journal folder, the patch folders and every comparison scratch folder must resolve (`realpath` of the
  nearest existing parent) outside every tree in the batch. Otherwise refuse with `state directory inside a
  worktree`.
- Scratch folders go under `<stateDir>/worktree-patches/.scratch-<uuid>`, never inside the source tree.

**Capture environment.** `gitEnv()` (`src/git-env.ts`); the `GIT_SAFE` argument array from
`src/policy.ts`, passed before the subcommand; `LC_ALL=C`; `GIT_OPTIONAL_LOCKS=0`; `GIT_NO_LAZY_FETCH=1`;
and
`-c core.quotePath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false -c color.ui=false
-c diff.external= -c core.fsmonitor=false`. Also:
- `GIT_OBJECT_DIRECTORY=<tmp>/objects`, `GIT_ALTERNATE_OBJECT_DIRECTORIES=<common_dir>/objects`;
- `GIT_INDEX_FILE` pointing at a copy of `<gitDir>/index`, with its atime and mtime kept;
- spawn with stdout streamed to a file, never `git()`.

**Capture.**
1. `staged.patch` is `git diff --cached --binary --full-index --no-ext-diff --no-textconv --no-color
   --no-renames HEAD`, against the copy.
2. `git ls-files -z -o --exclude-standard`, then
   `git add --intent-to-add --pathspec-from-file=- --pathspec-file-nul` on the copy.
3. `worktree.patch` is `git diff` with the same flags.

**Comparison.** It uses the whole capture environment, including the temporary object store, so
`git apply --index` writes its blobs there and never into `<common_dir>/objects`. On top of that it sets
`GIT_DIR=<gitDir>`, `GIT_WORK_TREE=<scratch>/tree` and `GIT_INDEX_FILE=<scratch>/index`. The real side is
the original index copy from before the intent-to-add step, and the real tree.
1. `read-tree HEAD`, `checkout-index -a`;
2. `apply --index --binary --whitespace=nowarn staged.patch`, then
   `apply --binary --whitespace=nowarn worktree.patch` (each skipped if empty);
3. `ls-files -s -z` equal;
4. a walk of both trees, excluding only the root `.git`: the same file and symlink paths, git type, exec
   bit, link target and bytes.

Any difference refuses.

**Refusal rules** (`refusals`, in this order, with these reasons):
1. `unmerged entries`: `git ls-files -u -z` is not empty.
2. `index flags`: `git ls-files -v -z` has a lowercase tag (assume-unchanged) or `S` (skip-worktree).
3. `submodules`: an index entry with mode 160000, or `.gitmodules` exists.
4. `nested repository`: a `.git` file or folder anywhere below the root.
5. `special file`: a FIFO, socket or device anywhere in the tree.
6. `ignored files`: `git ls-files -z -o -i --exclude-standard` is not empty.
7. `too large to save`: either patch over 64 MiB (checked during capture).
8. `work can't be saved exactly`: the comparison failed.

**O3 case matrix** (each must round-trip):
- staged only, unstaged only, partly staged (the same file with different staged and unstaged edits);
- untracked text, untracked binary, untracked symlink;
- an executable bit added and one removed;
- a same-size edit, with the index mtime kept;
- an empty staged half, an empty worktree half;
- non-ASCII and space-containing names;
- a patch over 1 MiB.

**Token kinds.**
- `remove-dirty {run_id, path, sha256, head, reason, staged_sha256, worktree_sha256}`.
- `recover {journal: "confirm-<uuid>", sha256}`.
- A preview that finds an open journal emits only `recover` items, and prints `recover first, then preview
  again`.
- **Confirm of `recover` items:**
  - a token mixing `recover` with other kinds is refused before anything changes;
  - `journal` must match `^confirm-[0-9a-f-]{36}$`;
  - the journal's sha256 is checked again under its lease;
  - each journal is handled independently: one that is busy, changed or failing is reported, and the
    others go on.
- **Confirm of `remove-dirty` items, in Phase 1:**
  - the fresh `stagedSha256` and `worktreeSha256` must equal the token's;
  - `checkWorktreeIdentity` gets `{gitDir, head: item.head}`, both at `from` and, after the move, at `to`.
    Both arguments are optional in #186, and omitting them skips the check.

**Journal.** Only a confirm with at least one `remove-dirty` item gets one:
`<stateDir>/worktree-patches/confirm-<uuid>/journal.json`.
- Claim paths are computed before the journal is published (one claim uuid per confirm, as #186 does).
- It lists every item in the confirm, with fields by kind:
  - all items: `kind`, `run_id`, `recordPath`, `claimPath`, `path`;
  - `remove` and `remove-dirty`: also `common_dir`, `gitDir`, `branch`, `marker`;
  - `remove-dirty`: also `to` and its patch subfolder;
  - drops: no `gitDir`, because their tree and even their repository may be gone.
- It also holds the owner's pid and start_time.
- Durability: temp file, fsync, rename, fsync the folder; and fsync each new folder and its parent.
- Markers: `removing-<run_id>`, then `done`.
- It never goes in `prune-owners`, and `runs prune` never touches `worktree-patches/`.

**Confirm.**
- **Phase 1:** checks, process scan, patches, the token digest match, comparison, journal, then claims. On
  failure: put back, release, and delete the folder only if every claim went back.
- **Phase 2a:** move each dirty item to `to`, then rerun identity (`gitDir` and `head`), refusals, process
  scan and comparison.
- **Rollback, after any Phase 2a failure:**
  1. move every moved tree back, in reverse order. `git worktree move` refuses an occupied destination,
     and an occupied `from` is reported, not replaced;
  2. check the identity at `from`;
  3. put every claim back (dirty, clean, drop);
  4. release the locks this confirmer took;
  5. write `done` only if all of that succeeded. Otherwise leave the journal open and report each
     outstanding item.
- **Phase 2b:** `removing-<id>`, `remove --force`, `branch -d`, unlink the claim; then the clean items and
  drops; then `done`.

**Recovery.** `acquireLock(journal folder)` first. The owner must be `gone`. Then `acquireLock(gitDir)`
per item while it exists. `verified at X` means `checkWorktreeIdentity` with the journal's `gitDir` matches
at X (marker, branch and common dir).

The rules are evaluated per item, in this order; the first that matches wins.

1. **Claim absent and record present:** nothing to do.
2. **`remove-dirty` item, `removing-<id>` present.** The patches were verified and fsynced before the
   marker, so finishing the removal is safe:
   - **a.** tree verified at `to` → `git worktree remove --force -- <to>`, then unlink the claim;
   - **b.** `to` exists but isn't verified → report `unexpected folder at <to>`, keep the journal open.
     Never delete it;
   - **c.** `to` absent, and a folder under `<common_dir>/worktrees/` has a `gitdir` file naming `<to>/.git`
     and a marker equal to the journal's → delete that folder, then unlink the claim;
   - **d.** `to` absent, and no such registration → unlink the claim.
3. **`remove-dirty` item, no marker:**
   - **a.** tree verified at `from`, `to` absent → `putBackFile`;
   - **b.** tree verified at `to`, `from` absent → `git worktree move <to> <from>`, verify at `from`, then
     `putBackFile`;
   - **c.** tree verified at `to`, `from` taken → report `original path taken; worktree kept at <to>`, keep
     the journal open.
4. **`remove` item:**
   - tree verified at `path` → `putBackFile`;
   - tree absent and not listed by git → unlink the claim.
5. **Drop item:** unlink the claim.
6. **Anything else:** report, keep the journal open.

`left` from `putBackFile` keeps the journal open. `done` comes only when every item finished, and then the
journal lock is released.

`left` from `putBackFile` keeps the journal open. `done` comes only when every item finished.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Without the opt-in, worktree clean behaves exactly as today | worktrees tests: default output byte-identical; ignored-only tree as today; `--include-dirty --confirm` refused; clean token on a now-dirty tree refuses | pre-merge |
| O2 The preview lists dirty trees and the token binds opt-in and content | worktrees tests: counts shown, a changed byte refuses, an edited item refuses, a mixed batch with a changed last item removes nothing | pre-merge |
| O3 Patches saved privately and durably, and they restore exactly | worktree-patches tests: the case matrix round-trips, 0600/0700 modes, restore.md, a >1 MiB patch, runs prune keeps them | pre-merge |
| O4 No object is added to the repository's object store | worktree-patches tests: object listing identical before and after; a partial clone refuses without fetching | pre-merge |
| O5 Unsaveable trees are kept with a reason | worktree-patches, process-scan and worktrees refusal tests | pre-merge |
| O6 A crash after the move never strands work, record or lock, and never overwrites a replacement | worktrees crash and recovery tests (kill points, table rows, lease takeover, lock race) | pre-merge |
| O7 Tests cover O1-O6 with real git | `npm run check`, and the red runs on the #186 code | pre-merge |

## Steps

1. **`src/worktree-patches.ts` and `test/worktree-patches.test.ts`.** Export:
   - `refusals(tree, gitDir, commonDir)` → a reason or undefined;
   - `capture(tree, gitDir, commonDir, outDir)` → `{staged, worktree, stagedSha256, worktreeSha256,
     counts}`, with the 0600 files written durably;
   - `compare(tree, gitDir, commonDir, patchDir)` → ok or a reason;
   - `fsyncPublish(path, bytes)`, `fsyncDir(path)`;
   - `writeRestoreMd(patchDir, {head, branch, path})`.

   Tests in temp repos with real git cover:
   - the whole O3 case matrix in the summary;
   - O4, through the helper: the object listing, and a partial clone missing an object, which refuses
     without fetching. Step 4 repeats O4 through preview and confirm;
   - every refusal rule, with its exact reason;
   - CRLF under `core.autocrlf=true` and a clean filter, each with a case that fails the comparison beside
     one that round-trips;
   - a stubbed size cap;
   - the real index bytes and the tree left untouched when a comparison fails.

   → verify by `node --test test/worktree-patches.test.ts`, and `npm run check`.
   Deps: #186 merged and rebased.
   Traps:
   - spawn git with `{stdio: ["pipe", fd, "pipe"]}` streaming;
   - `env` built from `gitEnv()` plus the variables above (`src/git-env.ts`, `src/policy.ts` GIT_SAFE);
   - never `git()`;
   - do not touch `snapshot()`;
   - tests must not depend on the global git config: set `HOME` to a temp dir and `GIT_CONFIG_NOSYSTEM=1`.
   Skills: none.

2. **`src/process-scan.ts` and `test/process-scan.test.ts`.**
   `scanTree(path, {procRoot = "/proc", uid})` returns `{ok}`, `{refuse: "in use by a process"}` or
   `{refuse: "cannot check processes"}`:
   - check the platform first: not Linux, or `process.getuid` undefined, refuses. Then
     `uid ??= process.getuid()`, which is optional in @types/node;
   - resolve `path` with `realpath`;
   - `<procRoot>/self/mountinfo`: find the `/proc` mount; its options containing `hidepid=` with any
     value but `0` or `off`, or `subset=pid`, refuse;
   - a missing `<procRoot>` or `mountinfo` refuses (`cannot check processes`). That is distinct from a pid
     that vanishes mid-scan;
   - for each pid owned by `uid`, read `cwd`, `root`, `fd/*`, and the writable lines of `maps`;
   - strip `" (deleted)"`, and match a path equal to the tree or inside it;
   - skip ENOENT and ESRCH (the process exited); skip EACCES and EPERM on a pid's `cwd`, `root`, `fd` or
     `maps` (not inspectable, not seen); any other error refuses, and so does a `<procRoot>` that can't
     be listed;
   - refuse when the platform is not Linux.

   Tests:
   - real children: a cwd inside the tree, an open fd, and a writable `mmap` with its fd closed (through a
     small helper child script);
   - a fake `procRoot` for `hidepid=2`, `hidepid=invisible`, `subset=pid`, an accepted `hidepid=0`, a
     missing procfs, EACCES on a same-uid process (skipped, so a clean scan), a `<procRoot>` that can't be
     listed (refuses), and a vanishing pid.

   → verify by `node --test test/process-scan.test.ts`, and `npm run check`.
   Deps: #186 merged and rebased. Not step 1, so it runs in parallel.
   Traps:
   - no native addons;
   - Node can't `mmap`, so the writable-mapping child is `python3 -c` with the `mmap` module. CI's
     ubuntu runner and p620 both have python3, so the test must run there: skip only when `python3` is
     absent, and fail if `CI` is set and it is absent.
   Skills: none.

3. **Token kinds, the preview and the flag.**
   - `src/worktrees.ts`: the `remove-dirty` and `recover` schemas in `worktreeCleanItemSchema`.
   - `cleanWorktrees({..., includeDirty})`: a dirty tree that is otherwise eligible runs `refusals`,
     `scanTree`, then `capture` into a temp folder and `compare`. It emits `would remove (dirty: n staged,
     m unstaged, k untracked)` and a `remove-dirty` item.
   - Open journals: emit only `recover` items.
   - `CleanEntry.outcome` gains `would remove (dirty)` and `would recover`.
   - `src/cli.ts` and `src/commands.ts`:
     - `--include-dirty`, and a usage error with `--confirm`;
     - print the `recover` items and the `recover first, then preview again` line;
     - `worktreeCommand`'s preview summary and confirm totals (#186 `src/commands.ts`, which counts only
       `kind === "remove"`) count `remove-dirty` and `recover` items too.

   → verify by worktrees and cli tests for O1, the O2 preview cases, and the usage error. For O1, the test
   builds a fixed set of trees, then compares the default preview's `entries` and the item fields with the
   token uuid and timestamps masked. It checks them against expected values written in the test, which were
   taken by running the #186 code once while writing this step.
   Deps: 1, 2.
   Traps:
   - keep the #178 token format and the printing for existing kinds;
   - the default path must not call `capture`.
   Skills: none.

4. **Confirm phases for `remove-dirty`.** In `cleanConfirmed`, follow the summary's Phase 1, 2a and 2b
   exactly:
   - the journal is published before any claim;
   - the patch folders go under `<stateDir>/worktree-patches/confirm-<uuid>/<run_id>/`;
   - `to` is `<parent>/.agent-mcp-removing-<run_id>-<uuid>`;
   - after the move, `checkWorktreeIdentity` runs on a record copy with `path: to`;
   - rollback follows the stated rules;
   - the output gains each patch folder.

   - `CleanConfirmResult.removed` entries gain `patches?: string` (the patch folder), and `src/commands.ts`
     prints it.

   Add hooks to `CleanConfirmHooks` for the tests, each called with the item's `run_id`:
   - `afterJournal`;
   - `afterClaim`;
   - `afterMove`;
   - `duringMoveBack` (after the first moved-back item, before the next);
   - `afterRemoving` (after the marker, before `remove --force`);
   - `afterRemove` (after `remove --force`, before the claim unlink).

   Tests:
   - O2: a changed byte; an edited item; a mixed batch whose last dirty item changed, so nothing is removed
     and the new folders are gone;
   - O3 end to end: the folder modes, `restore.md` holding the base `HEAD`, and a restore into a fresh
     worktree equal to the original (index entries compared too, root `.git` excluded);
   - O4 through preview and confirm, with untracked binaries;
   - a `HEAD` change that leaves file bytes unchanged refuses;
   - a state directory inside a tree in the batch refuses (reached through a symlink);
   - a mixed batch with a drop whose repository is gone;
   - a failure on the second move: the first moves back, every claim returns, and `done` is written;
   - a failed put-back during rollback: the journal stays open;
   - the post-move cwd and open-fd cases (a child started in the `afterMove` hook);
   - O5 after the move: an ignored file added in the `afterMove` hook refuses, and the tree moves back
     intact;
   - `runs prune` keeps `worktree-patches/`.

   → verify by `node --test test/worktrees.test.ts`, and `npm run check`.
   Deps: 3.
   Files: `src/worktrees.ts`, `src/commands.ts`, `test/worktrees.test.ts`, `test/cli.test.ts`.
   Traps:
   - `git worktree move` refuses a locked worktree (`git worktree lock`): refuse with that reason;
   - every `rm` of a patch folder happens only after its claims went back;
   - `putBackFile` from #186 returns `{left}`.
   Skills: none.

5. **Recovery.** `recover` items run the summary's recovery: the journal lease with `acquireLock`, the
   owner check with `ownerState`, the per-item `acquireLock(gitDir)`, the table, and `done`. Tests:
   - each kill point through every step 4 hook (`process.exit` in a child), then preview and confirm recover
     it;
   - every rule of the recovery list from a seeded state on disk, 2a to 2d and 3a to 3c included;
   - two recoverers started at once on the same journal: one works, the other skips;
   - a mixed `recover` and `remove` token, refused before any change;
   - an edited journal (sha mismatch), skipped while the other journals run;
   - a mixed batch killed after the first dirty move: every record comes back;
   - a seeded "folder gone, registration left after `removing`" state;
   - a recoverer killed after taking the lease, finished by a third process;
   - an ordinary `acquireLock` racing recovery;
   - a replacement at `from`, never overwritten;
   - `runs prune` between the crash and the recovery;
   - a live owner, skipped;
   - `putBackFile` returning `left`, which keeps the journal open.

   → verify by `node --test test/worktrees.test.ts`, and `npm run check`.
   Deps: 4.
   Files: `src/worktrees.ts`, `src/commands.ts`, `test/worktrees.test.ts`.
   Traps: crash tests use child processes (`node --import` with the test helpers), not in-process throws
   alone, so the locks really have dead owners.
   Skills: none.

6. **Docs.** The manager first files the follow-up issue "worktree clean: ignored-only trees are removed by
   default" (`gh` isn't available to delegated workers), and comments its number on #182. agy then does the
   docs edits:
   - `docs/tools.md`: the flag, the refusal reasons, the patch folder layout, restoring with
     `git apply --index` and then `git apply`, and recovery.
   - `docs/security.md`: the process-scan limits (other uids, same-uid processes we can't inspect, the last window), the
     object-store guarantee, and what is not saved.
   - `CHANGELOG.md`: an entry, linking the follow-up issue.

   → verify by `npm run check` and `grep` for the issue number (manager).
   Deps: 5.
   Traps: none.
   Skills: none.

## Post-merge

1. On p620, with a real agent worktree holding staged, unstaged and untracked work:
   1. copy it aside;
   2. `agent-mcp worktree clean --include-dirty`, then `--confirm <token>`;
   3. restore the patches into a fresh worktree at the same base, using the commands in `restore.md`;
   4. the restored tree matches the copy: `git diff --no-index` on the working files, excluding the root
      `.git` pointer, and `git ls-files -s` in both;

   This is the closure check for #182 (the spec's post-merge verification), on top of O7's automated
   coverage. Record the result on #182, then close it.
2. Deploy through nixos_config as usual (p510 only with the owner's OK).

## Tests

- `npm run check` passes.
- The red evidence: the new test files fail on the #186 code (the module is missing, the flag unknown).

## Rollback

Revert the PR. Patch folders already written stay in `<stateDir>/worktree-patches/` and are harmless. A
journal left open would then be ignored by the old code: run the new code's recovery before reverting, or
restore by hand from `journal.json`.

## Deviations

- Step 4: confirm also refuses a dirty run id whose patch folder name would collide with `done` or a `removing-*` marker in the journal folder (Codex run c3f109bf).
- Step 3: the dirty entry prints as `would remove (dirty) <path> (n staged, m unstaged, k untracked)`, the existing `outcome path (why)` shape. An open journal is offered for recovery with or without `--include-dirty`, since only a dirty confirm creates one. Until steps 4 and 5 land, `cleanConfirmed` refuses `remove-dirty` and `recover` items (`this version can't confirm dirty removals yet`), so they're never silently skipped. Seven existing test lines narrow on `"path" in item`, because `recover` items have no path.
- Step 2: agy's run 684b0117 (gemini-4-neon-medium) stopped on a wrong spec premise: 23 same-uid processes on p620 deny `/proc` access, only 7 of them non-dumpable. The owner chose to skip them ("Skip and document"); the spec and plan were revised and re-approved (34a29ec, 3271165, 48be640). The manager finished the step on agy's code: the skip rule, two tests, and synchronous `/proc` reads. p620 has 5,274 same-uid processes with 2.6 million fds; one `await` per fd made a scan take about 63 s, sync reads take about 14 s.
- Step 1: the scratch comparison runs `git checkout-index -a -u`, not `-a`, so the temporary index records the checked-out files' stat data. Without `-u`, `git apply --index` rejected valid staged patches as not matching the index (Codex run b929e02e).

## Evidence

- 1: `node --test test/worktree-patches.test.ts` → 13 pass, 0 fail (Codex run b929e02e, gpt-6.2-astra)
- 1: `npm run check` → exit 0, 917 pass, 0 fail
- 1 red: `node --test test/worktree-patches.test.ts` without src/worktree-patches.ts → ERR_MODULE_NOT_FOUND
- 2: `node --test test/process-scan.test.ts` → 13 pass, 0 fail (real children: cwd, open fd, writable mmap with fd closed; fake procRoot: hidepid=2/invisible, subset=pid, hidepid=0/off, missing procfs, an EACCES pid skipped with a later holder still found, an unlistable procRoot, a vanishing pid)
- 2: `npm run check` → exit 0, 930 pass, 0 fail
- 2 red: with the EACCES/EPERM skip disabled, `node --test --test-name-pattern="clean tree|skips a same-uid" test/process-scan.test.ts` → both fail with `cannot check processes` on p620
- 3: `node --test --test-name-pattern="#182" test/worktrees.test.ts` → 4 pass (O1 fixture equal to the #186 values; clean token on a now-dirty tree removes nothing; `--include-dirty` preview with counts and both digests; an open journal offers only `recover`)
- 3: `node --test --test-name-pattern="worktree clean" test/cli.test.ts` → 2 pass (`--include-dirty --confirm` exits 2; the recover lines)
- 3: `npm run check` → exit 0, 935 pass, 0 fail
- 3 red: the new tests against the pre-step src (`git checkout -- src`) → the dirty preview and open-journal tests fail; both O1 tests pass on old and new code
- 4: `npm run check` → exit 0, 941 pass, 0 fail (Codex run c3f109bf, gpt-6.2-astra)
- 4: `node --test --test-name-pattern="#182" test/worktrees.test.ts` → O3 restore with modes and index, O4 object listing, changed digest, edited item, state dir inside a tree, HEAD change, post-move cwd/fd/ignored/failed put-back, locked second move with a gone-repository drop: all pass; test/cli.test.ts `runs prune` keeps `worktree-patches/`
- 4 red: the same tests against the pre-step src → 7 fail (`this version can't confirm dirty removals yet`), the 3 unchanged-behaviour tests pass
- 5: `npm run check` → exit 0, 963 pass, 0 fail (Codex run bd9f91a2, gpt-6.2-astra)
- 5: test/worktrees.test.ts: a confirm killed in a child at each of the six hooks, then recovered (afterMove also: a mixed batch, `runs prune` between crash and recovery, a recoverer killed after the lease and finished by another process); seeded rows 1, 2a-2d, 3a-3c, 4 present/gone, 5, 6, `left`, a racing `acquireLock`; mixed/busy/changed/live journals; concurrent recoverers
- 5 red: `node --test --test-name-pattern="recover|seeded|killed" test/worktrees.test.ts` on the pre-step src → 22 fail, 1 unchanged test passes
- O6: the step 5 kill-point, seeded-row and lease tests above
- 6: agy run ee0a9013 → docs/tools.md, docs/security.md, CHANGELOG.md; `npm run check` → exit 0, 963 pass (agy's report; the docs-only diff leaves the step 5 run unchanged)
- 6: `grep -c "issues/190" CHANGELOG.md` → 1; follow-up issue #190 filed by the manager and linked on #182
- O2: test/worktrees.test.ts `#182 O2: --include-dirty previews a dirty tree with its counts and binds both patch digests` and `#182 a changed dirty binding refuses the whole batch before claiming` (changed byte, edited item, mixed batch: nothing removed, no new folders)
- O3: test/worktree-patches.test.ts (O3 case matrix round-trips, size cap); test/worktrees.test.ts restore end to end (0600/0700 modes, restore.md with HEAD, index equal); test/cli.test.ts `runs prune` keeps `worktree-patches/`
- O4: test/worktree-patches.test.ts object listing unchanged and partial clone refuses without fetching; test/worktrees.test.ts object listing through preview and confirm
- O5: test/worktree-patches.test.ts refusal rules; test/process-scan.test.ts; test/worktrees.test.ts post-move ignored/cwd/fd and `a state directory resolving inside another tree of the batch keeps dirty trees`
- O7: `npm run check` after the diff review fixes → exit 0, 968 pass, 0 fail; red runs recorded for steps 1-5 and the review fixes (5 new tests fail on the pre-fix src)
- O1: test/worktrees.test.ts `#182 O1: without --include-dirty the preview is what #186 printed` (expected values taken from main 5e963ac)

## Review triage

- codex-plan r1: 11 findings
- codex-plan r1 F1 the journal, patches and scratch weren't required to resolve outside the batch trees => fixed (Locations)
- codex-plan r1 F2 Phase 1 didn't compare fresh patch digests with the token; identity at to lacked gitDir and head => fixed (summary)
- codex-plan r1 F3 [blocker] overlapping recovery rows could force-delete an unverified folder at to => fixed (ordered rules 1-6, verified identity or registration required)
- codex-plan r1 F4 the rollback was unspecified => fixed (five ordered steps)
- codex-plan r1 F5 the journal required gitDir for drops => fixed (fields by kind; claim paths precomputed; journal only with a dirty item)
- codex-plan r1 F6 the recover-token consumer was underspecified => fixed (mixed token refused, name regex, sha recheck, independent journals)
- codex-plan r1 F7 the mountinfo predicate and the getuid guard were missing => fixed (step 2)
- codex-plan r1 F8 the O3 case matrix and the comparison environment were missing; O4 needs the entry points => fixed (summary; steps 1 and 4)
- codex-plan r1 F9 the hooks couldn't reach every crash point; the mmap test could be skipped silently => fixed (six hooks; python3 required in CI)
- codex-plan r1 F10 O7 had two rows; the p620 check must compare index entries => fixed (one row; post-merge closure check)
- codex-plan r1 F11 the O1 fixture, the step files, the commands.ts totals and step 6's tier => fixed (masked expected values; Files lines; totals; standard)
- agy-plan r1: 7 findings
- agy-plan r1 F1 the comparison omitted the capture environment and would write objects => fixed (summary)
- agy-plan r1 F2 the state directory location check was missing => fixed (Locations)
- agy-plan r1 F3 commands.ts totals, CleanEntry and CleanConfirmResult fields, and the recover message => fixed (steps 3 and 4)
- agy-plan r1 F4 hooks and tests missing for move-back, post-removal, concurrent recoverers and the seeded table => fixed (steps 4 and 5)
- agy-plan r1 F5 [blocker] the recovery table had no precedence and no registration check => fixed (ordered rules 2c)
- agy-plan r1 F6 duplicate O7 row; optional getuid; mountinfo rule; ls-files -v and refusal texts; GIT_SAFE is an argument array => fixed
- agy-plan r1 F7 agy can't file issues => fixed (the manager files the issue)
- agy-diff r1: 4 findings
- agy-diff r1 F1 [blocker] a rollback that couldn't move a tree back still put its claim back, so recovery rule 1 wrote `done` with the tree stranded at `to` => fixed (rollback keeps the stranded tree's claim; rule 1 refuses a `remove-dirty` item whose `to` exists; test `#182 a rollback that can't move a tree back ...`)
- agy-diff r1 F2 rollback checked HEAD at `to`, so a HEAD change stranded the tree => fixed (rollback verifies `gitDir` only; test `#182 a HEAD change after the move rolls the tree back to its path`)
- agy-diff r1 F3 Phase 2b wrote `done` before releasing locks => fixed (locks released first; `done` only without left claims or locks)
- agy-diff r1 F4 confirm scratch folders sit inside `confirm-<uuid>/`, not `worktree-patches/.scratch-<uuid>` => rejected: still under `<stateDir>/worktree-patches/`, outside every tree, and removed afterwards; the Locations rule is met
- codex-diff r1: 5 findings
- codex-diff r1 F1 an unreadable journal was treated as absent, so the preview offered removals => fixed (only ENOENT is absent; test `#182 an unreadable journal stops the preview ...`)
- codex-diff r1 F2 the preview checked the state directory only against the tree being captured => fixed (checked against every tree in the batch; test `#182 a state directory resolving inside another tree ...`)
- codex-diff r1 F3 a newline in a mapped path is written `\012` and was missed => fixed (decoded form checked too; test `#182 scanTree decodes a newline ...`)
- codex-diff r1 F4 docs/security.md overstated what is refused and omitted the restore limits; the CHANGELOG said the preview recovers => fixed (security.md and CHANGELOG reworded)
- codex-diff r1 F5 Evidence lacked O2-O5 and O7 lines => fixed (Evidence)
