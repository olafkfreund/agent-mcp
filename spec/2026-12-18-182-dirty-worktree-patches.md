---
status: approved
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
- **Not saved, and documented:** permission bits beyond git's executable bit, ownership, timestamps,
  empty folders.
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

- `gitEnv()` (`src/git-env.ts`), `GIT_SAFE`, `LC_ALL=C` and `GIT_OPTIONAL_LOCKS=0`, as `git()` adds them
  (`src/policy.ts`);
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

This is done in a scratch folder outside the tree, with `<scratch>/tree` and `<scratch>/index`. Every git
call here uses the capture environment plus `GIT_DIR=<gitDir>`, `GIT_WORK_TREE=<scratch>/tree` and
`GIT_INDEX_FILE=<scratch>/index`. The real index and tree are only read, through the copy and the walk.

1. `git read-tree HEAD`, then `git checkout-index -a`, which writes into `<scratch>/tree`.
2. `git apply --index --binary --whitespace=nowarn staged.patch` (skipped if empty), then
   `git apply --binary --whitespace=nowarn worktree.patch` (skipped if empty).
3. **Index.** `git ls-files -s -z` of `<scratch>/index` equals that of the real index copy.
4. **Files.** Walk the real tree and `<scratch>/tree`; the real tree's walk skips only its root `.git` entry.
   - Every file and symlink path must match in git type, executable bit, symlink target and bytes.
   - The two trees must hold the same set of such paths. Folders are compared only through the paths they
     contain.

Any difference refuses the removal, whether a filter, end-of-line conversion, an ignored file or a new file
caused it. The scratch folder and the temp store are deleted afterwards.

**O4 check.** A recursive listing of `<common_dir>/objects` (names and sizes) is the same before and after a
preview and a confirm.

### Process check (O5)

Linux only.

1. Resolve the tree's real path.
2. Check the `/proc` mount in `/proc/self/mountinfo`. If it has `hidepid=` with any value but `0` or
   `off`, or `subset=pid`, refuse (`cannot check processes`).
3. For every pid in `/proc` whose `/proc/<pid>` is owned by our uid, read with `readlink`:
   - `cwd`, `root` and every `fd/*`;
   - the path column of every line in `maps` with write permission (`w` in the perms field), which covers
     writable mappings whose fd was closed.

   A target equal to the tree or inside it, with any `" (deleted)"` suffix stripped, refuses the removal
   (`in use by a process`).
4. ENOENT or ESRCH from a process that exited during the scan is skipped. EACCES or EPERM on a same-uid
   process's `cwd`, `root`, `fd` or `maps` means the kernel won't let us inspect it: that process is not
   seen, and is skipped. Any other error refuses (`cannot check processes`), as does a host that is not
   Linux or has no `/proc`, or a `/proc` that can't be listed.

**Owner decision needed.** An unprivileged process cannot read other users' `/proc/<pid>`. The same is true
of same-uid processes that made themselves non-dumpable (for example `ssh-agent`), whose `/proc/<pid>`
belongs to root. So "refuse when `/proc` cannot tell", taken literally, refuses on every normal host. This
spec checks same-uid, dumpable processes only and documents the rest as not seen. Agent worktrees are
written by the owner's own agents. **The owner confirmed this narrowing on 2026-12-18 ("approve all").**

**Revised 2026-12-18 during step 2 (owner decision).** The premise above was wrong: a non-dumpable process's
`/proc/<pid>` is still owned by our uid, and only its `cwd`, `fd` and `maps` turn root-owned. Other same-uid
processes deny access too: ones with extra capabilities, ones in another user namespace, and container
processes. On p620, 23 same-uid processes denied access and only 7 were non-dumpable. Refusing on that
EACCES refuses every dirty removal. **The owner chose to skip any same-uid process the kernel won't let us
inspect, and document it ("Skip and document").** Agent worktrees are not written by such processes.

The check runs at preview, at confirm before the move, and at confirm after the move. A writer that opens
by path after the move can no longer reach the original path. A writer holding an fd, a cwd or a writable
mapping from before the move is caught by the post-move scan. The remaining window is between that scan and
`remove --force`. It is documented.

### Token (O2)

New item kinds:

```text
{ kind: "remove-dirty", run_id, path, sha256 (record), head, reason, staged_sha256, worktree_sha256 }
{ kind: "recover", journal: "<folder name, validated as confirm-<uuid>>", sha256 (journal bytes) }
```

- `worktreeCleanItemSchema` gains both. Only a preview with `--include-dirty` emits `remove-dirty`.
- A `remove` item still requires a clean tree at confirm. So a token from a clean preview refuses if its tree
  became dirty, as it does today.
- **A preview that finds an open journal emits only `recover` items,** and says "recover first, then
  preview again". So recovery never mixes with new removals.
- Each `recover` item is independent. One that is skipped or fails is reported, and the others still run.

### Journal (O6)

There is one journal per confirm that has at least one `remove-dirty` item, in
`<stateDir>/worktree-patches/confirm-<uuid>/`.

**`journal.json`** lists every item of the confirm: clean `remove` items and drops too, because #186
claims all their records before removing anything. For each item it holds:
- `kind`, `run_id`, `recordPath`, `claimPath`, `common_dir`, `gitDir`, `branch`, `marker`, `path`;
- for `remove-dirty` items, also `to` (the sibling `<parent>/.agent-mcp-removing-<run_id>-<uuid>`) and its
  patch subfolder `<run_id>/`, which holds `staged.patch`, `worktree.patch` and `restore.md`.

It also holds the confirmer's owner (pid, start_time).

**Durable publication.**
- Every new folder (`worktree-patches/` on first use, `confirm-<uuid>/`, each `<run_id>/`) is fsynced after
  it is created. So is its parent, which makes the new name durable.
- Files are written to a temp name, fsynced, then renamed, and the folder is fsynced. So `journal.json` is
  never partial.
- The folder must resolve outside every tree in the confirm.

**Progress markers** are empty files, published the same durable way:
- `removing-<run_id>` before the removal of each dirty item;
- `done` when the confirm, or its recovery, has finished.

It doesn't use #183's `prune-owners`, whose cleanup deletes owners that no listed claim store references.
`runs prune` never touches `worktree-patches/`.

### Confirm (O2, O3, O6)

Order, extending #186's phases (`cleanConfirmed`):

1. **Phase 1, nothing destructive yet.** Under every item's worktree lock, after today's record and identity
   checks, run the refusal rules and the process check. Then:
   - for each `remove-dirty` item, write its patches and `restore.md`, check the patch hashes against the
     token, and do the comparison;
   - publish `journal.json`;
   - only then claim the records, as #186 does.

   **On any failure,** refuse the whole confirm:
   1. put every claim back;
   2. release the locks;
   3. delete the confirm folder only if every claim went back. If a `putBackFile` returns `left`, keep the
      journal open, so the next preview offers a `recover` item.
2. **Phase 2a, move and check.** For each `remove-dirty` item:
   - `git worktree move <from> <to>`; git refuses an existing destination;
   - then at `to`: identity (the record with `path` set to `to`), `HEAD`, branch, every refusal rule, the
     process check, and the comparison against the saved patches.

   **If any item fails,** roll back:
   - every moved item moves back (`R` below);
   - every claim (dirty, clean and drop) is put back, and the locks are released;
   - nothing has been removed yet;
   - write `done` only when all of that succeeded. Otherwise the journal stays open for recovery.
3. **Phase 2b, remove.** Only after every item passed:
   - for each dirty item: publish `removing-<run_id>`, `git worktree remove --force -- <to>`,
     `git branch -d` (which keeps an unmerged branch), unlink its claim;
   - then the clean `remove` items and the drops, as in #186;
   - write `done`.

The output prints each patch folder.

### Recovery (O6)

Confirming a `recover` item does this:

1. **Take the journal.** `acquireLock(<journal folder>)`. That is the same lock primitive as a worktree lock
   (`src/policy.ts`): it records pid and start_time, and a dead holder's lock is reaped. So a recoverer
   that crashed is replaced by the next one, and two recoverers never run at once.
2. **Check the owner.** The journal's owner must be `gone` by `ownerState`. If it is `alive` or `unknown`,
   skip and report.
3. **Recover each item,** in the journal's order. Before touching a tree, take its worktree lock with
   `acquireLock(gitDir)` while `gitDir` exists. It reaps the dead confirmer's lock and holds the lock until
   the item is finished. Release only locks this recoverer took.

The decision comes from what is on disk. `at X` means `checkWorktreeIdentity` matches the journal's gitDir,
marker and branch at path X. `listed` means `git worktree list --porcelain -z` names the path.

| Item state on disk | Action |
|---|---|
| claim absent, record present | nothing to do for this item |
| tree at `from`, `to` absent | never moved, or moved back. `putBackFile(claim, record)` |
| tree at `to`, `from` absent | **R:** `git worktree move <to> <from>`, check the tree at `from`, then `putBackFile` |
| tree at `to`, `from` taken | report `original path taken; worktree kept at <to>`, keep the journal open |
| `removing-<run_id>` present, `to` exists or is listed | finish the removal: its patches were verified and fsynced before the marker. `git worktree remove --force -- <to>` if the folder exists, else remove `<common_dir>/worktrees/<name>`, the folder whose `gitdir` points at `to` and whose marker matches. Then unlink the claim |
| `removing-<run_id>` present, `to` absent and not listed | removal finished. Unlink the claim if present |
| clean item, tree at `path` | not removed. `putBackFile` |
| clean item, tree absent and not listed | removed. Unlink the claim if present |
| drop item | unlink the claim if present (the record was stale) |
| anything else (tree at neither, no marker) | report `worktree missing, not removed by agent-mcp`, keep the journal open |

- A `putBackFile` that returns `left` keeps the journal open and is reported.
- `done` is written only after every item finished, and then the journal lock is released.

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

  Also: a preview whose restore fails leaves the real index and tree byte-identical; the patches are 0600
  in a 0700 folder; `restore.md` holds the base `HEAD`; and `runs prune` leaves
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
  - `/proc` unreadable (stubbed), and `hidepid=2` in `mountinfo` (stubbed);
  - a child holding only a writable `mmap` of a file in the tree, its fd closed;
  - a patch over the cap (stubbed cap).
- **O6:**
  - a hook kills the operation at each point, and the next preview and confirm recover it:
    - after the journal is written;
    - after the claim;
    - after the move;
    - in the middle of moving back;
    - after `removing`;
    - after the removal;
    - a mixed clean/dirty batch killed after the first dirty move (every record comes back);
    - a kill during `remove --force`, seeded as: the folder gone, the registration left;
  - a recoverer killed after taking the journal, finished by a third process;
  - an ordinary `acquireLock` caller racing recovery (one waits or refuses, and nothing is clobbered);
  - a Phase 1 refusal where `putBackFile` returns `left` (the journal stays open);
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

- r2: Codex `gpt-6.2-astra` (9 findings), agy `gemini-4-neon-medium` (6), both NOT READY. Changes:
  - **Journal and recovery:** one journal per confirm, covering every claim; recovery takes a lock-based
    lease, so a crashed recoverer is taken over; recovery holds each worktree lock; a recovery row for an
    interrupted `remove --force`;
  - **Rollback:** fully specified, keeping the journal open when a claim can't go back; `recover`-only
    tokens with a schema;
  - **Durability:** parent folders fsynced;
  - **Process check:** writable mappings checked; `hidepid` read from `mountinfo`; the limit for processes
    we can't inspect disclosed;
  - **Git environment:** explicit restore environment, plus `LC_ALL=C` and `GIT_OPTIONAL_LOCKS=0`;
  - **Empty folders:** listed as not saved.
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
