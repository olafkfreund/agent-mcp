---
status: approved
issue: 190
author: olafkfreund
---

# Intent: worktree clean says which ignored files it would delete

## Problem

`agent-mcp worktree clean` treats a worktree whose only extra files are git-ignored as clean. The
preview offers it for removal without mentioning them, and `--confirm` deletes them with the tree
(`git worktree remove` removes ignored files without force). Those files can be build output, but
also work that exists nowhere else: a `.env` edited by hand, a local database, a downloaded model.
The owner sees `would remove <path>` and has no way to tell.

`docs/security.md` says "Ignored files are treated as disposable", and `docs/onboarding.md` says
`worktree clean` "never removes a worktree with uncommitted changes", which a reader can take to
cover ignored files. #182 left this default unchanged on purpose; its `--include-dirty` path refuses
trees with ignored files.

Most trees have ignored files by design: `worktrees.copy` entries (such as `.env`) must be
git-ignored (`src/worktrees.ts:139`), and `worktrees.symlink` entries (such as `node_modules`) are
usually ignored too. Those are copies or links of the source checkout, so deleting them loses
nothing. Keeping every tree with ignored files would stop `clean` from removing most trees.

## Proposed outcome

Written for option B, which the owner chose (Decisions below).

- **O1.** The default preview names, for each tree it would remove, the ignored files it would
  delete with it: a count and the first few paths. `worktrees.copy` and `worktrees.symlink` entries
  are left out of that list, since they come from the source checkout.
- **O2.** A tree with no ignored files beyond those entries previews exactly as today.
- **O3.** What `--confirm` removes does not change: the same trees as today, checked again as today.
- **O4.** `docs/security.md` and `docs/onboarding.md` say that ignored files are deleted with a
  tree, and how to see them first.

## Affected users and systems

- `agent-mcp worktree clean` preview output (CLI text), `src/worktrees.ts`, its tests and the two docs.
- Anyone who scripts against the preview text. The `--confirm` token flow and the journal format
  do not change.
- Hosts: none directly; the change reaches p620, razer and p510 through the next nixos_config bump.

## Constraints

- Must not change which trees are removed (unless the owner picks C).
- Must not read the contents of ignored files, only their names: they may hold secrets. Names are
  printed only to the owner's terminal, never into run records or logs.
- Must not slow the preview much on a tree with a large ignored folder (`node_modules`, `dist`):
  list with `git ls-files -o -i --exclude-standard --directory`, so a folder counts once.
- No force flags; `git worktree remove` stays as it is.

## Open questions

The owner decides which of these the default does:

- **A. Document only.** Keep the behaviour; fix the two docs so they say ignored files are deleted.
  Smallest change, but the owner still cannot see what a confirm would delete.
- **B. Show them (recommended).** Removal unchanged; the preview lists the ignored files it would
  delete, without the configured copy and symlink entries. The owner can see what goes before
  confirming, and nothing that used to be removed is suddenly kept.
- **C. Keep them.** A tree with ignored files beyond the copy and symlink entries is kept by default
  (`kept <path> (ignored files)`), and an opt-in flag removes it. Safest for data, but trees with
  build output (`dist/`, a local `node_modules`) would pile up until the owner passes the flag.

## Decisions (owner, 2026-12-20)

1. Option B: the preview lists the ignored files a removal would delete, without the configured copy and
   symlink entries; what is removed does not change.
