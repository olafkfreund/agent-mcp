---
status: draft
issue: 182
spec: spec/2026-12-18-182-dirty-worktree-patches.md
coders:
  1: codex   # heavy and long (capture and comparison); the owner asked for Codex and agy as coders
  2: agy     # independent of step 1 (its own module and test file); the owner asked for agy as a coder
  4: codex   # heavy and long (the confirm phases); a fresh read costs less than carrying it
  6: agy     # independent docs step once 5 is done
tiers:
  1: "heavy — byte-exact capture of uncommitted work, before a forced deletion"
  2: "heavy — the process check guards a forced deletion; /proc edge cases"
  3: "standard — schema, flag and preview wiring, with regression tests"
  4: "heavy — irreversible --force removal, batch barrier, durability"
  5: "heavy — crash recovery and concurrency"
  6: "light — docs, changelog and one issue, with an existing check"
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
  `/proc` can't tell. Other users' processes and non-dumpable same-uid processes are not seen; the owner
  confirmed this on 2026-12-18.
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

**Capture environment.** `gitEnv()`, `GIT_SAFE`, `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0`,
`GIT_NO_LAZY_FETCH=1`, and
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

**Comparison.** In a scratch folder, with `GIT_DIR=<gitDir>`, `GIT_WORK_TREE=<scratch>/tree` and
`GIT_INDEX_FILE=<scratch>/index`:
1. `read-tree HEAD`, `checkout-index -a`;
2. `apply --index --binary --whitespace=nowarn staged.patch`, then
   `apply --binary --whitespace=nowarn worktree.patch` (each skipped if empty);
3. `ls-files -s -z` equal;
4. a walk of both trees, excluding only the root `.git`: the same file and symlink paths, git type, exec
   bit, link target and bytes.

Any difference refuses.

**Token kinds.**
- `remove-dirty {run_id, path, sha256, head, reason, staged_sha256, worktree_sha256}`.
- `recover {journal: "confirm-<uuid>", sha256}`.
- A preview that finds an open journal emits only `recover` items.

**Journal.** `<stateDir>/worktree-patches/confirm-<uuid>/journal.json` lists every item in the confirm.
For each item it holds `kind`, `run_id`, `recordPath`, `claimPath`, `common_dir`, `gitDir`, `branch`,
`marker` and `path`, plus `to` and its patch subfolder for dirty items. It also holds the owner's pid and
start_time.
- Durability: temp file, fsync, rename, fsync the folder; and fsync each new folder and its parent.
- Markers: `removing-<run_id>`, then `done`.
- It never goes in `prune-owners`, and `runs prune` never touches `worktree-patches/`.

**Confirm.**
- **Phase 1:** checks, process scan, patches, comparison, journal, then claims. On failure: put back,
  release, and delete the folder only if every claim went back.
- **Phase 2a:** move each dirty item to `to`, then rerun identity, refusals, process scan and comparison.
  If any fails, roll everything back.
- **Phase 2b:** `removing-<id>`, `remove --force`, `branch -d`, unlink the claim; then the clean items and
  drops; then `done`.

**Recovery.** `acquireLock(journal folder)` first. The owner must be `gone`. Then `acquireLock(gitDir)`
per item while it exists. The table:

| Item state on disk | Action |
|---|---|
| claim absent, record present | nothing |
| tree at `from`, `to` absent | `putBackFile` |
| tree at `to`, `from` absent | move back, check, `putBackFile` |
| tree at `to`, `from` taken | report, keep the journal open |
| `removing-<id>`, `to` exists or is listed | finish the removal (`remove --force`, or delete the matching `<common_dir>/worktrees/<name>`), unlink the claim |
| `removing-<id>`, `to` absent and not listed | unlink the claim |
| clean item, tree at `path` | `putBackFile` |
| clean item, tree absent and not listed | unlink the claim |
| drop item | unlink the claim |
| anything else | report, keep the journal open |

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
| O7 A real removal and restore on p620 matches the original | the manual check, recorded on #182 | post-merge |

## Steps

1. **`src/worktree-patches.ts` and `test/worktree-patches.test.ts`.** Export:
   - `refusals(tree, gitDir, commonDir)` → a reason or undefined;
   - `capture(tree, gitDir, commonDir, outDir)` → `{staged, worktree, stagedSha256, worktreeSha256,
     counts}`, with the 0600 files written durably;
   - `compare(tree, gitDir, commonDir, patchDir)` → ok or a reason;
   - `fsyncPublish(path, bytes)`, `fsyncDir(path)`;
   - `writeRestoreMd(patchDir, {head, branch, path})`.

   Tests in temp repos with real git cover the O3 case matrix, O4 (the object listing and a partial clone),
   the O5 refusals that depend on content (the list above, CRLF and filter cases with an observable
   mismatch beside a clean round trip, a stubbed size cap), and the real index and tree left untouched when
   a comparison fails.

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
   `scanTree(realPath, {procRoot = "/proc", uid = process.getuid()})` returns `{ok}`,
   `{refuse: "in use by a process"}` or `{refuse: "cannot check processes"}`:
   - check the `/proc` mount in `<procRoot>/self/mountinfo`;
   - for each pid owned by `uid`, read `cwd`, `root`, `fd/*`, and the writable lines of `maps`;
   - strip `" (deleted)"`, and match a path equal to the tree or inside it;
   - skip ENOENT and ESRCH; any other error refuses;
   - refuse when the platform is not Linux.

   Tests:
   - real children: a cwd inside the tree, an open fd, and a writable `mmap` with its fd closed (through a
     small helper child script);
   - a fake `procRoot` for `hidepid=2`, `subset=pid`, EACCES on a same-uid process, and a vanishing pid.

   → verify by `node --test test/process-scan.test.ts`, and `npm run check`.
   Deps: #186 merged and rebased. Not step 1, so it runs in parallel.
   Traps:
   - no native addons;
   - the mmap child can use `node -e` with `fs.openSync` plus a writable `Buffer` mapping. If Node can't
     `mmap`, use `python3 -c` with the `mmap` module, and skip the test with a message when it is missing.
   Skills: none.

3. **Token kinds, the preview and the flag.**
   - `src/worktrees.ts`: the `remove-dirty` and `recover` schemas in `worktreeCleanItemSchema`.
   - `cleanWorktrees({..., includeDirty})`: a dirty tree that is otherwise eligible runs `refusals`,
     `scanTree`, then `capture` into a temp folder and `compare`. It emits `would remove (dirty: n staged,
     m unstaged, k untracked)` and a `remove-dirty` item.
   - Open journals: emit only `recover` items.
   - `src/cli.ts` and `src/commands.ts`: `--include-dirty`, a usage error with `--confirm`, and printing
     `recover` items.

   → verify by worktrees and cli tests for O1 (default output byte-identical against a fixture captured on
   the #186 code before this step), the O2 preview cases, and the usage error.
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

   Add hooks `afterJournal`, `afterClaim`, `afterMove` and `afterRemoving` to `CleanConfirmHooks` for the
   tests. Tests:
   - O2: a changed byte; an edited item; a mixed batch whose last dirty item changed, so nothing is removed
     and the new folders are gone;
   - O3 end to end: the folder modes, `restore.md`, and a restore into a fresh worktree equal to the
     original;
   - O5 after the move: an ignored file added in the `afterMove` hook refuses, and the tree moves back
     intact;
   - `runs prune` keeps `worktree-patches/`.

   → verify by `node --test test/worktrees.test.ts`, and `npm run check`.
   Deps: 3.
   Traps:
   - `git worktree move` refuses a locked worktree (`git worktree lock`): refuse with that reason;
   - every `rm` of a patch folder happens only after its claims went back;
   - `putBackFile` from #186 returns `{left}`.
   Skills: none.

5. **Recovery.** `recover` items run the summary's recovery: the journal lease with `acquireLock`, the
   owner check with `ownerState`, the per-item `acquireLock(gitDir)`, the table, and `done`. Tests:
   - each kill point through the step 4 hooks (throw or `process.exit` in a child), then preview and
     confirm recover it;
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
   Traps: crash tests use child processes (`node --import` with the test helpers), not in-process throws
   alone, so the locks really have dead owners.
   Skills: none.

6. **Docs and follow-up.**
   - `docs/tools.md`: the flag, the refusal reasons, the patch folder layout, restoring with
     `git apply --index` and then `git apply`, and recovery.
   - `docs/security.md`: the process-scan limits (other uids, non-dumpable, the last window), the
     object-store guarantee, and what is not saved.
   - `CHANGELOG.md`: an entry.
   - File the follow-up issue "worktree clean: ignored-only trees are removed by default" and link it.

   → verify by `npm run check` and `gh issue view <n>`.
   Deps: 5.
   Traps: none.
   Skills: none.

## Post-merge

1. On p620, with a real agent worktree holding staged, unstaged and untracked work:
   1. copy it aside;
   2. `agent-mcp worktree clean --include-dirty`, then `--confirm <token>`;
   3. restore the patches into a fresh worktree at the same base, using the commands in `restore.md`;
   4. `git diff --no-index` against the copy shows no difference.

   Record the result on #182, then close it.
2. Deploy through nixos_config as usual (p510 only with the owner's OK).

## Tests

- `npm run check` passes.
- The red evidence: the new test files fail on the #186 code (the module is missing, the flag unknown).

## Rollback

Revert the PR. Patch folders already written stay in `<stateDir>/worktree-patches/` and are harmless. A
journal left open would then be ignored by the old code: run the new code's recovery before reverting, or
restore by hand from `journal.json`.

## Deviations

None yet.

## Evidence

## Review triage
