---
status: approved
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
- **O3.** Each run, batch, preview and dropped record is first moved aside (renamed) and checked again.
  Nothing is deleted unless every listed item passes. If one fails, every item moved aside is put back.
  Worktrees are checked under their locks and removed only once all of them pass.
- **O4.** A worktree with uncommitted or untracked work is never removed, as today: git's own refusal
  stays. Removing one through agent-mcp is #182.
- **O5.** Runs that are still running, and worktrees in use by a run, are never removed, as today.
- **O6.** The docs (`docs/tools.md`, `docs/config.md`, `docs/security.md`) and `--help` describe the new
  flow and the token's lifetime.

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
- Out of scope: claim ownership between prune passes (#183, a race in today's code) and removing dirty
  worktrees (#182).
- No new runtime dependency.

## Open questions

None. Settled by the owner on 2026-12-17 (intent approved with the recommendations):

1. The server's automatic prune keeps deleting runs past `retain_days` without a token, through its
   existing claim, check and put-back.
2. Plain `runs prune` and `worktree clean` become the preview; `--confirm <token>` deletes; `--dry-run`
   stays as an alias for the preview.
3. Quarantine guards a single command only: no trash bin, no restore command.
4. Revised by the owner on 2026-12-17, after two Codex plan reviews: a dirty worktree is not removed in
   #178. Removing it with patches is #182, and claim ownership between prune passes is #183.
5. A token is valid for 10 minutes.
