---
status: approved
issue: 89
spec: spec/2026-12-09-89-auth-quota-errors.md
tiers:
  1: light    # read-only spike: the Claude assistant-error values
  2: standard # adapter classification from structured fields, with fixture tests
  3: heavy    # result payload on a classified failure (security: account text must not reach the result), no retry, hint
  4: light    # docs, plugin skill text, changelog, with a content check
  5: heavy    # pre-merge build, deployment and live checks
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-09-89-auth-quota-errors.md
  - src/backends/types.ts     # BackendOutcome.failure
  - src/backends/codex.ts     # TurnError.codexErrorInfo; exec stderr line
  - src/backends/claude.ts    # assistant `error` field
  - src/runs.ts               # result error and hint from outcome.failure, no retry, payload dropped
  - src/server.ts             # shared result schema and fallbackText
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
- **History:** the first draft (378c4a5) had a Codex plan review: NOT
  READY, 8 findings, all checked against the code and confirmed.
  - The spec was revised (a3b60ee) on two points: `doctor` already
    checks the login, and classification must not be string-matched.
  - This draft fixes the rest:
    - classified failures return no payload;
    - the exec path's stderr is actually captured;
    - each Codex handler and each code is tested;
    - every public result path carries `hint`;
    - the spike records exit codes only;
    - build and checks come before merge, with p510's OK before its
      build.

## Decisions carried over from the approved spec

- **A new optional field, `BackendOutcome.failure`:** `"auth_required"`
  or `"quota_exhausted"`, set by adapters from structured fields only:

  | Backend | `auth_required` | `quota_exhausted` |
  |---|---|---|
  | Codex app-server | `codexErrorInfo === "unauthorized"` | `usageLimitExceeded`, `sessionBudgetExceeded`, or `rateLimitExceeded` with `willRetry: false` |
  | Codex `exec` path (`startExec`) | a stderr line matching `/^ERROR: unexpected status 401 Unauthorized\b/` | none |
  | Claude | assistant message `error === "authentication_failed"` | `"rate_limit"` or `"billing_error"`, if step 1 confirms them |
  | agy | none | none |

- **The run result:**
  - `error` is set to `outcome.failure` when present, otherwise to
    `errorCode()` as today;
  - an error string that merely reads `auth_required` stays
    `backend_error`;
  - `cleanup_failed` still wins.
- **No retry,** whatever `transient_errors` matches.
- **No payload on a classified failure.** `final_text` and
  `structured_output` are dropped and `final.md` is not written, so a
  signed-out reply that contains account text can't reach the result.
- **The fixed `hint`:**
  - `auth_required`: `log in to <backend> again` (`codex login`, or
    `/login` in `claude`);
  - `quota_exhausted`: `the <backend> subscription is out of quota; try
    later or use another backend`.
- **Unchanged:**
  - `doctor`: its existing `login` check (`src/doctor.ts:43`, `:188`)
    already fails on a signed-out CLI or an API-key login, and blocks
    the model probe;
  - `run_batch`;
  - agy, which stays `backend_error`.

## Steps

1. **Spike, read-only:** search the installed Claude CLI bundle with
   `strings` for `authentication_failed`, and check that `rate_limit`
   and `billing_error` are members of the same assistant-error enum.
   - Record the result in `## Evidence`, not the bundle text.
   - **If either quota value is not confirmed, stop and return to the
     owner** before step 2 (drop it, or keep it unverified).
   - → verify by the Evidence line.
   - Traps: don't run login commands or print auth files; no model
     turn is needed.
2. **Classify in the adapters:**
   - `src/backends/types.ts`: add `failure?: "auth_required" |
     "quota_exhausted"` to `BackendOutcome`.
   - `src/backends/codex.ts`:
     - at line 284 (`turn/completed` with `turn.error`) and line 337
       (`error` notification, only when `willRetry` is false), map a
       string `codexErrorInfo` to `failure`;
     - object members of the union, such as `{ httpConnectionFailed }`,
       are ignored.
   - `src/backends/codex.ts` `startExec`:
     - pass a stderr callback to `launch()` (line 470) that keeps a
       bounded line buffer (the last 4 KiB, split on `\n`, carrying a
       partial line across chunks);
     - set `failure` only if the run also ends failed, so a 401 during
       reconnects followed by success is not classified.
   - `src/backends/claude.ts`: keep the last assistant message's `error`
     field and map it in the outcome built at lines 233–238.
   - **Fixtures** (synthetic values only: no real ids, account names,
     emails or tokens):
     - `test/fixtures/claude/signed-out.ndjson`, shaped like the
       recorded stream, with marker strings `SENTINEL_ACCOUNT` in the
       text fields;
     - Codex fixtures for `turn/completed` and for `error`, separately,
       for each mapped value;
     - `rateLimitExceeded` with `willRetry: true`, followed by a
       successful completion.
   - **Tests:**
     - each Codex handler independently;
     - `willRetry: true` then success ends `succeeded` with no
       `failure`;
     - each Claude value step 1 confirmed;
     - exec: the 401 line split across two chunks gives `failure`, a
       near-match (`unexpected status 403`) does not, and 401 then
       success does not;
     - a Codex or agy failure whose message text is the literal string
       `auth_required` gives no `failure`.
   - → verify by `npm test -- test/codex.test.ts test/claude.test.ts`.
   - Traps: the backend text stays only in the event log, as today.
     Never copy it into `failure`.
3. **The result, retry and hint:**
   - **In `src/runs.ts`:**
     - where the result is built (line 1155), `error` comes from
       `outcome.failure ?? errorCode(...)`, and `hint` is added;
     - on a classified failure, `final_text` and `structured_output`
       are cleared and `final.md` is not written (lines 1145–1157);
     - the retry check (line 1074) skips any outcome with `failure`;
     - add `hint` to the result type (`ResultFields`, line 100).
   - **In `src/server.ts`:**
     - add `hint` to the shared result schema (line 47), which feeds
       `run_start`, terminal `run_status`, `run_result` and batch
       members;
     - `fallbackText` (lines 778–792) prints the hint for these two
       codes.
   - **Tests:**
     - in `test/runs.test.ts`, for **each** code with a matching
       `transient_errors` pattern: exactly one backend start (as at line
       843), the right `error`, the exact `hint` text, no `final_text`
       and no `final.md`;
     - a fixture with `SENTINEL_ACCOUNT` in the reply: the sentinel is
       absent from the result and from the `final` resource;
     - an unknown error stays `backend_error` with no `hint`;
     - in `test/server.test.ts`: `hint` survives `run_start` (sync),
       `run_status`, `run_result` and a `run_batch` member, and the text
       fallback shows it.
   - → verify by `npm test`.
   - Traps:
     - the output schemas are strict;
     - `test/fixtures/tool-input-schemas.json` covers inputs only, so it
       doesn't change.
4. **Docs:**
   - `docs/tools.md` (around line 389): add both codes and `hint`.
   - `scripts/plugin-skills.mjs`: the delegate and review skill text
     names both codes as the fall-back trigger.
   - `CHANGELOG.md`: an Unreleased "Added" entry.
   - → verify by `npm run check` and a content check:
     `grep -c 'auth_required\|quota_exhausted'` on the generated
     `agent-mcp-delegate` and `agent-mcp-review` skill text shows both
     codes in each.
5. **Ship:**
   - **Before merge:** `npm run check` and `nix build` (the package)
     pass in the worktree, then the PR goes green.
   - **After merge:**
     - bump nixos_config and check `git apply --check` for the herdr
       patch;
     - build p620 and razer, and p510 only after the owner's OK for its
       build;
     - announce on the bus, then switch.
   - **Live checks:**
     - through agent-mcp, a Claude ask whose role passes an empty
       `CLAUDE_CONFIG_DIR` ends `error: auth_required` with the hint and
       no `final_text`;
     - the same for Codex with an empty `CODEX_HOME`.

     Restore the role config afterwards, even if a check fails.
   - → verify by the run results, and `systemctl --failed` on each host.

## Tests

`npm run check` passes, and `nix build` succeeds. The red runs: the new
tests in steps 2–3 fail on `origin/main`.

## Rollback

Revert the merge in agent-mcp, then bump nixos_config back. No stored
data changes shape; `hint` and `failure` are optional.

## Evidence

- 1: Claude CLI 2.1.339 (native bundle) has one error family `api_error:<value>` that holds `authentication_failed`, `billing_error` and `rate_limit` (also `invalid_request`, `server_error`, `unknown`, `max_output_tokens`). A signed-out run (empty `CLAUDE_CONFIG_DIR`) emitted an assistant message with `error: "authentication_failed"`. No model turn; no auth file read.
- 2: `codex exec --json` with an empty `CODEX_HOME` ends with `turn.failed` `error.message` "unexpected status 401 Unauthorized: …", after `error` events "Reconnecting... n/5 (unexpected status 401 …)".
- 2 green: `node --test --test-name-pattern="#89" test/claude.test.ts test/codex.test.ts`: 3/3 pass (each Codex handler, each mapped value, object members, `willRetry: true` then success, exec final 401, 403 near-match, literal text, reconnect then success; each Claude value, literal text, success after an assistant error).
- 3 green: `test/runs.test.ts` (both codes: one spawn, exact hint, empty `final_text`, no `final.md`, `SENTINEL_ACCOUNT` absent) and `test/server.test.ts` (hint in `run_start`, `run_status`, `run_result`, a batch member, and the text fallback): 3/3 pass.
- 2–3 red: the seven new tests against `origin/main` e45a0ea's source (temporary worktree): 6 fail; the guard test "an error message that reads like a class stays backend_error" passes there, as it should.
- 4: both `skills/agent-mcp-delegate/SKILL.md` and `skills/agent-mcp-review/SKILL.md` name `auth_required` and `quota_exhausted` (grep counts 1/2 and 1/1).
- `npm run check`: 400/400.
- Codex diff review (gpt-6.2-astra) of 33560bd: NOT READY, 6 findings, all confirmed and fixed. Claude withholds a classified reply even when cleanup fails, and only the last assistant error counts. A transient pattern can no longer produce a classified code. Batch members, nested results and a chained review show the code and hint in text. The review envelope carries `error` and `hint`. Exact Codex and Claude hints are tested. Each fix has a test.
- After the fixes: `npm run check` 403/403; `nix build .#default` exit 0 (run before the fixes on 33560bd, and again before merge).

## Deviations

- Step 2, Codex `exec` path: classified from the final `turn.failed` event's message (`/^unexpected status 401 Unauthorized\b/`), not from a stderr line. Step 2's evidence shows `codex exec --json` reports the 401 there; reconnect attempts arrive as `error` events starting "Reconnecting...", so they can't match. No stderr buffer is needed.
- Step 4: the skill text lives in `skills/agent-mcp-delegate/SKILL.md` and `skills/agent-mcp-review/SKILL.md`; `scripts/plugin-skills.mjs` only copies them into the plugin. Those two files were edited instead.
- Step 5 live check (after deploy): a signed-out Codex app-server never sends `unauthorized`. It sends `error` notifications with `codexErrorInfo` `{ responseStreamDisconnected: { httpStatusCode: 401 } }` (`willRetry: true`), then a final `{ httpConnectionFailed: { httpStatusCode: 401 } }` on both `error` and `turn/completed`. The run ended `backend_error`. Fixed in a follow-up: an object member carrying `httpStatusCode: 401` on a final error gives `auth_required`. Still structured fields only. Retried 401s still don't count, because only `willRetry: false` and failed turns are classified.
- Step 3: `failureHint` gives backends without a login command (agy, which is never classified) the text "sign in again".
