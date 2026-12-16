---
status: approved
issue: 165
tiers:
  1: "light — one line in one test file, checked by the test itself"
reviewers:
  - codex-diff  # diff review: the manager (Claude) implements; Codex did not
files:
  - plan/2026-12-16-165-probes-state-dir.md
  - test/server.test.ts
dependencies: []
---

# Plan: the guard test creates the state folder before it writes probes.json

## Why

The test "agents_list reports a missing guard until it has a result for this version"
(`test/server.test.ts:886`) writes `<root>/state/agent-mcp/probes.json` straight after `setup()`, before
any tool call. The server creates that folder lazily, so on a slow CI runner the write can come first and
fail with ENOENT (PR #163, run 49822122426). The neighbouring test at line 866 calls `agents_list` before
its first write, so it does not race.

## Proposed outcome

- **O1.** The guard test no longer depends on the server having created its state folder.

## Design

`await mkdir(dir, { recursive: true })` before the write. `mkdir` is already imported and used this way
elsewhere in the file (line 752). Waiting for the server would test start-up order, which this test is not
about. Production code is unchanged.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The guard test does not depend on the server's state folder | the test passes when the server has not created the folder | pre-merge |

## Steps

1. `test/server.test.ts:888`: add `await mkdir(dir, { recursive: true });` after `const dir = ...` →
   verify with `node --test --test-name-pattern "missing guard" ...` and `npm run check`.
   Deps: none
   Traps: a new worktree needs `npm ci` before the tests run.
   Skills: none

## Tests

- `npm run check` passes.
- Red run: the test fails with ENOENT if the server is kept from creating the folder first. I'll show that
  by running the test body's write against a fresh root with no folder, before and after the fix.

## Rollback

Revert the one line.

## Deviations

None yet.

## Evidence

- 1: test/server.test.ts
- 1 red: `rm -rf <root>/state/agent-mcp after setup(), then the test's write (no mkdir)` → ENOENT: no such file or directory, open '.../state/agent-mcp/probes.json'
- 1: `the same simulation with the mkdir line, node --test --test-name-pattern "missing guard"` → pass 1, fail 0
- 1: `npm run check` → pass 788, fail 0, skipped 0
- O1: `node --test --test-name-pattern "missing guard" test/server.test.ts with the state folder removed first` → pass 1

## Review triage

- codex-diff r1: 1 finding
- codex-diff r1 F1 [blocker] the plan's Evidence section is empty: no recorded red run, focused test or npm run check => fixed (Evidence lines for step 1 and O1)
