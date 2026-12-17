---
status: draft
issue: 174
spec: spec/2026-12-17-174-event-log-secret-mask.md
coders:
  1: codex  # another provider named: the owner asked for Codex and agy as coders; heavy, done in one run with 2
  2: codex  # same run as step 1 (it imports step 1's module)
tiers:
  1: "heavy — security: the secret patterns, with no prior check of what they catch"
  2: "heavy — security: every event passes through the new masking; a miss stores a secret"
  3: "light — documentation only, checked by the link test"
reviewers:
  - codex-plan  # plan review (team policy)
  - agy-diff    # diff review: Codex implements, so agy reviews
files:
  - plan/2026-12-17-174-event-log-secret-mask.md
  - src/secrets.ts
  - test/secrets.test.ts
  - src/runs.ts
  - test/runs.test.ts
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: mask secret patterns before they reach a run's event log

Carries over every decision of the approved spec (`spec/2026-12-17-174-event-log-secret-mask.md`):

- **Masking.** One masking function, applied in `record()` before `events.ndjson` is written. A masked value
  becomes `[redacted:<kind>]` in place, so the event keeps its shape.
- **Patterns.** Ten kinds, the table below, every repeat bounded.
- **The answer.** `final_text` is flagged with one `secret_pattern_in_answer: <kinds>` warning, never masked.
  Nor are `final.md`, the diff and review text.
- **Old logs.** Not rewritten.
- **Fixtures.** Test values are built at run time, so no token-shaped string is committed (#175's gitleaks
  job would flag one).

| Kind | Matches |
|---|---|
| `private_key` | `-----BEGIN … PRIVATE KEY-----` through its `-----END … PRIVATE KEY-----`, at most 16 KiB; with no END line within that, from BEGIN to 16 KiB on |
| `github` | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` + 36–255 base62 chars; `github_pat_` + 22–255 word chars |
| `anthropic` | `sk-ant-` + 20–255 of `[A-Za-z0-9_-]` |
| `openai` | `sk-` or `sk-proj-` + 20–255 of `[A-Za-z0-9_-]` (after `anthropic`) |
| `google` | `AIza` + exactly 35 of `[0-9A-Za-z_-]` |
| `aws` | `AKIA` or `ASIA` + exactly 16 of `[0-9A-Z]` |
| `slack` | `xox[abprs]-` + 10–255 of `[A-Za-z0-9-]` |
| `jwt` | three base64url parts of 10–4,096 chars, the first two starting `eyJ` |
| `bearer` | `Bearer ` + 20–4,096 token chars; `Bearer ` kept, the token masked |
| `assignment` | a key like `api_key`, `apikey`, `token`, `secret`, `password`, `passwd`, `client_secret`, `access_key` (any case, `-` or `_`), `:` or `=`, optional quotes, a value of 16–4,096 of `[A-Za-z0-9+/=_.-]`; key kept, value masked |

Each pattern must not start inside a longer word.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Secret patterns in any event text are stored as `[redacted:<kind>]` | `test/secrets.test.ts` (every kind, plus near misses); a `test/runs.test.ts` "#174" run whose fake adapter emits a `tool_result`, a `message` and a `tool_call` whose `input` holds fake values: none of the values is in `events.ndjson` | pre-merge |
| O2 The event shows that masking happened and which kind | the same run test finds each `[redacted:<kind>]` marker; a private key block is replaced whole | pre-merge |
| O3 `final_text`, the diff and review text are not changed silently | a "#174" run whose `final_text` holds a fake token: the token is still in the result and `final.md`, and exactly one `secret_pattern_in_answer: <kind>` warning is in the log; `docs/security.md` says so | pre-merge |
| O4 A normal run has the same events as today, byte for byte | a "#174" run test: events with no secret pattern are written unchanged, compared with the same events written with masking turned off; a 5 MB string with no match masks in under 500 ms; `npm run check` | pre-merge |

## Steps

1. `src/secrets.ts` (new): `maskSecrets(text)` returning `{ text, kinds }`, the same string object and `[]`
   when nothing matches. Also `maskEvent(event)`, which walks string values: top-level `text` and `output`,
   and every string inside `input`, depth-limited to 8 and 1,000 values. Keys, numbers, `type`, `t` and
   `name` stay unchanged, and the event comes back unchanged when nothing matched. `test/secrets.test.ts`
   (new) covers:
   - every kind;
   - near misses: too short, inside a longer word, `token = getToken(request)`;
   - `sk-ant-` masked as `anthropic`, not `openai`;
   - a private key with no END line;
   - the 5 MB timing.

   Verify with `node --test test/secrets.test.ts`, and a red run with the file missing (an import error).
   Deps: none.
   Traps:
   - Build every fake token by joining pieces at run time, e.g. `"gh" + "p_" + "a".repeat(36)`. Never write
     one literally.
   - Use the `g` flag with `replace`, and lookbehind for the word-start rule.
   - Every quantifier is bounded.
   Skills: none.
2. `src/runs.ts:948` `record()`: pass the event through `maskEvent` right after the tool-name
   normalisation, before `JSON.stringify` (line 957).
   `src/runs.ts:1111` `finish`: before `run.finishing = true`, check `outcome.final_text` with `maskSecrets`.
   When it matches and the outcome is not a classified failure (`outcome.status === "failed" &&
   outcome.failure`, whose text is cleared later), call `record({ t: this.now(), type: "warning", text:
   "secret_pattern_in_answer: " + kinds.sort().join(",") })`.
   `test/runs.test.ts` gets the O1–O4 "#174" cases above.
   Verify with `node --test --test-name-pattern "#174" test/runs.test.ts`, a red run first (tests written,
   before the `src/runs.ts` change), then `npm run check`.
   Deps: 1.
   Traps:
   - `record()` returns early once `run.finishing` is set (line 949), so the warning must be recorded
     before line 1111.
   - The `permission_denied` branch reads the event after masking, so its denial is masked too. That is
     wanted; do not reorder.
   - Do not mask `final_text`.
   Skills: none.
3. `docs/security.md:553` (the **Event logs** bullet under "What is not protected"): say which secret
   patterns are masked in event logs, that the answer is only flagged, that old logs are not rewritten,
   and that patterns can miss secrets. Add a CHANGELOG Unreleased "Security:" line.
   Verify with `npm run check` (link test).
   Deps: 2.
   Traps: none.
   Skills: none.

## Post-merge

1. Deploy with the next nixos_config bump on p620 and razer (owner's OK); check that
   `pkgs/agent-mcp/herdr-observation.patch` still applies (it touches `src/runs.ts`).

## Tests

- `npm run check` passes.
- Red runs for steps 1 and 2, recorded in Evidence.

## Rollback

Revert the commits. Logs written while masking was on keep their `[redacted:<kind>]` markers. That is safe:
nothing reads the masked values back.

## Deviations

None yet.

## Evidence

## Review triage
