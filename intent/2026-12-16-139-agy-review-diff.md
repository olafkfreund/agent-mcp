---
status: approved
issue: 139
author: olafkfreund
---

# Intent: agy reviews with review_target don't get the diff

## Problem

An agy `review` run on ACP has no shell: agent-mcp denies every command, and
since #136 agy is told so up front. So agy can't run `git diff`. A caller who
sets `review_target` (`uncommitted`, `base:<ref>`, `commit:<sha>`) gets only a
`Review target: ...` line in agy's prompt, which agy can't act on. Today the
caller has to paste the diff into the prompt by hand, or write it to an ignored
file in the worktree for agy to read (done for #133 and #136).

Letting agy run `git` is not safe: ACP has no sandbox, agy writes the command
line, and a repository's own git config (`core.fsmonitor`, `diff.external`,
textconv drivers, pager, aliases) can make `git diff` run any program. The
owner chose option A: agent-mcp runs git itself and hands agy the result.

## Proposed outcome

- **O1.** An agy ACP `review` with `review_target` gets, in its first prompt,
  the diff that target names, produced by agent-mcp with its git safety flags
  (hooks and fsmonitor off, no external diff, no textconv).
- **O2.** A diff larger than a fixed cap is cut, and the prompt says it was
  cut and how large it was.
- **O3.** A target git can't resolve (a bad ref, not a git repository) fails
  the run before agy starts, with a clear reason, instead of sending agy an
  empty diff.
- **O4.** Codex, Claude, agy `ask` and `implement`, and runs without
  `review_target` are unchanged; the no-shell rule and the denial rule stay.
- **O5.** A live agy review on p620 with only `review_target: "base:main"`
  and a plain prompt reviews the real diff and succeeds.

## Affected users and systems

- agent-mcp: the agy ACP backend (`src/backends/agy-acp.ts`), the git helpers
  (`src/diff.ts`, `GIT_SAFE` in `src/policy.ts`), docs and changelog.
- Callers of agy reviews: the `second-opinion` skill's agy diff reviews, which
  can drop the hand-pasted diff once deployed.
- p620 and razer at the next agent-mcp bump.

## Constraints

- agy still gets no shell; agent-mcp alone runs git, with the same safety
  flags it uses for its own workspace checks.
- No secrets in the prompt: the diff is the repository's content, as a caller
  pasting it would send today.
- Nothing that works today may break; `npm run check` passes.

## Open questions

None. Owner's decisions (2026-12-16, all three proposals accepted):

1. **The cap:** 200,000 characters of diff, cut at a line boundary, with a note
   such as "diff cut at 200,000 of N characters".
2. **The print transport:** ACP only; print keeps the `Review target:` line.
3. **`uncommitted`:** tracked changes against `HEAD` (staged and unstaged),
   plus the names of untracked files, not their content.
