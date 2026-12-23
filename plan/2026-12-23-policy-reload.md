---
status: approved
issue: GHSA-hmgf-c569-hxf2 (private advisory)
spec: spec/2026-12-23-policy-hardening.md
tiers:
  1: "heavy — security: the owner's tightened policy must take effect"
reviewers:
  - codex-plan  # plan review (team policy)
  - codex-diff  # diff review (team policy)
files:
  - intent/2026-12-23-policy-hardening.md
  - spec/2026-12-23-policy-hardening.md
  - plan/2026-12-23-policy-reload.md
  - src/server.ts
  - test/server.test.ts
  - docs/config.md
  - CHANGELOG.md
dependencies: []
---

# Plan: part A, a changed config always applies

Private: never push this branch to the public repository. The manager does the one step.

## Decisions carried from the approved spec

`readMtimes()` in `serve()` (`src/server.ts:914-954`) compares modification times only. All files in the Nix store share one
time, so a switch to a stricter policy is missed. It becomes a string for each file:

- `dev:ino:size:mtime:ctime` of the file that a link leads to;
- `missing` when there is no file;
- `null` for any other error, which gives `invalid_config` as today.

`refresh()` skips the check for two seconds after the last one (`:951`). Calls that start or continue a run (`run_start`,
`run_batch`, `run_send`) check without that pause; the others keep it.

`fileIdentity()` in `src/binary.ts` is not used: it reports a missing and an unreadable file alike.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A policy change applies at the next call | test: a link moved to another file with the same time and size, with the default pause; removed, unreadable and broken files keep today's behaviour | pre-merge |

The other outcomes, O2 to O9, belong to part B (`plan/2026-12-23-policy-hardening.md`).

## Steps

1. `src/server.ts:914-954`: the identity above → verify by a test in `test/server.test.ts` that fails before.
   Deps: none
   Traps: the unchanged check must stay cheap (one `stat` per file); a removed `config.json` means the defaults, not an error.

## Tests

`npm run lint`, both `tsc --noEmit` commands, and all of `test/**/*.test.ts`, in at most 20 parallel parts: 0 failures.

## Rollback

Revert the commit; nothing is stored.

## Deviations

None yet.

## Evidence

- 1: `node --test --test-name-pattern="very next run|reloads policy" test/server.test.ts` → 2 passed, 0 failed
- 1 red: `node --test --test-name-pattern="very next run" test/server.test.ts` → failed: the run started under the replaced policy
- O1: `lint, both type checks and all tests, in 12 parallel parts` → 1078 passed, 0 failed, 1 skipped; after the review fixes, `node --test test/server.test.ts test/config.test.ts test/configure.test.ts` → 113 passed, 0 failed

## Review triage

- codex-plan r1: 1 finding
- codex-plan r1 F1 the next call can use the old policy for two seconds => fixed (plan/2026-12-23-policy-reload.md)
- codex-diff r1: 3 findings
- codex-diff r1 F1 a parent that is not a folder counts as a missing config => fixed (src/server.ts)
- codex-diff r1 F2 the test does not prove that removing the file restores the defaults => fixed (test/server.test.ts)
- codex-diff r1 F3 no test for a file that cannot be read => fixed (test/server.test.ts)
