---
status: approved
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
  (`src/commands.ts:544-548`) show them, the prompt only on an interactive terminal that can confirm (after the checks at `:545-554`). They are in
  no tool reply, printed preview or log. The stored preview holds the patch, as today, in a file only the owner can read. The recorded guard
  result gets a hash of the command (`src/doctor.ts:306,340`); a missing or different hash counts as no result, at admission (`src/runs.ts:844`, `src/policy.ts:755`), in
  `agents_list` (`src/server.ts:566`) and in `doctor`.
- **Secrets (O3).** The assignment pattern (`src/secrets.ts:13`) accepts up to 64 letters, digits, `_` or `-` before its
  keyword. The value still needs 16 characters. Streamed text is held back and masked together: it is
  released up to the last line break that does not follow a label waiting for its value (`token=`, `Bearer`). Without such a
  break, 16 KiB are kept back once 32 KiB are held, and no cut falls inside a match. An open private key block follows the
  existing 16 KiB rule. Events that can arrive within a message (usage, warnings, progress) pass by without releasing it; a
  tool event, a whole message, a stop and the end of the run release it first. A killed server can lose at most 32 KiB.
- **Folders (O4).** `resolveReadDirs()` (`src/policy.ts:296-327`) refuses `/proc`, `/sys`, anything below them, and any
  folder on such a file system under another path.
- **agy guard (O5).** `src/backends/agy-acp.ts:100-114`: the command line is split into words; each relative word is resolved
  against the command's working directory. A word at or below a credential path is denied, and so is a working directory
  there. Without a working directory in the request, the run's `cwd` is used. `docs/security.md` says that this reads text
  and is not a sandbox.
- **Nesting (O6).** The herdr probe (`src/herdr.ts:44-113`) passes a random `AGENT_MCP_DEPTH` and requires it back. If it is
  lost, the probe fails and backends start directly, with the cause named by `doctor`. Older recorded results do not count and are dropped for all backends
  at the first new record (`src/probes.ts:234-237`).
- **Routing (O7).** `pick()`, `next()` and the dry run get a ladder without the pairs whose model the role does not allow;
  floors use the full one. Nothing left gives `no_rung`, and `reasons` lists the skipped rungs. In `rungOf()`
  (`src/routing.ts:27-33`) a rung without an effort matches only a run without one. An explicit effort that no rung names is
  off the ladder: with a floor `off_ladder`, without one the run goes on without a rung.
- **Patches (O8).** Before a preview is accepted, the exact text to be written is read with the loader's own parser, which
  refuses `__proto__` at any depth (`src/configure.ts:257-269`). The overlay is read with that parser too (`:245-250,295`). A failure gives `invalid_patch`.
- **New versions (O9), decided by the owner:** the probe (`src/doctor.ts:110`) runs as `explorer` with no allowed MCP
  server and therefore without tool rules. agy may still start servers from its own settings; their tools are denied. The bar for trust stays what it is today; proof of enforcement is a separate task.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O2 The owner sees what they confirm | tests: form and prompt show new values; replies, printed previews, redirected output and logs hold none; the stored preview is mode 0600 and applies from a fresh process; a changed command gives `guard_unprobed` before `doctor` runs | pre-merge |
| O3 Logs hold no recognised secret | tests: prefixed names; each kind split at every position; a label and its value on two lines; usage between two pieces; cancel, failure and timeout mid-line; 1 MiB without a space, with a bound on what is held | pre-merge |
| O4 System folders are refused | tests: `/proc`, `/proc/self`, `/sys`, links to them, and a system file system reported at an ordinary path | pre-merge |
| O5 Relative paths do not pass the guard | tests: relative, `..`, credential working directory denied; common build commands allowed | pre-merge |
| O6 The nesting limit survives a wrapper | tests: wrappers that keep, drop and change the variable; two old results of which one backend is probed again | pre-merge |
| O7 Routing respects the role | tests: a disallowed model on the picked, the next and every rung; explicit, missing and unknown efforts with a floor | pre-merge |
| O8 An accepted patch always loads | tests: `__proto__` at the top, nested and in an array, and in the overlay; file unchanged | pre-merge |
| O9 A new version can be verified | tests: rules on `explorer`; no allowed MCP server in the probe; a version below the minimum still refused | pre-merge |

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

- Step 2: the public fix #223 (`plan/2026-12-23-223-small-fixes.md`) is merged into this branch, because both change
  `src/configure.ts`. A broken overlay therefore gives #223's `invalid_config` with the file, not `invalid_patch`.
- Step 3: a word that is no path, such as a long inline script, is judged by its nearest real parent folder. The first version
  denied such commands.
- Step 5: the bound is 32,768 characters, not bytes, like every other length in `src/secrets.ts`. 16 KiB and 128 characters
  are kept back after a forced cut, and released pieces are merged into fewer `message_delta` events.
- Step 5: a key block that never closes is released at a line break about 4 KiB after its 16 KiB limit. Without that room,
  1 MiB of unclosed key headers took 27 seconds to mask instead of 0.7.
- Step 5: the adapters mark the first piece of a message (`src/backends/{types,agy,agy-acp,codex}.ts`), so that two answers
  are never joined. The mark is not logged. Four existing tests in `test/runs.test.ts` changed with the merged events.

## Evidence

- 1: `node agyshell.ts builtin (a scratch copy of scripts/agy-acp-probe.ts with a pwd prompt)` → agy 1.6.2 sends `CommandLine`, `WaitMsBeforeAsync` and `toolSummary`, and no working directory, also when asked to use another one: the run's `cwd` is used
- 2: `node --test test/configure.test.ts test/server.test.ts test/cli.test.ts test/doctor.test.ts test/probes.test.ts test/policy.test.ts` → 182 passed, 0 failed (Codex's run)
- 2 red: `node --test --test-name-pattern='serialized base|configuration forms|missing TTYs|doctor passes a tested|doctor --probe-if-changed' test/configure.test.ts test/server.test.ts test/cli.test.ts` → 6 failures on the old code (Codex's run)
- 3: `node --test --test-name-pattern='system filesystem|relative fixture' test/policy.test.ts test/agy-acp.test.ts` → 2 passed
- 3 red: `the same command on the old code` → both failed (Codex's run)
- 4: `node --test test/policy.test.ts test/agy-acp.test.ts test/routing.test.ts test/runs.test.ts test/doctor.test.ts test/probes.test.ts test/cli.test.ts` → 545 passed, 0 failed (Codex's run)
- 4 red: `node --test --test-name-pattern='role model filters|rungOf|herdr probe passes|doctor adds a tools' test/routing.test.ts test/cli.test.ts` → 4 failed on the old code (Codex's run)
- 5: `node --test test/secrets.test.ts test/runs.test.ts test/codex.test.ts test/agy-acp.test.ts test/agy.test.ts test/follow.test.ts` → 627 passed, 0 failed, rerun by the manager
- 5 red: `the same command with the tests of 33e672c on the code of 188e26b` → 8 failures (Claude's run)
- 6: docs/config.md
- 6: docs/security.md
- 6: docs/tools.md
- 6: CHANGELOG.md
- O2: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O3: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O4: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O5: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O6: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O7: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O8: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them
- O9: `lint, both type checks and all tests` → 1133 passed, 0 failed, 1 skipped; the tests named in Done when are among them

## Review triage

- codex-plan r1: 9 findings
- codex-plan r1 F1 the stored preview holds the new values => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F2 the command hash must be compared at admission too => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F3 the release points can split a secret => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F4 the terminal would print values on redirected output => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F5 an empty MCP list does not stop agy from starting servers => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F6 no bound for a line without spaces => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F7 old wrapper results of other backends survive => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F8 the overlay is read with another parser => fixed (plan/2026-12-23-policy-hardening.md)
- codex-plan r1 F9 the folder test cannot show file system detection => fixed (plan/2026-12-23-policy-hardening.md)
- codex-diff r1: 5 findings
- codex-diff r1 F1 [blocker] two turns are masked as one text => fixed (33e672c)
- codex-diff r1 F2 the bound counts characters, not bytes => rejected: every length in the masker counts characters; the plan's wording is corrected under Deviations
- codex-diff r1 F3 a forced cut inside an END marker => fixed (33e672c)
- codex-diff r1 F4 a safe line waits for the retry threshold => fixed (33e672c)
- codex-diff r1 F5 `dispose()` skips the release when the clean-up fails => fixed (33e672c)
- agy-diff r1: 5 findings
- agy-diff r1 F1 the guard expands `~` with the server's HOME, not the command's => fixed (b91e840)
- agy-diff r1 F2 `next()` says `routing_blocked` when only the role's models are in the way => fixed (b91e840)
- agy-diff r1 F3 no tests for the effort cases with a floor => fixed (b91e840)
- agy-diff r1 F4 a word with very many slashes overflows the stack => fixed (b91e840)
- agy-diff r1 F5 the doctor's depth message has no test => fixed (b91e840)
- codex-diff r2: 7 findings
- codex-diff r2 F1 the changelog promises more than agy's ACP check gives => fixed (5b30a4e)
- codex-diff r2 F2 the herdr depth check is a recorded probe, not a check per start => fixed (5b30a4e)
- codex-diff r2 F3 assigned values under 16 characters are not masked => fixed (5b30a4e)
- codex-diff r2 F4 only the pieces of one message are joined => fixed (5b30a4e)
- codex-diff r2 F5 the new-version probe does not test the tool rules => fixed (5b30a4e)
- codex-diff r2 F6 only a dry run lists the skipped rungs => fixed (5b30a4e)
- codex-diff r2 F7 plain `doctor` is enough for herdr => fixed (5b30a4e)
