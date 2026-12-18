---
status: draft
issue: 182
intent: intent/2026-12-18-182-dirty-worktree-patches.md
---

# Spec: opt-in removal of dirty agent worktrees, with the work saved as patches first

Built on PR #186 (#183) once it is merged. Line numbers are from that branch. `src/worktrees.ts` refers to
the #178 preview and confirm code there.

## Design

### Approved decisions carried from the intent

- Refuse a dirty removal while any process has its cwd or an open file inside the tree, and on hosts where
  `/proc` cannot tell.
- Refuse a tree that has ignored files.
- Patches are kept until the owner deletes them; no prune removes them.
- The opt-in is `worktree clean --include-dirty`.
- The issue closes only when every outcome is tested and verified.

### What the opt-in changes

`--include-dirty` only lifts the "uncommitted changes" refusal (`previewOne`, `src/worktrees.ts:452`). Every
other rule stays as it is:
- the tree must still be merged or abandoned (`removalReason`);
- it must not be in use (`lockHeld`);
- it must match its record (`checkWorktreeIdentity`).

Without the flag, preview and confirm behave byte for byte as today (O1).

### Preview (O2, O5)

For each dirty tree that is otherwise eligible, the preview checks the refusal rules in this order. The
first that applies keeps the tree, with that reason:

1. **Unmerged index entries:** `git ls-files -u` is not empty → `kept (unmerged entries)`.
2. **Submodules:** any gitlink (mode `160000`) in the index, or a `.gitmodules` file → `kept (submodules)`.
3. **Nested repositories:** an untracked folder holding `.git` → `kept (nested repository)`.
4. **Ignored files:** `git ls-files -o -i --exclude-standard` is not empty → `kept (ignored files)`.
5. **Processes:** the process check below fails → `kept (in use by a process)` or `kept (cannot check
   processes)`.
6. **Patches:** make both patches into a throwaway folder, then do the round trip. If it fails →
   `kept (work can't be saved exactly)`.

A tree that passes is listed as `would remove (dirty: <n> staged, <m> unstaged, <k> untracked)`. Its token
item has a new kind:

```text
{ kind: "remove-dirty", run_id, path, sha256 (record), head, reason, staged_sha256, worktree_sha256 }
```

`worktreeCleanItemSchema` gains this kind. A preview without `--include-dirty` never emits it, so a clean
token cannot authorise a dirty removal. The confirm needs no flag, because the token carries the opt-in.

### Byte-exact patches (O3, O4)

A new module, `src/worktree-patches.ts`, has no `git()` from `src/policy.ts`: that one decodes its output and
trims it. It runs git through `spawn` and streams stdout to a 0600 file. Every call:

- uses the safe git environment (`GIT_SAFE`);
- adds `-c core.quotePath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false -c color.ui=false`;
- passes `--binary --full-index --no-ext-diff --no-textconv --no-color --no-renames`;
- runs with a temporary object store: `GIT_OBJECT_DIRECTORY=<tmp>/objects`, and
  `GIT_ALTERNATE_OBJECT_DIRECTORIES=<common_dir>/objects` plus every line of its `info/alternates`;
- runs with a temporary index: `<gitDir>/index` is copied to `<tmp>/index` with its atime and mtime kept
  (the precaution `snapshot()` takes, `src/policy.ts:370-407`), and `GIT_INDEX_FILE` points at the copy.

The two patches:

1. `staged.patch` is `git diff --cached HEAD` against the temporary index.
2. `worktree.patch`: first `git add --intent-to-add -- <untracked files>` on the temporary index, then
   `git diff`, the working tree against that index. Untracked files appear as new files.

An empty half is written as an empty file, and restore skips it.

**Round trip.** In a temp folder:
1. `git read-tree HEAD` into a fresh temp index.
2. `git checkout-index -a` into a temp working tree.
3. `git apply --index --binary staged.patch`, skipped if empty.
4. `git apply --binary worktree.patch`, skipped if empty.
5. Compare `git ls-files -s` of the result with the tree's real index.
6. Walk both working trees (`.git` excluded) and compare every entry's type, executable bit, symlink target
   and bytes.

Any difference refuses the removal, including one made by a filter or by end-of-line conversion. Every git
object made along the way goes to the temp store, which is deleted afterwards. A test proves that
`<common_dir>/objects` gains no file (O4).

### Process check (O5)

- Linux only. Read `/proc/*/cwd` and `/proc/*/fd/*` with `readlink`. Any target inside the tree's real path
  refuses the removal.
- An entry of a process with our uid that we cannot read means we can't tell, so the removal is refused.
- Processes of other uids are skipped, and the docs say so.
- On a host that is not Linux, or has no `/proc`, the removal is refused.
- The check runs at preview, at confirm before the move, and again after the move.

### Confirm (O2, O3, O6)

`cleanConfirmed` keeps its phases (`src/worktrees.ts:477-651`). For a `remove-dirty` item, under the
worktree lock and after the existing record and identity checks:

1. Run the refusal rules again, then make both patches into
   `<stateDir>/worktree-patches/<run_id>-<ISO time>/`: folder 0700, files 0600. The folder also gets
   `restore.md`, which holds the base `HEAD`, the branch, the original path and the restore commands. Their
   sha256 must equal the token's `staged_sha256` and `worktree_sha256`; otherwise refuse, and delete that
   new folder. Then do the round trip.
2. **Publish an owner and a journal.** Publish an owner with `publishOwner` (`src/prune-claims.ts`). Write
   `move.json` into the patch folder (`wx`), holding:
   - `from`, the original path;
   - `to`, a sibling path `<parent>/.agent-mcp-removing-<run_id>-<uuid>` on the same filesystem;
   - the record claim path;
   - the lock path;
   - the owner uuid.
3. `git worktree move <from> <to>`.
4. At `to`: check the identity (record with `path` replaced by `to`), `HEAD` and branch; run the process
   check; make both patches again into a temp folder and compare their sha256 with step 1. Any difference
   moves the tree back (step R below) and reports it.
5. `git worktree remove --force -- <to>`. Then `git branch -d`, as today, which keeps an unmerged branch.
   Then unlink the record claim, write `done` into the journal folder, and release the owner.

The confirm prints the patch folder for each removed tree.

### Recovery (O6)

Every `worktree clean`, preview or confirm, first reads `<stateDir>/worktree-patches/*/move.json`, and only
those with no `done` marker. A preview reports and changes nothing; a confirm acts. Owner states use
`readOwner` and `ownerState`:

| Owner | `to` exists | `from` | Action |
|---|---|---|---|
| alive, not abandoned | — | — | skip |
| unknown or unreadable | — | — | report, keep |
| gone or abandoned | yes | absent | **R:** `git worktree move <to> <from>`, put the record claim back with `putBackFile`, remove the lock if it is the journal's, mark `done`, release |
| gone or abandoned | yes | present | report `original path taken; worktree kept at <to>`, keep |
| gone or abandoned | no | — | the removal finished: unlink the record claim if it is still there, mark `done`, release |

Patches are never deleted by recovery or by any prune (`PRUNE_CLAIM_STORES` does not list
`worktree-patches`).

### CLI and docs

- `src/cli.ts` and `src/commands.ts` add the `--include-dirty` flag to `worktree clean`. It is refused with
  `--confirm`, because the token carries the opt-in.
- `docs/tools.md` gets the flag, the refusal reasons, the patch folder layout and how to restore.
- `docs/security.md` gets the process-check limits and the object-store guarantee.
- `CHANGELOG.md` gets an entry.

## Alternatives rejected

- **`git stash create`:** it writes objects to the shared store and merges the staged and unstaged halves.
- **Reusing `snapshot()` or `captureDiff()`:** the first writes untracked blobs to the shared store; the
  second truncates at 1 MiB.
- **One combined patch:** it loses the staged/unstaged split.
- **`--force` removal without a move:** a writer keeps writing by path until the removal ends. The move
  closes the original path to new opens, and the checks after the move catch a change.
- **Tracking worktree claims in `PRUNE_CLAIM_STORES`:** recovering a worktree needs git (`worktree move`),
  which the generic sweep does not have.

## Risks

- **A process of another uid writing into the tree is not seen.** The docs say so.
- **A writer that already holds an open file can still write after the post-move check.** Its writes then go
  to a tree being deleted, and they are lost. The process check makes this unlikely; it can't make it
  impossible. The docs say so.
- **Large trees make patches slow.** The preview does the full round trip. A tree whose patch size is over
  64 MiB is refused (`kept (too large to save)`), as a guard.
- **The patch store grows until the owner prunes it by hand.** `doctor` could report its size later; that is
  not in scope.
- **Line numbers move once #186 merges.** The plan names functions, not just lines.

## Verification

All of these tests use real git in temp repos, in a new `test/worktree-patches.test.ts` and in
`test/worktrees.test.ts`.

- **O1:**
  - a dirty tree without the flag is kept, and the preview output is byte-identical to today's;
  - a token from a preview without the flag never holds `remove-dirty`.
- **O2:**
  - the preview lists a dirty tree with its counts;
  - a confirm after a file changed in the tree refuses and removes nothing;
  - a confirm with an edited item (a different sha) refuses.
- **O3:** for each case, the patches round-trip, `git apply --index` and then `git apply` onto `HEAD`
  reproduce the index and the files, and the patch files are 0600 in a 0700 folder. The cases:
  - staged only, unstaged only, partly staged;
  - untracked text, binary, symlink, mode change;
  - a same-size edit, with the index mtime kept;
  - an empty staged half, and an empty worktree half.
- **O4:** the number and list of files under `<common_dir>/objects` is identical before and after a
  preview and a confirm, including for untracked binary files.
- **O5:** each case is kept with its reason:
  - unmerged entries;
  - a submodule;
  - a nested `.git`;
  - an ignored file;
  - a CRLF file under `core.autocrlf`/`text=auto`;
  - a clean filter;
  - a child process with its cwd in the tree;
  - a child holding an open file in the tree;
  - unknown `/proc` (stubbed).
- **O6:** seeded journals for each recovery row, and an injected failure after the move (hook):
  - the tree comes back, with its record and with its lock released;
  - a replacement at `from` is never overwritten;
  - a finished removal is closed out;
  - the owner is live and the claim is skipped.
- **O7:** `npm run check` passes. The red evidence: the O1 output test and the O5 refusals fail on `main`
  for the new flag (the CLI refuses an unknown option). The O3/O4/O6 tests are new behaviour.
- **Post-merge:** on p620, with a real agent worktree, `--include-dirty` preview, confirm, then restore
  from the patches in a fresh worktree. The result matches the original (manual, recorded on the issue
  before closing).
