---
status: approved
issue: 64
intent: intent/2026-12-07-64-schema-mismatch.md
---

# Spec: Check structured output against the requested schema

## Design

**Answers to the intent's open questions** (approved as I leaned):

1. Unparseable output is `schema_mismatch` too: one reason.
2. A schema that doesn't compile is refused at admission as
   `invalid_request`, before any model turn.
3. The check lives once, in the shared verdict.

**Validator: the installed `zod` 4.6.7, `z.fromJSONSchema`.** No new
dependency. Probed on 2026-12-07:

- It accepts `FINDINGS_SCHEMA` and rejects each of these: an unknown
  severity, an extra key under `additionalProperties: false`, a missing
  required field, and a non-integer `line`.
- It throws on a schema it can't compile (a dangling `$ref`, an unknown
  `type`, a non-object), which is how question 2 is detected.
- It compiles `oneOf`, `format`, `patternProperties` and `$schema`.

**`src/policy.ts`: one helper.**

```ts
/** A validator for a caller's JSON Schema, or undefined when it doesn't compile (#64). */
export function schemaCheck(schema: Record<string, unknown>): ((value: unknown) => boolean) | undefined {
  try {
    const compiled = z.fromJSONSchema(schema as never);
    return (value) => value !== undefined && compiled.safeParse(value).success;
  } catch {
    return undefined;
  }
}
```

**Admission (`src/runs.ts:44`).** `runRequestSchema.output_schema` gets
`.refine((schema) => schemaCheck(schema) !== undefined)`. A schema that
doesn't compile fails the request as `invalid_request`, unrecorded, like
any other invalid input (`src/runs.ts:495, 810`). `FINDINGS_SCHEMA`
compiles, so `run_batch` is unaffected.

**Codex native review with a schema: unchanged.** The adapter already
refuses `review_target` with `output_schema` before the turn starts
(`src/backends/codex.ts:621`, `UnsupportedError`), so the verdict is
`unsupported`. That check comes before the new one and keeps its reason. A
Codex review with a schema and no `review_target` runs as an ordinary
read-only turn with the schema (`src/backends/codex.ts:389`) and is checked
like any other run.

**Verdict (`src/policy.ts:402`, `verdict`).** It takes the run's schema as
a new last parameter, `schema?: Record<string, unknown>`. After every
existing check, just before `succeeded`, it adds:

```ts
if (schema && !schemaCheck(schema)?.(outcome.structured_output)) return failed("schema_mismatch");
```

A missing `structured_output` (the backend's JSON parse failed) fails too.
Because the check comes last, every existing reason, workspace ones
included, keeps its precedence. `finish()` (`src/runs.ts:1004`) passes
`run.spec.output_schema`. This runs before the prompt redaction at 1020,
so the raw output is what gets checked.

**What stays.** The run's `final_text`, `structured_output` (when it
parsed), events and `final.md` are kept as for any failed verdict, so the
caller can see what came back. The adapters' parse code and its warning
events are unchanged.

**Who it covers.** `run_start` with `output_schema`, every `run_batch`
member with `findings: true` (each goes through `finish()`), and the CLI
(`agent-mcp run --output-schema`). Chained reviews send no schema today
(`src/runs.ts:1058`), so they are unchanged.

**Docs.**
- `docs/tools.md`:
  - add `schema_mismatch` to the verdict reasons;
  - one paragraph under `output_schema`: the run succeeds only when
    `structured_output` matches; otherwise `schema_mismatch`, with the text
    kept. A schema that doesn't compile is `invalid_request`.
- `CHANGELOG.md`: one entry.

## Alternatives rejected

- **Add `ajv`.** It is a full JSON Schema validator, but a new runtime
  dependency, and zod covers every schema agent-mcp sends and the probed
  keywords.
- **Validate in each adapter.** That's three copies, and agy, which needs it
  most, has no native path to hook into.
- **Run an uncompilable schema unchecked, with a warning.** The caller
  would get an unchecked `succeeded`, which is the problem this fixes.
- **A separate `invalid_json` reason.** The caller's question is the same,
  "did I get the structure I asked for?", and the event log already says
  the JSON didn't parse.

## Risks

- **Callers that relied on a lenient `succeeded`** now see `failed` when
  the model's output is off. That is the intended change. `second-opinion`
  and council flows read `verdict.status`, so a malformed review is no
  longer merged.
- **zod's JSON Schema support differs from a full validator** at the edges
  (for example `format`, which it checks). A schema that compiles but that
  zod reads more strictly could fail a run that a full validator would
  pass. Tests cover `FINDINGS_SCHEMA` and a plain object schema; the docs
  name zod's `fromJSONSchema` as the checker.
- **Hosts:** p620, razer and p510, deployed as usual.

## Verification

- **Unit tests (`test/policy.test.ts` or the existing verdict tests):**
  - `schemaCheck` compiles `FINDINGS_SCHEMA`, and returns undefined for a
    dangling `$ref`;
  - `verdict` returns `schema_mismatch` for a mismatching object and for
    missing output, and `succeeded` for a matching one;
  - with no schema, it is unchanged;
  - a workspace failure keeps its own reason when the output also
    mismatches.
- **Run tests (`test/runs.test.ts`):**
  - a fake adapter answering non-matching JSON with `output_schema` ends
    `failed` / `schema_mismatch`, keeping `final_text`;
  - a matching answer ends `succeeded`;
  - an uncompilable schema is `invalid_request` with no run started;
  - a run whose adapter fails with `UnsupportedError` and that has an
    `output_schema` still ends `unsupported`, not `schema_mismatch` (new; this
    is the Codex `review_target` case at `src/backends/codex.ts:621`).
- **Batch:** a `run_batch` with `findings: true` where one member answers
  off-schema reports that member `failed` / `schema_mismatch` and the
  others as usual.
- The new tests fail on `origin/main` (21e5732); `npm run check` passes.
- **Live, after the deploy:** an agy `ask` with a small schema through
  `agent-mcp run --output-schema`, once with a prompt asking for matching
  JSON (`succeeded`) and once asking for prose (`schema_mismatch`).
  Subscription login, throwaway state directory.
