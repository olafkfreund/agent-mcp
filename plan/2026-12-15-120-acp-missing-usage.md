---
status: approved
issue: 120
spec: spec/2026-12-15-120-acp-missing-usage.md
coders:
  1: codex   # another provider named: the owner wants Codex coding on agent-mcp
tiers:
  1: "standard — local new logic in one adapter function plus a fixture flag, with regression tests"
  2: "light — one changelog line, checked by grep and npm run check"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer); step 1 is standard
  - agy-diff    # agent-team diff review: Codex implements, so agy reviews; the owner wants agy reviewing
files:
  - src/backends/agy-acp.ts
  - test/fixtures/agy/fake-acp.mjs
  - test/agy-acp.test.ts
  - CHANGELOG.md
  - plan/2026-12-15-120-acp-missing-usage.md
dependencies: []
---

# Plan: an agy ACP run without usage figures does not look free

Approved decisions (spec r1):

- In `prompt()` (`src/backends/agy-acp.ts:360-371`), a turn's `inputTokens` and `outputTokens` count only when each
  is a finite number.
- A turn with neither leaves the run's `usage` unchanged and emits no `usage` event.
- A turn with at least one adds what it has (a missing side adds 0) to the running sum, sets `usage` and emits the
  event, as today.
- So a run where no turn reports figures has `usage` undefined, and the outcome object
  (`src/backends/agy-acp.ts:451-454`, which today always sets the `usage` key) omits the key. A run where some turns
  report keeps the partial sum.
- Nothing downstream changes: `src/runs.ts:1238` already writes label `tokens` only for a number, and reports treat a
  missing `usage` as unknown.
- No new fields, no schema change. Other backends are untouched.
- Test fixture `test/fixtures/agy/fake-acp.mjs:124-125`: a per-turn `noUsage` flag sends the `session/prompt` reply
  without `usage`, and a per-turn `usage` object replaces the default figures; the default reply is unchanged.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a run with no token figures has no usage and no usage event | `node --test test/agy-acp.test.ts` | pre-merge |
| O2 figures on some turns only give the sum of those turns | `node --test test/agy-acp.test.ts` | pre-merge |
| O3 full-usage runs and other backends report as today | `npm run check` (existing usage tests unchanged) | pre-merge |

## Steps

1. `src/backends/agy-acp.ts:360-371`, `test/fixtures/agy/fake-acp.mjs:124-125`, `test/agy-acp.test.ts`:
   - in `prompt()`, read `result?.usage?.inputTokens` and `outputTokens` as numbers only when finite; when neither
     is, return without touching `usage` or emitting an event (keep `finalText = turnText` and the stop reason
     exactly as today); otherwise add them (missing side 0) to the running sum and emit the `usage` event as today;
   - `src/backends/agy-acp.ts:451-454`: spread `usage` into the outcome only when it is set
     (`...(usage && { usage })`), so a run without figures has no `usage` key;
   - fake ACP server: `turn.noUsage` true sends `{ stopReason }` with no `usage`; `turn.usage` (an object) is sent
     in place of the default `{ inputTokens: 100, outputTokens: 10, totalTokens: 110 }`;
   - tests (O1): one turn with `noUsage` → status `succeeded`, the expected `final_text`,
     `Object.hasOwn(out, "usage")` is false and no event has `type: "usage"`;
   - tests (O2): two turns, the first with `noUsage` → `out.usage` is
     `{ input_tokens: 100, output_tokens: 10, total_tokens: 110 }` with one `usage` event; and the reverse order
     (figures first, then `noUsage`) → the same sum and one `usage` event, so a missing turn never clears an earlier
     figure;
   - tests (measured zero and one counter): a turn with `usage: { outputTokens: 0 }` → `out.usage` is
     `{ input_tokens: 0, output_tokens: 0, total_tokens: 0 }` with one `usage` event (a reported 0 is a figure);
   - O3: the existing tests at `test/agy-acp.test.ts:103` and `:185` stay unchanged.
   → verify by `node --test test/agy-acp.test.ts`, then `npm run check`.
   Deps: none
   Traps: `finalText` and the stop-reason return must still run on the no-usage path. `usage` is the run-scope
   variable at `src/backends/agy-acp.ts:259`; do not reset it per turn. Markdown and code lines ≤ 120 where the
   file keeps that.
   Skills: none
2. `CHANGELOG.md`: one line under `## Unreleased`: "Fixed: an agy ACP run whose replies carry no token figures no
   longer reports 0 tokens; it reports no usage (#120)."
   → verify by `grep -n "#120" CHANGELOG.md` and `npm run check`.
   Deps: 1
   Traps: markdown lines ≤ 120.
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config with the next agent-mcp bump (check the herdr patch still applies) and deploy to
   p620 and razer.

## Tests

`npm run check`: lint, both type checks and every test pass, with the two new tests in `test/agy-acp.test.ts`.

## Rollback

Revert the squash commit; usage goes back to counting a missing figure as 0. No stored data changes shape.

## Deviations

None yet.

## Evidence

- 1: `node --test test/agy-acp.test.ts` with the fix, inside `npm run check` → 583 pass, 0 fail; lint and tsc clean
- 1 red: `node --test --test-name-pattern="#120" test/agy-acp.test.ts` against the old `agy-acp.ts` → 0 pass, 2 fail
- O1: `node --test test/agy-acp.test.ts` → "distinguishes missing usage from a reported zero" passes
- O2: `node --test test/agy-acp.test.ts` → "sums token figures across turns ... in either order" passes
- O3: `npm run check` → 583 pass; the usage asserts at `test/agy-acp.test.ts:103` and `:185` are unchanged
- 2: `grep -n "#120" CHANGELOG.md` → line 6
- 2: `npm run check` → 583 pass, 0 fail

## Review triage

- codex-plan r1: 3 findings
- codex-plan r1 F1 [blocker] the outcome keeps a `usage` key set to undefined => fixed (plan step 1: conditional spread)
- codex-plan r1 F2 the mixed-turn test misses a turn that clears earlier usage => fixed (plan step 1: both orders)
- codex-plan r1 F3 no test for a measured zero or one counter => fixed (plan step 1: per-turn `usage` override)
- agy-diff r1: 0 findings
