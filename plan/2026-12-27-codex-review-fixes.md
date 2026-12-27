---
status: approved
issue: none
spec: spec/2026-12-27-codex-review-fixes.md
# coders: none. The fixes are small, and the manager has the code at hand.
tiers:
  1: "heavy — decides which processes recovery signals"
  2: "heavy — deletes worktrees"
  3: "heavy — isolation and credentials"
  4: "standard — bounds and label order, each local"
  5: "light — changelog and version"
reviewers:
  - codex (diff)  # another provider than the implementer, and the one that found the defects
files:
  - intent/2026-12-27-codex-review-fixes.md
  - spec/2026-12-27-codex-review-fixes.md
  - plan/2026-12-27-codex-review-fixes.md
  - src/**
  - test/**
  - docs/**
  - CHANGELOG.md
  - package.json
  - package-lock.json
  - .claude-plugin/**
  - flake.nix
dependencies: []
---

# Plan: fix what the Codex review of 0.3.0 found

The decisions D1 to D18 are in the spec.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 recovery signals only the run's processes | tests for D1 to D3 | pre-merge |
| O2 clean keeps the store and the links | tests for D4 to D6 | pre-merge |
| O3 no extra settings, access or image write | tests for D7 to D11 | pre-merge |
| O4 bounded memory and handles | tests for D14 and D15, the full suite | pre-merge |
| O5 imported labels count by date | tests for D16 and D17 | pre-merge |

## Steps

Each step starts with its failing test.

1. Recovery, D1 to D3 → verify by `node --test test/orphans.test.ts test/usage.test.ts` and the recovery tests in `test/runs.test.ts`
   Deps: none
   Traps: a record without a boot id keeps its present path.
2. Worktrees, D4 to D6 → verify by `node --test test/worktrees.test.ts test/worktree-patches.test.ts`
   Deps: none
   Traps: an older journal has no link list.
3. Children and credentials, D7 to D11 → verify by the tests of `policy`, `secrets`, `claude`, `agy-acp` and `cli`
   Deps: none
4. Bounds and labels, D12 to D18 → verify by the tests of `label-transfer`, `routing`, `server`, `policy` and `codex`
   Deps: none
5. Changelog and version 0.3.1 → verify by the full checks
   Deps: 1 to 4

## Post-merge

1. Publishing 0.3.1 waits for the owner.

## Tests

Lint, both type checks and every test file: no failure.

## Rollback

Revert the merge commit.

## Deviations

- `server.json` and `plugins/claude/.claude-plugin/plugin.json` carry the version too; `files:` does not name them.
- D2 and D14 have no test of their own: a process id that changes hands cannot be forced, and the poll's waiters are not
  visible from outside. Both were checked by reading, and the existing tests of the two paths pass.
- `doctor` still leaves a relative `CODEX_HOME` unchecked, since the server may run in another folder. It now looks at the
  variable as set (D7).
- Three existing tests count how often recovery reads a record; they expect one read more (D1).

## Evidence

None yet.

## Review triage

None yet.
