---
status: approved
issue: 178
intent: intent/2026-12-17-178-cleanup-preview-quarantine.md
---

# Spec: preview, confirm and quarantine for runs prune and worktree clean

## Design

### The token (O1, O2)

A new module, `src/cleanup.ts`, holds the token store. It follows the config preview store
(`savePreview` and `loadPreview`, `src/configure.ts:186-213`):

- A preview writes `<state>/cleanup-previews/<token>.json`. The directory is created with mode 0700, and
  the file is written with mode 0600 and flag `wx`. The token is a `randomUUID()`.
- The file holds `{ kind: "runs-prune" | "worktree-clean", created_at, include_dirty?, items: [...] }`. It
  is parsed with a strict Zod schema.
- A token is valid for 10 minutes from `created_at`, allowing 60 seconds of clock skew, like config
  previews. It must be a UUID v4, the directory must not be a symlink, and the file is opened with
  `O_NOFOLLOW`.
- **Single use.** `--confirm` unlinks the token file first and goes on only if that unlink succeeded. A
  second confirm with the same token, or two at once, gets `token unknown, used or expired`. A refused
  confirm has still used its token, so the owner previews again.
- A preview that finds nothing to remove prints no token and writes no file.
- `RunManager.prune` removes expired token files (older than 10 minutes) in the same pass that removes
  config previews, through the existing `pruneFiles`.

### What a token is bound to (O2)

Each item records the facts that a confirm checks again:

| Item | Bound to | Confirm refuses when |
|---|---|---|
| run | run id, directory `dev` and `ino`, `finished_at` (or `created_at`) | the directory is gone or not the same inode, the run is not final, or `finished_at` is no longer before the cutoff |
| batch | batch id, sha256 of the file bytes | the bytes differ, or the batch fails the current expiry rule |
| config preview | preview id, sha256 of the file bytes | the bytes differ |
| worktree | record `run_id`, path, `HEAD` commit, the reason (`merged` or `abandoned`), `dirty`, and for a dirty one the sha256 of its patch (below) | any of these differ, the record or the worktree is gone, or the worktree's lock is held |

The cutoff for a run is computed again at confirm time from `policy.retain_days`. Shortening it never adds
runs, because only the listed items are removed. Lengthening it can make a listed run too new, and then the
confirm is refused.

### runs prune

- `agent-mcp runs prune` and `runs prune --dry-run` are the preview. They print one line per item
  (`would prune run <id> (finished <ISO date>)`, `would prune batch <id>`, `would prune preview <id>`), then
  today's count line, `would prune <n> runs, <m> batches, <k> previews`, then the token and the command to
  confirm it:

  ```text
  token 3f0c…  (valid 10 minutes)
  agent-mcp runs prune --confirm 3f0c…
  ```

- `agent-mcp runs prune --confirm <token>` runs three phases:
  1. **Check.** Use the token, then check every item against what it is bound to. If any item fails, remove
     nothing, and exit 1 with `agent-mcp runs prune: <id>: <reason>; nothing was removed`.
  2. **Quarantine.** Rename each run directory to the existing claim name `.pruning-<id>-<uuid>` in the same
     runs folder (`src/runs.ts:1848`), and check it again after the rename, as `pruneRuns` does today.
     Batches and config previews are renamed to `.pruning-<id>-<uuid>.json` in their own folders. If a
     check after a rename fails, or a rename fails other than with ENOENT, move every item renamed so far
     back. Then exit 1, `nothing was removed`, naming any item that could not be moved back and its claim
     path.
  3. **Delete.** Remove each claimed item, call `clearActive` for runs as today, and print
     `pruned <n> runs, <m> batches, <k> previews`. A failed delete is reported. That item stays under its
     claim name, and the next prune pass removes it.
- `--confirm` together with `--dry-run` is a usage error.
- **The server's prune** (the start and the daily timer, `src/server.ts:945-952`) is unchanged: per item it
  claims, checks again and deletes, with no token. That claim already is its quarantine and restore. The one
  change is in the leftover rule (`src/runs.ts:1835-1838`): a `.pruning-*` directory or file is removed only
  when its `ctime` is more than one hour old. Without that, a pass could delete a claim that a confirm in
  another process is still checking, or is about to move back.

### worktree clean

- `agent-mcp worktree clean [--dry-run] [--include-dirty]` is the preview. It prints today's lines
  (`would remove <path>`, `kept <path> (<why>)`, `would drop <path>`), then `would remove <n> worktrees`,
  then the token and its confirm command.
- `--include-dirty` changes one rule: a worktree that would be removed (merged, or abandoned with no
  commits) but is kept only for `uncommitted changes` is listed as
  `would remove <path> (uncommitted changes saved as a patch)`. Every other rule stays: worktrees in use,
  worktrees that no longer match their record and worktrees with unmerged commits are still kept.
- The patch is made with a temporary index, so the worktree's own index is never touched. The temporary
  index file goes under `<state>/worktree-patches/` and is removed afterwards:
  `GIT_INDEX_FILE=<tmp> git read-tree HEAD`, `git add -A`, then `git diff --cached --binary HEAD`. It holds
  changes to tracked files and untracked files, binaries included, but not ignored files. `git apply --index`
  restores it in a clean checkout of the branch (tested by hand on 2026-12-17).
- `agent-mcp worktree clean --confirm <token>`:
  1. **Check.** Use the token. Take each listed worktree's lock (`acquireLock`), in path order. Run the
     identity check that `cleanOne` runs today (directory, common dir, branch, marker). Check the `HEAD`
     commit and the reason again, and for a dirty worktree make its patch again and compare the sha256. If
     anything fails, release every lock, remove nothing, and exit 1 naming the worktree and the reason.
  2. **Save.** Write each dirty worktree's patch to
     `<state>/worktree-patches/<run_id>-<UTC timestamp>.patch`, with mode 0600 and flag `wx`, in a directory
     with mode 0700. If a write fails, release the locks and remove nothing.
  3. **Remove.** Clean worktrees as today: `git worktree remove -- <path>` with no `--force`, then
     `git branch -d`. A dirty worktree is removed with `git worktree remove --force -- <path>`, and its branch
     is always kept (no `-d`, never `-D`). Print `removed <path>`, plus
     `(patch <path>, branch <name> kept)` for a dirty one.
- `--include-dirty` together with `--confirm` is a usage error, because the token already carries it.
- **Quarantine for worktrees is the patch and the branch, not a move** (see Alternatives rejected). What a
  removal can lose is the files in the worktree. Committed work stays on the branch, which a clean removal
  deletes only when it is merged (`-d`) and a dirty removal never deletes. Uncommitted work is in the saved
  patch before git deletes anything. Ignored files (build output, `node_modules`) are not saved, and the
  docs say so.
- Patch files are never removed by agent-mcp. The owner deletes them. The docs say where they are.

### Intent wording to amend

O3 says that each item is first moved into a quarantine folder. Runs, batches and config previews are moved,
as above. Worktrees are not: their patch and branch are saved first instead. I ask for O3 to be amended
along with this spec: *"Each run, batch and preview is first moved aside in the state store, then deleted,
and moved back if a step fails. A worktree's uncommitted work is saved as a patch and its branch is kept
before git removes it."*

### Files

- `src/cleanup.ts` (new): the token store and the patch helper.
- `src/runs.ts`: `prune` gains `preview()` (item list) and `pruneConfirmed(items)`, and the leftover rule
  gets its age guard. Imports go below the herdr patch's import hunk at the top of the file.
- `src/worktrees.ts`: `cleanWorktrees` returns the bound items and takes `includeDirty`. A new
  `cleanConfirmed(items)` runs the three phases.
- `src/commands.ts`, `src/cli.ts`: the flags, output and usage errors.
- Tests: `test/cleanup.test.ts` (new), `test/runs.test.ts`, `test/worktrees.test.ts`, `test/cli.test.ts`.
- Docs: `docs/tools.md` (598-655), `docs/config.md` (352-357, 424), `docs/security.md` (174),
  `docs/onboarding.md` (483-494), `skills/agent-mcp-delegate/SKILL.md:52`, `CHANGELOG.md`.

## Alternatives rejected

- **A stateless token** (an HMAC over the item list). It needs a key kept somewhere, and it cannot be single
  use without storing something anyway. A stored file works like config previews do.
- **Moving the worktree into quarantine** (`git worktree move` to a hidden path, then remove, and move it
  back on failure). Git removal is not atomic, so a failure halfway leaves a part-deleted tree that moving
  back does not repair. The patch and the kept branch are a restore point that does not depend on where the
  removal stopped.
- **`git stash` for the patch.** It writes a ref into the user's repository, and with `-u` it changes the
  worktree before the removal has even been confirmed.
- **Confirming items one by one** (remove what still matches, skip the rest). The intent asks for all or
  nothing (O2). A partial prune would also be harder to read.
- **A trash bin with a restore command.** Rejected by the owner (question 3).

## Risks

- **Breaking change.** Scripts or habits that run `runs prune` or `worktree clean` to delete now get a
  preview, and exit 0. The CHANGELOG puts this first. The skill text and the onboarding steps change in the
  same PR.
- **A race between a CLI confirm and the server's prune** on the same run. Whichever claims the directory
  first wins. A confirm whose check after the rename fails moves back what it claimed and reports the
  conflict. The one-hour `ctime` guard keeps a server pass from deleting a claim that a confirm still holds.
  A host with its clock badly wrong could still break this, and the guard is only as good as `ctime`.
- **A patch can hold secrets** from the worktree. It is written with mode 0600 in the 0700 state store, the
  same as event logs. `docs/security.md` says so.
- **Big patches.** A worktree with large untracked files makes a large patch. No cap: losing work is worse
  than using disk. The preview prints the patch size.
- **The herdr patch in nixos_config** edits the top of `src/runs.ts`. A change near that hunk can break the
  host build while CI is green. The plan adds a post-merge step that builds nixos_config with the bump.
- Hosts: p620 and razer, at the next deploy.

## Verification

- O1: tests that a preview of each command removes nothing (the state folder and the worktrees are the same
  byte for byte before and after), lists every item, and prints a token that is written with mode 0600. A
  preview with nothing to remove writes no token.
- O2: tests for confirm with a token that is expired, reused, of the wrong kind, malformed or a symlink, and
  with a listed run that was touched (a new inode), made newer (larger `retain_days`) or removed, a batch
  whose bytes changed, and a worktree whose `HEAD`, patch or lock changed. Each one removes nothing and names
  the item. A happy-path test removes exactly the listed items and nothing that was created after the
  preview.
- O3: a fault-injection test, where a check after the rename fails for the third of four runs. The first two
  are moved back to their exact paths (same inode), and nothing is deleted. A test that a `.pruning-*` claim
  younger than an hour survives a server pass, and an older one is removed.
- O4: a test where a dirty, abandoned worktree is kept without `--include-dirty`. With it, the confirm saves
  a 0600 patch that `git apply --index` restores in a fresh worktree of the kept branch, and the worktree's
  own index is unchanged up to the removal.
- O5: tests that a running run and a locked worktree are never listed, and that one which starts running or
  becomes locked between preview and confirm refuses the confirm.
- O6: the docs link test (`npm test`) passes, and `agent-mcp --help` shows the new flags. A manual read of
  the changed docs.
