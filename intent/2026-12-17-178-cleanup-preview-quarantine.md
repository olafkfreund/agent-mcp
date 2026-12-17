---
status: draft
issue: 178
author: olafkfreund
---

# Intent: preview, confirm and quarantine for runs prune and worktree clean

## Problem

Two commands delete data, and both do it in one step:

- `agent-mcp runs prune` removes finished runs older than `policy.retain_days` (30 by default), their
  batches and expired config previews (`RunManager.prune`, `src/runs.ts:1769`). The server runs the same
  prune on its own at start and then daily (`src/server.ts:945-952`). `--dry-run` prints only counts, not
  which runs. Nothing ties a later real prune to what the dry run showed, so a prune can remove runs the
  owner never saw listed.
- `agent-mcp worktree clean` removes agent worktrees that are merged, or that have no commits and are older
  than `worktrees.retain_days` (7 by default) (`cleanWorktrees`, `src/worktrees.ts:281`). It never removes a
  worktree with uncommitted or untracked work, and git refuses one too. `--dry-run` lists paths, but a later
  real clean is not bound to that list either.

So the only way to remove a worktree that holds uncommitted work is by hand with
`git worktree remove --force`. On 2026-12-17 that needed a patch backup made by hand first. A crash or an
error halfway through a removal can also leave a run or worktree half deleted, with nothing to restore it
from.

The idea comes from alanperius/claudexx (`plugins/claudexx/codexp_cli/storage.py`, reviewed 2026-12-17): a
preview token bound to exactly what will be deleted, a quarantine move before deletion, and a restore when a
step fails.

## Proposed outcome

- **O1.** `runs prune` and `worktree clean` without a token delete nothing. They list every item they would
  remove and print a token for that exact list.
- **O2.** With that token they remove exactly the listed items. If anything on the list has changed, gone,
  or (for prune) become newer since the preview, or the token has expired, they remove nothing and say why.
- **O3.** Each item is first moved into a quarantine folder in the same state store, then deleted. If a
  step fails, the item is moved back to where it was, and the command reports it.
- **O4.** A worktree with uncommitted or untracked work can be removed through this flow only when the
  owner asks for it explicitly. Its changes are first saved as a patch file in the state store, and the
  patch's path is printed. Its branch is kept.
- **O5.** Runs that are still running, and worktrees in use by a run, are never removed, as today.
- **O6.** The docs (`docs/tools.md`, `docs/config.md`, `docs/security.md`) and `--help` describe the new
  flow, the token's lifetime and where quarantine and patches live.

## Affected users and systems

- `src/commands.ts` (`runs prune`, `worktree clean`), `src/runs.ts` (`prune`, `pruneRuns`, `pruneFiles`),
  `src/worktrees.ts` (`cleanWorktrees`, `cleanOne`), `src/cli.ts` (help text).
- The server's automatic daily prune (`src/server.ts`), depending on open question 1.
- Owner scripts or habits that call `runs prune` or `worktree clean` and expect them to delete straight away.
- Every host that runs agent-mcp (p620, razer) at the next deploy, and the nixos_config herdr patch, which
  edits `src/runs.ts`.

## Constraints

- Must keep every check that exists today: the cross-server rename claim and the inode check in
  `pruneRuns`, the worktree lock, the identity check and the marker in `cleanOne`, and the symlink refusals.
- Quarantine stays on the same filesystem as the item, so the move is a rename and never a copy.
- The token must not be guessable and must not be reusable once it has been used.
- A saved patch may contain secrets from the worktree: it is written with mode 0600 under the state store,
  like the event logs, and the docs say so.
- No new runtime dependency.

## Open questions

The owner must decide these. My recommendation comes first in each.

1. **The server's automatic prune.** (a) It keeps deleting runs past `retain_days` without a token, because
   that retention is the owner's own config, but it goes through quarantine and restore too. (b) It stops
   deleting and only reports what is due, so every prune needs the owner.
2. **Breaking change on the CLI.** (a) Plain `runs prune` and `worktree clean` become the preview, and a
   new `--confirm <token>` deletes. `--dry-run` stays as an alias for the preview. (b) Keep the delete-at-once
   default and add the token as an opt-in.
3. **Quarantine lifetime.** (a) Quarantine only guards a single command: an item is deleted at the end of
   the command that moved it, or moved back if that command fails. No trash bin, no restore command. (b) Keep
   quarantined items for N days with a `restore` command, at the cost of disk space and a new command.
4. **Removing a dirty worktree (O4).** (a) Add it, behind an explicit flag on the preview (for example
   `--include-dirty`), so the token covers it and the patch is saved first. (b) Leave it out, and keep the
   manual `git worktree remove --force` for that case.
5. **Token lifetime.** (a) 10 minutes. (b) An hour, like config previews.
