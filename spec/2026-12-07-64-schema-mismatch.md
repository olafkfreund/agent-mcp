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

**Validator: ajv 8 (`ajv@8.20.0`), its JSON Schema 2020-12 class.** The
spec first chose zod 4.6.7's `z.fromJSONSchema`. The plan review showed it
is not a faithful validator, so the owner chose ajv on 2026-12-07:

| Schema and input | zod 4.6.7 | ajv 8.20.0 |
|---|---|---|
| `required: ["b"]`, no `properties.b`; input `{a:1}` | accepts | rejects |
| `b` required with a `default`; input `{}` | accepts | rejects |
| `allOf` with conflicting defaults; input `{}` | throws while checking | accepts (correct) |

- **The dependency.** It is the one new runtime dependency, plus its four
  small deps (`fast-deep-equal`, `fast-uri`, `json-schema-traverse`,
  `require-from-string`). `package.json`, `package-lock.json` and
  `flake.nix`'s `npmDepsHash` change.
- **Dialect: 2020-12** (`ajv/dist/2020`), the JSON Schema dialect MCP uses.
  A schema without `$schema` is read as 2020-12. A `$schema` naming another
  draft doesn't compile, and is refused at admission.
- **Options:**
  - `strict: false`, so unknown keywords are ignored, as JSON Schema says,
    rather than refused;
  - `validateFormats: false`, so `format` isn't checked;
  - a new `Ajv2020` instance for each compile, so a caller's `$id` can't
    collide with another run's.
- **Probed on 2026-12-07, in a scratch directory:**
  - `FINDINGS_SCHEMA` accepts null `file`, `line` and `not_checked`, and
    rejects an unknown severity, a missing field, an extra key and a
    fractional `line`;
  - `undefined` is rejected;
  - a dangling `$ref`, an unknown `type`, a non-object, another draft's
    `$schema` and a self-referencing `{ $ref: "#" }` all throw at compile
    time;
  - validation returned without throwing in every probe;
  - a top-level `$async: true` schema compiles to a validator that returns
    a Promise and rejects with a `ValidationError` on a mismatch (probed
    after the second plan review). The helper refuses it, so it is
    `invalid_request` at admission. An `$async` subschema under a
    synchronous root throws at compile time, so only the root needs the
    check.

**`src/policy.ts`: one helper.** It catches both compile errors and,
defensively, check-time errors. The plan review found a validator that can
throw while checking, with caller text in the error.

```ts
import Ajv2020 from "ajv/dist/2020.js";

/** A check for a caller's JSON Schema, or undefined when it doesn't compile (#64). */
export function schemaCheck(schema: Record<string, unknown>): ((value: unknown) => boolean) | undefined {
  let validate: ((value: unknown) => unknown) & { $async?: true };
  try {
    validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
  } catch {
    return undefined;
  }
  // An `$async` schema returns a Promise, whose rejection no try/catch here would catch.
  if (validate.$async) return undefined;
  return (value) => {
    try {
      return value !== undefined && validate(value) === true;
    } catch {
      return false;
    }
  };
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

- **zod 4.6.7's `z.fromJSONSchema`** (the first choice). It ignores a
  `required` key that `properties` doesn't declare, accepts a missing
  required field that has a `default`, and can throw while checking. So
  `succeeded` wouldn't mean the output matched.
- **zod plus a deny-list of schemas it mishandles.** That's fragile, and it
  misses cases nobody listed.
- **ajv's draft-07 class.** MCP uses 2020-12, and the 2020 class reads the
  common keywords the same way.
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
- **A new runtime dependency** (ajv and four small packages) widens the
  supply chain. ajv is pinned through `package-lock.json` and the Nix
  `npmDepsHash`, and it never sees secrets: only the caller's schema and
  the model's output.
- **`format` isn't checked**, and a `$schema` other than 2020-12 is
  refused. Both are documented.
- **Compile cost:** a few milliseconds per schema, once at admission and
  once at the verdict. That is negligible next to a model turn.
- **Hosts:** p620, razer and p510, deployed as usual.

## Verification

- **Unit tests (`test/policy.test.ts`):**
  - `schemaCheck` accepts and rejects the `FINDINGS_SCHEMA` cases above. It
    rejects `{type: "object", required: ["b"]}` for `{a: 1}` and a missing
    required field with a `default`. It returns `undefined` for a dangling
    `$ref`, a draft-07 `$schema`, `{ $ref: "#" }` and an `$async: true`
    schema.
  - `verdict` returns `schema_mismatch` for a mismatching object and for
    missing output, and `succeeded` for a matching one. With no schema it is
    unchanged.
  - A workspace failure (`modified_workspace` on an `ask`) keeps its own
    reason when the output also mismatches.
- **Run tests (`test/runs.test.ts`):**
  - **Parsed but wrong-shaped JSON** (a replay whose `structured_output` is
    `{wrong: 1}` and whose `response` is non-empty) ends `failed` /
    `schema_mismatch`, keeping both `final_text` and `structured_output`.
  - Prose with no `structured_output` ends `schema_mismatch` too.
  - A matching answer ends `succeeded`.
  - **An uncompilable schema** is `invalid_request`, in its own test: the
    adapter's `start` is never called, and the run list is unchanged.
  - **An adapter that throws `UnsupportedError`**, on a run with an
    `output_schema`, still ends `unsupported`. That is the Codex
    `review_target` case at `src/backends/codex.ts:621`; reuse the existing
    throwing-adapter test.
- **Batch:** a `run_batch` with `findings: true` where one member answers
  off-schema reports that member `failed` / `schema_mismatch`, and the
  others as usual.
- **Red runs:** each new behaviour test fails on `origin/main` (21e5732)
  on an assertion, not on a missing import. The helper's own test is
  checked separately. `npm run check` passes, and `nix build` succeeds with
  the new `npmDepsHash`.
- **Live, after the deploy:** an agy `ask` with a small schema through
  `agent-mcp run --output-schema`. One prompt asks for matching JSON
  (`succeeded`), one for prose (`schema_mismatch`). For each, record
  `final_text`, `structured_output` and the verdict together. If the prose
  prompt still returns matching JSON, the negative case wasn't exercised:
  say so rather than count it as passed. Use the subscription login and a
  throwaway state directory.
