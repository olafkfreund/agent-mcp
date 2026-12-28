---
status: approved
issue: 246
intent: intent/2026-12-28-246-review-followups.md
---

# Spec: recovery and cleanup keep what they should, and a Claude run reads the right config folder

Line numbers are those of `main` with #245 merged. "Links" are the links agent-mcp placed that git shows as untracked;
cleanup has to take them out before `git worktree remove`. Ignored links and copies are not touched by any of this.

## Design

**One way to touch a link's folder (O1, O2)**

- **D1.** A helper opens the folder of the link without following a link at its end, asks Linux where the open handle is
  (`/proc/self/fd/N`), and compares that with the folder the worktree should have there. All further work goes through the
  handle, so a folder swapped later cannot redirect it. Tested: after a swap, both a rename and a new link went to the
  original folder.
- **D2.** macOS has no such path to an open folder. There, `clean` keeps a worktree whose links git shows as untracked and
  says why: add the links to an ignore file, or remove them by hand. Recovery there names the missing links.

**Take, check, then delete (O2)**

- **D3.** A link is no longer deleted by its name. Cleanup first renames the entry into a private folder (mode 0700) beside the
  worktree, `.agent-mcp-links-<run id>-<journal id>`, named by its number in the saved list. Then it checks what it got. The
  link agent-mcp placed is deleted there. Anything else is put back, and the worktree is kept.
- **D4.** Putting back never replaces anything. A file goes back with `putBackFile()`, which already works that way. If the
  place is taken, or the entry is a folder, it stays in the private folder, and the message names that path.

**Every link is put back or named (O1, O3)**

- **D5.** The undo of a failed removal and the recovery after a crash use the same function. It goes through the whole list, does
  not stop at the first problem, and names every link it could not put back.
- **D6.** If a link could not be put back, the saved list and the claim stay. The next `worktree clean` offers the recovery again. The
  message says to repair the folder and run it again, and no longer says to delete the list.
- **D7.** Recovery also looks in the private folder of D3 and puts back what a crash left there. The folder is removed only when
  it is empty.

**What was previewed is what is done (O4)**

- **D8.** The digest in a recovery token covers `journal.json` and, for each worktree in it, the saved list of links and the names
  in its private folder, or that they are absent. A difference at confirm gives "journal changed", as today. A journal without
  links has the same digest as now.

**Claude's config folder (O5)**

- **D9.** The adapter adds `/.claude.json` to the folder as text instead of with `join()`, which removes `link/..` before the system
  can follow the link (`src/backends/claude.ts:204`). The skill folders under `CLAUDE_CONFIG_DIR` and `CODEX_HOME` have the same
  fault (`src/config.ts:15`, `:18`) and get the same change. The intent names only the MCP servers; this adds two lines.

**Label import and the poll test (O6)**

- **D10.** The first line's limit is checked in UTF-8 bytes, also when the line arrives in pieces. Other lines are already checked in
  bytes when they are rebuilt.
- **D11.** A test completes a real status poll without a finish notice and checks that no waiter is left. No code change.

## Compatibility

The journal and the saved list keep their format, so a cleanup interrupted under 0.3.0 or 0.3.1 is recovered as before. The
private folder is new: an older version ignores it, so a crash under the new version should be recovered with the new version.
A recovery preview made before the upgrade is refused if links are involved; a new preview works.

## Alternatives rejected

- **Checking the link again right before `unlink()`:** makes the window shorter, but it stays.
- **Renaming inside the link's own folder:** git would show the renamed entry as work, and a crash would leave it in the project.
- **The private folder in the state directory:** it can be on another file system, where a rename is not possible.
- **`git worktree remove --force` with the links in place:** it would also delete work that arrived after the check.
- **On macOS, checking the folder before and after:** cannot rule out the race, and the intent says to keep the worktree then.

## Risks

- This code deletes worktrees. A mistake in D3 or D7 could lose an entry; the tests read the files back after each crash point.
- macOS users with links that no ignore pattern matches must now act by hand (D2).
- A folder that the user moves out of the worktree during the few milliseconds of a put-back gets its link in the new place.
- The parent of the worktree must allow a new folder. It does already: `--include-dirty` moves worktrees there.

## Verification

Each test of a changed behaviour fails on today's code first. The confirm hooks in `src/worktrees.ts` give the exact moments.

- O1: the link's folder is replaced by a link to a folder outside the worktree, before the removal, before the undo and before a
  recovery: nothing is written outside, and the message names the link.
- O2: a file and a folder take a link's place just before the removal: both survive with their content, and the worktree stays.
- O3: three links where the first cannot be put back: the others are back, the first is named, and a second recovery after the
  repair puts it back. A crash is tested after the list is saved, after a rename, after the check and after the last link.
- O4: the saved list is removed, or changed, between preview and confirm: refused. The same for the private folder.
- O5: a `CLAUDE_CONFIG_DIR` of the form `link/..`: the adapter reads the file that the system finds there, and the skill folder is
  the one there.
- O6: a first line under the limit in characters and over it in bytes is refused, whole and in pieces. The poll test fails when the
  clean-up call at `src/server.ts:679` is taken out.
- Recovery of journals written by 0.3.0 and 0.3.1, from fixtures. The macOS rule, with the platform check switched in the test.
- The full suite, lint and both type checks.
