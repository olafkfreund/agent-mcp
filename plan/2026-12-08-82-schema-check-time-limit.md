---
status: draft
issue: 82
spec: spec/2026-12-08-82-schema-check-time-limit.md
tiers:
  1: heavy    # security hardening and worker-thread lifecycle (a leaked thread or a wrong verdict is the failure), with unit tests
  2: standard # wiring in finish() plus a test option, with a regression test
  3: light    # docs and changelog
  4: heavy    # deployment to three hosts and the live check (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-08-82-schema-check-time-limit.md
  - src/policy.ts      # schemaMatch, SCHEMA_LIMIT_MS, verdict's schema parameter
  - src/runs.ts        # finish() awaits schemaMatch; RunManager option schemaLimitMs
  - test/schema-check.test.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Bound the time a caller's output_schema check can block the server

- **Where:** worktree `/mnt/code/Source-home/GitHub/agent-mcp-82`, branch
  `fix/82-schema-regex-timeout`, base `origin/main` 0846dfc.
- **Who:** the manager does every step in this session. The steps are
  sequential (2 needs 1's function, 3 describes 1–2, 4 ships them), so
  there is no `coders:` handoff.

## Approved decisions (from the spec)

- **`schemaMatch(schema, value, limitMs)`** in `src/policy.ts` returns
  `Promise<"match" | "mismatch" | "timeout">`.
  - It runs the match in `new Worker(code, { eval: true, workerData,
    resourceLimits: { maxOldGenerationSizeMb: 128 } })`.
    - `code` is a CommonJS string. It `require`s ajv from an absolute path,
      resolved once at module load with `createRequire(import.meta.url)`.
    - It applies `schemaCheck`'s rules: the `__proto__` refusal, the same
      ajv options (`strict: false, validateFormats: false, ownProperties:
      true`), and the `$async` refusal.
    - It posts `true` only when `validate(value) === true`. A compile
      failure, an `$async` schema, or a throw while validating (for
      example `{ $ref: "#" }` overflowing the stack) posts `false`.
  - `message` `true` gives `match`, and `false` gives `mismatch`.
  - The time limit, a worker `error`, or an `exit` before any message
    gives `timeout`.
  - The timer is cleared and `worker.terminate()` called on every path; no
    thread outlives the check.
  - `value === undefined` gives `mismatch` without starting a worker.
- **`SCHEMA_LIMIT_MS = 5_000`**, fixed, not a config key.
- **`verdict()`** stays synchronous. Its fifth parameter becomes the match
  result (`"match" | "mismatch" | "timeout" | undefined`), with unchanged
  precedence. `mismatch` gives `schema_mismatch`, and `timeout` gives
  **`schema_timeout`**. In both cases `final_text` and `structured_output`
  are kept.
- **`finish()`** awaits `schemaMatch` just before `verdict`, only when
  `run.spec.output_schema` is set. That is after `run.finishing = true` and
  the `run.stop` read.
- **Admission is unchanged.** `runRequestSchema` still compiles the schema
  with `schemaCheck`.
- **`RunManager` gets a `schemaLimitMs` option**, for tests only.
- **Docs** replace the "blocks the server" note and list `schema_timeout`.

Prototype numbers (from the spec): ~100–115 ms per check on p620. A
backtracking `pattern` or `patternProperties` match is ended at the limit,
and a 10 ms main-thread interval keeps ticking during it.

## Steps

1. **`src/policy.ts`: `schemaMatch` and `verdict`; tests in
   `test/schema-check.test.ts` and `test/policy.test.ts`.**
   - Imports: add `Worker` from `node:worker_threads` and `createRequire`
     from `node:module`. Add `const ajvPath =
     createRequire(import.meta.url).resolve("ajv/dist/2020.js")` at module
     level.
   - Add `export const SCHEMA_LIMIT_MS = 5_000;`,
     `export type SchemaMatch = "match" | "mismatch" | "timeout";` and
     `schemaMatch`, after `schemaCheck` (`src/policy.ts:455-474`).
     - Settle the promise once, through a `done(answer)` closure that
       clears the timer, calls `void worker.terminate()` and resolves.
     - Listeners: `message` → `done(m === true ? "match" : "mismatch")`;
       `error` → `done("timeout")`; `exit` → `done("timeout")`, a no-op if
       already settled.
   - `verdict` (`src/policy.ts:476-503`): rename the fifth parameter to
     `schema?: SchemaMatch`. Line 501 becomes
     `if (schema === "mismatch") return failed("schema_mismatch");` plus
     `if (schema === "timeout") return failed("schema_timeout");`.
   - **Tests, `test/schema-check.test.ts`:** a new test, `schemaMatch
     matches like schemaCheck and ends a slow match (#82)`:
     - For each existing case (the findings schema, `required`,
       `ownProperties`, `{ $ref: "#" }`), `schemaMatch` agrees with
       `schemaCheck` (`match` iff `true`).
     - `undefined` gives `mismatch`.
     - `{ type: "string", pattern: "^(a+)+$" }` against
       `"a".repeat(40) + "b"` with a 500 ms limit gives `timeout` in under
       2 s, while a 10 ms `setInterval` ticks at least 10 times.
     - The same with `patternProperties`.
   - **Tests, `test/policy.test.ts:199-211`:** change the typed `check`
     helper and its calls to pass `"mismatch"`, `"match"` or `undefined`
     instead of a schema. Add a `"timeout"` → `schema_timeout` assertion,
     and one showing `unsupported` still wins over `"timeout"`.
   - Check: `node --test test/schema-check.test.ts test/policy.test.ts`
     and `npx tsc --noEmit`. `src/runs.ts:1133` won't type-check until
     step 2; do step 2 in the same commit.
   - Red: before the change, the new `schema-check` test fails on import
     (`schemaMatch` doesn't exist).
   - Traps: ajv's `compile` throws on a bad schema, so wrap it in the
     worker. Error text must never echo the schema or the output; the
     worker posts only a boolean. Don't `unref()` the worker: `agent-mcp
     run` in the CLI waits on the result, and an unref'd worker could let
     the process exit early.
2. **`src/runs.ts`: wire it into `finish()`; regression test in
   `test/runs.test.ts`.**
   - Options (`src/runs.ts:486-494`): add `schemaLimitMs?: number;`, a
     private readonly field, and `this.schemaLimitMs =
     options.schemaLimitMs ?? SCHEMA_LIMIT_MS;` next to `killAfterMs`.
     Import `schemaMatch` and `SCHEMA_LIMIT_MS` from `./policy.ts`.
   - `finish()` (`src/runs.ts:1126-1133`): before `verdict`, add
     `const schema = run.spec.output_schema && await
     schemaMatch(run.spec.output_schema, outcome.structured_output,
     this.schemaLimitMs);` and pass `schema || undefined` as the fifth
     argument.
   - **Test:** `setup` (`test/runs.test.ts:35-41`) gets an optional third
     parameter, `options: { schemaLimitMs?: number } = {}`, spread into the
     `RunManager` options. Add `schema_timeout: a run whose schema is too
     slow to check fails and keeps its output (#82)`, next to the #64 test
     at `:879`:
     - `schemaLimitMs: 300`;
     - `output_schema: { type: "object", properties: { s: { type:
       "string", pattern: "^(a+)+$" } } }`;
     - a replay fixture with `structured_output: { s: "a".repeat(40) +
       "b" }`;
     - `wait_s: 5`;
     - assert `["failed", "schema_timeout"]`, and that `final_text` and
       `structured_output` are kept.
   - Check: `node --test test/runs.test.ts`, then `npm run check`.
   - Red: run the new runs test with `src/runs.ts` and `src/policy.ts` from
     0846dfc. It must fail: it hangs past `wait_s` with no result, or ends
     `schema_mismatch` only after the full backtrack.
   - Traps: the existing #64 runs test and the batch `schema_mismatch` test
     (`:1793`) must stay green unchanged. `run_batch` members reach
     `finish()` the same way.
3. **`docs/tools.md` and `CHANGELOG.md`.**
   - `docs/tools.md:133-136`: replace "The check runs on the server thread,
     so a slow `pattern` regex blocks the server while it matches (#82)."
     with "The check runs in a worker thread with a 5 s limit; a check that
     doesn't finish in time is `failed` / `schema_timeout`, and the output
     is kept (#82)."
   - `docs/tools.md:381`: add `schema_timeout` after `schema_mismatch`.
   - `CHANGELOG.md`: an Unreleased "Fix" entry for the same.
   - Check: `npm run check`. Read both files back.
4. **Ship: PR, Codex diff review, CI, merge, deploy, live check.**
   1. Codex diff review (read-only, reviewer contract, the plan path plus
      `git diff origin/main...HEAD`). Fix the confirmed findings; record
      them under Deviations.
   2. PR linking intent, spec and plan; CI green (`gh pr checks`, polled
      at 60 s or more); merge.
   3. nixos_config worktree off `origin/main`: `nix flake update
      agent-mcp`. Run `git apply --check` on
      `pkgs/agent-mcp/herdr-observation.patch` against the new source.
      Build the p620, razer and p510 toplevels and check each exit code.
      PR, CI, merge.
   4. Bus `read_new`, then a heads-up on `#agents`. Switch p620, then razer
      and p510 (`nix copy`, then ssh). `systemctl --failed` on each. Bus
      "Done".
   5. Live check, after the owner reconnects agent-mcp (`/mcp`):
      - In a scratch git repo, run a codex `ask` whose `output_schema` is
        `{ type: "object", required: ["s"], properties: { s: { type:
        "string", pattern: "^(a+)+$" } } }`. Prompt it to answer with
        `s` = 40 `a`s then `b`.
      - Expect `failed` / `schema_timeout` about 5 s after the answer.
      - During those 5 s, `runs_list` answers promptly.
      - A normal `ask` with a matching schema still succeeds.
   - Traps: subscription logins only (strip the API-key variables, and
     `-c forced_login_method=chatgpt` for Codex). Never work in
     `~/.config/nixos` directly. Announce before switching.

## Tests

- `node --test test/schema-check.test.ts test/policy.test.ts
  test/runs.test.ts`: all pass, including the three new or changed tests.
- `npm run check`: 0 failures (the type checks and the full suite).
- `nix build` in the nixos worktree for p620, razer and p510: exit 0.

## Rollback

Revert the merge commit in agent-mcp and bump `agent-mcp` in nixos_config
back to 0846dfc, or switch each host to its previous generation. No stored
data changes: `schema_timeout` is just a reason string in finished run
records, which older builds read as an unknown reason.

## Deviations

None yet.
