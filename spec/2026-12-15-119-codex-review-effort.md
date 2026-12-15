---
status: approved
issue: 119
intent: intent/2026-12-15-119-codex-review-effort.md
---

# Spec: Codex native review applies the run's effort and model

## Design

A native review is a Codex run with `kind: "review"` and no `output_schema`,
on either transport. That includes the contract diff review the
`second-opinion` skill starts (no `review_target`, so the target is `custom`
with the prompt as its instructions). Codex runs it as a review sub-agent
that reads `review_model` and `model_reasoning_effort` from the thread's
configuration, not the model and effort of the turn.

Live checks on Codex 0.177.4 (2026-12-15, throwaway repo, model and effort
read from Codex's own session files under `~/.codex/sessions`):

| Path and settings sent | Review sub-agent ran on |
|---|---|
| app-server, today (no config) | `gpt-6.2-astra`, `medium` |
| app-server, thread `config.model_reasoning_effort: high` | `gpt-6.2-astra`, `high` |
| app-server, thread config effort `low` + `review_model: gpt-6-luna` | `gpt-6-luna`, `low` |
| app-server, `thread/resume` of a `high` thread with the same config | `gpt-6-luna`, `low` |
| exec, today (`-m gpt-6-luna -c model_reasoning_effort="low"`) | `gpt-6.2-astra`, `low` |
| exec, plus `-c review_model="gpt-6-luna"` | `gpt-6-luna`, `low` |

`gpt-6.2-astra` is the `review_model` in the owner's `~/.codex/config.toml`.
0.177.4's `ReviewStartParams` still has no effort or model field.

The change, in `src/backends/codex.ts` only:

1. App-server (`thread/start` and `thread/resume` params, about line 488):
   when the run is a native review, add to the existing `config` object
   `review_model: spec.model` and, when `spec.effort` is set,
   `model_reasoning_effort: spec.effort`. One `native` boolean
   (`spec.kind === "review" && !spec.output_schema`) is computed once and
   also replaces the repeated expression in the `startTurn` call.
2. Exec (`startExec`, about line 557): when the run is a native review, push
   `-c review_model=<JSON string of spec.model>`. The effort is already
   pushed for every exec run and stays as it is.

Runs that are not native reviews (asks, implements, a review with an output
schema) get no new config, so their requests are byte-for-byte unchanged.

Tests (`test/codex.test.ts`, existing harness and recorded fixtures):

- The native review test (line 131) asserts the `thread/start` params with
  `deepEqual`; extend it with an `effort` in the spec and the two new config
  keys.
- New: a native review with no `effort` sends `review_model` and no
  `model_reasoning_effort` key at all.
- New: a resumed native review sends both keys on `thread/resume`.
- The schema-review test (line 149) and an ask assert neither key is sent.
- The exec native review test (line 354) asserts `-c review_model=...` in
  the argv; the exec schema-review test (line 386) asserts it is absent.

`CHANGELOG.md` gets one Fixed line.

## Alternatives rejected

- **Send effort on `review/start`:** the protocol has no such field (0.172
  and 0.177.4), and an undeclared field is not a supported way to set one.
- **Add the keys to every thread's config:** changes asks and implements,
  which already work (O4), and `review_model` means nothing to them.
- **Run native reviews as ordinary turns:** loses Codex's review prompt and
  output shape, which the contract reviews rely on.
- **Pass `--config` through the user's Codex profile:** the run's model and
  effort are per run; a profile is global.

## Risks

- A later Codex may stop reading `review_model` from thread config. The
  tests pin the request, not Codex's behaviour; the post-merge live check
  catches a mismatch on the installed version.
- Reviews that ran on `gpt-6.2-astra` will now run on the run's model, which
  for a `reviewer` role is the same `gpt-6.2-astra` by default; a request or
  route that names a cheaper model now gets it. That is the intended fix,
  and #118's floors bound it.
- Hosts: p620 and razer after the next nixos_config bump. p510 is untouched.

## Verification

- O1: the extended native review test asserts
  `config.model_reasoning_effort` equals the run's effort on `thread/start`
  and on `thread/resume`; the exec test already asserts the effort flag.
  Post-merge, one live native review on the deployed agent-mcp shows the
  effort in the review sub-agent's session file.
- O2: the no-effort test asserts the config has no
  `model_reasoning_effort` key.
- O3: the app-server tests assert `config.review_model` equals the run's
  model; the exec test asserts `-c review_model="<model>"`. Post-merge, the
  same live review shows the run's model in the sub-agent's session file.
- O4: the ask, implement and schema-review tests assert neither key is sent,
  and `npm run check` passes with every existing Codex test unchanged except
  the native review `deepEqual`.
