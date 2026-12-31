---
status: approved
issue: 270
tiers:
  1: "light — a few sentences in two documents, with existing checks"
reviewers:
  - codex (diff) # agent-team mode is on
files:
  - docs/onboarding.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-31-270-include-dirty-docs.md
dependencies: []
---

# Plan: say what worktree clean --include-dirty does

## Why

Onboarding step 11 and the security page say that `worktree clean` never removes a worktree with uncommitted changes and
never uses force. With `--include-dirty` it does both, after it saved the changes as patches. A reader could lose sight of
work, or not find the option. Step 11 also does not say how to continue a run.

## Proposed outcome

- **O1.** Both pages say what happens with and without `--include-dirty`, as the code and `docs/tools.md` do.
- **O2.** Onboarding step 11 points to how to continue a run.

## Design

Correct the sentences in place; the full description stays in `docs/tools.md`. No release: only documentation changes.
Rejected: repeating the list of exceptions, which would be a second copy to maintain. Risk: none for running systems.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Both pages match the code | comparison with `src/worktrees.ts` and `docs/tools.md` | pre-merge |
| O2 Step 11 links to the tour | link and anchor exist | pre-merge |

## Steps

1. `docs/onboarding.md` step 11, `docs/security.md` (cleanup), `CHANGELOG.md`: correct and add the sentences → verify by `npm run check` and the link check
   Deps: none
   Traps: no private data in examples
   Skills: none

## Tests

`npm run check` passes; every relative link and anchor in the changed lines exists.

## Rollback

Revert the pull request.

## Deviations

None yet.

## Evidence

- 1: 05069d1
- 1: cf3dd26
- 1: `npm run check` (its four parts, run in parallel, before the review fixes) → lint and both type checks exit 0; 1615 tests, 1614 pass, 0 fail, 1 skipped
- O1: `src/worktrees.ts` compared with both pages → they agree
- O2: docs/showcase.md

## Review triage

- codex-diff r1: 3 findings
- codex-diff r1 F1 An interrupted dirty cleanup is offered again without the flag => fixed (cf3dd26)
- codex-diff r1 F2 Not every dirty worktree is removed with the flag => fixed (cf3dd26)
- codex-diff r1 F3 Not every backend can steer => fixed (cf3dd26)
