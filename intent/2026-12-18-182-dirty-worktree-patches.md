---
status: draft
issue: 182
author: olafkfreund
---

# Intent: opt-in removal of dirty agent worktrees, with the work saved as patches first

## Problem

`agent-mcp worktree clean` never removes a worktree that holds uncommitted or untracked work. It keeps it,
and git refuses it too (`cleanWorktrees` and the #178 preview and confirm flow in `src/worktrees.ts`). That
is the right default. But it leaves no safe way to remove such a worktree: on 2026-12-17 one needed a patch
backup made by hand, then `git worktree remove --force`.

Codex and agy reviewed the issue on 2026-12-18. The design in #182 is viable for work git can represent.
These gaps must be settled first:
- **Quiescence.** Neither the agent lock (`src/policy.ts`, `acquireLock`) nor `git worktree move` stops a
  process that already has a file or folder open inside the tree. Identity, branch and `HEAD` can all match
  while file contents change after the patches were made.
- **Binding.** The #178 token binds the worktree record (`removeItemSchema`, `src/worktrees.ts`). It has no
  dirty-removal mode and no binding to the dirty content. A token from a clean preview must not authorise a
  dirty removal.
- **Byte-exact capture.** `git()` in `src/policy.ts` decodes its output and trims it, `captureDiff`
  (`src/diff.ts`) truncates at 1 MiB, and `snapshot()` writes untracked blobs into the shared object store.
  None of them can make the patches.
- **Untrusted config.** `diff.external`, textconv, `noprefix`/`mnemonicPrefix`, colour, end-of-line
  conversion and clean filters can each change the patch bytes.
- **State patches cannot hold:** unmerged index entries, submodules, nested `.git` folders, and ignored
  files.
- **Recovery.** A crash after the move must not strand the moved worktree, its record or its lock. #183's
  claim sweep does not cover worktree records (`PRUNE_CLAIM_STORES`, `src/prune-claims.ts`, PR #186).

## Proposed outcome

- **O1.** Without an explicit opt-in, `worktree clean` behaves exactly as today. A dirty worktree is listed as
  kept and never removed.
- **O2.** With the opt-in, the preview lists each dirty worktree it would remove, with what its patches will
  hold. The token binds the opt-in and the dirty state it previewed. A confirm whose worktree changed after
  the preview removes nothing.
- **O3.** Before anything is removed, the work is saved outside the worktree as two patches: staged changes
  against `HEAD`, and the working tree against the index, untracked files included. They are written
  private (0600) and durable, under the state directory, with the base `HEAD` and the restore order.
  Applying them to `HEAD` in a scratch checkout reproduces the index and every file's bytes, type and mode.
  If it does not, nothing is removed.
- **O4.** Making the patches adds no object to the repository's object store.
- **O5.** A worktree with unmerged entries, submodules, nested `.git` folders, ignored files, or content the
  round trip can't reproduce (filters, end-of-line conversion) is kept and reported with the reason.
- **O6.** A failure or crash at any point after the worktree is moved aside leaves a state that the next
  `worktree clean` reports or restores. It never strands the worktree, its record or its lock, and never
  overwrites a worktree that now occupies the original path.
- **O7.** Tests cover O1-O6 with real git: staged, unstaged, partly staged, untracked, binary, symlink,
  mode-change and same-size edits, empty halves, every refusal case, and injected failures after the move.

## Affected users and systems

- `src/worktrees.ts` (preview, confirm, removal, recovery), `src/policy.ts` (git helpers, used or added),
  `src/cleanup.ts` (the token schema), `src/commands.ts` and `src/cli.ts` (the opt-in flag), and the docs.
- Every host that runs agent-mcp worktrees: p620, razer and p510 (p510 needs the owner's OK to deploy).
- Agents whose worktrees are cleaned. Their uncommitted work moves from the worktree into the patch store.

## Constraints

- **Must wait for PR #186 to merge.** It changes `putBackFile` and the claim model this builds on.
  Design can go ahead now.
- Deletion of uncommitted work: heavy tier. Intent, spec and plan, each approved. A diff review by a provider
  other than the implementer.
- No new dependency. git through `child_process`, streamed, with the safe git environment (`GIT_SAFE`).
- Never weaken the default: the opt-in is per command, not a config default.

## Open questions

1. **Quiescence.** Should agent-mcp refuse a dirty removal while any process still has its cwd or an open
   file inside the tree? (Linux `/proc/*/cwd` and `/proc/*/fd`, so unknown elsewhere.) Or should it only
   require the agent lock to be free and document the residual risk? I propose refusing when the check finds
   a process, and refusing on hosts where `/proc` can't tell.
2. **Ignored files.** Refuse a tree that has any (my proposal), or drop them as today's `remove --force`
   would?
3. **Patch retention.** Keep the patches until the owner deletes them (my proposal), or prune them with
   `policy.retain_days`, through the #183 claim flow?
4. **Flag name.** `worktree clean --include-dirty` (my proposal), or something else?
