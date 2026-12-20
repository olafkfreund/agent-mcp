---
status: draft
issue: 190
intent: intent/2026-12-19-190-ignored-only-trees.md
tiers:
  1: "standard — new listing logic in src/worktrees.ts with a regression test; removal unchanged"
  2: "light — one print line in src/commands.ts, checked by a CLI test"
  3: "light — two docs files, checked by npm run check"
reviewers:
  - codex      # plan review (team policy: plan reviewer, steps not all light)
  - codex-diff # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-19-190-ignored-only-trees.md
  - src/worktrees.ts
  - src/commands.ts
  - test/worktrees.test.ts
  - test/cli.test.ts
  - docs/security.md
  - docs/onboarding.md
dependencies: []
---

# Plan: worktree clean says which ignored files it would delete

## Why

`agent-mcp worktree clean` previews a tree whose only extra files are git-ignored as `would remove <path>`,
and `--confirm` deletes those files with it. The owner can't see that a hand-edited `.env`, a local database
or a downloaded model goes too. Most trees have ignored files by design: `worktrees.copy` entries must be
git-ignored (`src/worktrees.ts:139`) and `worktrees.symlink` entries usually are. The owner chose option B
(intent `intent/2026-12-19-190-ignored-only-trees.md`, approved 2026-12-20): show them, remove the same trees.

## Proposed outcome

- **O1.** The default preview names, for each tree it would remove, the ignored files it would delete with
  it: a count and the first few paths. `worktrees.copy` and `worktrees.symlink` entries are left out.
- **O2.** A tree with no ignored files beyond those entries previews exactly as today.
- **O3.** What `--confirm` removes does not change: the same trees as today, checked again as today.
- **O4.** `docs/security.md` and `docs/onboarding.md` say that ignored files are deleted with a tree, and
  how to see them first.

## Design

In `previewOne` (`src/worktrees.ts:515-575`), on the clean path just before it returns `would remove`, list
the tree's ignored entries with `git ls-files -z -o -i --exclude-standard --directory` (through `probe`, as
the other git reads there). `--directory` reports a wholly ignored folder once (`dist/`), so a large
`node_modules` costs one line, not a walk of its files. Drop each entry that, with a trailing `/` removed,
equals a `config.worktrees.copy` or `config.worktrees.symlink` path. If any remain, set
`why: "<n> ignored: <a>, <b>, <c>, …"` (the first three in git's order, `…` only when there are more); else
leave `why` unset, so the entry is byte for byte what it is today.

Only names are read, never contents. The entry goes only to the preview's stdout: the token file stores
`items`, not `entries` (`src/commands.ts:592`, `printToken`), and nothing is logged. A child agent chooses
these names, so `src/commands.ts:582` prints `why` through `printable` as it already does `path`, escaping
control characters (a name holding a terminal escape would otherwise reach the owner's terminal).

The `--include-dirty` path needs nothing: it already refuses a tree with ignored files (`ignored files`,
`src/worktree-patches.ts:76`). `cleanConfirmed` and the token items are untouched, so O3 holds by
construction and by the existing confirm tests.

The #182 O1 baseline test (`test/worktrees.test.ts:810-833`) pins the default preview "byte for byte"
against #186. Its `o1-ignored-x` row gains `why: "1 ignored: build/"`; every other row and every item stays.
That is the one intended change to that baseline, and the test comment says so.

Alternatives rejected: listing every file (a `node_modules` tree prints thousands of lines); excluding
nothing (every tree with a configured `.env` would carry noise that hides the real finds); a new outcome
word such as `would remove (ignored)` (breaks anyone matching `would remove` and the summary count, for no
more information than `why` gives).

Risks: a git error while listing turns the entry into `kept ("git error")` through the existing `catch`,
which keeps a tree that used to be offered. That fails safe; it is not caught separately. A preview run
takes one more `git` call per removable tree.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The preview names the ignored files, without copy and symlink entries | new test in `test/worktrees.test.ts`: a tree with `build/out.bin`, `notes.db`, `.env` (a `copy` entry) and `node_modules` (a `symlink` entry) previews `why: "2 ignored: build/, notes.db"`; a tree with 5 ignored entries shows 3 and `…` | pre-merge |
| O2 A tree with no other ignored files previews as today | the #182 O1 baseline test, unchanged except its ignored row; a new case where only copy/symlink entries are ignored has no `why` | pre-merge |
| O3 Confirm removes the same trees | the existing confirm tests in `test/worktrees.test.ts` pass unchanged; the new O1 tree's token items equal those of today | pre-merge |
| O4 The docs say ignored files go with the tree | `docs/security.md` and `docs/onboarding.md` diff; `npm run check` | pre-merge |

## Steps

1. src/worktrees.ts:560-575 (`previewOne`, clean path): add the ignored listing and `why` described in
   Design, using `probe` and `config.worktrees.copy`/`symlink`. test/worktrees.test.ts: add the O1 and O2
   cases; update `O1_EXPECTED`'s `o1-ignored-x` row and the comment above it ("taken from #186; #190 adds
   the ignored-files why") → verify by `node --test test/worktrees.test.ts`.
   Deps: none
   Traps: `probe` runs git offline with its own env; split on `\0`, and drop the empty last field. Keep
   the order git gives. The tests skip off Linux (`{ skip: !linux }`), as their neighbours do.
   Skills: none
2. src/commands.ts:582: print `why` through `printable`. test/cli.test.ts: one case where an ignored
   file's name holds `\x1b[31m` and the preview line shows it escaped (`\u001b`) → verify by
   `node --test test/cli.test.ts`.
   Deps: 1
   Traps: none
   Skills: none
3. docs/security.md:179-183: replace "Ignored files are treated as disposable" with: ignored files are
   deleted with the tree; the preview lists them, without the configured `copy` and `symlink` entries.
   docs/onboarding.md:496-497: after "never removes a worktree with uncommitted changes", add that
   ignored files (build output, a local `.env`) go with the tree, and the preview names them →
   verify by `npm run check`.
   Deps: 1
   Traps: none
   Skills: none

## Tests

- `node --test test/worktrees.test.ts` → all pass, including the new O1/O2 cases.
- `node --test test/cli.test.ts` → all pass, including the escape case.
- `npm run check` → exit 0 (about 10 minutes on p620).

## Rollback

Revert the commits. Removal and the token format never changed, so an older binary reads the same tokens.

## Deviations

None yet.

## Evidence

## Review triage
