---
status: draft
issue: 182
intent: intent/2026-12-18-182-dirty-worktree-patches.md
---

# Spec: opt-in removal of dirty agent worktrees, with the work saved as patches first

This builds on PR #186 (#183) once it is merged. `src/worktrees.ts` refers to the #178 preview and confirm
code on that branch (`previewOne`, `cleanConfirmed`, `checkWorktreeIdentity`). Line numbers will move.

## Design

### Owner decisions carried from the intent

1. Refuse while a process has its cwd or an open file inside the tree, and refuse when `/proc` cannot tell.
   See "Process check" for the uid limit, which needs the owner's confirmation.
2. Refuse a dirty tree that has ignored files.
3. Keep the patches until the owner deletes them.
4. The flag is `worktree clean --include-dirty`.
5. Close #182 only when every outcome is tested and verified.

### Scope of the opt-in (O1)

- `--include-dirty` lifts only the "uncommitted changes" refusal (`previewOne`). Every other rule stays:
  merged or abandoned (`removalReason`), not in use (`lockHeld`), identity (`checkWorktreeIdentity`).
- Without the flag, preview and confirm behave byte for byte as today.
- That includes a tree whose only extra content is ignored files: `isWorktreeClean` doesn't see them, and
  `git worktree remove` deletes them today. Changing that changes the default, so it is left to a follow-up
  issue, filed by this task.
- `--include-dirty` together with `--confirm` is a usage error, because the token carries the opt-in.

### What a dirty removal must save (O3)

- **Saved:** the index entries (path, git mode, object bytes, stage 0), and every non-ignored file under the
  tree with its git type and mode (regular 100644, executable 100755, symlink 120000) and its bytes.
- **Not saved, and documented:** permission bits beyond git's executable bit, ownership, timestamps.
- **Refused:** anything git cannot represent:
  - unmerged entries;
  - index entries flagged assume-unchanged or skip-worktree (`git ls-files -v`, lowercase tag or `S`);
  - gitlinks or `.gitmodules`;
  - any `.git` file or folder below the root;
  - FIFOs, sockets and device files;
  - ignored files.

### Capture (O3, O4)

The new module `src/worktree-patches.ts` doesn't use `git()` from `src/policy.ts`, which decodes and trims
its output. It spawns git and streams stdout to files. The environment for every call:

- the existing git environment helper and `GIT_SAFE` config (`src/policy.ts`);
- `OFFLINE` (`GIT_NO_LAZY_FETCH=1`), so a partial clone fails instead of fetching. A failure refuses the
  removal;
- `-c core.quotePath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false -c color.ui=false
  -c diff.external= -c core.fsmonitor=false`;
- a temporary object store: `GIT_OBJECT_DIRECTORY=<tmp>/objects` and
  `GIT_ALTERNATE_OBJECT_DIRECTORIES=<common_dir>/objects`. Git follows that store's own `info/alternates`
  itself;
- a temporary index: `<gitDir>/index` copied to `<tmp>/index`, with its atime and mtime kept, as
  `snapshot()` does. `GIT_INDEX_FILE` points at the copy.

Clean filters and `core.autocrlf` run here as they already do for the `git status` that `previewOne` runs
today, so nothing new executes. Their effect is caught by the comparison below.

The commands, with `cwd` set to the tree:

1. `git ls-files -z -o --exclude-standard`, then
   `git add --intent-to-add --pathspec-from-file=- --pathspec-file-nul` on the temporary index.
2. `staged.patch` is `git diff --cached --binary --full-index --no-ext-diff --no-textconv --no-color
   --no-renames HEAD`, against the original index copy, taken before step 1.
3. `worktree.patch` is `git diff` with the same flags, the working tree against the intent-to-add index.

An empty half is an empty file, and restore skips it. Each patch over 64 MiB refuses the removal
(`too large to save`).

### Comparison: the restore must equal the tree (O3, O5)

This is done in a temp folder outside the tree:

1. `git read-tree HEAD` into a fresh temp index, then `git checkout-index -a` into a temp tree.
2. `git apply --index --binary --whitespace=nowarn staged.patch` (skipped if empty), then
   `git apply --binary --whitespace=nowarn worktree.patch` (skipped if empty). Both run with
   `GIT_WORK_TREE` set to the temp tree and the temp store.
3. **Index.** `git ls-files -s -z` of the restore equals that of the real index.
4. **Files.** Walk the real tree and the restore. The real tree's walk skips only its root `.git` entry.
   Every path must match in git type, executable bit, symlink target and bytes, and the two trees must hold
   the same set of paths.

Any difference refuses the removal, whether a filter, end-of-line conversion, an ignored file or a new file
caused it. The temp store is deleted afterwards.

**O4 check.** A recursive listing of `<common_dir>/objects` (names and sizes) is the same before and after a
preview and a confirm.

### Process check (O5)

Linux only.

1. Resolve the tree's real path.
2. For every pid in `/proc` whose `/proc/<pid>` is owned by our uid, read `cwd`, `root` and every `fd/*`
   with `readlink`. A target equal to the tree or inside it, with any `" (deleted)"` suffix stripped,
   refuses the removal (`in use by a process`).
3. ENOENT or ESRCH from a process that exited during the scan is skipped.
4. Any other error on a same-uid process refuses (`cannot check processes`). So does a missing `/proc`, a
   host that is not Linux, or `/proc` mounted with `hidepid`, detected by our own pid not being listed by
   another of our processes' view. Simplest form: `/proc/self` must be readable, and `/proc` must list
   more than one pid.

**Owner decision needed.** An unprivileged process cannot read other users' `/proc/<pid>/fd`. So "refuse when
`/proc` cannot tell", taken literally, would refuse on every normal host, because root's processes are always
unreadable. This spec checks same-uid processes only, and documents that other users' processes are not
seen. Agent worktrees are written by the owner's own agents. **The owner confirms this narrowing when
approving the spec.**

The check runs at preview, at confirm before the move, and at confirm after the move. A writer that opens
by path after the move can no longer reach the original path. A writer holding an fd or a cwd from before
the move is caught by the post-move scan. The remaining window is between the post-move check and
`remove --force`. It is documented.

### Token (O2)

A new item kind:

```text
{ kind: "remove-dirty", run_id, path, sha256 (record), head, reason, staged_sha256, worktree_sha256 }
```

- `worktreeCleanItemSchema` gains it. Only a preview with `--include-dirty` emits it.
- A `remove` item still requires a clean tree at confirm. So a token from a clean preview refuses if the tree
  became dirty, as it does today.

### Journal (O6)

There is one journal per dirty item: `<stateDir>/worktree-patches/<run_id>-<iso>/move.json`.
- It is written to a temp file, fsynced and renamed into place, so it is never partial.
- The folder is fsynced.
- The folder must resolve outside every tree in the token.

The journal holds:
- `from`, `to` (the sibling `<parent>/.agent-mcp-removing-<run_id>-<uuid>`), `common_dir`, `gitDir`,
  `branch`, `marker`;
- `recordPath`, `claimPath`;
- the lock path and the exact lock content this confirm wrote (pid, start_time);
- its own owner (pid, start_time).

It doesn't use #183's `prune-owners`, whose cleanup deletes owners that no listed claim store references.
Recovery checks the journal's owner with `ownerState` (`src/policy.ts`). `runs prune` never touches
`worktree-patches/`.

Progress markers are empty files in the folder: `removing`, then `done`.

### Confirm (O2, O3, O6)

Order, extending #186's phases (`cleanConfirmed`):

1. **Phase 1, nothing destructive yet.** For every item, under its worktree lock and after today's record and
   identity checks: run the refusal rules and the process check. For `remove-dirty` items:
   - write the patches and `restore.md` (base `HEAD`, branch, original path, restore commands), fsync each
     file and the folder, check the patch hashes against the token, and do the comparison;
   - write the journal before the record claim. Then claim the record, as #186 does.

   Any failure refuses the whole confirm. Claims are put back, locks released, and this confirm's new patch
   folders deleted, since nothing was removed.
2. **Phase 2a, move and check.** For each `remove-dirty` item:
   - `git worktree move <from> <to>`; git refuses an existing destination;
   - then at `to`: identity (the record with `path` set to `to`), `HEAD`, branch, every refusal rule, the
     process check, and the comparison against the saved patches.

   If any item fails, every moved item is moved back (`R` below) and the confirm refuses. Nothing has been
   removed yet.
3. **Phase 2b, remove.** Only after every item passed:
   - for each dirty item: write `removing` (fsynced), `git worktree remove --force -- <to>`,
     `git branch -d` (which keeps an unmerged branch), unlink the claim, write `done`;
   - then the clean `remove` items and the drops, as in #186.

The output prints each patch folder.

### Recovery (O6)

- `worktree clean` (the preview) lists every journal without `done`, as a `recover` item in its token, with
  what it found. So recovery works even when nothing else is removable.
- Confirming the token runs recovery first.
- A journal is taken by renaming `move.json` to `move.json.recovering-<uuid>`. That gives one recoverer at
  a time. A failed recovery renames it back.
- Recovery needs the journal's owner gone or abandoned, and the worktree lock free or held by the journal's
  exact lock content.

The decision comes from what is on disk. `at X` means `checkWorktreeIdentity` matches the journal's gitDir,
marker and branch at path X.

| State on disk | Action |
|---|---|
| tree at `from`, `to` absent | never moved, or moved back. `putBackFile(claim, record)`; release the lock if it is ours; `done` |
| tree at `to`, `from` absent | **R:** `git worktree move <to> <from>`, check the tree at `from`, then as the row above |
| tree at `to`, `from` taken | report `original path taken; worktree kept at <to>`, keep |
| tree at neither, `removing` present, git doesn't list `to` | removal finished. Unlink the claim if present; release the lock if ours and still there; `done` |
| tree at neither, no `removing` | report `worktree missing, not removed by agent-mcp`, keep |
| owner alive or unknown, or the lock held by someone else | skip and report |

- A `putBackFile` that returns `left` (the record path is taken) leaves the journal open and reports it.
- `done` is written only after every step of a row has succeeded.

### CLI and docs

- **`src/cli.ts`, `src/commands.ts`:** add `--include-dirty`; print the patch folder on removal; print
  `recover` items.
- **`docs/tools.md`:** the flag, the refusal reasons, the patch folder layout, restoring with
  `git apply --index` and then `git apply`, and recovery.
- **`docs/security.md`:** the process-check limits, the object-store guarantee, and what is not saved.
- **`CHANGELOG.md`:** an entry.
- **Follow-up issue:** ignored-only trees in the default path.

## Alternatives rejected

- **`git stash create`:** it writes to the shared store and merges the two halves.
- **`snapshot()` or `captureDiff()`:** one pollutes the shared store, the other truncates at 1 MiB.
- **One combined patch:** it loses the staged/unstaged split.
- **Comparing patch hashes only after the move:** it misses ignored files and changes a filter normalises.
  The direct comparison against the restore catches both.
- **Tracking journals in #183's `prune-owners`:** its owner cleanup can delete them.
- **`--force` without a move:** writers keep reaching the original path.

## Risks

- **Other users' processes are not checked.** This needs the owner's confirmation; see above.
- **A writer holding an fd can still write in the last window.** The post-move scan makes this narrow; it
  cannot make it impossible. Documented.
- **Large trees are slow,** because the preview builds a full restore. Patches are capped at 64 MiB each.
- **The patch store grows** until the owner prunes it.
- **A filter that is nondeterministic** fails the comparison and refuses. That is safe.

## Verification

Real git in temp repos, in `test/worktree-patches.test.ts` and `test/worktrees.test.ts`:

- **O1:**
  - the default preview and confirm output for a mixed set of trees is byte-identical to the #186 code;
  - an ignored-only tree behaves as today;
  - `--include-dirty --confirm` is refused;
  - a clean-preview token whose tree became dirty refuses at confirm, with nothing removed.
- **O2:**
  - the preview shows the counts;
  - a confirm after a byte changed refuses;
  - an edited token item refuses;
  - a token with clean and dirty items whose last dirty item changed removes nothing, and its new patch
    folders are gone.
- **O3:** each of these cases round-trips, and `git apply --index` then `git apply` onto `HEAD` reproduces
  the index and files:
  - staged, unstaged, partly staged;
  - untracked text, binary and symlink;
  - mode changes;
  - a same-size edit, with the index mtime kept;
  - an empty staged half, and an empty worktree half;
  - non-ASCII and space-containing names;
  - a patch over 1 MiB.

  Also: the patches are 0600 in a 0700 folder; `restore.md` holds the base `HEAD`; and `runs prune` leaves
  the folder intact.
- **O4:** a listing of `<common_dir>/objects` is identical before and after a preview and a confirm with
  untracked binaries, and in a partial clone, which refuses without fetching.
- **O5:** each case is kept with its reason:
  - unmerged entries, assume-unchanged, skip-worktree;
  - a submodule, a nested `.git` folder or file;
  - an ignored file, and an ignored file created after the preview (refused after the move, and the tree
    moved back intact);
  - a FIFO;
  - CRLF with `core.autocrlf=true` on a file that doesn't round-trip, beside a CRLF case that does and is
    removed;
  - a clean filter that changes bytes, beside a no-op filter that is removed;
  - a child process with its cwd in the tree, and one holding an open fd (before and after the move);
  - `/proc` unreadable (stubbed);
  - a patch over the cap (stubbed cap).
- **O6:**
  - a hook kills the operation at each point, and the next preview and confirm recover it:
    - after the journal is written;
    - after the claim;
    - after the move;
    - in the middle of moving back;
    - after `removing`;
    - after the removal;
  - each recovery table row from a seeded state;
  - two concurrent recoverers (one wins, one skips);
  - a replacement at `from`, never overwritten;
  - `runs prune` between the crash and the recovery (the journal and patches survive);
  - a live owner, skipped.
- **O7:** `npm run check` passes. The red evidence: the new tests fail on the #186 code (unknown flag,
  missing module).
- **Post-merge, on p620, before closing #182:**
  1. A real agent worktree with staged, unstaged and untracked work: `--include-dirty` preview, then
     confirm.
  2. Restore from the patches into a fresh worktree at the same base.
  3. `git diff --no-index` against a copy taken beforehand shows no difference.
  4. The result is recorded on the issue.

## Review history

- r1: Codex `gpt-6.2-astra` (10 findings), agy `gemini-4-neon-medium` (9), both NOT READY. Changes:
  - **Moved tree:** a direct comparison of the tree against the restore, at preview and after the move,
    replaces checking patch hashes after the move;
  - **Refusal rules:** all of them run again after the move;
  - **Recovery:** it decides from what is on disk; the journal is written before the claim; recovery takes
    the journal exclusively; recovery items go in the token; journals don't use `prune-owners`;
  - **Durability:** fsynced, atomic journal and patches;
  - **Batches:** a barrier across the whole batch before any removal;
  - **Saved state:** an explicit list of what is saved, what isn't, and what is refused (index flags, FIFOs,
    nested `.git` anywhere);
  - **Git commands:** each command specified, NUL-delimited paths, `OFFLINE`, `--whitespace=nowarn`, git's
    own handling of alternates;
  - **Process check:** edge cases specified, and the uid limit raised with the owner;
  - **Ignored-only default:** split out to a follow-up issue;
  - **Verification:** extended.
