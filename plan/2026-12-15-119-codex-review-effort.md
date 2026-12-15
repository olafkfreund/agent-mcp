---
status: draft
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

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a native review sends the run's effort | `node --test test/codex.test.ts`; live review | pre-merge |
| O2 no effort sends no effort setting | `node --test test/codex.test.ts` | pre-merge |
| O3 a native review uses the run's model on both transports | `node --test test/codex.test.ts`; live review | pre-merge |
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
   - tests (O1, O3): extend the native review test (line 131) with `effort: "high"` in the spec and the two keys in
     its `thread/start` `deepEqual` (`review_model` is the harness's default model);
   - tests (O2): a native review with no `effort` → `config.review_model` set and
     `Object.hasOwn(config, "model_reasoning_effort")` false;
   - tests (O1, O3, resume): a native review with `resume_session` and an `effort` → `thread/resume` params carry
     both keys (follow the resume test at line 217 for the fixture lines);
   - tests (O4): the schema review (line 149) and an ask (line 83) → `config` has neither key;
   - tests (exec, O3, O4): the exec native review (line 354) argv contains `review_model="<model>"` after a `-c`;
     the exec schema review (line 386) argv does not contain `review_model`.
   - verify by `node --test test/codex.test.ts` then `npm run check` (all pass). Red: the new assertions fail
     against `git show HEAD:src/backends/codex.ts`.
   Deps: none
   Traps: `npm run check` runs oxlint `--type-aware --deny-warnings` and both `tsc` configs; the test `Message`
   type allows only known fields; keep lines ≤ 120; do not touch the recorded `.ndjson` fixtures unless a test
   needs new lines, and then only append; `git stash` is blocked, so for the red run swap the file from
   `git show HEAD:<file>` and restore it.
   Skills: none
2. `CHANGELOG.md` under `## Unreleased`: a Fixed line, "a Codex native review now runs with the run's model and
   effort instead of Codex's `review_model` and its default effort (#119)." → verify by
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

## Review triage
