---
status: approved
issue: 119
spec: spec/2026-12-15-119-codex-review-effort.md
coders:
  1: codex   # another provider named: the owner wants Codex coding on agent-mcp
tiers:
  1: "standard — local new logic on two transports in one adapter, with regression tests on the request"
  2: "light — one changelog line, checked by grep and npm run check"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer); step 1 is standard
  - agy-diff    # agent-team diff review: Codex implements, so agy reviews; the owner wants agy reviewing
files:
  - src/backends/codex.ts
  - test/codex.test.ts
  - CHANGELOG.md
  - plan/2026-12-15-119-codex-review-effort.md
dependencies: []
---

# Plan: Codex native review applies the run's effort and model

Approved decisions (spec r1):

- A native review is a Codex run with `kind: "review"` and no `output_schema`, on either transport, with or
  without `review_target`. Codex runs it as a review sub-agent that reads `review_model` and
  `model_reasoning_effort` from the thread configuration; `review/start` has no effort or model field (0.172 and
  0.177.4).
- Live checks on Codex 0.177.4 (2026-12-15) proved both keys reach the sub-agent on `thread/start`, on
  `thread/resume`, and as `-c` flags on `codex exec review`.
- App-server: for a native review only, the `thread/start` / `thread/resume` `config` object gains
  `review_model: spec.model` and, only when `spec.effort` is set, `model_reasoning_effort: spec.effort`.
- Exec: for a native review only, push `-c review_model=<JSON.stringify(spec.model)>`; the effort flag is already
  pushed for every exec run and stays.
- Asks, implements and reviews with an output schema get no new config: their requests are unchanged.
- One `native` boolean replaces the repeated `spec.kind === "review" && !spec.output_schema` within each function
  it is added to; no other refactor.
- No schema, type or docs change beyond one `CHANGELOG.md` Fixed line. Other backends are untouched.
- Correction to the spec's Verification (found by codex-plan r1, no design change): the exec test does not yet
  assert the effort flag, so step 1 adds that assertion; and two existing tests, not one, deep-compare a native
  review's `config` (lines 131 and 243), so both gain the new keys.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a native review sends the run's effort | `node --test test/codex.test.ts`; live review | pre-merge |
| O2 no effort sends no effort setting | `node --test test/codex.test.ts` | pre-merge |
| O3 a native review uses the run's model, both transports | `node --test test/codex.test.ts`; live review | pre-merge |
| O4 asks, implements and exec effort are unchanged | `npm run check` | pre-merge |

## Steps

1. `src/backends/codex.ts:488-503` (app-server) and `:567-577` (exec), `test/codex.test.ts`:
   - app-server: compute `const native = spec.kind === "review" && !spec.output_schema;` before `params`; add to
     the existing `config` spread list
     `...(native && { review_model: spec.model, ...(spec.effort && { model_reasoning_effort: spec.effort }) })`;
     use `native` in the `startTurn` call at line 503. `resume` copies `params`, so `thread/resume` gets the same
     config with no further edit;
   - exec: compute the same `native` in `startExec`; when `native`, push
     `"-c", \`review_model=${JSON.stringify(spec.model)}\`` next to the effort flag (before `exec`); use `native` at
     lines 572 and 577;
   - the harness spec (`test/codex.test.ts:60-64`) defaults to `model: "gpt-6-luna"`, `effort: "low"`, so every
     native review test inherits both unless it overrides them; to test "no effort" pass `effort: undefined`;
   - tests (O1, O3): the native review test (line 131) deep-compares `thread/start` params: add
     `review_model: "gpt-6-luna"` and `model_reasoning_effort: "low"` to its expected `config`;
   - tests (existing, breaks otherwise): the credential-profile review test (line 243) deep-compares
     `thread/start` `config` (line 251): add the same two keys, keeping the memory and permission keys exactly;
   - tests (O2): a native review with no `review_target` (the contract-review path, `custom` target) and
     `effort: undefined` → `config.review_model` is `"gpt-6-luna"` and
     `Object.hasOwn(config, "model_reasoning_effort")` is false;
   - tests (O1, O3, resume): a native review with `resume_session` → `thread/resume` params carry both keys
     (follow the resume test at line 217 for the fixture lines);
   - tests (O4, app-server): the schema review (line 149) and the ask (line 83) → `config` has neither key, the
     thread `model` is `"gpt-6-luna"` and `turn/start` params have `effort: "low"`; the implement resume test
     (line 217, whose `thread/resume` already pins `model` and `config: {}`) also asserts `turn/start` `effort`;
   - tests (exec, O3, O4): in the exec test (line 354), `third` (the native review) contains `-c` directly
     before `review_model="gpt-6-luna"`; `first`, `second` and `third` each contain `-c` directly before
     `model_reasoning_effort="low"`; `first` and `second` do not contain `review_model`; the exec schema review
     (line 386) argv does not contain `review_model`.
   - verify by `node --test test/codex.test.ts` then `npm run check` (all pass). Red: the new assertions fail
     against `git show HEAD:src/backends/codex.ts`.
   Deps: none
   Traps: `npm run check` runs oxlint `--type-aware --deny-warnings` and both `tsc` configs; the test `Message`
   type allows only known fields; keep lines ≤ 120; do not touch the recorded `.ndjson` fixtures unless a test
   needs new lines, and then only append; `git stash` is blocked, so for the red run swap the file from
   `git show HEAD:<file>` and restore it.
   Skills: none
2. `CHANGELOG.md` under `## Unreleased`: a Fixed line, "a Codex native review now runs on the run's model, not
   Codex's `review_model`, and on app-server also at the run's effort (#119)." → verify by
   `grep -n "#119" CHANGELOG.md` and `npm run check`.
   Deps: 1
   Traps: keep the existing Unreleased entries; line ≤ 120.
   Skills: none

## Post-merge

1. With the next agent-mcp bump in nixos_config (check `pkgs/agent-mcp/herdr-observation.patch` applies), deploy
   to p620 and razer, then run one Codex native review through agent-mcp with `model` and `effort` set and read
   the review sub-agent's `thread_settings_applied` in `~/.codex/sessions`: it shows that model and effort.

## Tests

- `node --test test/codex.test.ts` → all pass, including the new tests.
- `npm run check` → 0 fail.
- Red: the new and extended tests fail against the old `src/backends/codex.ts`.
- Pre-merge live check (manager): from this branch, one app-server native review and one exec native review on
  a throwaway repo with `gpt-6-luna` / `low`; both review sub-agents record `gpt-6-luna`, `low`.

## Rollback

Revert the squash commit; no data, schema or config migrates.

## Deviations

None yet.

## Evidence

- 1: `npm run check` → lint, both tsc configs and 603 tests pass, 0 fail
- 1: `node --test test/codex.test.ts` with the old `src/backends/codex.ts` → 28 pass, 5 fail (the native review tests)
- 2: `grep -n "#119" CHANGELOG.md` → line 6, under `## Unreleased`
- O1: `node --test test/codex.test.ts` → the native review, resume and credential tests pass with the effort key
- O1: live branch adapter, app-server review `gpt-6-luna`/`low` → review sub-agent session shows gpt-6-luna, low
- O3: live branch adapter, exec review `gpt-6-luna`/`low` → review sub-agent session shows gpt-6-luna, low
- O2: `node --test test/codex.test.ts` → "Codex runs a native review with a custom target and no effort" passes
- O4: `npm run check` → ask, implement, schema-review and exec effort assertions pass

## Review triage

- codex-plan r1: 3 findings
- codex-plan r1 F1 [blocker] the credential-profile review test (line 243) would break => fixed (c208489)
- codex-plan r1 F2 [blocker] no test proves O4 (exec, ask and implement effort) => fixed (c208489)
- codex-plan r1 F3 the changelog implied exec reviews ignored effort => fixed (c208489)
- agy-diff r1: not obtained (denied_actions: agy tried run_command, which the read-only review denies)
- agy-diff r2: 0 findings
