---
status: approved
issue: 64
author: olafkfreund
---

# Intent: Check structured output against the requested schema

## Problem

A caller can pass `output_schema` (a JSON Schema) to `run_start`, and
`run_batch` sends the built-in findings schema (`FINDINGS_SCHEMA`,
`src/runs.ts:58`) when `findings: true`. The answer comes back as
`structured_output`, but nothing checks that it matches the schema:

- **Codex** (`src/backends/codex.ts:72`, `parseStructured`) and **Claude**
  (`src/backends/claude.ts:228`) enforce the schema natively, most of the
  time. When their final text is used, it is only `JSON.parse`d.
- **agy** has no native schema support. `src/backends/agy.ts:211` strips a
  code fence and `JSON.parse`s whatever the model wrote.
- When parsing fails, each backend only logs a warning event. The run
  still ends `succeeded`, with no `structured_output`.

So a caller, or a council merge over `run_batch` members, can get
`succeeded` with an answer that is missing, has the wrong shape, lacks
required fields or carries an unknown severity. It looks trustworthy and
isn't. The second code review on 2026-12-05 ranked this first of ten by
value over effort.

## Proposed outcome

- A run that was given a schema ends `succeeded` only when its
  `structured_output` exists and matches that schema.
- Otherwise its verdict is `failed` with reason `schema_mismatch`, whatever
  the backend. The final text and the events stay, for the caller to
  inspect.
- The same holds for `run_batch` members and for a chained review that
  uses a schema.
- Runs without a schema behave exactly as today.

## Affected users and systems

- agent-mcp: the verdict in `src/runs.ts` / `src/policy.ts`, possibly the
  three adapters' parse paths; tests; `docs/tools.md` (verdict reasons) and
  `CHANGELOG.md`.
- Callers using `output_schema`: the `second-opinion` and council flows,
  and `run_batch` with `findings: true`. A malformed answer now reads as a
  failure instead of a silent success.
- Deploy to p620, razer and p510 as usual (p510 agent-mcp bumps are
  approved).

## Constraints

- No new dependency if the installed `zod` (4.6.7, which has
  `z.fromJSONSchema`) can check the schemas callers send. A JSON Schema
  validator is only added if it can't, and the spec says why.
- The reason is a fixed code. It never echoes the schema, the model's
  output or a validator message, because those are caller or model input.
- A schema the validator can't handle must not crash the run or the
  server.
- Subscription logins only; no auth path changes.

## Open questions

1. **Unparseable JSON:** is it also `schema_mismatch`, or a separate
   reason (`invalid_json`)? I lean towards one reason: the caller asked for
   structured output and didn't get it.
2. **A schema the validator can't compile** (an unsupported keyword, a bad
   `$ref`): refuse the request at admission (`invalid_request`), or run it
   and skip the check with a warning? I lean towards refusing at admission:
   the caller learns before any model turn is spent.
3. **Where the check lives:** once, in `finish()`/`verdict()` for every
   backend, or in each adapter? I lean towards once, in the shared
   verdict, as the issue suggests.
