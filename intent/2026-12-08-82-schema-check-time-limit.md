---
status: approved
issue: 82
author: olafkfreund
---

# Intent: Bound the time a caller's output_schema check can block the server

## Problem

A caller may give `run_start` an `output_schema`. When the run ends,
`verdict()` (`src/policy.ts`) checks the backend's `structured_output`
against it with ajv. The check runs on the server's only thread,
synchronously, from `finish()` (`src/runs.ts`).

A schema whose `pattern` or `patternProperties` regex backtracks
catastrophically, for example `^(a+)+$` matched against a long run of
`a`s followed by `b`, can take seconds or hours. Until it finishes, that
agent-mcp server stalls entirely:

- other tool calls get no answer;
- timers stop, so other runs' timeouts and cancels are not enforced;
- progress notifications stop.

The caller writes the schema, and each server serves one client session,
so most of the harm lands on the caller who wrote the regex. But the input
is model output, and prompt injection in a file the child read could steer
that output into a caller regex that backtracks. Today this limit is only
documented (`docs/tools.md`, "a slow `pattern` regex blocks the server").
The owner shipped #64 with it and opened this issue to fix it.

Compiling the schema at admission (`runRequestSchema` in `src/runs.ts`) does not
match anything, so it is cheap. The risk is in the match at the verdict.

## Proposed outcome

- A run's `output_schema` check finishes within a fixed time limit,
  whatever the schema and output are.
- While the check runs, the server keeps answering other requests and its
  timers keep firing.
- A check that hits the limit fails the run with a fixed reason, and
  `final_text` and `structured_output` are kept, as with
  `schema_mismatch` today.
- Ordinary schemas, including the built-in findings schema that
  `run_batch` uses, give the same verdicts as today and are not
  noticeably slower.
- The "blocks the server" note in `docs/tools.md` is replaced by the
  actual limit.

## Affected users and systems

- agent-mcp: `src/policy.ts` (`schemaCheck`, `verdict`), `src/runs.ts`
  (`finish`), `docs/tools.md`, `CHANGELOG.md`, tests.
- Every caller that passes `output_schema`, and `run_batch` with
  `findings`.
- Deployed through nixos_config to p620, razer and p510 (p510 needs the
  owner's OK; agent-mcp bumps are approved). The herdr patch in
  nixos_config may need a refresh.

## Constraints

- No new runtime dependency unless the spec makes the case for it. A
  native module such as `re2` would complicate the Nix build.
- Verdicts stay the same for every schema the tests already cover
  (`test/schema-check.test.ts`).
- Error text never echoes the schema or the output.
- No change to admission. A schema that compiles today still compiles.
- A check that times out must not leave a stuck thread or process behind.

## Open questions

1. **How:** the issue proposes running the check in a worker thread with
   a time limit. Other options for the spec to weigh:
   - a linear-time regex engine for ajv's `pattern` (ajv's `code.regExp`
     option);
   - refusing risky patterns at admission.

   The worker covers every slow keyword (for example `uniqueItems` on a
   huge array), not only regexes.
2. **Reason on timeout:** reuse `schema_mismatch`, as the issue suggests,
   or add a distinct reason such as `schema_timeout` so the caller can tell
   "your output was wrong" from "your schema was too slow"?
3. **The limit:** a fixed value (for example 2 s), or configurable?
