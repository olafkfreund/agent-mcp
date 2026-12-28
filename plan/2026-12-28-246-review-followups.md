---
status: draft
issue: 246
spec: spec/2026-12-28-246-review-followups.md
# coders: none. Steps 1 to 3 build on each other, and the manager has the code at hand.
tiers:
  1: "heavy — takes entries out of a worktree and deletes them"
  2: "heavy — puts entries back after a failure or a crash"
  3: "heavy — decides whether a confirmed recovery may run"
  4: "heavy — which folder a run's MCP servers and skills are trusted from"
  5: "standard — one size check and one test"
  6: "light — docs and changelog"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - intent/2026-12-28-246-review-followups.md
  - spec/2026-12-28-246-review-followups.md
  - plan/2026-12-28-246-review-followups.md
  - src/worktrees.ts
  - src/worktree-patches.ts
  - src/backends/claude.ts
  - src/config.ts
  - src/label-transfer.ts
  - test/**
  - docs/**
  - CHANGELOG.md
dependencies: []
---

# Plan: recovery and cleanup keep what they should, and a Claude run reads the right config folder

"Links" are the links agent-mcp placed that git shows as untracked (`placedLinks()`, `src/worktrees.ts:457`). Cleanup takes
them out before `git worktree remove`. Ignored links and copies are not touched.

**Decisions carried over from the spec**

- A link's folder is opened once, checked through `/proc/self/fd/N`, and used only through that handle. macOS has no such path,
  so `clean` keeps a worktree with links there, and recovery names the missing ones.
- A link is not deleted by name. It is renamed into a private folder (0700) beside the worktree,
  `.agent-mcp-links-<run id>-<journal id>`, checked there, and deleted only if it is the link agent-mcp placed.
- Putting back never replaces anything, goes through the whole list, and names what it could not do. In that case the saved
  list and the claim stay, so the next `worktree clean` offers the recovery again.
- A recovery token covers the saved lists and the private folders as well as the journal.
- The journal and the saved list keep their format.

**Order on disk.** Saved list, then private folder, then one rename at a time. At the end: private folder first, then the saved
list. So a private folder always has its list.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 putting links back never writes outside the worktree | step 1 and 2 tests with a folder swapped before the removal, the undo and a recovery | pre-merge |
| O2 cleanup removes only a link that agent-mcp placed; a file that took its place survives | step 1 tests with a file and a folder in a link's place | pre-merge |
| O3 after an interrupted cleanup every link is put back or named, also when one fails | step 2 tests: three links with the first one failing, and a crash at four points | pre-merge |
| O4 a recovery that would do something other than its preview is refused | step 3 tests | pre-merge |
| O5 a Claude run reads its MCP servers from the folder Claude itself uses | step 4 tests | pre-merge |
| O6 label import refuses a first line over the limit in bytes, and a test notices when polling stops cleaning up | step 5 tests | pre-merge |

## Steps

1. Taking links out: `src/worktree-patches.ts` (beside `parentInTree()`, :52) and `src/worktrees.ts:1392` to `:1430` → verify by new
   tests in `test/worktrees.test.ts`
   - `inFolderOf(tree, path, act)`: opens the folder with `O_DIRECTORY | O_NOFOLLOW`, compares the target of `/proc/self/fd/N` with
     the real path of the tree plus the folder's name, and calls `act` with the `/proc` path. It always closes the handle.
   - Per link: rename into the private folder under its number in the list, compare its target, delete it there. Anything else,
     or any error, ends the loop and goes to the undo of step 2.
   - New hooks for the tests: before each rename, and after each rename.
   - Not Linux: `previewOne()` (:738) answers "kept (links git shows as untracked; ignore them or remove them by hand)" and issues no
     item, and confirm checks the same before it writes the list.
   Deps: none
   Traps: read `process.platform` at call time, so a test can switch it. `/proc/self` is the process of the caller, so only Node's
   own file calls may use the path, never a git child. The journal id is the part after `confirm-`. A worktree in another
   mount than its links gives `EXDEV`: undo, and keep the worktree. The search for worktrees without a record (:575) must not
   list the private folder.
   Skills: none
2. Putting links back: one function for the undo (`src/worktrees.ts:1412`) and for recovery (`putLinksBack()`, :989) → verify by new
   tests in `test/worktrees.test.ts`
   - For each link in the list, through `inFolderOf()`:
     - The private folder holds it: put it back with `putBackFile()` if the place is free. If the place is taken, delete our own
       link, but leave a foreign entry there and name its path. A foreign folder always stays and is named.
     - It is in neither place: create the link. If something else stands in its place, leave that.
   - Collect the problems; do not stop at the first. No problems: remove the empty private folder, then the list, then put the
     record back. Problems: keep list, private folder and claim (`leftClaims`), and report each path once.
   - The message no longer says to delete the list. It says to repair the folder and run `worktree clean` again.
   - Recovery when the worktree is gone (`discard`, :1005): remove the private folder if empty, else keep it and name it.
   Deps: 1
   Traps: `putBackFile()` uses `link()`, which on Linux links the symbolic link itself, not its target. Saved lists written by 0.3.0
   and 0.3.1 have no private folder. The journal is deleted only when no claim is left (:1448). A recovery that fails must
   not write `done`. The undo runs while the journal's owner is alive, so its recovery is only offered once that process
   has ended.
   Skills: none
3. The recovery token: `previewRecoveries()` (:925) and `recoverJournals()` (:1061) → verify by new tests in `test/worktrees.test.ts`
   - One digest function for both: the journal's bytes, and for each `remove` item its saved list's bytes and the names in its private
     folder. With neither present the digest is that of the journal alone, as today.
   - At confirm it is computed inside the recovery lock, before anything changes.
   Deps: 1, 2
   Traps: frame each part with its length or run id, so two different states cannot give the same bytes. A list that cannot be
   read must make the preview say "kept", not throw for all other journals.
   Skills: none
4. Config folders: `src/backends/claude.ts:204`, `src/config.ts:16` and `:18` → verify by new tests in `test/claude.test.ts` and
   `test/config.test.ts`
   - Add `/.claude.json` and `/skills` as text when the folder comes from `CLAUDE_CONFIG_DIR` or `CODEX_HOME`.
   Deps: none
   Traps: relative folders must still be refused for skills (`src/config.ts:25`, `test/config.test.ts:350`). Check that the code that
   reads a skill below the folder does not collapse the path again.
   Skills: none
5. `src/label-transfer.ts`: refuse a first line of `MAX_RECORD` bytes or more, where the first line is read; and a test in
   `test/server.test.ts` for the poll at `src/server.ts:679` → verify by both tests
   Deps: none
   Traps: leave the limit in `linesOf()` (:57) alone: a data line that is long only in bytes is accepted today when it is short once
   rebuilt. The poll test must run a real `until: "any"` poll that ends without a finish notice.
   Skills: none
6. `docs/tools.md` (:966 to :980, :1032 to :1050), `docs/config.md`, `CHANGELOG.md` → verify by `node --test test/package.test.ts`
   Deps: 1, 2, 3, 4, 5
   Traps: say what macOS users must do. Describe behaviour, not how to provoke the old one.
   Skills: none

## Post-merge

None. It ships as 0.3.2 together with #244 and #245, which is a task of its own.

## Tests

- Crash points, with the present `killConfirm` helper: after the list is saved, after a rename, after the check, after the last link.
- Each test reads the entries back: content for files, target for links.
- Journals of 0.3.0 and 0.3.1 as fixtures.
- Each test of a changed behaviour fails on the old code first. The poll test guards code that is right; it is shown to fail with
  the clean-up call taken out.
- `npm run lint`, both type checks and the full suite in three parallel parts with TMPDIR in `/dev/shm`: no failures.

## Rollback

Revert the merge commit. First run `worktree clean` with the new version if a cleanup was interrupted, because an older version
does not know the private folder.

## Deviations

None yet.

## Evidence

None yet.

## Review triage

None yet.
