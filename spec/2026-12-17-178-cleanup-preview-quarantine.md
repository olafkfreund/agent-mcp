---
status: approved
issue: 178
intent: intent/2026-12-17-178-cleanup-preview-quarantine.md
---

# Spec: preview, confirm and quarantine for runs prune and worktree clean

Revision 2. It reopens the spec approved in `cbc61f8` to fix the Codex plan review, round 1 (F1 to F6 in the
plan's Review triage). The owner approved reopening it on 2026-12-17 and chose to move a worktree aside
before it is removed (F2).

## Design

### The token (O1, O2)

A new module, `src/cleanup.ts`, holds the token store. It follows the config preview store
(`savePreview` and `loadPreview`, `src/configure.ts:186-213`):

- A preview writes `<state>/cleanup-previews/<token>.json`. The directory is created with mode 0700, and
  the file is written with mode 0600 and flag `wx`. The token is a `randomUUID()`.
- The file holds `{ kind: "runs-prune" | "worktree-clean", created_at, include_dirty?, items: [...] }`. It
  is parsed with a strict Zod schema.
- A token is valid for 10 minutes from `created_at`, allowing 60 seconds of clock skew. It must be a UUID
  v4, and the directory must not be a symlink.
- **Single use (F8).** A confirm opens the file with `O_RDONLY | O_NOFOLLOW` and keeps the descriptor. It
  checks with `fstat` that the file is a regular file, and that its inode is the one `lstat` gives for the
  path. Then it unlinks the path, and goes on only if that unlink succeeded. It reads and parses the token
  from the descriptor. A second confirm with the same token, or two at once, gets
  `token unknown, used or expired`. A refused confirm has still used its token.
- A preview that finds nothing to remove prints no token and writes no file.
- `RunManager.prune` removes expired token files (older than 10 minutes), through the claimed file path
  below.

### What a token is bound to (O2)

| Item | Bound to | Confirm refuses when |
|---|---|---|
| run | run id, directory `dev` and `ino`, `finished_at` (or `created_at`) | the directory is gone or not the same inode, the run is not final, or `finished_at` is no longer before the cutoff |
| batch | batch id, sha256 of the file bytes | the bytes differ, or the batch fails the current expiry rule |
| config preview | preview id, sha256 of the file bytes | the bytes differ |
| worktree to remove | record `run_id`, path, `HEAD` commit, reason (`merged` or `abandoned`), `dirty`, and for a dirty one the sha256 of both patches | any of these differ, the record or the worktree is gone, or the worktree's lock is held |
| record to drop (F6) | record `run_id`, path, sha256 of the record file's bytes | the bytes differ, the path exists again, or git still lists the worktree |

The run cutoff is computed again at confirm time from `policy.retain_days`. Only listed items are ever
removed.

### Claims, and who may clear them (O3; F3, F4)

A claim is an item renamed aside in its own folder, so it is on the same filesystem. Run folders are renamed
to `.pruning-<id>-<uuid>`. Batch, config preview and token files are renamed to `.pruning-<id>-<uuid>.json`.

- **A confirm's claims** use the token as `<uuid>`. Before its first rename, the confirm writes
  `<state>/cleanup-previews/<token>.inflight`: `{ pid, started_at, phase: "quarantine" }`, mode 0600,
  written to a temporary file and renamed into place. When every claim has been checked, it rewrites the
  file with `phase: "delete"` the same way. It removes the file when it ends: after the deletes, or after a
  rollback that put everything back.
- **The server's claims** use a fresh `randomUUID()` with no `.inflight` file, as `pruneRuns` does today.
- **Clearing leftovers.** A prune pass that finds a `.pruning-*` claim looks for `<uuid>.inflight`:
  - **No `.inflight` file:** it is a server claim that a crashed pass left. Delete it, as today.
  - **An `.inflight` file whose `pid` is alive** (`process.kill(pid, 0)` succeeds): a confirm is working on
    it. Leave it alone. If the pid has been reused, the pass leaves the claim alone too, which loses
    nothing.
  - **An `.inflight` file whose `pid` is dead,** with `phase: "quarantine"`: the confirm crashed before it
    was committed. Put the claim back, with no replace (below). With `phase: "delete"`, finish deleting.
    Once no claim with that uuid is left, remove the `.inflight` file.
  - **No age guard.** The one-hour `ctime` rule in revision 1 is dropped.
- **Putting back without replacing.** A file goes back with `link(claim, path)` and then `unlink(claim)`. If
  `link` fails with EEXIST, something new is at the path: leave the claim, and report its path. A run
  folder goes back with `rename(claim, path)`. A non-empty folder at the path makes that fail (ENOTEMPTY or
  EEXIST), and it is reported the same way. An empty folder at the path is replaced, and nothing is lost.
- **The server's batch and preview pass (F4).** `pruneFiles` (`src/runs.ts:1800-1822`) no longer unlinks by
  path. It claims each expired file by renaming it, reads the claim again and checks its expiry. If the
  claim still passes, it unlinks it. If not, it puts it back with no replace.

### runs prune

- `agent-mcp runs prune` and `runs prune --dry-run` are the preview. They print one line per item
  (`would prune run <id> (finished <ISO date>)`, `would prune batch <id>`, `would prune preview <id>`), then
  `would prune <n> runs, <m> batches, <k> previews`, then the token and the command to confirm it:

  ```text
  token 3f0c…  (valid 10 minutes)
  agent-mcp runs prune --confirm 3f0c…
  ```

- `agent-mcp runs prune --confirm <token>` runs three phases:
  1. **Check.** Use the token, then check every item. If any item fails, remove nothing, and exit 1 with
     `agent-mcp runs prune: <id>: <reason>; nothing was removed`.
  2. **Quarantine.** Write `.inflight`, then claim each item and check its claim again. If a check or a
     rename fails, put back every claim this confirm made, the failing one included. Then exit 1 with
     `nothing was removed`, or, for each claim that could not be put back, `<id>: left at <claim path>`.
  3. **Delete.** Set the phase to `delete`, delete each claim, and call `clearActive` for runs. Print
     `pruned <n> runs, <m> batches, <k> previews`. A failed delete exits 1 with
     `pruned <n> of <total>; <id>: left at <claim path>`, never `nothing was removed`. A later prune pass
     finishes it.
- `--confirm` together with `--dry-run` is a usage error.
- **The server's prune** (at start, then daily, `src/server.ts:945-952`) needs no token. It claims, checks
  again and deletes each item on its own, following the claim rules above.

### worktree clean

- `agent-mcp worktree clean [--dry-run] [--include-dirty]` is the preview. It prints today's lines
  (`would remove <path>`, `kept <path> (<why>)`, `would drop <path>`), then `would remove <n> worktrees`,
  then the token and its confirm command.
- `--include-dirty` lifts one rule only: the `uncommitted changes` keep. A worktree that is otherwise merged,
  or abandoned with no commits, is listed as
  `would remove <path> (uncommitted changes saved as a patch, <size>)`. Every other keep rule stays. A
  worktree with submodules is kept (`has submodules`) whether it is dirty or not, because
  `git worktree move` and `git worktree remove` refuse one without `--force`. Today such a worktree is
  already kept, as a `git error`.

#### The patches (F1, F5)

A dirty worktree is saved as two patches, so the split between staged and unstaged changes survives:

1. `staged.patch`: the real index against `HEAD`, from `git diff --cached --binary HEAD`.
2. `worktree.patch`: the working tree against the real index. Copy the index to a temporary file, then
   `git write-tree` on the copy (the index tree), then `git add -A` on the copy, then `git write-tree` again
   (the working tree), then `git diff --binary <index tree> <working tree>`.

The rules for making them:

- **Isolated.** Every git command for a patch runs with `GIT_OPTIONAL_LOCKS=0`,
  `GIT_OBJECT_DIRECTORY=<tmp>/objects` and `GIT_ALTERNATE_OBJECT_DIRECTORIES=<repository objects>`. New
  blobs and trees, untracked file contents included, go into the temporary folder and never into the
  repository. The real index is never written. The temporary folder is
  `<state>/worktree-patches/.tmp-<uuid>/`, and it is removed when the command ends.
- **Byte-exact.** The patch commands run through a new `gitToFile(cwd, args, env, file)` in
  `src/cleanup.ts`. It uses `spawn` with stdout streamed straight into the open file: no decoding, no
  trimming, no buffer cap. The existing text helper `git()` (`src/policy.ts:241-250`) is still used for
  the commands whose output is short text, such as `write-tree` and `rev-parse`.
- **Restoring.** In a fresh worktree of the kept branch: `git apply --index staged.patch`, then
  `git apply worktree.patch`. Ignored files are not saved.
- **The preview** makes both patches into the temporary folder, records their sha256 and total size, and
  deletes them.

Tested by hand on 2026-12-17 with a staged change reverted in the working file, a staged change edited
again, an untracked file, a binary file and an ignored file:

- the repository's object files and the index were byte-equal before and after;
- after `git worktree move` and `remove --force`, the two patches restored the exact `git status`, the
  staged contents and the working contents in a new worktree of the branch.

#### The confirm

`agent-mcp worktree clean --confirm <token>` runs these phases:

1. **Check.** Use the token. Take each listed worktree's lock with `acquireLock`, in path order. Run
   `cleanOne`'s identity check (directory, common dir, branch, marker), and check `HEAD` and the reason
   again. Check each record to drop against its bytes and its rule. If anything fails, release the locks
   this confirm took, remove nothing, and exit 1, naming the item and the reason. A lock this confirm could
   not take belongs to someone else and is never removed.
2. **Move aside (F2).** For each worktree to remove, in order:
   `git worktree move -- <path> <dirname(path)>/.agent-mcp-removing-<basename>-<token>`. A process that
   writes by path after this no longer reaches the tree. Then make the patches again from the moved path,
   straight into `<state>/worktree-patches/<run_id>-<UTC stamp>.staged.patch` and `.worktree.patch` (mode
   0600, flag `wx`, folder 0700), and compare both sha256 with the token. A clean worktree is checked again
   with `git status --porcelain --untracked-files=all`. If any move, write or check fails, move every
   worktree back with `git worktree move`, delete the patch files this confirm wrote, release the locks,
   remove nothing, and exit 1. A worktree that cannot be moved back, because its old path is taken, is
   reported with its hidden path, and its record is left as it is.
3. **Remove.** A clean worktree: `git worktree remove -- <hidden path>` with no `--force`, then
   `git branch -d`. A dirty worktree: `git worktree remove --force -- <hidden path>`, and its branch is kept
   (no `-d`, never `-D`). Then drop each listed record. Print `removed <path>`, and for a dirty one
   `(patches <staged> <worktree>, branch <name> kept)`. A failure here exits 1 with
   `removed <n> of <total>; <path>: <reason>`. The patches and the branch are already saved.

Other rules:

- Only a program that already had a file open inside the worktree before the move can still lose a write
  after it. The docs say so.
- `--include-dirty` together with `--confirm` is a usage error, because the token already carries it.
- agent-mcp never deletes a patch file. The owner does, and the docs say where they are.

### Files

- `src/cleanup.ts` (new): the token store, `.inflight`, put back with no replace, `gitToFile`, and the
  patch maker.
- `src/runs.ts`: `previewPrune()`, `pruneConfirmed(token)`, the leftover rules, and claimed deletes in
  `pruneFiles`. Imports go below the herdr patch's import hunk at the top of the file.
- `src/worktrees.ts`: `cleanWorktrees` takes `includeDirty` and returns the bound items. New:
  `cleanConfirmed`.
- `src/commands.ts`, `src/cli.ts`: the flags, the output and the usage errors.
- Tests: `test/cleanup.test.ts` (new), `test/runs.test.ts`, `test/worktrees.test.ts`, `test/cli.test.ts`
  (1308, 1405 and 1672), `test/package.test.ts` (unchanged; it checks the docs' links and anchors).
- Docs: `docs/tools.md`, `docs/config.md`, `docs/security.md`, `docs/onboarding.md`,
  `skills/agent-mcp-delegate/SKILL.md`, `CHANGELOG.md`.

## Alternatives rejected

- **A stateless HMAC token.** It needs a key, and it can't be single use without storing something anyway.
- **One patch built from `HEAD` (revision 1).** It loses a change that is staged but reverted in the working
  file (F1).
- **Making the patch in the repository's own object store.** A preview would write untracked contents,
  secrets possibly among them, into `.git/objects` (F5).
- **The one-hour `ctime` guard (revision 1).** Age doesn't prove that a claim is abandoned. A paused confirm
  would lose its claims (F3).
- **Relying on the agent-mcp lock alone for a dirty worktree (revision 1).** It doesn't stop an editor or a
  plain `git` from writing after the check (F2).
- **Moving a worktree aside as a restore point (revision 1's reason for rejecting a move).** That still
  holds: a half-done removal can't be undone. The move here is there to stop writes by path, and the
  restore point is still the patches and the branch.
- **`git stash`.** It writes a ref into the user's repository, and `-u` changes the worktree.
- **Confirming item by item.** O2 asks for all or nothing.
- **A trash bin with a restore command.** Rejected by the owner (question 3).

## Risks

- **Breaking change.** Plain `runs prune` and `worktree clean` now preview, and exit 0. The CHANGELOG puts
  this first. The skill and the onboarding steps change in the same PR.
- **Pid reuse.** A confirm's dead pid reused by another process makes the leftover rule wait. That is safe,
  but the claim stays until that process ends. `runs prune` reports leftover claims with their paths.
- **A program that already has a file open** inside a worktree can still write after the move. That write
  is lost. The docs say so.
- **Disk use.** A worktree with large untracked files makes a large temporary object folder and patch. There
  is no cap. The preview prints the size.
- **Secrets in patches.** They are written with mode 0600 in the 0700 state store, like event logs.
  `docs/security.md` says so.
- **The herdr patch** in nixos_config edits the top of `src/runs.ts`. A change near that hunk can break the
  host build while CI is green. A post-merge step builds nixos_config with the bump.
- Hosts: p620 and razer, at the next deploy.

## Verification

- O1: a preview of each command removes nothing:
  - the state folder and the worktrees are byte-equal before and after;
  - so are the repository's object files and its index (F5);
  - the token is written with mode 0600, and a preview with nothing to remove writes no token.
- O2:
  - the token is refused when expired, reused, of the wrong kind, malformed, a symlinked file or in a
    symlinked folder, or after a refused confirm;
  - the confirm is refused for a run with a new inode, a run made newer, a removed run, a changed batch, a
    worktree with a changed `HEAD` or patch, a held lock, and a record whose bytes changed (F6). Each case
    removes nothing and names the item;
  - the happy path removes exactly the listed items, including a stale-record-only preview.
- O3:
  - a check after the rename fails on the 3rd of 4 runs: all three claims go back to their paths with the
    same inode, and the message says `nothing was removed`;
  - a file put back over a replacement keeps the replacement and reports the claim (F3);
  - with an injected clock, a claim whose `.inflight` pid is alive survives a server pass after any delay;
  - with a dead pid, a `quarantine` claim is put back and a `delete` claim is deleted;
  - the server's `pruneFiles` never deletes a file that replaced the one it checked (F4);
  - a failed delete reports `pruned <n> of <total>`.
- O4:
  - a dirty abandoned worktree is kept without `--include-dirty`;
  - with it, the two 0600 patches restore the exact staged and working state, binary and non-UTF-8 files
    included, in a new worktree of the kept branch;
  - a patch larger than 1 MiB is byte-exact;
  - a file written by path after the move is not in the removed tree, and the preview's write before the
    move makes the confirm refuse;
  - a worktree with submodules is kept;
  - a failed second patch write and a failed second move put everything back, delete the confirm's own
    patches and keep an outside lock.
- O5: a running run and a locked worktree are never listed. One that starts running, or becomes locked,
  between preview and confirm makes the confirm refuse.
- O6: `node --test test/package.test.ts` passes. The changed docs and `agent-mcp --help` are read for the
  token's lifetime, the token, patch and claim paths, the ignored-file and open-file limits, and the
  breaking change.
