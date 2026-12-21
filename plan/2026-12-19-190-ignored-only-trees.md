---
status: approved
issue: 190
intent: intent/2026-12-19-190-ignored-only-trees.md
tiers:
  1: "standard — new listing logic in src/worktrees.ts with a regression test; removal unchanged"
  2: "light — one CLI test in test/cli.test.ts, no source change"
  3: "light — two docs files, checked by npm run check"
reviewers:
  - codex      # plan review (team policy: plan reviewer, steps not all light)
  - codex-diff # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-19-190-ignored-only-trees.md
  - src/worktrees.ts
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

In `previewOne` (`src/worktrees.ts:515-575`), on the clean path just before it returns `would remove`
(line 561 on), list the tree's ignored entries and put them in the entry's `why`. Removal, the token item
and `cleanConfirmed` do not change. The same path serves the preview with and without `--include-dirty`:
an ignored-only tree is clean, so it takes this path either way (`src/worktrees.ts:544`); the dirty-capture
refusal at `src/worktree-patches.ts:76` is for dirty trees only and is unchanged.

**Listing.** `git ls-files -z -o -i --exclude-standard --directory` through `probe`. `--directory` reports a
wholly ignored folder once (`dist/`), so a large `node_modules` costs one name, not a walk of its files;
a symlink is a plain name. Split on `\0` and drop the empty last field; keep git's order.

**Configured entries.** `config.worktrees.copy` and `config.worktrees.symlink` paths are checkout-relative
(`src/config.ts:152`). For each listed name `n` (trailing `/` removed):
- `n` equals a configured path: drop it.
- `n` is a folder that holds a configured path (`p` starts with `n + "/"`), e.g. `cache/` for a copy
  `cache/.env`: list that folder again with `git ls-files -z -o -i --exclude-standard --directory -- <n>/`
  (a literal pathspec), drop the configured paths from that listing, and use what remains in place of `n`.
  So `cache/` alone with only `cache/.env` shows nothing, and `cache/` with `cache/.env` and `cache/db`
  shows `cache/db`. The second listing can again return a folder holding a configured path; repeat, which
  ends because each pass goes one level deeper.
- otherwise keep `n`.

**Rendering.** If names remain, `why` is `"<n> ignored: <a>, <b>, <c>, …"`: the first three, and `…` only
when there are more. Otherwise `why` stays unset, so the entry is byte for byte what it is today. A child
agent chooses these names, so each name is escaped where `why` is built: every `\p{Cc}`, `\p{Cf}`,
U+2028 and U+2029 character becomes `\uXXXX`, as `terminalSafe` does in `src/cli.ts:47-48`. That covers
ESC and LF, so a name can neither drive the terminal nor print a second, fake preview line. `printable`
(`src/configure.ts:216`) is not reused: it leaves LF alone by design.

**Listing failure.** The listing runs in its own `try`. If git fails (for example `execFile`'s 1 MiB
default `maxBuffer`, `src/policy.ts:271`, on a tree with very many ignored names), the tree stays
`would remove` with its token item, and `why` is `"ignored files not listed"`. A failed listing never
changes what is removed (O3) and never hides that the list is missing.

Only names are read, never contents. The entry goes only to the preview's stdout: the token stores `items`,
not `entries` (`src/commands.ts:581-591`), and nothing is logged.

The #182 O1 baseline test (`test/worktrees.test.ts:810-833`) pins the default preview against #186. Its
`o1-ignored-x` row gains `why: "1 ignored: build/"`; every other row and every item stays. That is the one
intended change to that baseline, and its comment says so.

Alternatives rejected: listing every file (a `node_modules` tree prints thousands of lines); excluding
nothing (every tree with a configured `.env` would carry noise that hides the real finds); suppressing any
folder that holds a configured path (hides an unconfigured sibling); a new outcome word such as
`would remove (ignored)` (breaks anyone matching `would remove` and the summary count, for no more
information than `why` gives); raising `maxBuffer` (still has a limit; the fallback is needed anyway).

Risks: one or more extra `git` calls per removable tree in the preview. A git version that lists
differently changes only the `why` text; removal does not depend on it.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The preview names the ignored files, without copy and symlink entries | new tests in `test/worktrees.test.ts`: (a) a tree with `build/out.bin`, `notes.db`, `.env` (a `copy` entry) and `node_modules` (a `symlink` entry) previews `why: "2 ignored: build/, notes.db"`; (b) 5 ignored names show 3 and `…`; (c) a copy `cache/.env` alone under an ignored `cache/` shows nothing, and with `cache/db` shows `1 ignored: cache/db`; (d) a name holding ESC and LF shows both as `\u001b` and `\u000a` | pre-merge |
| O2 A tree with no other ignored files previews as today | the #182 O1 baseline test, unchanged except its ignored row; a tree whose only ignored files are copy/symlink entries has no `why` | pre-merge |
| O3 Confirm removes the same trees | the existing confirm tests pass unchanged; the new O1 trees' token items equal those of a tree with no ignored files; a listing that fails (git made to fail for that call) keeps `would remove` and its item, with `why: "ignored files not listed"` | pre-merge |
| O4 The docs say ignored files go with the tree | `docs/security.md` and `docs/onboarding.md` diff; `npm run check` | pre-merge |

## Steps

1. src/worktrees.ts:561-575 (`previewOne`, clean path): add the listing, the configured-entry filter, the
   rendering and the listing-failure fallback described in Design. test/worktrees.test.ts: add cases
   O1 (a)-(d), O2 and O3 from Done when; update `O1_EXPECTED`'s `o1-ignored-x` row and the comment above
   it ("taken from #186; #190 adds the ignored-files why") → verify by `node --test test/worktrees.test.ts`.
   Deps: none
   Traps: the shared fixture ignores only `.env`, `node_modules` and `build/` (`test/worktrees.test.ts:34`);
   the new cases add their own ignore rules (`notes.db`, `cache/`, the truncation names, the ESC/LF name)
   or they test the untracked-file refusal instead. `probe` runs git offline with its own env. The tests
   skip off Linux (`{ skip: !linux }`), as their neighbours do. To make the listing fail in the O3 case,
   use a hook or injected git, as the #182 tests do; do not depend on a 1 MiB real tree.
   Skills: none
2. test/cli.test.ts: one `worktree clean` preview case where an ignored file's name holds ESC and LF; the
   printed `would remove` line shows `\u001b` and `\u000a` and is one line → verify by
   `node --test test/cli.test.ts`.
   Deps: 1
   Traps: none
   Skills: none
3. docs/security.md:184: replace "Ignored files are treated as disposable" with: ignored files are deleted
   with the tree; the preview names them, without the configured `copy` and `symlink` entries.
   docs/onboarding.md:496-497: after "never removes a worktree with uncommitted changes", add that ignored
   files (build output, a local `.env`) go with the tree, and the preview names them →
   verify by `npm run check`.
   Deps: 1
   Traps: none
   Skills: none

## Tests

- `node --test test/worktrees.test.ts` → all pass, including the new O1-O3 cases.
- `node --test test/cli.test.ts` → all pass, including the escape case.
- `npm run check` → exit 0 (about 10 minutes on p620).

## Rollback

Revert the commits. Removal and the token format never changed, so an older binary reads the same tokens.

## Deviations

- Step 1: a folder git collapses that holds a configured path is read with `readdir`, not re-listed with git.
  `git ls-files -o -i --exclude-standard --directory -- cache/` (also `cache/*`, `:(literal)cache/`) still
  prints `cache/`, so the planned re-listing would never end. git collapses a folder only when nothing in
  it is tracked (with one tracked file it lists the entries), so everything below it is ignored and
  `readdir` gives the same names. The recursion ends at the leaves.

## Evidence

- 1: `node --test --test-name-pattern="#190|#182 O1" test/worktrees.test.ts` → 8 pass, 0 fail
- 1 red: the same against `HEAD:src/worktrees.ts` → 2 pass, 6 fail
- 1: after codex-diff r1, `node --test --test-name-pattern="#190|#182 O1" test/worktrees.test.ts` → 9 pass, 0 fail; `npm run lint`, both `tsc --noEmit` → clean
- 2: `node --test --test-name-pattern="#190" test/cli.test.ts` → 1 pass, 0 fail
- 3: `npm run check` → exit 0, 985 pass, 0 fail
- 3: after codex-diff r1, `npm run check` → exit 0, 986 pass, 0 fail
- O1: test/worktrees.test.ts
- O2: test/worktrees.test.ts
- O3: test/worktrees.test.ts
- O4: docs/security.md

## Review triage
- codex r1: 4 findings
- codex r1 F1 [blocker] a failed listing would turn a removable tree into `kept ("git error")`, changing removal (O3); `probe`'s buffered `execFile` can fail on many names => fixed (Design: Listing failure keeps the item with `why: "ignored files not listed"`; O3 test added)
- codex r1 F2 [blocker] git reports an ignored parent `cache/` for a configured copy `cache/.env`, leaving a false warning, while suppressing `cache/` would hide siblings => fixed (Design: Configured entries re-lists such a folder; O1 test (c))
- codex r1 F3 `printable` leaves LF unescaped, so a name could print a fake second line => fixed (Design: Rendering escapes all control and format characters at build time; O1 test (d) and step 2)
- codex r1 F4 wrong line refs (`src/commands.ts:583`, `:591`, `docs/security.md:184`) and the fixture's ignore rules don't cover the new names => fixed (refs corrected; step 1 Traps)
- codex r1 claim "`--include-dirty` already refuses a tree with ignored files" refuted: an ignored-only tree takes the clean path with the flag too => fixed (Design paragraph 1)
- codex-diff r1: 4 findings
- codex-diff r1 F1 a folder swapped for a symlink between the listing and `readdir` would be followed, printing names from outside the tree => fixed (src/worktrees.ts: `lstat` before and after `readdir`, same `dev`/`ino` and a real folder, else the listing fails to `ignored files not listed`; the swap race itself has no test)
- codex-diff r1 F2 a non-UTF-8 name decodes to U+FFFD and could match a configured path holding U+FFFD, hiding a file => fixed (src/worktrees.ts: a name with U+FFFD is never filtered)
- codex-diff r1 F3 a format character above U+FFFF was escaped as its high surrogate only => fixed (src/worktrees.ts: `codePointAt`, printed as `\u{…}`; test "a character above U+FFFF is escaped whole")
- codex-diff r1 F4 the O3 check compared only the item kind => fixed (test/worktrees.test.ts: the full token item equals a preview taken before the ignored files were added, and before the failure was armed)
