---
status: draft
issue: 176
coders:
  1: codex  # another provider named: the owner asked for Codex and agy as coders
tiers:
  1: "standard — new local logic in src/runs.ts with a regression test"
  2: "light — documentation only"
reviewers:
  - codex-plan  # plan review: step 1 is standard
  - agy-diff    # diff review: Codex implements, so agy reviews
files:
  - plan/2026-12-17-176-resume-repo-state.md
  - src/runs.ts
  - test/runs.test.ts
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: tell a resumed child the current branch, HEAD and changed-file counts

## Why

A run with `resume_session` continues an earlier session of the same backend (`src/runs.ts:725` passes it on;
Codex resumes the thread, Claude passes `--resume`, agy loads the session). That session's picture of the
repository can be stale: another run committed, the branch moved, files changed. Nothing tells the child.
claudexx sends this state with every transfer (`codexp.py` `project_state`), from a review on 2026-12-17.

## Proposed outcome

- **O1.** A resumed run's prompt starts with a labelled note: current branch (or "detached"), short HEAD, and
  counts of staged, unstaged and untracked files in the run's working folder.
- **O2.** A new run (no `resume_session`), a dry run and a folder that is not a git work tree get no note,
  and a git failure never fails the run.

## Design

- In `RunManager`, where the spec is built (`src/runs.ts:720-730`): when `request.resume_session` is set and
  this is not a dry run, call a new `repoNote(cwd)` and prepend its text to the prompt with a blank line.
- `repoNote` uses the existing `git()` helper from `src/policy.ts:241` (it already strips secrets from the
  environment): `rev-parse --abbrev-ref HEAD`, `rev-parse --short HEAD`, `status --porcelain=v1 -z`. Counts:
  staged = index column not space or `?`; unstaged = work-tree column not space; untracked = `??`.
- Text, exactly:
  `[agent-mcp] Repository now (it may have changed since this session last ran): branch <b>, HEAD <h>, <s> staged, <u> unstaged, <n> untracked.`
- Any git error, or a folder outside a work tree, returns no note. No file names are included (they can
  carry secrets or be long); counts only.
- The note goes in the prompt, not `instructions`, because a resumed backend may not re-read instructions.
  The prompt redaction in errors (`redactPrompt`, line 242) covers it like any prompt text.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A resumed run's prompt starts with the repository note | a `test/runs.test.ts` case: a fake adapter records the spec's prompt for a resumed run in a repo with 1 staged, 1 unstaged, 1 untracked file on branch `main` | pre-merge |
| O2 No note without resume, on a dry run or outside git; a git error never fails the run | test cases for a new run, a dry run and a non-git folder (the run still succeeds) | pre-merge |

## Steps

1. `src/runs.ts`: add `repoNote(cwd)` and prepend it for resumed runs as designed; `test/runs.test.ts`: the
   O1 and O2 cases with a fake adapter → verify with
   `node --test --test-name-pattern "#176" test/runs.test.ts`, a red run before the change, and `npm run check`.
   Deps: none
   Traps: `rev-parse --abbrev-ref HEAD` prints `HEAD` when detached (write "detached"); a new repo with no
   commit has no HEAD (no note, no failure); porcelain `-z` renames take two fields.
   Skills: none
2. `docs/tools.md` (the `resume_session` row) and `CHANGELOG.md` Unreleased: one line each saying a resumed
   run's prompt starts with the repository note → verify with `npm run check` (link test).
   Deps: 1
   Traps: none
   Skills: none

## Tests

- `npm run check` passes.
- Red run for step 1, recorded in Evidence.

## Rollback

Revert the commit; no stored state changes.

## Deviations

None yet.

## Evidence

## Review triage
