---
status: draft
issue: GHSA-hmgf-c569-hxf2 (private advisory)
spec: spec/2026-12-23-policy-hardening.md
coders:
  2: codex   # heavy and long; steps 2 to 4 are one session
  3: codex   # same session as step 2
  4: codex   # same session as step 2
  5: claude  # independent of the other steps (its own functions and tests) and heavy
tiers:
  1: "standard — one recorded request, no code"
  2: "heavy — security: what the owner confirms, and what a patch may write"
  3: "heavy — security: folders and commands that reach credentials"
  4: "heavy — security: nesting limit, model policy and trust in a new version"
  5: "heavy — secrets: masking in stored logs"
  6: "light — documentation and changelog"
reviewers:
  - codex-plan   # plan review (team policy)
  - agy-diff     # reviews steps 2 to 4, which Codex writes
  - codex-diff   # reviews steps 1, 5 and 6, which Codex does not write
files:
  - plan/2026-12-23-policy-hardening.md
  - src/*.ts
  - src/backends/*.ts
  - test/*.ts
  - test/fixtures/**
  - docs/config.md
  - docs/security.md
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: part B, the owner's policy holds and secrets stay out of the logs

Private: never push this branch to the public repository. It builds on part A (`plan/2026-12-23-policy-reload.md`).
Line numbers are at aa1f9b8.

## Decisions carried from the approved spec

- **Confirmation (O2).** `prepareConfigApply()` also returns the new values of changed `guard_probe` and `coder_markers`
  entries, and only the names of removed ones. The confirmation form (`src/server.ts:718-724`) and the terminal prompt
  (`src/commands.ts:544-548`) show them. They are in no preview, tool reply, stored preview or log. The recorded guard
  result gets a hash of the command (`src/doctor.ts:306,340`); a missing or different hash counts as no result.
- **Secrets (O3).** The assignment pattern (`src/secrets.ts:13`) accepts up to 64 letters, digits, `_` or `-` before its
  keyword. The value still needs 16 characters. Streamed text is held back to the last line break and masked line by line;
  an open private key block is held until its end or 16 KiB; a line over 4 KiB is released up to its last space. Any other
  event and the end of the run release what is held first. A killed server can lose at most 16 KiB of the log.
- **Folders (O4).** `resolveReadDirs()` (`src/policy.ts:296-327`) refuses `/proc`, `/sys`, anything below them, and any
  folder on such a file system under another path.
- **agy guard (O5).** `src/backends/agy-acp.ts:100-114`: the command line is split into words; each relative word is resolved
  against the command's working directory. A word at or below a credential path is denied, and so is a working directory
  there. Without a working directory in the request, the run's `cwd` is used. `docs/security.md` says that this reads text
  and is not a sandbox.
- **Nesting (O6).** The herdr probe (`src/herdr.ts:44-113`) passes a random `AGENT_MCP_DEPTH` and requires it back. If it is
  lost, the probe fails and backends start directly, with the cause named by `doctor`. Older recorded results do not count.
- **Routing (O7).** `pick()`, `next()` and the dry run get a ladder without the pairs whose model the role does not allow;
  floors use the full one. Nothing left gives `no_rung`, and `reasons` lists the skipped rungs. In `rungOf()`
  (`src/routing.ts:27-33`) a rung without an effort matches only a run without one. An explicit effort that no rung names is
  off the ladder: with a floor `off_ladder`, without one the run goes on without a rung.
- **Patches (O8).** Before a preview is accepted, the exact text to be written is read with the loader's own parser, which
  refuses `__proto__` at any depth (`src/configure.ts:257-269`). A failure gives `invalid_patch`.
- **New versions (O9), decided by the owner:** the probe (`src/doctor.ts:110`) runs as `explorer`, without MCP servers and
  therefore without tool rules. The bar for trust stays what it is today; proof of enforcement is a separate task.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O2 The owner sees what they confirm | tests: form and prompt show new values; previews, replies, stored files and logs hold none; a changed command is probed again | pre-merge |
| O3 Logs hold no recognised secret | tests: prefixed names; each kind split at every position; cancel, failure and timeout mid-line; 1 MiB without a line break | pre-merge |
| O4 System folders are refused | tests: `/proc`, `/proc/self`, `/sys` and links to them | pre-merge |
| O5 Relative paths do not pass the guard | tests: relative, `..`, credential working directory denied; common build commands allowed | pre-merge |
| O6 The nesting limit survives a wrapper | tests: wrappers that keep, drop and change the variable | pre-merge |
| O7 Routing respects the role | tests: a disallowed model on the picked, the next and every rung; explicit, missing and unknown efforts with a floor | pre-merge |
| O8 An accepted patch always loads | tests: `__proto__` at the top, nested and in an array; file unchanged | pre-merge |
| O9 A new version can be verified | tests: rules on `explorer`; no MCP server in the probe; a version below the minimum still refused | pre-merge |

## Steps

1. Manager: see which fields agy sends with a shell command's permission request, in a throwaway folder with a harmless
   command → verify by the recorded field names, kept in this plan's evidence without values.
   Deps: none
   Traps: one model turn; no credential folder in the test; if it cannot be recorded, use the run's `cwd` and say so.
2. `src/configure.ts`, `src/server.ts:640-740`, `src/commands.ts:530-560`, `src/doctor.ts:290-350`, `src/probes.ts`: O2 and
   O8 → verify by their tests in `test/configure.test.ts`, `test/server.test.ts`, `test/cli.test.ts`, `test/doctor.test.ts`.
   Deps: none
   Traps: old values are never shown; values are shown with control characters escaped, so that a value cannot fake the
   form's text; the hash is of the command as configured, not of its output.
3. `src/policy.ts:296-327`, `src/backends/agy-acp.ts`: O4 and O5 → verify by tests in `test/policy.test.ts` and
   `test/agy-acp.test.ts`.
   Deps: 1, 2
   Traps: compare real paths where a path exists; today's substring check stays as well; nothing is executed or expanded.
4. `src/herdr.ts`, `src/routing.ts`, `src/runs.ts` (routing and dry run only), `src/doctor.ts:110`: O6, O7 and O9 → verify by
   tests in `test/routing.test.ts`, `test/runs.test.ts`, `test/doctor.test.ts`.
   Deps: 2
   Traps: floors use the full ladder; `AGENT_MCP_DEPTH` must still be right for the real child; `toolRulesMinVersion` stays.
5. `src/secrets.ts:13`, `src/runs.ts:1092-1128` and the end of `execute()`: O3 → verify by tests in `test/secrets.test.ts` and
   `test/runs.test.ts`.
   Deps: none
   Traps: the pattern must stay linear on long input; held text is released before `finishing` is set and also when the
   server stops; the order of events in the log is unchanged; usage and `tool_call` counts do not depend on held text.
6. `docs/config.md`, `docs/security.md`, `docs/tools.md`, `CHANGELOG.md` → verify by reading and the full check.
   Deps: 2, 3, 4, 5
   Traps: none

Every heavy step shows its new tests failing on the old code first.

## Tests

`npm run lint`, both `tsc --noEmit` commands, and all of `test/**/*.test.ts`, in at most 20 parallel parts: 0 failures.
Temporary HOME and state folders and made-up secrets only.

## Rollback

Revert the merge. Older versions ignore the added fields of the recorded probe results.

## Deviations

None yet.

## Evidence

## Review triage
