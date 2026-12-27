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
- D2 has no test of its own: a process id that changes hands cannot be forced. It was checked by reading. A tagged process
  that ends during the scan makes the scan inconclusive too; the next reconcile repeats it.
- D5: the list of links is its own file in the journal folder, written right before the first link goes, not a field of the
  journal. So it names exactly what was removed. Recovery puts no link through a folder that was replaced.
- D7 covers `CLAUDE_CONFIG_DIR` only, also from `coder_markers`, and keeps `..` as written. A relative `CODEX_HOME` stays
  relative to the run's folder, as documented: that login is the one agent-mcp protects.
- Three existing tests count how often recovery reads a record; they expect one read more (D1).

## Evidence

The new tests were run against the old code first; each failed there.

- 1 red: `node --test --test-name-pattern='earlier boot|became final after' test/runs.test.ts` → 2 failed
- 1: `node --test test/orphans.test.ts test/usage.test.ts` and the recovery tests of `test/runs.test.ts` → 0 failed
- 2 red: `node --test --test-name-pattern='puts them back|patch folder is a link' test/worktrees.test.ts` → 2 failed
- 2: the same, `test/worktree-patches.test.ts` and the recovery tests → 0 failed
- 3 red: the changed tests in `policy`, `secrets`, `agy-acp` and `cli` → 1 failed in each
- 3: the same four files → 0 failed
- 4 red: `node --test test/label-transfer.test.ts test/routing.test.ts` → 3 failed
- 4: the same and `test/server.test.ts` → 0 failed
- 5: lint, both type checks and every test file → 1,528 passed, 0 failed, 1 skipped. Temporary files were in memory: on
  the busy disk (about 230 ms per forced write) two queue tests fail on 0.3.0 and on this branch alike.
- 5: `nix build` of the package, before the review fixes → exit 0

## Review triage

- codex-diff r1: 10 findings
- codex-diff r1 F1 [blocker] the protected Codex login differs from the one used => fixed (D7 leaves `CODEX_HOME` alone)
- codex-diff r1 F2 [blocker] a config folder from `coder_markers` stays relative => fixed (set after the markers)
- codex-diff r1 F3 [blocker] `..` after a link is collapsed => fixed (no `resolve()`)
- codex-diff r1 F4 [blocker] a tagged process that ends during the scan is dropped => fixed (the scan is repeated)
- codex-diff r1 F5 [blocker] a link can be put back outside the worktree => fixed (the folder is checked, with a test)
- codex-diff r1 F6 [blocker] the journal's links are not those removed => fixed (written right before the removal)
- codex-diff r1 F7 an oversized import line is read as its start => fixed (reported as oversized, with a test)
- codex-diff r1 F8 a refused import leaves its input open => fixed (with a test)
- codex-diff r1 F9 no evidence, and no check of the poll's waiters => fixed (this section, and a test)
- codex-diff r1 F10 `files:` misses two manifests => rejected: recorded as a deviation; the plan is approved
