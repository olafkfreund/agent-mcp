---
status: approved
issue: 251
# coders: none. One small change that the manager makes.
tiers:
  1: "light — one call to an existing helper, with a test next to the one from #246"
  2: "light — one changelog entry"
reviewers:
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-28-251-install-codex-home.md
  - src/config.ts
  - src/install.ts
  - test/cli.test.ts
  - CHANGELOG.md
dependencies: []
---

# Plan: install edits the config.toml that Codex reads

## Why

When `CODEX_HOME` has a `..` after a link, `agent-mcp install codex` works on another `config.toml` than Codex reads.
Reproduced on 2026-12-28 with agent-mcp 0.3.2: for `CODEX_HOME=<dir>/link/..`, `codex mcp list` showed the server from the
folder the link leads to, while `install codex --print` named `<dir>/config.toml`. With `--yes` the entry would go into a
file Codex never reads.

## Proposed outcome

- **O1.** `agent-mcp install codex` reads and writes the `config.toml` in the folder Codex uses, also when `CODEX_HOME` has
  a `..` after a link.
- **O2.** Any other `CODEX_HOME`, and no `CODEX_HOME`, give the same path as before.

## Design

`followed()` in `src/config.ts:18` already resolves such a path the way Codex does; #246 uses it for the skill folder.
Export it and use it at `src/install.ts:220`. It returns a path without `..`, a relative path and a path that does not
exist unchanged, which gives O2.

Rejected: a second helper in `src/install.ts`, which would be the same code twice.

Risk: an owner with such a path may have an old, unused entry in the other file. It does no harm, and `install` leaves it.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 `install codex` uses the folder Codex uses | the new test in `test/cli.test.ts`, which fails on the old code | pre-merge |
| O2 other paths are unchanged | the existing install tests in `test/cli.test.ts` | pre-merge |

## Steps

1. `src/config.ts:18`: export `followed`. `src/install.ts:220`: use `followed(env.CODEX_HOME)` when it is set.
   `test/cli.test.ts:2733`: add a test beside the one from #246: with `CODEX_HOME=<root>/text/link/..` and `yes: true`, the entry is
   written to the `config.toml` in the folder the link leads to, and the one in `text` stays as it was → verify by
   `node --test test/cli.test.ts`
   Deps: none
   Traps: the test must fail on the old code first
   Skills: none
2. `CHANGELOG.md`: add an entry under a new "Unreleased" heading → verify by reading the diff
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

None. It ships with the next release.

## Tests

The whole suite in parallel parts, lint and the type check, all clean.

## Rollback

Revert the commit.

## Deviations

None yet.

## Evidence

- 1 red: `node --test --test-name-pattern='#251' test/cli.test.ts` on the old code → 1 fail, `config.toml` in the link's folder has no entry
- 1: 53f083a
- 1: `node --test test/cli.test.ts` → 91 pass, 0 fail
- 2: 53f083a
- O1: `node --test --test-name-pattern='install' test/cli.test.ts` → 13 pass, 0 fail
- O2: `node --test` over every test file, in five parallel parts → 1567 pass, 0 fail, 1 skipped
- O2: `oxlint --type-aware --deny-warnings src test scripts` and both `tsc --noEmit` checks → exit 0

## Review triage

- codex-diff r1: 1 finding
- codex-diff r1 F1 the regression test results are not recorded in the plan => fixed (plan/2026-12-28-251-install-codex-home.md)
