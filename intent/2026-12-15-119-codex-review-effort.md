---
status: approved
issue: 119
author: olafkfreund
---

# Intent: Codex native review ignores the run's effort and model

## Problem

A Codex `review` run without a `review_target` that uses the native review
(`review/start`) sends only the thread id and the target
(`src/backends/codex.ts:464`). The run's `effort`, from the request or the
reviewer role, is recorded in the run's metadata but never reaches Codex.
Codex then reviews at its own default effort.

So the record says one effort while the model ran at another, and the
route floors from #118 check the effort that was asked for, not the one
used. A native review can run below its floor while it looks compliant.
`turn/start` (asks, implements) and the exec transport
(`-c model_reasoning_effort=...`, `src/backends/codex.ts:557`) already
apply the effort; only the native review path drops it.

A live check on Codex 0.177.4 found the same gap for the model. A native
review runs as a review sub-agent on the user's `review_model` setting
(here `gpt-6.2-astra`), not the run's model, on both the app-server and
exec transports. So the run records one model while another reviewed, and
the #118 floors check the wrong model too. The check also showed that
`model_reasoning_effort` and `review_model` in the thread `config` reach the
review sub-agent, also on a resumed thread.

## Proposed outcome

- **O1.** A Codex native review run with an effort reaches Codex with that
  effort, shown by the request agent-mcp sends to the app-server.
- **O2.** A Codex native review run with no effort sends no effort setting,
  so Codex keeps its own default as today.
- **O3.** A Codex native review run, on either transport, reviews with the
  run's model, not the user's `review_model` setting.
- **O4.** Codex asks and implements send the same effort and model as
  before, and an exec-transport review keeps applying its effort.

## Affected users and systems

- `src/backends/codex.ts` (app-server transport) and its tests.
- Anyone running Codex reviews through agent-mcp, including the
  `second-opinion` diff and plan reviews on p620 and razer once deployed.

## Constraints

- Codex 0.172's `ReviewStartParams` has no effort field, so the effort must
  reach the review another way the protocol accepts (for example the thread's
  `config`). Nothing that works today may break.
- No new dependency; no API keys; subscription login only.
- A thread resumed with `resume_session` must behave the same as a new one.

## Open questions

None. The live check (2026-12-15, Codex 0.177.4) answered whether a thread
config effort reaches a native review: it does. The exec transport's
`-c review_model=...` is not yet proven live; the spec must check it.
