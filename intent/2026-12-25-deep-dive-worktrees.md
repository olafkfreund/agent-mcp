---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: created worktrees are cleaned up safely, visibly and without side effects

## Problem

A review of the code that creates, snapshots and removes worktrees found 14 items (two are duplicates). A second reviewer
confirmed each of them, some with a lower severity or a narrower fix. Line numbers are at 5b0a273.

1. **An interrupted cleanup hides worktrees.** `worktree clean --confirm` moves every record aside before it removes
   anything. Without a dirty worktree in the batch it writes no journal, so a Ctrl-C leaves worktrees and branches that no
   later preview mentions (`src/worktrees.ts:1048-1083`).
2. **A nested worktree is deleted unseen.** A worktree created inside a git-ignored folder, such as `.claude/worktrees/`,
   is deleted with the outer one, with its uncommitted files (`:626`, `:1199`).
3. **agent-mcp trips over its own files.** A configured link that `.gitignore` does not match (`node_modules/` does not
   match a link) keeps a worktree forever (`:406`). `--include-dirty` refuses every worktree with a configured copy
   (`src/worktree-patches.ts:92`). The record does not say what was placed, so cleanup guesses from today's config (`:626`).
4. **The preview promises removals that git refuses,** for a locked worktree or one with submodules, and hides git's reason.
   One record with an unreadable path stops the whole preview (`:582`).
5. **Worktrees without a record are never shown.** A client that disconnects during `run_start` can leave one
   (`src/server.ts:1023`).
6. **Merged work is not recognised** when the base was a commit, or a branch that has been deleted since (`:440`).
7. **Previewing dirty worktrees is wasteful.** It writes a patch of any size to the state directory before it checks the
   64 MiB limit, and walks all of `/proc` once per worktree.
8. **Every run copies untracked files into the repository.** The snapshots before and after a run, also of a read-only one,
   write each untracked, non-ignored file into `.git/objects`, where it stays until `git gc` (`src/policy.ts:506`).
9. **An agy review of `base:<ref>` is not told about new files** that were never added (`src/diff.ts:63`).
10. **No program can read the cleanup preview.** It is text only.

## Proposed outcome

- **O1.** After an interrupted cleanup, the next preview lists every affected worktree, and one confirmation restores it.
- **O2.** A worktree that contains another worktree of the same repository is kept, and the output says why.
- **O3.** One unreadable path, a git lock or a submodule keeps only its own worktree, and a removal git refuses shows git's reason.
- **O4.** Files that agent-mcp placed, and that are unchanged, never keep a worktree; a changed copy is named in the preview,
  and `--include-dirty` keeps its worktree.
- **O5.** Previewing dirty worktrees writes no patch above the limit and walks `/proc` once.
- **O6.** The preview lists worktrees under `worktrees.root` that have no record, and never offers to remove them.
- **O7.** A clean worktree whose base is a commit or is gone counts as merged when another branch contains its commits.
- **O8.** `worktree clean --json` prints the preview as one JSON object.
- **O9.** A run adds nothing to the repository's object store by itself.
- **O10.** The text agy gets for a `base:<ref>` review names the untracked files.

## Affected users and systems

Anyone who uses `run_start` with `worktree`, `agent-mcp worktree clean` or agy reviews. O9 affects every run in a git
repository. Existing records, journals and saved patches in the state directory stay valid.

## Constraints

- The code deletes files. No check may be removed from any path, and every doubt keeps the worktree.
- O7 is the only outcome that makes more worktrees removable on its merits. It must not be able to lose a commit.
- Records and journals written by the current version must stay readable. An older version must not misread new ones.
- `git worktree remove` stays without `--force` on the clean path, and `git branch -D` is never used by cleanup.
- Tests use throwaway repositories and state directories only.

## Open questions

None. The owner approved all items in advance; the choices made are listed in the spec under "Decisions".
