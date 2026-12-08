---
status: approved
issue: 64
spec: spec/2026-12-07-64-schema-mismatch.md
tiers:
  1: standard # new regression tests in existing files plus one new test file, with existing fixtures
  2: standard # one new dependency, one helper, one verdict line, one admission refine, with regression tests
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
  - test/schema-check.test.ts  # new: the helper's own tests, kept apart so a missing export can't stop the behaviour tests loading
  - test/runs.test.ts
  - test/server.test.ts  # the existing findings fixture, and the new run_start refusal test
  - docs/tools.md
  - CHANGELOG.md
  - package.json
  - package-lock.json
  - flake.nix
dependencies:
  - package.json       # adds ajv 8.20.0
  - package-lock.json  # ajv and its four deps
  - flake.nix          # npmDepsHash at line 25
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
- **The validator: ajv 8.20.0, its 2020-12 class (`ajv/dist/2020.js`).**
  zod's `z.fromJSONSchema` was rejected: it ignores a `required` key that
  `properties` doesn't declare, lets a `default` satisfy `required`, and can
  throw while checking.
  - Options `{ strict: false, validateFormats: false }`: unknown keywords
    are ignored, `format` isn't checked.
  - A new `Ajv2020` instance per compile, so one caller's `$id` can't clash
    with another's.
  - A `$schema` naming another draft doesn't compile, so it is refused.
  - One new runtime dependency plus four small ones (`fast-deep-equal`,
    `fast-uri`, `json-schema-traverse`, `require-from-string`).
- **The helper**, `schemaCheck(schema)` in `src/policy.ts`, exactly as in
  the spec: it returns `undefined` when compiling throws or the root schema
  is `$async` (its validator returns a Promise), otherwise a
  predicate that is false for `undefined`, catches any check-time error and
  returns false.
- **Admission:** a schema that doesn't compile fails the request as
  `invalid_request`, unrecorded, before any model turn. It is a `.refine` on
  `runRequestSchema.output_schema` (`src/runs.ts:44`).
- **The verdict:** `verdict()` (`src/policy.ts:401`) takes a new last
  parameter, `schema?: Record<string, unknown>`.
  - The check runs after every existing check, just before `succeeded`
    (`src/policy.ts:424`), so each existing reason keeps its precedence,
    workspace reasons included. So does `unsupported`, which a Codex
    `review_target` with a schema gets at `src/backends/codex.ts:621`.
  - `finish()` (`src/runs.ts:1004`) passes `run.spec.output_schema`, before
    the prompt redaction at 1020.
- **What is kept:** `final_text`, `structured_output` (when parsed), events
  and `final.md`. The adapters are unchanged.
- **Coverage:** `run_start`, the CLI and `run_batch` members with
  `findings: true` (`src/runs.ts:546`). Chained reviews send no schema, so
  they are unchanged.
- **Docs:** `docs/tools.md` gains `schema_mismatch` in the verdict reasons
  and a paragraph under `output_schema`. `CHANGELOG.md` gets one entry.

## Steps

1. **The red tests.** Each behaviour test must fail on 21e5732 on an
   assertion, not on an import or a type error.
   - **`test/policy.test.ts`, next to the verdict tests (around 178).** Add
     "schema_mismatch: the verdict checks structured output against the
     schema (#64)". No new import. Call it through a test-local typed
     alias, `const check: (b: Snapshot, a: Snapshot, o: BackendOutcome, k:
     RunKind, schema?: Record<string, unknown>) => ReturnType<typeof
     verdict> = verdict;`, so the test type-checks against both the old
     four-parameter and the new signature. On 21e5732 `verdict` ignores the
     fifth argument, so the mismatch cases fail on `assert.equal`. Use the file's
     `repo(t)`, `snapshot` and `success`, kind `ask`, and the schema
     `S = {type: "object", required: ["b"], properties: {b: {type: "string"}}}`:
     - `{...success, structured_output: {a: 1}}` with `S` → reason
       `schema_mismatch`;
     - `{...success, structured_output: {b: "x"}}` with `S` → `succeeded`;
     - `structured_output` undefined with `S` → `schema_mismatch`;
     - no schema → `succeeded`, as before;
     - `{...success, error: "unsupported: x"}` with a mismatch → reason
       `unsupported`;
     - **workspace precedence:** a tracked file edited between `before` and
       `after`, kind `ask`, mismatching output with `S` → reason
       `modified_workspace`.
   - **`test/schema-check.test.ts` (new file).** "schemaCheck validates
     faithfully and refuses what doesn't compile (#64)". It imports
     `schemaCheck` and `FINDINGS_SCHEMA`; on 21e5732 it fails to load,
     which is its red run (checked separately from the behaviour tests):
     - `FINDINGS_SCHEMA` accepts `{findings: [{file: null, line: null,
       severity: "nit", summary: "x"}], not_checked: null}`; rejects
       `severity: "huge"`, a missing `summary`, an extra key and
       `line: 1.5`;
     - `{type: "object", required: ["b"]}` rejects `{a: 1}`;
     - `{type: "object", required: ["b"], properties: {b: {default: 1}}}`
       rejects `{}`;
     - the predicate is false for `undefined`;
     - `undefined` from `schemaCheck` for `{$ref: "#/nope"}`,
       `{type: "nope"}`, `{$schema: "http://json-schema.org/draft-07/schema#"}`
       `{$ref: "#"}` and `{$async: true, type: "object"}`.
   - **`test/runs.test.ts`, after test 856.** Add "schema_mismatch: a run
     whose answer doesn't match its schema fails and keeps its output
     (#64)". Replay fixtures in the test's temp root, written like the one
     at 732: `{event: "result", result: {status: "SUCCESS", response,
     structured_output}}`. The run has `output_schema: {type: "object",
     required: ["answer"], properties: {answer: {type: "string"}}}`:
     - **parsed but wrong-shaped:** `response: "{\"wrong\":1}"`,
       `structured_output: {wrong: 1}` → `failed` / `schema_mismatch`;
       `result.final_text` and `result.structured_output` are both kept;
     - **prose:** `response: "prose"`, no `structured_output` → `failed` /
       `schema_mismatch`, `final_text` `"prose"`;
     - **matching:** `response: "{\"answer\":\"x\"}"`, `structured_output:
       {answer: "x"}` → `succeeded`. The response must be non-empty, or the
       existing `empty_response` check (`src/policy.ts:412`) fires first.
   - **`test/runs.test.ts`, its own test.** "an output schema that doesn't
     compile is refused as invalid_request (#64)": `manager.start` with
     `output_schema: {$ref: "#/nope"}` returns `{state: "failed", reason:
     "invalid_request"}`; the adapter's `start` is never called; the run
     list (`manager.list`, or the state dir's `runs/`) is unchanged.
   - **`test/server.test.ts`, next to the input tests (around 864).** Add
     "run_start refuses an output schema that doesn't compile without
     echoing it (#64)": `run_start` with an object-shaped
     `output_schema: {$ref: "#/SENTINEL-VALUE"}` returns `{state: "failed",
     reason: "invalid_request"}`, the response and `server.text()` don't
     contain `SENTINEL`, and `runs_list` is unchanged.
   - **`test/runs.test.ts`, next to test 390.** "an unsupported request with
     an output schema still fails as unsupported (#64)": the same throwing
     adapter with `{...request, output_schema: S}` → reason `unsupported`.
     This is a precedence guard: it passes on 21e5732 too, and must still
     pass after step 2.
   - **`test/runs.test.ts`.** "a batch member with off-schema findings fails
     as schema_mismatch (#64)": `run_batch` with `findings: true` over two
     fake backends, one replaying matching findings, one replaying prose.
     Members `["succeeded", "failed"]`, the second reason `schema_mismatch`.
   → verify, red, on 21e5732 before step 2:
   - `npx tsc --noEmit -p tsconfig.test.json` with `test/schema-check.test.ts`
     temporarily absent passes, so the other tests type-check;
   - `node --test --test-name-pattern="#64" test/policy.test.ts
     test/runs.test.ts test/server.test.ts`: every new test except the
     `unsupported` guard fails on an assertion;
   - `node --test test/schema-check.test.ts` fails to load (no export).
   Record the three results under Deviations.
   Traps:
   - `git stash` is denied: run the red check before step 2.
   - `node --test` strips types and doesn't run `tsc`; the type-check is
     separate.
   - The Bash hook blocks command lines containing the host-stop word.
   - Fixtures go in the test's temp root, not `test/fixtures`.

2. **The dependency and the check.**
   - `npm install --save ajv@8.20.0` (keep the `^` range style of
     `package.json:31-32`). Confirm with `npm ls ajv` that 8.20.0 resolved
     and the lockfile adds only ajv and its four deps.
   - `flake.nix:25`: update `npmDepsHash`. Set it to `""`, run `nix build`,
     copy the `got:` hash from the mismatch, rerun `nix build`.
   - `src/policy.ts`: add `schemaCheck` as in the spec, next to `verdict`.
     `verdict(before, after, outcome, kind, schema?)`: just before line 424,
     add
     `if (schema && !schemaCheck(schema)?.(outcome.structured_output)) return failed("schema_mismatch");`.
   - `src/runs.ts:44`: `output_schema: z.record(z.string(),
     z.unknown()).refine((schema) => schemaCheck(schema) !==
     undefined).optional()`. Import `schemaCheck` from `./policy.ts`.
   - `src/runs.ts:1004`: `verdict(run.before, after, outcome, run.spec.kind,
     run.spec.output_schema)`. That is the only `verdict(` caller in `src`.
   → verify: step 1's tests pass; `npx tsc --noEmit` passes; `nix build`
   succeeds.
   Traps:
   - **The import.** With `"module": "NodeNext"`, ajv's CommonJS default
     export may not type as constructable. Use whichever of
     `import Ajv2020 from "ajv/dist/2020.js"` or
     `import { Ajv2020 } from "ajv/dist/2020.js"` passes both `tsc` and
     `node --test`. If it differs from the spec's line, record it under
     Deviations.
   - The verdict must never throw: `schemaCheck` catches both compile and
     check errors, and refuses a root `$async` schema, whose Promise
     rejection no try/catch would catch (an unhandled rejection ends the
     Node process). A non-object schema never reaches it, because the record
     type rejects it first.
   - Refine error text: zod's default "Invalid input" message is fine, and
     the server already maps request errors to a fixed `invalid_request`
     without echoing input (`src/runs.ts:495, 810`). Check that the new
     test sees no schema text in the response.

3. **Existing tests that send findings without matching output.**
   - `test/runs.test.ts:1711`, "batch members use ordinary slots and
     results, in order, across managers". It replays `ask.ndjson` (no
     `structured_output`) with `findings: true`, so its members would now
     fail. Give it a replay fixture whose result has matching findings
     (`{findings: [], not_checked: null}`) and `response: "ok\n"`, so its
     `"ok\n"` and `succeeded` expectations hold.
   - `test/server.test.ts:1128`: its `structured_output` lacks the required
     `file` and `line`. Add `file: null, line: null`, so the codex member
     still `succeeded`; the `deepEqual` at 1149 follows the same object.
   - Any other test that `npm run check` shows failing with
     `schema_mismatch`: fix its fixture to match the schema. Never loosen
     the check. List each one under Deviations.
   → verify: `npm run check` passes.
   Traps: test 856 sends a schema only to check the instructions and
   doesn't assert the state; leave it as it is.

4. **Docs.**
   - `docs/tools.md` around 103 (the `output_schema` row) and the
     paragraphs after it: the run succeeds only when `structured_output`
     matches the schema (JSON Schema 2020-12, checked with ajv; `format` is
     not checked; another draft's `$schema` is refused). Otherwise the
     verdict is `failed` / `schema_mismatch`, with the text kept. A schema
     that doesn't compile is `invalid_request`.
   - `docs/tools.md` "Verdict" reasons (around 319): add `schema_mismatch`.
   - `CHANGELOG.md` under Unreleased: "A run with `output_schema`, and each
     `run_batch` member with `findings: true`, succeeds only when its
     structured output matches the schema (JSON Schema 2020-12, checked
     with ajv); otherwise it fails as `schema_mismatch`. A schema that
     doesn't compile is refused as `invalid_request` (#64)."
   → verify: `npm run check` passes; `git diff origin/main -- docs
   CHANGELOG.md` shows only these lines.

5. **Deploy and live check.**
   1. After the diff review and fixes: PR (`Closes #64`), CI, merge.
   2. Record the deployed `agent-mcp` lock revision (the rollback target,
      21e5732 unless it has moved). In a nixos worktree off `origin/main`,
      run `nix flake update agent-mcp`, build the p620, razer and p510
      toplevels; PR, CI, merge.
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
   For each, record `final_text`, `structured_output` and the verdict
   together in a comment on #64. If the prose prompt still returns
   matching JSON, the negative case wasn't exercised: record it as
   inconclusive, not passed (the unit and run tests remain the proof).
   Traps:
   - p510 agent-mcp bumps are approved.
   - Announce on the bus before switching.
   - Since #80, stale servers keep serving: no session loses agent-mcp at
     this deploy, but open sessions run the old code until reconnected.
     #80's own live check is recorded on #80, outside this plan.
   - Never print secrets; no force-push.

## Tests

- `npm run check`: all pass, including the new tests.
- `nix build` succeeds with the new `npmDepsHash`.
- The red runs in step 1, recorded under Deviations.
- The live runs in step 5.

## Rollback

Before the bump, record the deployed `agent-mcp` revision in nixos_config's
`flake.lock`. Before the switch, record each host's generation.

- **A host misbehaves:** switch it back to its recorded generation, then
  reconnect that host's open sessions (`/mcp` → agent-mcp → Reconnect) and
  confirm `agents_list` shows `stale: false`.
- **The change is wrong:** revert the merge in agent-mcp, pin nixos_config
  back to the recorded revision, redeploy. Since #80, running servers don't
  exit, so each open session keeps the code it started with: reconnect
  each one (Claude Code: `/mcp` → agent-mcp → Reconnect) and confirm
  `agents_list` shows `stale: false`.

No state or config format changes. Old run records keep their verdicts.

## Deviations

- **Step 1, red runs on 21e5732 (2026-12-08):**
  - `npx tsc --noEmit -p tsconfig.test.json` with `test/schema-check.test.ts`
    set aside: passes (exit 0).
  - `node --test --test-name-pattern="#64" test/policy.test.ts
    test/runs.test.ts test/server.test.ts`: 5 fail on assertions (the
    verdict, the run, the admission, the batch and the `run_start` tests),
    and the `unsupported` guard passes, as planned.
  - `node --test test/schema-check.test.ts`: fails to load, "does not
    provide an export named 'schemaCheck'".
- **Step 1, the alias:** written as `(...args: [...Parameters<typeof
  verdict>, Record<string, unknown>?]) => ReturnType<typeof verdict>`
  instead of naming the parameter types. It has the same effect and needs
  no new type imports.
- **Step 2, the import:** the spec's default import failed `tsc` (TS2351,
  "not constructable"). The named `import { Ajv2020 } from
  "ajv/dist/2020.js"` passes `tsc`, `node --test` and the built package.
- **Step 2, `{ $ref: "#" }`:** the spec says it throws at compile time.
  It doesn't: ajv 8.20.0 compiles it, and the check throws a `RangeError`
  (stack overflow). The earlier probe ran compile and check together. The
  helper catches it, so such a run ends `schema_mismatch` instead of being
  refused at admission, and nothing crashes. The helper test now asserts
  the predicate returns false for it.
- **Step 2:** `npmDepsHash` is now
  `sha256-q81j3+g1yBFbmk2cftqHuuAk+BCne1/BM+NuwiiAhVo=`; `nix build .#`
  succeeds. The lockfile adds only ajv and its four deps.
- **Step 3:** only the two planned tests failed after step 2; fixed as
  planned. `npm run check`: 364 of 364 pass.
- **Codex diff review (gpt-6.2-astra), fixes:**
  - An inherited name satisfied `required` (`required: ["constructor"]`
    accepted `{}`), and an optional `toString` property rejected `{}`.
    Reproduced; fixed with ajv's `ownProperties: true`, with tests.
  - ajv doesn't check a `__proto__` property: a schema typing it as a
    string accepted `{"__proto__": 3}`, even with `ownProperties`.
    Reproduced; such a schema is now refused at admission (`schemaCheck`
    returns `undefined`), with tests. An extra `__proto__` key in the
    output is still rejected by `additionalProperties: false`.
  - `docs/tools.md` now says the check sees the output before prompt
    redaction, and that earlier verdict reasons take precedence.
  - `npm run check`: 364 of 364 pass.
  - A slow `pattern` regex blocks the server thread while it matches. The
    owner chose to document it and track the fix in #82, outside #64.
