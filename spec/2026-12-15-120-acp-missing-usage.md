---
status: approved
issue: 120
intent: intent/2026-12-15-120-acp-missing-usage.md
---

# Spec: an agy ACP run without usage figures does not look free

## Design

In `prompt()` (`src/backends/agy-acp.ts:360-371`), read each turn's `inputTokens` and `outputTokens` as numbers
only if they are finite numbers. A turn with neither leaves `usage` as it was: no change, no `usage` event. A turn
with at least one adds what it has to the run's running sum (a missing side adds 0), sets `usage` and emits the
event, as today.

So:

- no turn reports figures → `usage` stays `undefined`; the result has no `usage` key (`src/backends/agy-acp.ts:453`
  already spreads it as given) and no `usage` event is written (O1);
- some turns report → the sum of those turns, as today (O2, the partial sum the intent proposes);
- every turn reports → unchanged numbers and events (O3).

`runs report`, the route report and run labels already treat a missing `usage` as unknown
(`src/runs.ts:1238` only writes `tokens` when it is a number), so nothing downstream changes.

Test fixture: `test/fixtures/agy/fake-acp.mjs:124-125` gains a per-turn `noUsage` flag that sends the
`session/prompt` reply without `usage`; the default stays as today.

## Alternatives rejected

- Drop `usage` for the whole run once any turn lacks it: the intent kept the partial sum, and it would hide figures
  agy did report.
- Keep 0 and add an `usage_unknown` flag: a new field, which the intent rules out.

## Risks

- A future agy that reports usage under other keys would now show no usage instead of 0. That is the honest
  answer, and a test pins the keys read today.
- Hosts: none until the next nixos_config bump (p620, razer).

## Verification

- O1: `test/agy-acp.test.ts`: a run whose turns all set `noUsage` has no `usage` in its outcome and no `usage` event.
- O2: the same file: a run with two turns, the first with `noUsage`, reports the second turn's figures only.
- O3: the existing usage tests (`test/agy-acp.test.ts:103,185`) stay green unchanged; `npm run check` passes.
