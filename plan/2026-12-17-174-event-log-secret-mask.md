---
status: approved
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

Matching rules, from the reopened spec:

- All patterns run over the original string.
- Overlapping or touching spans merge, and the whole merged span is replaced.
- A merged span is named `[redacted:<kind>+<kind>]`, with the kinds sorted.
- `maskEvent` walks every string in the event except `type`, at any depth and with no count limit.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Secret patterns in any event text are stored as `[redacted:<kind>]` | `test/secrets.test.ts` (every kind, near misses, overlaps, deep and wide values); a denial-path case checking the log and the result's denials; a `test/runs.test.ts` "#174" run whose fake adapter emits a `tool_result`, a `message` and a `tool_call` whose `input` holds fake values: none of the values is in `events.ndjson` | pre-merge |
| O2 The event shows that masking happened and which kind | the same run test finds each `[redacted:<kind>]` marker; a private key block is replaced whole | pre-merge |
| O3 `final_text`, the diff and review text are not changed silently | a "#174" run whose `final_text` holds a fake token: the token is still in the result and `final.md`, and exactly one `secret_pattern_in_answer: <kind>` warning is in the log; `docs/security.md` says so | pre-merge |
| O4 A normal run has the same events as today, byte for byte | a "#174" run test: events with no secret pattern are written unchanged, compared with the same events written with masking turned off; each 5 MB hard input masks in under 500 ms; `npm run check` | pre-merge |

## Steps

1. `src/secrets.ts` (new): `maskSecrets(text)` returning `{ text, kinds }`, the same string object and `[]`
   when nothing matches. All patterns run over the original string; their spans are collected, merged when
   they overlap or touch, and each merged span is replaced whole by `[redacted:<kinds joined by +>]`.
   Also `maskEvent(event)`, which walks every string value at any depth, with no count limit, except the
   `type` field. Object keys, numbers and `t` stay unchanged, and the event comes back as the same object
   when nothing matched. `test/secrets.test.ts` (new) covers:
   - every kind;
   - near misses: too short, inside a longer word, `token = getToken(request)`;
   - `sk-ant-` masked as `anthropic`, not `openai`;
   - a private key with no END line;
   - an overlap: a GitHub token plus `.suffix` in an assignment, masked as one span;
   - a value 20 levels deep and in the 5,000th array element;
   - timing: 5 MB each of repeated near-miss JWT segments, `-----BEGIN` lines with no END, long `sk-` runs
     and `AKIA` runs, each under 500 ms.

   Verify with `node --test test/secrets.test.ts`, and a red run with the file missing (an import error).
   Deps: none.
   Traps:
   - Build every fake token by joining pieces at run time, e.g. `"gh" + "p_" + "a".repeat(36)`. Never write
     one literally.
   - Use the `g` flag with `replace`, and lookbehind for the word-start rule.
   - Every quantifier is bounded, and none is nested in another.
   Skills: none.
2. `src/runs.ts:948` `record()`: pass the event through `maskEvent` right after the tool-name
   normalisation, before `JSON.stringify` (line 957) and before a `permission_denied` event is copied into
   `run.pendingDenials`, so the result's denials hold the masked copy.
   In `execute()`, just before `await this.finish(run, outcome)` (line 1062), check `outcome.final_text`
   with `maskSecrets`. `record` is in scope there, and `finish()` drops events once it begins. Use the
   outcome as `finish()` will see it: with `run.stop` set the status becomes the stop state, and only a
   still-`failed` outcome with a classified `failure` has its answer cleared; such an answer is not
   flagged. When it matches, call `record({ t: this.now(), type: "warning", text:
   "secret_pattern_in_answer: " + kinds.sort().join(",") })`.
   `test/runs.test.ts` gets the O1–O4 "#174" cases above, plus a token-shaped file name in a
   `permission_denied` path, masked in both `events.ndjson` and the result's denials.
   Verify with `node --test --test-name-pattern "#174" test/runs.test.ts`, a red run first (tests written,
   before the `src/runs.ts` change), then `npm run check`.
   Deps: 1.
   Traps:
   - `record()` returns early once `run.finishing` is set (line 949); the other `finish()` caller
     (line 1084) never has an answer from the child, so it needs no flag.
   - Mask before the `permission_denied` branch copies the denial.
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

- 1: src/secrets.ts
- 1: test/secrets.test.ts
- 1 red: `node --test test/secrets.test.ts` before src/secrets.ts existed → ERR_MODULE_NOT_FOUND (implementer's red run; the module is new, so there is no older code to rerun)
- 1: `node --test test/secrets.test.ts` → pass 8, fail 0 (5 MiB jwt 66 ms, private_key 182 ms, openai 26 ms, aws 39 ms)
- 2: src/runs.ts
- 2 red: `node --test --test-name-pattern "#174" test/runs.test.ts` with the src/runs.ts change removed → pass 2, fail 2
- 2: `node --test --test-name-pattern "#174" test/runs.test.ts` → pass 4, fail 0
- 2: `nix run --inputs-from . nixpkgs#gitleaks -- dir --no-banner --redact src test` → exit 0 (no literal token in the tests)
- 3: docs/security.md
- 3: `npm run check` → pass 827, fail 0, skipped 0
- O1: `event values and the result's denial path are masked (#174)` and `each secret kind masks its value and respects word starts` → pass
- O2: `overlapping and touching spans combine sorted kinds over the original text` and `unterminated private keys mask up to 16 KiB from BEGIN` → pass
- O3: `the original answer and final.md survive one sorted warning (#174)` and `a classified failure discards its answer without flagging it (#174)` → pass
- O4: `ordinary event bytes match the original NDJSON serialization (#174)` and the four 5 MiB timing tests → pass
- 1 red: after agy-diff r1, `node --test test/secrets.test.ts` with the nested-`type` assertion and the old src/secrets.ts → pass 7, fail 1
- 1: after agy-diff r1, `node --test test/secrets.test.ts` → pass 8, fail 0; `npm run check` → pass 827, fail 0

## Review triage

- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] only text, output and input were masked: a token-shaped file name in a permission_denied path, tool IDs and status model/provider reached the log and the result's denials => fixed (spec reopened: every string except `type`; mask before denials are copied; denial-path test)
- codex-plan r1 F2 [blocker] the depth and count limits had no safe overflow => fixed (spec reopened: no limits, a full walk like JSON.stringify's; deep and wide tests)
- codex-plan r1 F3 [blocker] the answer warning called record() from finish(), out of scope, and ignored the stop state => fixed (the check moves into execute() before finish(), using the outcome as finish() will see it)
- codex-plan r1 F4 overlapping patterns could leave part of a value visible; the performance check missed the hard inputs => fixed (spec reopened: spans merged and replaced whole; no nested quantifiers; 5 MB hard-input timings)
- agy-diff r1: 2 findings
- agy-diff r1 F1 [blocker] maskEvent skipped every key named `type` at any depth, so a secret in a nested `input.type` reached the log => fixed (only the event's own top-level `type` is exempt; test asserts a nested `type` is masked)
- agy-diff r1 F2 no test for a stopped run whose outcome carries a classified failure => rejected: the condition reuses finish()'s own stop-state rule (`run.stop ?? outcome.status`), which both the reviewer and the manager checked by reading; the classified-failure case is tested
