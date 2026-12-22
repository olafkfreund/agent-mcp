---
status: approved
issue: 210
tiers:
  1: "light — one mapped argument in one source file, with an existing argument test"
  2: "light — changelog and one documentation sentence"
reviewers:
  - codex-diff  # diff review (team policy); every step is light with a check, so no plan review
files:
  - plan/2026-12-22-210-haiku-plan-mode.md
  - src/backends/claude.ts
  - test/claude.test.ts
  - docs/config.md
  - CHANGELOG.md
dependencies: []
---

# Plan: a read-only Claude run asked for Haiku runs on Haiku

## Why

agent-mcp starts read-only Claude runs in plan mode. There Claude Code answers the alias `haiku` with Sonnet, so the run
costs more than asked and its routing label credits the wrong model.

Measured on 2026-12-22 on Claude Code 2.1.355, one short prompt each (p620):

| Main model | Mode | Model that answered |
|---|---|---|
| `haiku` | plan | claude-sonnet-5-6 |
| `haiku` | dontAsk | claude-haiku-5-5 |
| `claude-haiku-5-5` | plan | claude-haiku-5-5 |
| `haiku`, with `ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku-5-5` | plan | claude-sonnet-5-6 |
| unavailable model, `--fallback-model haiku` | plan | claude-haiku-5-5 |

An agent-mcp run on p510 asked for `haiku` was also answered by claude-sonnet-5-6.

## Proposed outcome

- **O1.** A read-only Claude run asked for `haiku` is answered by Haiku, still in plan mode.
- **O2.** Every other model name, and `haiku` outside plan mode, reaches Claude Code unchanged.

## Design

- In `start` of `src/backends/claude.ts`, when the mode is `plan` and `spec.model` is exactly `haiku`, pass
  `--model claude-haiku-5-5`. A constant beside the adapter holds the full name, with a `shortcut:` comment: it must be
  raised when the alias moves to a newer Haiku.
- The permission mode, tools, deny rules and settings do not change, so this is not a security change.
- The mapping is in the adapter, after admission: `allowed_models`, rungs, labels and the recorded `model` keep `haiku`.
  `model_used` keeps naming the model that answered.
- `--fallback-model` is left alone: a `haiku` fallback is not swapped.

Rejected:

- `dontAsk` instead of plan mode: replaces the read-only protection to fix a name, and needs a security review.
- `haiku[1m]`: avoided the swap in one test, but asks for another context size and depends on undocumented behaviour.
- Full names in every configuration: each owner would have to know about the swap, and `allowed_models` would change.
- Accepting Sonnet: `model_used` already shows it, but the extra cost and wrong credit stay.

Risk: when a newer Haiku ships, read-only runs stay on 5.5 until the constant is raised, and fail if 5.5 is retired.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A read-only run asked for `haiku` is answered by Haiku in plan mode | argument test, and a live `ask` run whose `model_used` is claude-haiku-5-5 | pre-merge |
| O2 Other names, and `haiku` outside plan mode, are unchanged | argument test over both cases | pre-merge |

## Steps

1. `src/backends/claude.ts` (argument list in `start`): map `haiku` to the full name in plan mode. `test/claude.test.ts`:
   expect the full name in the existing plan-mode argument test; add a test that `sonnet` in plan mode and `haiku` in
   `acceptEdits` pass through unchanged → verify by the Claude adapter tests, failing before the change
   Deps: none
   Traps: the test fixture's default model is `haiku` in plan mode, so other exact-argument tests may need the full name
   Skills: none
2. `docs/config.md` (Claude models) and `CHANGELOG.md` (Unreleased, Fixed): say that read-only runs pass Haiku's full
   name, and why → verify by the repository's normal checks
   Deps: 1
   Traps: none
   Skills: none

## Tests

- The full test suite, type check and CI.
- Live: one `ask` run with `--model haiku` from the built branch; `model_used` must be claude-haiku-5-5.

## Rollback

Revert the commit. Read-only `haiku` runs go back to being answered by Sonnet.

## Deviations

None yet.

## Evidence

- 1 red: `node --test test/claude.test.ts` → 38 pass, 2 fail (the two tests that expect the full name)
- 1: `node --test test/claude.test.ts` → 40 pass, 0 fail
- 2: `npm run lint`, `tsc --noEmit` and `tsc --noEmit -p tsconfig.test.json` → exit 0
- O1: `cli.ts run --backend claude --kind ask --model haiku` from this branch → model_used claude-haiku-5-5, recorded model haiku (run dd7c27bc-73d6-4cbe-9f84-61b5ae4f4811 on p620)
- O2: `node --test test/claude.test.ts` → sonnet in plan mode and haiku in acceptEdits reach the command unchanged
- Full suite: no test failed; `test/runs.test.ts` (282 pass) and `test/agy-acp.test.ts` (146 pass) were run on their own
  after a 110 s limit of the manager's cut them off.

## Review triage

- codex-diff r1: 1 finding
- codex-diff r1 F1 the live run's evidence names no run id => fixed (run id added to O1)
