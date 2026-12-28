---
status: approved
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
  - src/server.ts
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

**Refinements of the spec, approved with this plan**

- **P1 (D1).** Where the worktree really is gets looked up once, before its identity is checked, and every folder is compared with
  that. Looking it up again later would follow a worktree folder that was itself swapped.
- **P2 (O1).** The promise covers a folder that is swapped. A folder that someone moves out of the worktree during a put-back takes its
  link along; the function looks again afterwards and names it as not put back.
- **P3 (D8).** The digest also covers what each entry in the private folder is: its kind, and a link's target or a file's inode, size
  and time. A name alone would hide a replacement.
- **P4 (D9).** Text alone is not enough, because the code that looks up and installs skills joins the path again
  (`src/policy.ts:550`, `src/install.ts:309`). One helper resolves the part up to the last `..` the way the system does. A path
  without `..` stays exactly as it is, so nothing changes for other users.
- **P5 (D11).** `serve()` gets an option for its waiter list, like the other options only code that imports it can set. Without it no
  test can see whether the poll cleaned up.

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
     the tree's real path from before the identity check (P1) plus the folder's name, and calls `act` with the `/proc` path. It always closes the handle.
   - Per link: rename into the private folder under its number in the list, compare its target, delete it there. Anything else,
     or any error, ends the loop and goes to the undo of step 2.
   - New hooks for the tests: before each rename, after each rename, and after each check before its deletion.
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
     - The private folder holds it: `putBackFile()`. It never replaces anything, and it finishes a put-back that a crash cut in half,
       when both names are the same file. If it reports the entry as left (another entry has the place, or it is a folder), the
       entry stays in the private folder, also when it is our own link, and its path is named.
     - It is in neither place: create the link. If something else stands in its place, leave that.
   - Collect the problems; do not stop at the first. No problems: remove the empty private folder, then the list, then put the
     record back. Problems: keep list, private folder and claim (`leftClaims`), and report each path once.
     Recovery throws at the end, because only a failure keeps the journal from being marked `done`.
   - The message no longer says to delete the list. It says to repair the folder and run `worktree clean` again.
   - Recovery when the worktree is gone (`discard`, :1005): remove the private folder if empty, else keep it and name it.
   Deps: 1
   Traps: `putBackFile()` uses `link()`, which on Linux links the symbolic link itself, not its target. Lists written by 0.3.1 have
   no private folder. 0.3.0 wrote no list at all, so there recovery restores the record only, as today, and cannot name links.
   Only a regular file counts as a list: in a 0.3.0 journal a patch folder could have that name. The journal is deleted only when no claim is left (:1448). A recovery that fails must
   not write `done`. The undo runs while the journal's owner is alive, so its recovery is only offered once that process
   has ended.
   Skills: none
3. The recovery token: `previewRecoveries()` (:925) and `recoverJournals()` (:1061) → verify by new tests in `test/worktrees.test.ts`
   - One digest function for both: the journal's bytes, and for each `remove` item its saved list's bytes and the entries of its private
     folder (P3). With neither present the digest is that of the journal alone, as today.
   - At confirm it is computed inside the recovery lock, before anything changes, and recovery then works from the list that was
     read for the digest, not from a second read.
   Deps: 1, 2
   Traps: frame each part with its length or run id, so two different states cannot give the same bytes. A list that cannot be
   read must make the preview say "kept", not throw for all other journals.
   Skills: none
4. Config folders: `src/backends/claude.ts:204`, `src/config.ts:16` and `:18` → verify by new tests in `test/claude.test.ts` and
   `test/config.test.ts`
   - One helper in `src/config.ts` for `CLAUDE_CONFIG_DIR` and `CODEX_HOME` (P4), used by `skillDirectory()` and the adapter. `runs.ts`,
     `install.ts` and `doctor.ts` get the right folder through `skillDirectory()` and need no change. A part that does not exist
     stays as written.
   - Tests compare what is read: the server definition, the skill's text through `resolveSkills()`, and the place where `install` puts
     its link. The folder the text alone would give holds different content.
   Deps: none
   Traps: `realpathSync()` removes `link/..` too; use `realpathSync.native()` (tested). Relative folders must still be refused for skills
   (`src/config.ts:25`, `test/config.test.ts:350`). The environment given to Claude stays as the user wrote it.
   Skills: none
5. `src/label-transfer.ts`: refuse a first line of `MAX_RECORD` bytes or more, where the first line is read; and a test in
   `test/server.test.ts` for the poll at `src/server.ts:679`, with the option of P5 → verify by both tests
   Deps: none
   Traps: leave `linesOf()` (:57) alone: data lines are checked in bytes already (:27), and counting pieces would be wrong when a
   character is split between them. The test's first line must be valid apart from its size. The poll test must run a real `until: "any"` poll that ends without a finish notice.
   Skills: none
6. `docs/tools.md` (:966 to :980, :1032 to :1050), `docs/config.md`, `CHANGELOG.md` → verify by `node --test test/package.test.ts`
   Deps: 1, 2, 3, 4, 5
   Traps: say what macOS users must do. Describe behaviour, not how to provoke the old one.
   Skills: none

## Post-merge

None. It ships as 0.3.2 together with #244 and #245, which is a task of its own.

## Tests

- Crash points, with the present `killConfirm` helper: after the list is saved, after a rename, after the check, after the last
  link. The middle of a put-back (both names on one file) is set up by hand, so `putBackFile()` needs no hook.
- Swaps: the link's folder, a folder above it, and the worktree's own folder.
- Each test reads the entries back: content for files, target for links.
- Journals of 0.3.0 (without a list, and with a patch folder of that name) and 0.3.1 as fixtures.
- Each test of a changed behaviour fails on the old code first. Where the old code lacks a hook, the copy used for that
  gets the hook at the same moment, so that the failure is a lost entry and not a hook that never ran. The poll test guards code that is right; it is shown to fail with
  the clean-up call taken out.
- `npm run lint`, both type checks and the full suite in three parallel parts with TMPDIR in `/dev/shm`: no failures.

## Rollback

Revert the merge commit. First run `worktree clean` with the new version if a cleanup was interrupted, because an older version
does not know the private folder.

## Deviations

- Step 4, P4 and D9: only `CODEX_HOME` goes through the helper. A check with the real programs showed that they differ. For
  `<dir>/link/..`, Codex follows the link, but Claude 2.1.358 drops `link/..` from the text and reads `<dir>`. For Claude
  the present `join()` was therefore already right, and the planned change would have read another folder than Claude does. Two
  tests pin both.
- After the diff review: the private folder is opened once and used through its handle, like the links' folders, and the identity
  check now gets the same resolved path that the links are taken from (P1 looked the path up separately).
- `src/install.ts:220` finds Codex's `config.toml` with the same `join()`. It is not in this plan and is unchanged.

## Evidence

"Old code" is the approval commit with the new tests, and the new hooks at the same moments.

- 1: `node --test --test-name-pattern='#246' test/worktrees.test.ts` → no failures
- 1 red: the same on the old code → the replaced file and the outside link are deleted, and macOS gets a removal offered
- 2: `node --test test/worktrees.test.ts test/cli.test.ts` → 257 pass, 0 fail
- 2 red: the same new tests on the old code → a link is written into the swapped folder, and recovery stops at the first problem
- 3: `node --test --test-name-pattern='a recovery is refused' test/worktrees.test.ts` → pass
- 3 red: the same on the old code → no `journal changed` after the list was removed
- 4: `node --test test/config.test.ts test/claude.test.ts` → 0 fail
- 4 red: the Codex case on the old code → it reads the skill of the wrong folder
- 5: `node --test test/label-transfer.test.ts test/server.test.ts` → 0 fail
- 5 red: the wide first line is accepted on the old code; the poll test times out with the clean-up call taken out
- 6: `node --test test/package.test.ts` → 0 fail
- Tests that kill a confirm at each hook pass on the old code too: they guard what worked.
- Fixes of the diff review: the swapped private folder and the unreadable list fail on the commit before them. The test of a swapped
  parent folder passes there too; a swap that is undone between two look-ups has no test, since no hook reaches that moment.
- Full suite in four parts after the review fixes: 1566 pass, 0 fail, 1 skipped (`worktrees` and `cli` ran again after the last edit); lint and both type checks clean.
- Not tested: macOS itself (the platform value is switched in a test).

## Review triage

Model not reported. Fixed means: changed in this plan, in the commit that adds these lines.

- codex-plan r1: 8 findings
- codex-plan r1 F1 [blocker] a swapped worktree folder passes the check, and a moved folder takes its link along => fixed (P1, P2)
- codex-plan r1 F2 [blocker] our own captured link is deleted, and a put-back cut in half is reported as a conflict for ever => fixed (step 2)
- codex-plan r1 F3 a patch folder in a 0.3.0 journal can have the name of a list; 0.3.0 wrote no list => fixed (step 2, Tests)
- codex-plan r1 F4 the users of the skill folder collapse the path again => fixed (P4, step 4)
- codex-plan r1 F5 the digest misses a replaced entry with the same name => fixed (P3, step 3)
- codex-plan r1 F6 the hooks do not reach every crash point => fixed (step 1, Tests)
- codex-plan r1 F7 the poll test cannot see the real waiter => fixed (P5)
- codex-plan r1 F8 the trap about data lines is wrong => fixed (step 5)
- codex-diff r1: 5 findings
- codex-diff r1 F1 [blocker] the private folder is found by name each time, so a swapped one is followed => fixed (`src/worktree-patches.ts`)
- codex-diff r1 F2 [blocker] identity check and link changes look the worktree's path up separately => fixed (`src/worktrees.ts`)
- codex-diff r1 F3 [blocker] a 0.3.1 journal cannot finish on macOS after a repair by hand => rejected: recovery stops earlier there, before and after this change, because the journal's owner cannot be checked (`src/owner.ts:53`)
- codex-diff r1 F4 the preview lists actions for a journal it gives no token for => fixed (`src/worktrees.ts`)
- codex-diff r1 F5 the install destination has no test => fixed (`test/cli.test.ts`)
