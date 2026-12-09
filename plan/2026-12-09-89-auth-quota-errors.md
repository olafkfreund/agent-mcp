---
status: draft
issue: 89
spec: spec/2026-12-09-89-auth-quota-errors.md
tiers:
  1: light    # read-only spike: confirm the Claude error values and the two login-status commands
  2: standard # adapter classification from structured fields, with fixture tests
  3: standard # errorCode pass-through, no retry, fixed hint, with regression tests
  4: standard # doctor login checks (exit code only), with tests
  5: light    # docs, plugin skill text, changelog
  6: heavy    # deployment to three hosts and the live check (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-09-89-auth-quota-errors.md
  - src/backends/codex.ts     # TurnError.codexErrorInfo and the exec 401 line
  - src/backends/claude.ts    # assistant `error` field
  - src/runs.ts               # errorCode, hint on the result, no retry
  - src/server.ts             # result output schema gains `hint`
  - src/doctor.ts             # login checks
  - test/codex.test.ts
  - test/claude.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/fixtures/claude/*
  - test/fixtures/codex/*
  - docs/tools.md
  - scripts/plugin-skills.mjs
  - CHANGELOG.md
dependencies: []
---

# Plan: Name sign-in and quota failures in run results

- **Where:** worktree `/mnt/code/Source-home/GitHub/agent-mcp-89`, branch
  `feat/89-auth-quota-errors`, base `origin/main` e45a0ea.
- **Who:** the manager does every step in this session. The steps are
  sequential, so there is no `coders:` handoff.

## Decisions carried over from the approved spec

- **Two `error` codes,** `auth_required` and `quota_exhausted`, set from
  structured fields only:

  | Backend | `auth_required` | `quota_exhausted` |
  |---|---|---|
  | Codex app-server | `codexErrorInfo === "unauthorized"` | `usageLimitExceeded`, `sessionBudgetExceeded`, or `rateLimitExceeded` when `willRetry` is false |
  | Codex `exec` path (`startExec`) | the stderr line `unexpected status 401 Unauthorized` | none |
  | Claude | assistant message `error: "authentication_failed"` | `"rate_limit"` or `"billing_error"`, only if step 1 confirms them |
  | agy | none | none |

- **Precedence in `errorCode`:** `cleanup_failed` first, then the two
  codes, then the existing fixed codes, then `transient_errors`.
  Neither code is ever retried.
- **A fixed `hint`** on the run result when `error` is one of the two
  codes. It never contains backend text:
  - `auth_required`: `log in to <backend> again` (`codex login`, or
    `/login` in `claude`);
  - `quota_exhausted`: `<backend> is out of quota; try later or use
    another backend`.
- **`doctor`** gets a `login` check for Codex (`codex login status`) and
  for Claude (the command step 1 confirms), reading the exit code only.
  agy gets none.
- **Unchanged:** `run_batch`. agy keeps `backend_error`. Unknown errors
  stay `backend_error`.

## Steps

1. **Spike, read-only:**
   - Find the assistant-error values in the installed Claude CLI.
     `strings` its bundle for `authentication_failed` and check that
     `rate_limit` and `billing_error` sit beside it in the same enum.
   - Run `codex login status`, and the Claude status command
     (`claude auth status`, or whatever `claude --help` lists), on this
     host and with an empty config directory. Record the exit codes.
   - Record the results in `## Evidence`. If a Claude quota value is
     not confirmed, leave it out, and record that under `## Deviations`.
   - → verify by: the Evidence lines.
   - Traps: never print the auth files; strip the API-key variables.
2. **Classify in the adapters:**
   - `src/backends/codex.ts`:
     - line 284 `turn.error` and line 337 `ErrorNotification`: map
       `error.codexErrorInfo` to the sentinel and pass it to `finish`;
     - in the `startExec` stderr handler: the exact 401 line gives
       `auth_required`.
   - `src/backends/claude.ts`: in the stream parser, record the
     assistant message's `error` field, then set `error` from it in the
     outcome built at lines 233–235. The new code goes after
     `cleanup_failed` and `fatal`, and before `transient`.
   - **Fixtures:**
     - `test/fixtures/claude/signed-out.ndjson`, from the recorded
       signed-out stream with ids, paths and the session id replaced;
     - Codex notification fixtures for each `codexErrorInfo` value
       above, plus `rateLimitExceeded` with `willRetry: true`.
   - → verify by `npm test -- test/codex.test.ts test/claude.test.ts`.
   - Traps: the `codexErrorInfo` union also has object members (for
     example `{ httpConnectionFailed: … }`), so compare strings only.
     Keep the backend text in the event log only.
3. **Pass the codes through, with a hint:**
   - `src/runs.ts` `errorCode` (line 423): return `auth_required` and
     `quota_exhausted` unchanged, ahead of the transient match.
   - The retry check: neither code is retried. Find where
     `transient` decides the retry (grep `transientErrors`) and exclude
     both codes.
   - Add `hint` to the result next to `error` (line 1155).
   - `src/server.ts`: add an optional `hint` string to the `run_result`
     and `run_status` output schemas.
   - → verify by new tests in `test/runs.test.ts` and
     `test/server.test.ts`:
     - with a fake adapter error of `auth_required` and a matching
       transient pattern, the run is not retried and the result has
       `error` and `hint`;
     - an unknown error is still `backend_error` with no `hint`.
   - Traps: output schemas are strict (`z.strictObject`), so a missing
     field fails tests. `npm run check` includes the tool-schema snapshot
     `test/fixtures/tool-input-schemas.json`; regenerate it only if
     input schemas change (they don't here).
4. **`doctor` login checks:** in `src/doctor.ts`, next to the existing
   per-backend checks, add a `login` check: `ok` on exit 0, otherwise
   `warn` with `run codex login` or `run /login in claude`. It reads
   the exit code only and never logs stdout or stderr.
   - → verify by a `doctor` test with fake binaries that exit 0 and 1.
   - Traps: child environment from `childEnv`; a 30 s timeout like
     `run()` in the adapters.
5. **Docs:**
   - `docs/tools.md` (around line 389): add both codes and `hint` to
     the `error` list.
   - `scripts/plugin-skills.mjs`: in the delegate and review skill text,
     a failed run with `quota_exhausted` or `auth_required` is the
     trigger to report it and fall back.
   - `CHANGELOG.md`: an Unreleased "Added" entry.
   - → verify by `npm run check`.
6. **Ship:** PR, CI, merge. Then bump nixos_config, check
   `git apply --check` for the herdr patch, build the three hosts, and
   switch p620, razer and p510 (p510 with the owner's OK). Announce on
   the bus first.
   - **Live checks:**
     - through agent-mcp, a Claude ask with `extra_env`
       `CLAUDE_CONFIG_DIR` set to an empty directory ends
       `error: auth_required` with the hint;
     - the same for Codex with an empty `CODEX_HOME`;
     - `agent-mcp doctor` shows `login: ok` for both.
   - → verify by the run results and `systemctl --failed` on each host.
   - Traps: `extra_env` lists only variable names. The test needs a
     role or one-off config that passes the empty directory; restore it
     afterwards.

## Tests

`npm run check` passes (types, lint and every test). The new tests
named in steps 2–4 fail on `origin/main` before the change.

## Rollback

Revert the merge commit in agent-mcp, then bump nixos_config back. No
stored data changes shape; `hint` is optional.

## Evidence

None yet.

## Deviations

None yet.
