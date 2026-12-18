---
status: approved
issue: 178
intent: intent/2026-12-17-178-cleanup-preview-quarantine.md
---

# Spec: preview, confirm and quarantine for runs prune and worktree clean

Revision 5 fixes Codex plan review round 4, F1 and F3. Revision 4. Revision 3 was written for the narrowed intent the owner approved on 2026-12-17 (`188e673`),
after two Codex plan reviews. Revision 4 fixes Codex plan review round 3: F1, F2, F4 and F6 in the plan's
Review triage. Out of scope:

- removing dirty worktrees, and the patches that would need (#182);
- claim ownership between prune passes, which is a race in today's code (#183).

## Design

### The token (O1, O2)

A new module, `src/cleanup.ts`, holds the token store. It follows the config preview store
(`savePreview` and `loadPreview`, `src/configure.ts:186-213`).

- **Where it lives.** `<state>/cleanup-previews/<uuid>.json`. The directory has mode 0700. The file has mode
  0600, is written with flag `wx`, and is parsed with a strict Zod schema
  `{ kind: "runs-prune" | "worktree-clean", created_at, items }`. The token is a `randomUUID()`.
- **How long it lasts.** 10 minutes from `created_at`, with 60 s of clock skew allowed. The token must be a
  UUID v4, and its directory must not be a symlink.
- **Single use.** A confirm opens the file with `O_RDONLY | O_NOFOLLOW` and keeps the descriptor. It checks
  with `fstat` that the file is a regular file, with the inode that `lstat` gives for the path. Then it
  unlinks the path, and goes on only if that unlink succeeded. It reads and parses the token from the
  descriptor.
  - A second confirm with the same token, or two at once, gets `token unknown, used or expired`.
  - A refused confirm has still used its token.
- **No items, no token.** A preview that finds nothing to remove writes no token.
- **Expiry.** The server's prune pass removes token files older than 10 minutes, through the existing
  `pruneFiles` (`src/runs.ts:1800-1822`) with a `created_at` predicate.

### What a token is bound to (O2)

| Item | Bound to | Confirm refuses when |
|---|---|---|
| run | run id; directory `dev` and `ino`; `finished_at`, or `created_at` when it is absent | the directory is gone or has another inode, the run is not final, the time differs from the bound one, or it is no longer before the cutoff |
| batch | batch id; sha256 of the file bytes | the bytes differ, or the batch fails the current expiry rule |
| config preview | preview id; sha256 of the file bytes | the bytes differ |
| worktree to remove | record `run_id`, path, sha256 of the record bytes, `HEAD` commit, reason (`merged` or `abandoned`) | any of these differ, the record or the worktree is gone, the lock is held, the worktree is no longer clean, or the reason no longer holds |
| record to drop | record `run_id`, path, sha256 of the record bytes | the bytes differ, the path exists again, or git still lists the worktree |

The cutoff is worked out again at confirm time from `policy.retain_days`. Only listed items are ever removed.

### runs prune (O1, O2, O3, O5)

**The preview.** `agent-mcp runs prune` and `runs prune --dry-run` print one line per item:
`would prune run <id> (finished <ISO date>)`, `would prune batch <id>` or `would prune preview <id>`. Then
they print the count line, `would prune <n> runs, <m> batches, <k> previews`, then:

```text
token <uuid> (valid 10 minutes)
agent-mcp runs prune --confirm <uuid>
```

**The confirm.** `agent-mcp runs prune --confirm <token>` runs three phases:

1. **Check.** Use the token, then check every item against its binding.
   - If any item fails, remove nothing, and exit 1 with
     `agent-mcp runs prune: <id>: <reason>; nothing was removed`.
2. **Move aside.** Rename each item in its own folder, with a fresh `randomUUID()` per confirm:
   - a run folder to `.pruning-<id>-<uuid>`, which is the claim name `pruneRuns` uses today
     (`src/runs.ts:1848`);
   - a batch or config preview file to `.pruning-<id>-<uuid>.json`.

   Then check each claim again against its binding: the inode for a run, the bytes for a file.

   If a rename fails for any reason, ENOENT included (a listed item that vanished after the check), or a
   recheck fails, put back every claim this confirm made, the failing one included. Then exit 1, either with `nothing was removed`, or with
   `<id>: left at <claim path>` for each claim that could not be put back.
3. **Delete** each claim, and call `clearActive` for runs as today. Print
   `pruned <n> runs, <m> batches, <k> previews`.
   - A failed delete does not stop the others: every claim was listed and checked. If any failed, exit 1
     with `pruned <n> of <total>`, and `<id>: left at <claim path>` for each one that failed.

**Putting a claim back.**

- A file goes back with `link(claim, path)` and then `unlink(claim)`. If `link` fails with EEXIST, the claim
  stays and is reported.
- A run folder goes back with `rename(claim, path)`. That fails on a non-empty folder at the path, and the
  claim is reported the same way. An empty folder at the path is replaced. This is the only replacement a
  confirm can make. The folder is in agent-mcp's own 0700 state store, and nothing in it is lost.

**Other rules.**

- `--confirm` together with `--dry-run` is a usage error.
- **The server's prune** (at start, then daily, `src/server.ts:945-952`) does not change. It needs no token,
  and keeps its per-item claim, check and delete.
- **What stays open.** The lock is agent-mcp's own. A worktree moved with plain `git` between the last
  identity check and `git worktree remove` is not caught. That window is one process call long, and only
  the owner's own `git` commands can act in it. The docs say so.
- **The leftover rule is unchanged.** A `.pruning-*` folder is deleted by the next pass
  (`src/runs.ts:1835-1838`). A confirm that crashes after phase 2 has its claims deleted by the next pass.
  Every claim it made was listed in the preview, but one it had not yet checked again could hold a
  replacement. That race is in today's code too, and it is #183's to fix. The docs say so.

### worktree clean (O1, O2, O3, O4, O5)

**The preview.** `agent-mcp worktree clean` and `worktree clean --dry-run` print today's lines
(`would remove <path>`, `kept <path> (<why>)`, `would drop <path>`), then `would remove <n> worktrees`,
then the token and its confirm command. The keep rules do not change: a worktree with uncommitted or
untracked work is still kept. One rule is read differently (F6). Today a dry run takes no lock, so any lock
file, even a stale one, reads as `in use` (`src/worktrees.ts:316-318`). A preview-first command would then
never list a worktree with a stale lock. The preview now uses the read-only `lockHeld(gitDir)`
(`src/policy.ts:69`), which tells a live lock from a stale one without changing anything. The confirm's
`acquireLock` reaps the stale lock as it does today.

**The confirm.** `agent-mcp worktree clean --confirm <token>` runs three phases:

1. **Check.** Use the token, then:
   - Take each listed worktree's lock with `acquireLock` (`src/policy.ts:322`), in path order. A lock this
     confirm cannot take belongs to someone else: the confirm refuses and never removes it.
   - Under the locks, run `cleanOne`'s identity check (`src/worktrees.ts:327-339`), and check `HEAD`, that
     the worktree is clean (`git status --porcelain --untracked-files=all` is empty), and that the reason
     still holds.
   - Move every listed record aside, to `.pruning-<run_id>-<uuid>.json` in the records folder: the record of
     each worktree to remove (F2), and each record to drop. Check its bytes, and for a record to drop its
     rule, again.
   - If anything fails, release the locks this confirm took, put the records back with no replace, remove
     nothing, and exit 1, naming the item and the reason.
2. **Remove.** For each worktree, run what `cleanOne` runs today:
   - run the identity check once more, right before removing: git dir, common dir, branch, marker and
     `HEAD` (round 4 F1). Every linked worktree has its own admin dir and marker. So a different worktree
     moved into the listed path fails this check, and is treated as a failed removal: it is kept, and its
     record goes back;
   - `git worktree remove -- <path>` with no `--force`, so git still refuses a tree that became dirty after
     the check;
   - then `git branch -d`, and deleting that worktree's claimed record;
   - if `git worktree remove` fails, put that worktree's record back with no replace, and go on with the
     next worktree (F4);
   - if git removed the worktree but its claimed record can't be deleted, the worktree still counts as
     removed. The claim path is reported, the confirm exits 1, and it goes on with the next item (round 4
     F3). The same goes for a record to drop in phase 3.
3. **Drop** each record to drop that was moved aside. Print `removed <path>` and `dropped <path>` lines,
   and `removed <n> worktrees`.
   - If any removal failed, exit 1 with `removed <n> of <total>`, and `<path>: <reason>` for each worktree
     that failed. A record that could not be put back is reported with its claim path.
   - Every lock this confirm still holds is released before it exits, whatever happened.

### Files

- `src/cleanup.ts` (new): the token store and putting a claim back without replacing anything.
- `src/runs.ts`:
  - `previewPrune()` returns the bound items and changes nothing;
  - `pruneConfirmed(token)` runs the three phases;
  - token files expire in `prune`.

  `prune()` stays the server's entry point (`src/server.ts:945`, `:951`). New imports go below the herdr
  patch's import hunk at the top of the file.
- `src/worktrees.ts`:
  - `cleanWorktrees` returns the entries and the bound items;
  - the identity check of `cleanOne` becomes a helper;
  - new: `cleanConfirmed(token)`.

  `cleaning()` in `test/worktrees.test.ts:193-209` moves to the new shape in the same step.
- `src/commands.ts` and `src/cli.ts`: the flag, the output and the usage errors.
- Tests:
  - new: `test/cleanup.test.ts`;
  - changed: `test/runs.test.ts`, `test/worktrees.test.ts`, and `test/cli.test.ts` at 1308, 1405 and 1672;
  - `test/package.test.ts`, which checks the docs' links and anchors.
- Docs: `docs/tools.md`, `docs/config.md`, `docs/security.md`, `docs/onboarding.md`,
  `skills/agent-mcp-delegate/SKILL.md` and `CHANGELOG.md`.

## Alternatives rejected

- **A stateless HMAC token.** It needs a key, and it can't be single use without storing something anyway.
- **Removing dirty worktrees with patches, and `.inflight` claim markers** (revisions 1 and 2). Two Codex
  reviews found more gaps each round. The owner split them out into #182 and #183.
- **Confirming item by item.** O2 asks for all or nothing.
- **A trash bin with a restore command.** Rejected by the owner (question 3).

## Risks

- **This breaks scripts.** Plain `runs prune` and `worktree clean` now only preview, and exit 0.
  - `CHANGELOG.md` says so first.
  - The skill and the onboarding steps change in the same PR.
- **A crash, or a second pruner, can delete an unchecked claim.** This is the leftover race that is in
  today's code (#183). The docs name it.
- **The herdr patch in nixos_config** edits the top of `src/runs.ts`. A change near that hunk can break the
  host build while CI is green. A post-merge step builds nixos_config with the bump.
- **Hosts:** p620 and razer, at the next deploy.

## Verification

- **O1.** For each command, a preview removes nothing.
  - The state folder, minus the one new token file, is byte-equal before and after. So are the worktrees.
  - The token is written with mode 0600.
  - A preview with nothing to remove writes no token.
- **O2.**
  - **Token refusals:** the token is refused when it is expired, reused, of the wrong kind, malformed, a
    symlinked file, in a symlinked folder, or left over from a refused confirm.
  - **Item refusals:** the confirm is refused for a run with a new inode, a run whose `finished_at` changed
    while it stays expired, a run made newer by a larger `retain_days`, a removed run, a changed batch, a
    worktree whose `HEAD` changed, a worktree that became dirty, a held lock, and a changed record. Each
    removes nothing and names the item.
  - **The happy path** removes exactly the listed items, and not an item that became eligible after the
    preview. That includes a preview with only stale records.
- **O3.**
  - A recheck fails on the 3rd of 4 runs: all three claims are back at their paths with the same inode, and
    the message says `nothing was removed`.
  - The 3rd of 4 sources is removed after the check (ENOENT on rename): the first two claims go back, the
    4th is untouched, and nothing is removed (F1).
  - A run delete fails while a later batch claim exists: the batch is still deleted, and the run's claim path
    is reported (F4).
  - The 2nd of 3 worktree removals fails, with a stale record also listed: the 1st and 3rd are removed,
    the 2nd keeps its record, the stale record is dropped, and every lock is released (F4).
  - The record of a worktree to remove, replaced after the check, is never deleted (F2).
  - A different clean worktree moved into a listed path after the first check survives, and so does the
    moved one (round 4 F1).
  - A record unlink fails after git removed its worktree: the worktree counts as removed, the claim path is
    reported, later items still run, and every lock is released (round 4 F3).
  - A file put back over a replacement keeps the replacement, and the claim's path is reported.
  - A record replaced after the check is never deleted.
  - A delete made to fail after phase 2 reports `pruned <n> of <total>` with the claim path.
- **O4.** A dirty worktree is never listed, and is never removed by a confirm, even when it becomes dirty
  between the check and the removal.
- **O5.**
  - A running run and a worktree with a live lock are never listed. A worktree with a stale lock is
    listed, and the confirm removes it (F6).
  - A run that starts running between preview and confirm makes the confirm refuse.
  - A lock held from outside on the 2nd worktree makes the confirm refuse. The confirm releases its own
    lock on the 1st and leaves the outside lock in place.
- **O6.** `node --test test/package.test.ts` passes. The changed docs and `agent-mcp --help` are read for
  the token's lifetime, the breaking change and the leftover race.
