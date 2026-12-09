---
status: approved
issue: 89
intent: intent/2026-12-09-89-auth-quota-errors.md
---

# Spec: Name sign-in and quota failures in run results

## Evidence (2026-12-09)

- **Codex**, signed out with an empty `CODEX_HOME`: `codex exec` prints
  `unexpected status 401 Unauthorized` after five reconnects.
  - Over app-server, a failed turn carries
    `TurnError.codexErrorInfo` (protocol 0.172). It includes
    `unauthorized`, `usageLimitExceeded`, `sessionBudgetExceeded` and
    `rateLimitExceeded`.
  - `src/backends/codex.ts` (lines 284 and 337) reads only
    `error.message` today.
- **Claude**, signed out with an empty `CLAUDE_CONFIG_DIR`: the stream
  has an assistant message with the structured field
  `error: "authentication_failed"` and the text
  `Not logged in · Please run /login`. The result has `is_error: true`.
  `src/backends/claude.ts` ignores the field.
- **agy:** a fresh `--app-data-dir` still found the login, so there is
  no signed-out sample. No quota sample either.
- **Past run logs** (1,050 runs) hold no auth or quota failure, so
  there are no recorded quota samples. The second open question is
  answered by the structured codes above instead.

## Design

- **Adapters set one of two error sentinels.** `outcome.error` becomes
  `auth_required` or `quota_exhausted`, matched from structured fields
  only:

  | Backend | `auth_required` | `quota_exhausted` |
  |---|---|---|
  | Codex app-server | `codexErrorInfo: "unauthorized"` | `usageLimitExceeded`, `sessionBudgetExceeded`, or `rateLimitExceeded` on a final error (`willRetry: false`) |
  | Codex `exec` path (`startExec`) | stderr line `unexpected status 401 Unauthorized` | none, so `backend_error` |
  | Claude | assistant `error: "authentication_failed"` | assistant `error: "rate_limit"` or `"billing_error"` |
  | agy | none: stays `backend_error` until a real sample exists | none |

  The Claude values beyond `authentication_failed` come from the SDK's
  assistant-error type. Plan step 1 confirms them in the installed
  Claude CLI before they are matched.

- **Classified, not string-matched.** Adapters report the class in a
  separate outcome field, so a free-form error message that happens to
  read `auth_required` stays `backend_error`.
  - Neither class is retried, and `cleanup_failed` still wins.
  - A classified failure returns no `final_text` or
    `structured_output`, so account text in a signed-out reply can't
    reach the result. *Revised 2026-12-09 after the plan review.*
- **The run result gains a fixed `hint`** when `error` is one of the
  two codes:
  - `auth_required`: `log in to <backend> again` (`codex login`, or
    `/login` in `claude`);
  - `quota_exhausted`: `the <backend> subscription is out of quota; try
    later or use another backend`.

  The hint never contains backend text.
- **`doctor` is unchanged.** It already has a `login` check for Codex
  and Claude (`src/doctor.ts:43` and `:188`). That check fails on a
  signed-out CLI or an API-key login and blocks the model probe.
  *Revised 2026-12-09 after the plan review: the earlier draft added a
  duplicate check.*
- **`run_batch` is unchanged.** Each run reports its own error, and the
  caller decides.
- **Docs and callers:**
  - `docs/tools.md` lists the two codes and `hint`;
  - the `second-opinion` and `agent-mcp-delegate` skill text in the
    plugin (`scripts/plugin-skills.mjs`) mentions them as the
    fall-back trigger.

## Alternatives rejected

- **Matching message text** (for example `/quota|limit/i`): too broad.
  It would send the owner to log in for nothing, and text changes
  between releases. Structured fields only, apart from the one exact
  Codex exec line.
- **Retrying `rateLimitExceeded`:** Codex already retries
  (`willRetry`), so a final one means the limit holds.
- **Stopping a batch on quota:** more state for a rare case, and the
  caller can decide from the first result.

## Risks

- **Field values change between releases.** A missed match falls back
  to `backend_error`, today's behaviour, so the failure mode is safe.
- **`rateLimitExceeded` may be short-lived.** The hint says "try later".
- **Hosts:** deployed through nixos_config. p510 needs the owner's OK.

## Verification

- **Unit tests:**
  - the recorded Claude signed-out stream (account fields scrubbed)
    gives `auth_required`;
  - Codex `TurnError` fixtures for `unauthorized`,
    `usageLimitExceeded`, and `rateLimitExceeded` with `willRetry: true`
    (no code) and `false`;
  - the exec 401 line;
  - neither code is retried, even when a transient pattern matches;
  - an unknown error stays `backend_error`.
- **Live:**
  - a Claude ask with an empty `CLAUDE_CONFIG_DIR` ends `error:
    auth_required` with the hint;
  - the same for Codex with an empty `CODEX_HOME`, through agent-mcp;
- `npm run check` passes, and `nix build` succeeds.
