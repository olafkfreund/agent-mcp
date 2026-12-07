---
status: draft
issue: 64
spec: spec/2026-12-07-64-schema-mismatch.md
tiers:
  1: standard # new regression tests in existing files, with existing fixtures
  2: standard # local new logic (one helper, one verdict line, one admission refine) with regression tests
  3: standard # existing tests whose fixtures send findings without matching output must be fixed, not weakened
  4: light    # docs and changelog
  5: heavy    # deployment to three hosts and the live check (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-07-64-schema-mismatch.md
  - src/policy.ts
  - src/runs.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Check structured output against the requested schema

Worktree `/mnt/code/Source-home/GitHub/agent-mcp-64`, branch
`feat/64-schema-mismatch`, base `origin/main` 21e5732. The manager does
every step in this session; they are sequential, so there is no `coders:`
handoff.

## Approved decisions (from the spec)

- **When a run fails.** A run that was given an `output_schema` ends
  `succeeded` only when its `structured_output` exists and matches. Otherwise
  the verdict is `failed` with the fixed reason `schema_mismatch`:
  - unparseable or missing output counts as a mismatch;
  - the reason never echoes the schema, the output or a validator message.
- **The validator:** the installed zod 4.6.7, `z.fromJSONSchema`. No new
  dependency.
  - `schemaCheck(schema)` in `src/policy.ts` returns a predicate, or
    `undefined` when the schema doesn't compile.
  - The predicate is false for `undefined`.
- **Admission:** a schema that doesn't compile fails the request as
  `invalid_request`, unrecorded, before any model turn. It is a `.refine` on
  `runRequestSchema.output_schema` (`src/runs.ts:44`).
- **The verdict:** `verdict()` (`src/policy.ts:402`) takes a new last
  parameter, `schema?: Record<string, unknown>`.
  - The schema check runs after every existing check, just before
    `succeeded`, so each existing reason keeps its precedence. That includes
    `unsupported`, which a Codex `review_target` with a schema gets at
    `src/backends/codex.ts:621`.
  - `finish()` (`src/runs.ts:1004`) passes `run.spec.output_schema`, before
    the prompt redaction at 1020.
- **What is kept:** `final_text`, `structured_output` (when parsed), events
  and `final.md`. The adapters are unchanged.
- **Coverage:** `run_start`, the CLI and `run_batch` members with
  `findings: true`. Chained reviews send no schema, so they are unchanged.
- **Docs:** `docs/tools.md` gains `schema_mismatch` in the verdict reasons
  and a paragraph under `output_schema`. `CHANGELOG.md` gets one entry.

## Steps

1. **The red tests.**
   - **`test/policy.test.ts`, next to the verdict tests (around 178).** Add
     "schema_mismatch: the verdict checks structured output against the
     schema (#64)". Use the file's `clean` snapshot and `success` outcome,
     with kind `ask`:
     - `verdict(clean, clean, {...success, structured_output: {a: 1}}, "ask",
       {type: "object", required: ["b"]})` → `{status: "failed", reason:
       "schema_mismatch"}`;
     - a matching object → `succeeded`;
     - `structured_output` undefined with a schema → `schema_mismatch`;
     - with no schema → `succeeded`, as before;
     - an outcome with `error: "unsupported: x"` and a mismatch → reason
       `unsupported`.
   - **`test/policy.test.ts`.** Add "schemaCheck compiles FINDINGS_SCHEMA
     and refuses an uncompilable schema (#64)":
     - `schemaCheck(FINDINGS_SCHEMA)` is a function. It accepts
       `{findings: [{file: null, line: null, severity: "nit", summary: "x"}],
       not_checked: null}` and rejects `severity: "huge"`.
     - `schemaCheck({$ref: "#/nope"})` is `undefined`.
   - **`test/runs.test.ts`, after "a run with an output schema asks for the
     bare JSON…" (855).** Add "schema_mismatch: a run whose answer doesn't
     match its schema fails and keeps its text (#64)". A replay fixture,
     written like the one at 740, answers `response: "prose"` with no
     `structured_output`. The run has `output_schema: {type: "object",
     required: ["answer"]}` and `wait_s: 3`.
     - It ends `failed` with reason `schema_mismatch`, and
       `result.final_text` is `"prose"`.
     - A second fixture with `structured_output: {answer: "x"}` ends
       `succeeded`.
   - **`test/runs.test.ts`, same test.** `manager.start` with `output_schema:
     {$ref: "#/nope"}` returns `{state: "failed", reason:
     "invalid_request"}`, and the adapter's `start` is never called.
   - **`test/runs.test.ts`.** Add "a batch member with off-schema findings
     fails as schema_mismatch (#64)". `run_batch` with `findings: true` over
     two fake backends, where one replays matching findings and one replays
     prose. The members are `["succeeded", "failed"]`, with the second
     reason `schema_mismatch`.
   → verify: `node --test --test-name-pattern="schema_mismatch|schemaCheck"
   test/policy.test.ts test/runs.test.ts` fails on 21e5732: `schemaCheck`
   doesn't exist (a compile error) and the runs succeed. Record the red run
   under Deviations. The `tsc` failure counts as red for the policy tests.
   The runs tests must fail on their assertions, not only on the import:
   run them first without the `schemaCheck` import.
   Traps:
   - `git stash` is denied: run the red check before step 2.
   - The Bash hook blocks command lines containing the host-stop word.
   - Fixtures go in the test's temp root, not `test/fixtures`.

2. **`src/policy.ts` and `src/runs.ts`: the check.**
   - `src/policy.ts`: `import { z } from "zod";`. Add `schemaCheck` as in
     the spec, next to `verdict`. `verdict(before, after, outcome, kind,
     schema?)`: after the `kind` branches, before `return { status:
     "succeeded" … }`, add
     `if (schema && !schemaCheck(schema)?.(outcome.structured_output)) return failed("schema_mismatch");`.
   - `src/runs.ts:44`: `output_schema: z.record(z.string(),
     z.unknown()).refine((schema) => schemaCheck(schema) !==
     undefined).optional()`. Import `schemaCheck` from `./policy.ts`.
   - `src/runs.ts:1004`: `verdict(run.before, after, outcome, run.spec.kind,
     run.spec.output_schema)`.
   - Grep every other `verdict(` caller (`grep -rn "verdict(" src`): each
     passes no schema and stays as it is.
   → verify: step 1's tests pass; `npx tsc --noEmit` passes.
   Traps:
   - `z.fromJSONSchema` takes a JSON Schema object. A non-object never
     reaches it, because the record type rejects it first.
   - The verdict must never throw. `schemaCheck` catches compile errors,
     and `safeParse` doesn't throw.

3. **Existing tests that send findings without matching output.**
   - `test/runs.test.ts`, "batch members use ordinary slots and results, in
     order, across managers" (1712). It replays `ask.ndjson` (no
     `structured_output`) with `findings: true`, so its members would now
     fail. Give it a replay fixture whose result has matching findings
     (`{findings: [], not_checked: null}`) and `response: "ok\n"`, so its
     `"ok\n"` and `succeeded` expectations hold.
   - `test/server.test.ts`, the `run_batch` test around 1128. Its
     `structured_output` lacks the required `file` and `line`. Add `file:
     null, line: null`, so the codex member still `succeeded`.
   - Any other test that `npm run check` shows failing with
     `schema_mismatch`: fix its fixture to match the schema. Never loosen
     the check. List each one under Deviations.
   → verify: `npm run check` passes.
   Traps: a test that sends a schema only to check the instructions (855)
   doesn't assert the state, and stays as it is.

4. **Docs.**
   - `docs/tools.md` around 103 (the `output_schema` row) and the
     paragraphs after it: the run succeeds only when `structured_output`
     matches the schema (checked with zod's `fromJSONSchema`). Otherwise
     the verdict is `failed` / `schema_mismatch`, with the text kept. A
     schema that doesn't compile is `invalid_request`.
   - `docs/tools.md` "Verdict" reasons (around 319): add `schema_mismatch`.
   - `CHANGELOG.md` under Unreleased: "A run with `output_schema`, and each
     `run_batch` member with `findings: true`, succeeds only when its
     structured output matches the schema; otherwise it fails as
     `schema_mismatch`. A schema that doesn't compile is refused as
     `invalid_request` (#64)."
   → verify: `npm run check` passes; `git diff origin/main -- docs
   CHANGELOG.md` shows only these lines.

5. **Deploy and live check.**
   1. After the diff review and fixes: PR (`Closes #64`), CI, merge.
   2. Record the deployed `agent-mcp` lock revision (the rollback target).
      Then, in a nixos worktree off `origin/main`, run `nix flake update
      agent-mcp`, build the p620, razer and p510 toplevels; PR, CI, merge.
   3. Rebuild from `origin/main`. Record each host's generation.
   4. Bus `read_new`, then the heads-up. Switch p620 (`nix-env --set` plus
      `AGENT_BUS_ANNOUNCED=1 switch`), razer and p510 (`nix copy` plus
      ssh).
   5. `systemctl --failed` on each host; bus "Done"; remove the worktree.
   → verify, live, as two runs in a throwaway `XDG_STATE_HOME` with a
   scratch git repo as `--cwd`, subscription login with the API-key
   variables stripped. Each is `agent-mcp run --backend agy --kind ask
   --output-schema <file>`, where the file is `{"type": "object",
   "required": ["answer"], "properties": {"answer": {"type": "string"}}}`:
     - prompt `Reply with JSON {"answer": "yes"} only.` → `succeeded`;
     - prompt `Reply in one plain English sentence, no JSON.` → `failed` /
       `schema_mismatch`.
   Record both in a comment on #64 (the PR is merged by then).
   Traps:
   - p510 agent-mcp bumps are approved.
   - Announce on the bus before switching.
   - Since #80, stale servers keep serving: no session loses agent-mcp at
     this deploy. This is also #80's pending live check: record this
     session's server pid before the switch, then confirm it is still
     running and answers `stale: true` after 2 idle minutes. Comment on #80
     and close it if it holds.
   - Never print secrets; no force-push.

## Tests

- `npm run check`: all pass, including the new tests.
- The new tests fail on 21e5732 (step 1).
- The live runs in step 5.

## Rollback

Before the bump, record the deployed `agent-mcp` revision in nixos_config's
`flake.lock`. Before the switch, record each host's generation.

- **A host misbehaves:** switch it back to its recorded generation.
- **The change is wrong:** revert the merge in agent-mcp, pin nixos_config
  back to the recorded revision, redeploy, and reconnect sessions.

No state or config format changes. Old run records keep their verdicts.

## Deviations

None yet.
