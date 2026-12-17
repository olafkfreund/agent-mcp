---
status: approved
issue: 174
intent: intent/2026-12-17-174-event-log-secret-mask.md
---

# Spec: mask secret patterns before they reach a run's event log

## Design

**One masking function, one call site.**

- New `src/secrets.ts` exports `maskSecrets(text: string): { text: string; kinds: string[] }`. It returns the
  same string object, and no kinds, when nothing matches.
- `record()` in `src/runs.ts:948` (the only writer of `events.ndjson`) passes each event through a new
  `maskEvent(event)` before `JSON.stringify` and before a `permission_denied` event is copied into the
  result's denials. `maskEvent` walks every string value in the event, at any depth and with no count
  limit, except the `type` field: `text`, `output`, `input`, a denial's `path`, tool names and IDs, a status
  `model` or `provider`, and any field a later event type adds. A walk with no limit is safe: events are
  JSON values, and `JSON.stringify` walks the same tree right after. Object keys, numbers and `t` are never
  changed, and an event with no match comes back as the same object, so the event's shape stays the same
  (O4).
- A masked value is replaced in place by `[redacted:<kind>]`, which is how the event records that it was
  masked and which kind (O2). The value never appears.

**Patterns.**

- Each pattern is anchored so it does not start inside a longer word.
- Every quantifier is bounded, and no quantifier is nested inside another.
- All patterns are matched over the original string, and their spans are collected.
- Overlapping or touching spans merge into one, and the whole merged span is replaced, so no part of a
  secret is left visible. Example: a GitHub token followed by `.suffix` inside an `assignment` value.
- A merged span names every kind it covers, sorted and joined by `+`, as in `[redacted:assignment+github]`.

| Kind | Matches |
|---|---|
| `private_key` | `-----BEGIN … PRIVATE KEY-----` through its `-----END … PRIVATE KEY-----`, at most 16 KiB; with no END line within that, from BEGIN to 16 KiB on |
| `github` | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` followed by 36–255 base62 characters; `github_pat_` followed by 22–255 word characters |
| `anthropic` | `sk-ant-` followed by 20–255 of `[A-Za-z0-9_-]` |
| `openai` | `sk-` or `sk-proj-` followed by 20–255 of `[A-Za-z0-9_-]` (checked after `anthropic`) |
| `google` | `AIza` followed by exactly 35 of `[0-9A-Za-z_-]` |
| `aws` | `AKIA` or `ASIA` followed by exactly 16 of `[0-9A-Z]` |
| `slack` | `xox[abprs]-` followed by 10–255 of `[A-Za-z0-9-]` |
| `jwt` | three base64url parts of 10–4,096 characters each, the first two starting `eyJ` |
| `bearer` | `Bearer ` followed by 20–4,096 token characters; `Bearer ` is kept, the token masked |
| `assignment` | a key named like `api_key`, `apikey`, `token`, `secret`, `password`, `passwd`, `client_secret` or `access_key` (any case, `-` or `_`), then `:` or `=`, optional quotes, then a value of 16–4,096 of `[A-Za-z0-9+/=_.-]`; the key is kept, the value masked |

**The child's answer is flagged, not masked** (owner decision 2026-12-17).

- In `execute()`, just before it calls `finish()`, `final_text` is checked with the same patterns.
  `record()` is only in scope there, and it drops events once `finish()` has begun.
- The check uses the outcome as `finish()` will see it: a stop request turns the status into the stop
  state, and only a still-failed outcome with a classified `failure` has its answer cleared. Such an
  answer is not flagged.
- If any kind matches, one event is recorded: `{ type: "warning", text: "secret_pattern_in_answer: <kinds>" }`,
  kinds only, sorted, comma-separated.
- `final_text`, `final.md`, the diff and review text are left as they are (O3).
- `docs/security.md` says what is masked, what is only flagged, and that patterns can miss secrets.

**Old logs stay as they are** (owner decision 2026-12-17). Only events recorded after the upgrade are masked;
`runs prune` ages old logs out (30 days by default).

**Performance.** Every pattern is linear (bounded repeats, no nested quantifiers). A string with no match is
returned untouched, so the common path costs one scan per pattern over each string value. The check
covers the hard inputs, not only ordinary text: repeated near-miss JWT segments, many `-----BEGIN` lines
with no END, and long `sk-` and `AKIA` runs, each 5 MB, in under 500 ms.

## Alternatives rejected

- **Run gitleaks on each event.** It starts a process per event, which is too slow. It is also a second
  dependency at run time.
- **Mask `final_text` too.** The owner chose to flag it only: masking a reviewer's answer can hide what it
  found, and the caller sees that answer anyway.
- **Drop events that contain a secret.** That loses the evidence of what the child did. Masking keeps the
  event and removes only the value.
- **Rewrite existing logs.** The owner chose not to: it touches history, and pruning ages it out.
- **Mask at the adapters.** Four adapters would each need it, and `record()` is the one place every event
  passes through.

## Risks

- **False negatives.** A secret in a format not listed, or split across two events, is stored. The docs say
  masking is defence in depth.
- **False positives.** A long token-like value that is not a secret is masked, for example in a test
  fixture's output. The text says `[redacted:<kind>]`, so a reader knows what happened. The `assignment` kind
  needs 16 or more token characters, so a call like `token = getToken(request)` is not masked.
- **Test fixtures that look like secrets.** These would trip the gitleaks job from #175. Tests build their
  fake values by joining pieces at run time, so no token-shaped string is ever committed.
- **The order of patterns.** `anthropic` must run before `openai`, because both start with `sk-`. A test
  covers this.
- **Hosts.** p620 and razer get this at the next deploy. Nothing is stored differently except masked values.

## Verification

- **O1:**
  - `test/secrets.test.ts` checks each kind in the table, using fake values built at run time. It also
    checks that the near misses are not masked: too short, inside a longer word, and `getToken(request)`.
    It checks an overlap (a GitHub token plus `.suffix` in an assignment) masked as one span, and a value
    nested 20 levels deep and in the 5,000th array element.
  - A `test/runs.test.ts` case where a token-shaped file name reaches a `permission_denied` event's `path`:
    masked in `events.ndjson` and in the result's denials.
  - A `test/runs.test.ts` case runs a fake adapter that emits a `tool_result`, a `message` and a `tool_call`
    whose `input` holds such values. In `events.ndjson`, `[redacted:<kind>]` appears and no value does.
- **O2:** the same run test finds the `[redacted:<kind>]` markers. A private key block is replaced whole.
- **O3:** a run whose `final_text` holds a fake token keeps the token in `final_text` and `final.md`, and
  records one `secret_pattern_in_answer: <kind>` warning. `docs/security.md` states this.
- **O4:**
  - With no secret patterns, the events a fake adapter emits are written byte for byte as before. The test
    compares them with the same events before the change.
  - Each 5 MB hard input above is masked in under 500 ms.
  - The existing run and event tests pass unchanged (`npm run check`).
