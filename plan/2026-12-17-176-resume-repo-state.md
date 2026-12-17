---
status: approved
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
  counts of staged, unstaged and untracked files in the run's working folder. Exception: a Codex review with
  `review_target` ignores the prompt (it already reports `prompt_ignored`), so its child never sees the note.
- **O2.** A new run (no `resume_session`), a dry run and a folder that is not a git work tree get no note. A
  git failure or a stalled git never fails or holds up the run: past a 2-second budget the run starts
  without a note.
- **O3.** Prompt redaction is unchanged: the text redacted from errors, structured output and the debug log
  is still the caller's own prompt, so an adapter that echoes only that prompt is still redacted.

## Design

- `RunManager` gets an injectable `repoNote?: (cwd: string) => Promise<string | undefined>` option (like
  `stopGroup`), defaulting to a new `repoNote` in `src/runs.ts`. Where the spec is built
  (`src/runs.ts:720-730`): when `request.resume_session` is set and this is not a dry run, race the note
  against a 2-second budget (`Promise.race` with a timer that resolves `undefined`, unref'd) and, if there is
  a note, prepend it to the prompt with a blank line. Any rejection is caught and means no note.
- The default `repoNote` runs `git` through `execFile` with the existing `gitEnv()` (`src/git-env.ts`), a
  2-second `timeout` and `killSignal: "SIGKILL"`, so a stalled git is killed, not left behind. Commands:
  `rev-parse --abbrev-ref HEAD`, `rev-parse --short HEAD`, `status --porcelain=v1 -z --untracked-files=all`.
- Counts from porcelain: `??` is untracked only; otherwise staged when the index column is not a space,
  unstaged when the work-tree column is not a space (one entry can be both). A rename's second `-z` field is
  skipped.
- Text, exactly:
  `[agent-mcp] Repository now (it may have changed since this session last ran): branch <b>, HEAD <h>, <s> staged, <u> unstaged, <n> untracked.`
- `--abbrev-ref` printing `HEAD` means detached; no HEAD (no commit yet) or a folder outside a work tree
  means no note. No file names are included; counts only.
- The note goes in the prompt, not `instructions`, because a resumed backend may not re-read instructions.
- Redaction keeps the caller's prompt: the run keeps the original prompt (before the note) and passes that to
  `redactPrompt` (`src/runs.ts:242`, used at lines 1119 and 1139) and to the debug log (`src/debuglog.ts:25`),
  not `run.spec.prompt`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A resumed run's prompt starts with the repository note | a `test/runs.test.ts` case: a fake adapter records the spec's prompt for a resumed run in a repo on `main` with 1 staged, 1 unstaged and 2 untracked files under one new folder → `1 staged, 1 unstaged, 2 untracked`; and a resumed Codex `review_target` run still reports `prompt_ignored` | pre-merge |
| O2 No note without resume, on a dry run or outside git; a failed or stalled git never blocks | cases: a new run (no note); a dry run where an injected `repoNote` counts calls (0) and `adapter.capabilities(spec)` sees no note; a non-git folder (run succeeds, no note); an injected `repoNote` that never resolves (the run reaches the adapter without a note, within the budget plus slack) | pre-merge |
| O3 Prompt redaction still uses the caller's prompt | the existing redaction tests (`test/runs.test.ts:2577`, `:3498`) extended with a resumed run whose adapter echoes only the caller's prompt, including one under the short-prompt threshold: redacted as before | pre-merge |

## Steps

1. `src/runs.ts`: the `repoNote` option and default, the budgeted race, the prepend, and redaction from the
   caller's prompt; `test/runs.test.ts`: the O1, O2 and O3 cases → verify with
   `node --test --test-name-pattern "#176" test/runs.test.ts`, a red run before the change, and
   `npm run check`.
   Deps: none
   Traps: `--abbrev-ref HEAD` prints `HEAD` when detached; a repo with no commit has no HEAD; `-z` renames
   take two fields; a timer must be cleared or unref'd so tests don't hang; tests make their temp repos with
   `git init` and a local `user.name`/`user.email`.
   Skills: none
2. `docs/tools.md` (the `resume_session` row, line 119) and `CHANGELOG.md` Unreleased: one line each saying a
   resumed run's prompt starts with the repository note, except a Codex `review_target` review →
   verify with `npm run check` (link test).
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

- 1: src/runs.ts
- 1 red: `node --test --test-name-pattern "#176" test/runs.test.ts` with the src/runs.ts change removed → pass 3, fail 4 (the note, the stalled probe and both redaction cases fail; the three no-note guards pass on the old code by design)
- 1: `node --test --test-name-pattern "#176" test/runs.test.ts` → pass 7, fail 0
- 1: `npm run check` → pass 814, fail 0, skipped 0
- 2: docs/tools.md
- 2: `npm run check` → pass 814, fail 0, skipped 0
- O1: `only a resumed run receives the branch, HEAD and changed-file counts (#176)` and `a resumed Codex review with a target still reports prompt_ignored (#176)` → pass
- O2: `a resumed dry run skips the repository probe ... (#176)`, `a resumed run outside git succeeds without a repository note (#176)`, `a stalled repository probe gives way to the adapter within its budget (#176)` → pass
- O3: `the caller's prompt is redacted from structured output only at 32 code points or more (#59, #176)` and `the caller's long prompt inside an exception is redacted from the debug log (#67, #176)` → pass

## Review triage

- codex-plan r1: 5 findings
- codex-plan r1 F1 [blocker] prepending the note to run.spec.prompt would break prompt redaction, which matches the exact prompt => fixed (redaction keeps the caller's prompt; O3 and extended redaction tests)
- codex-plan r1 F2 [blocker] a stalled git could hold up admission after a worktree is made => fixed (2-second budgeted race, git killed on timeout, injectable repoNote, a never-resolving probe test)
- codex-plan r1 F3 `??` counted as both unstaged and untracked; untracked folders collapsed => fixed (`??` untracked only, `--untracked-files=all`, two files in one new folder in the check)
- codex-plan r1 F4 a resumed Codex review_target run drops the prompt, so the note never arrives => fixed (stated as an exception in O1 and the docs; the test checks prompt_ignored is kept)
- codex-plan r1 F5 the dry-run check could not fail => fixed (injected repoNote call count is 0, and capabilities(spec) sees no note)
- agy-diff r1: 0 findings
