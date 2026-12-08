---
status: approved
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
- **History:** the first draft (125facd) had a Codex plan review: NOT
  READY, 5 findings, all confirmed against the code. This draft fixes them:
  - the worker's exit is awaited, and a construction failure is caught;
  - a shutdown `abandon()` during the check now owns finalization;
  - the live check uses controlled output instead of asking Codex for
    output its own schema forbids;
  - the red and green runs have explicit deadlines, and the fixture has a
    `response`;
  - the timing assertions are looser, with a subprocess exit check added.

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
  - The answer is settled once. The timer is cleared, and
    `await worker.terminate()` runs before the promise resolves, so no
    thread outlives the check (Codex plan review, finding 1).
  - A synchronous throw from `new Worker(...)` gives `timeout`.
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
- **Shutdown during the check** (finding 2): `requestStop()` never sets
  `run.stop` on a finishing run; it records `reviewStop`, as today. So if
  `run.stop` changed across the `await`, `abandon()` has begun and owns the
  record. In that case `finish()` returns without writing a verdict,
  releasing or chaining a review. Ordinary cancellation is unchanged.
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
     - Wrap `new Worker(...)` in try/catch: a throw resolves `timeout`.
     - Settle once, through a `done(answer)` closure guarded by a
       `settled` flag. It clears the timer, `await`s
       `worker.terminate().catch(() => {})`, and then resolves.
     - Listeners: `message` → `done(m === true ? "match" : "mismatch")`;
       `error` → `done("timeout")`; `exit` → `done("timeout")`. A second
       call is a no-op.
   - `verdict` (`src/policy.ts:476-503`): rename the fifth parameter to
     `schema?: SchemaMatch`. Line 501 becomes
     `if (schema === "mismatch") return failed("schema_mismatch");` plus
     `if (schema === "timeout") return failed("schema_timeout");`.
   - **Tests, `test/schema-check.test.ts`:** a new test, `schemaMatch
     matches like schemaCheck and ends a slow match (#82)`, with the
     `node:test` option `{ timeout: 30_000 }` as the hang ceiling:
     - For each existing case (the findings schema, `required`,
       `ownProperties`, `{ $ref: "#" }`), `schemaMatch` with the default
       limit agrees with `schemaCheck` (`match` iff `true`).
     - `undefined` gives `mismatch`.
     - **Startup versus validation** (finding 5): first, an ordinary
       `{ type: "string", pattern: "^a" }` against `"ab"` with a 1000 ms
       limit gives `match`, so startup fits in the limit. Then
       `{ type: "string", pattern: "^(a+)+$" }` against
       `"a".repeat(40) + "b"` with the same 1000 ms limit gives `timeout`.
     - While that call is outstanding, a 10 ms `setInterval` ticks at least
       3 times. This proves the main thread made progress; it doesn't
       measure scheduling.
     - The same `timeout` with `patternProperties`.
     - **Process exit** (finding 5): spawn `process.execPath` with
       `--input-type=module -e`, importing `src/policy.ts` by absolute URL.
       It runs the slow `schemaMatch` with a 300 ms limit and prints the
       answer. Assert stdout `timeout` and exit code 0 within 10 s
       (`execFile` `timeout`). This proves no worker or timer keeps the
       process alive, which is what the CLI `agent-mcp run` relies on.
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
   - Options: add `schemaLimitMs?: number;` to the options type
     (`src/runs.ts:486-494`). Add a private readonly field beside
     `killAfterMs` (`:464`), and `this.schemaLimitMs =
     options.schemaLimitMs ?? SCHEMA_LIMIT_MS;` beside its assignment
     (`:501`).
     Import `schemaMatch` and `SCHEMA_LIMIT_MS` from `./policy.ts`.
   - `finish()` (`src/runs.ts:1126-1133`): before `verdict`, add:
     ```ts
     const stop = run.stop;
     const schema = run.spec.output_schema && await schemaMatch(run.spec.output_schema, outcome.structured_output, this.schemaLimitMs);
     // abandon() (shutdown) set run.stop during the check and owns the record now.
     if (run.stop !== stop) return;
     ```
     Then pass `schema || undefined` as `verdict`'s fifth argument.
   - **Test:** `setup` (`test/runs.test.ts:35-41`) gets an optional third
     parameter, `options: { schemaLimitMs?: number } = {}`, spread into the
     `RunManager` options. Add `schema_timeout: a run whose schema is too
     slow to check fails and keeps its output (#82)`, next to the #64 test
     at `:879`:
     - `schemaLimitMs: 300`;
     - `output_schema: { type: "object", properties: { s: { type:
       "string", pattern: "^(a+)+$" } } }`;
     - a replay fixture with a non-empty `response` (so
       `empty_response` can't win first) and `structured_output: { s:
       "a".repeat(40) + "b" }`;
     - `wait_s: 8` and `deadline(10_000)`, longer than the wait
       (finding 4);
     - assert `["failed", "schema_timeout"]`, and that `final_text` and
       `structured_output` are kept.
   - **Test:** `shutdown during a slow schema check leaves the run
     cancelled (#82)` (finding 2):
     - `schemaLimitMs: 3000`, with the same slow schema and fixture, and
       `wait_s: 0`.
     - Poll the run's events until the fixture's result event is logged,
       then wait 800 ms so `finish()` is in the check.
     - Call `manager.shutdown(deadline(100))`. Wait 3.5 s, past the
       check's limit.
     - Read `meta.json` from disk: assert `state: "cancelled"` and
       `reason: "cancelled"`, and no `review` field.
     - The red for this test: delete the `if (run.stop !== stop) return;`
       line, and the test fails with `failed` / `schema_timeout`
       overwriting the record.
   - Check: `node --test test/runs.test.ts`, then `npm run check`.
   - Red (finding 4): with `src/runs.ts` and `src/policy.ts` from
     0846dfc, run
     `timeout 60 node --test --test-name-pattern='schema_timeout' test/runs.test.ts`
     and record the exit status. The old synchronous match blocks every
     timer, so expect 124 (killed by `timeout`) or a failure. Restore the
     branch files after.
   - Traps: the existing #64 runs test and the batch `schema_mismatch` test
     (`:1793`) must stay green unchanged. `run_batch` members reach
     `finish()` the same way.
3. **`docs/tools.md` and `CHANGELOG.md`.**
   - `docs/tools.md:135-137`: replace "The check runs on the server thread,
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
   5. Live check on the deployed build (finding 3: controlled output,
      not a provider asked for output its own schema forbids):
      - **Timeout path:** run `node --input-type=module -e` importing
        `dist/policy.js` from the installed agent-mcp store path. It calls
        `schemaMatch` on `{ type: "string", pattern: "^(a+)+$" }` with 40
        `a`s then `b` and the default limit, while a 10 ms interval
        counts ticks. Expect `timeout` after about 5 s, ticks above 0, and
        a prompt exit. This exercises the packaged worker and the ajv
        resolution from `dist/`.
      - **Match path,** after the owner reconnects agent-mcp (`/mcp`): in a
        scratch git repo, a codex `ask` with a strict schema
        (`{ type: "object", required: ["answer"], additionalProperties:
        false, properties: { answer: { type: "string", pattern: "^ok$" } }
        }`) and the prompt "answer ok" ends `succeeded`. A worker error
        would show as `schema_timeout`, so a success proves the packaged
        worker resolved ajv and validated.
   - Traps: subscription logins only (strip the API-key variables, and
     `-c forced_login_method=chatgpt` for Codex). Never work in
     `~/.config/nixos` directly. Announce before switching.

## Tests

- `node --test test/schema-check.test.ts test/policy.test.ts
  test/runs.test.ts`: all pass, including the four new or changed tests.
- `npm run check`: 0 failures (the type checks and the full suite).
- `nix build` in the nixos worktree for p620, razer and p510: exit 0.

## Rollback

Revert the merge commit in agent-mcp and bump `agent-mcp` in nixos_config
back to 0846dfc, or switch each host to its previous generation. No stored
data changes: `schema_timeout` is just a reason string in finished run
records, which older builds read as an unknown reason.

## Deviations

- **Step 1, `execArgv: []` on the worker.** Not in the plan. The
  subprocess test, run with `--input-type=module`, answered `timeout` in
  182 ms, under its own 300 ms limit. The eval worker had inherited that
  flag, so its CommonJS code failed at once, and a worker error maps to
  `timeout`. The worker now starts with `execArgv: []`. The subprocess
  test first asserts a `match` and then a `timeout`. Without the fix it
  fails (mutation-checked).
- **Step 1, `test/policy.test.ts`.** The typed `check` helper is dropped:
  `verdict`'s fifth parameter is now typed, so the test calls `verdict`
  directly.
- **Step 2, the abandon-during-check test.** The fake backend logs no event
  for its result line, so the test can't poll for it. It waits a fixed
  1.5 s after the start, with `schemaLimitMs: 4000` and a 4 s wait after
  the shutdown call, instead of 3000 ms and 3.5 s. Deleting the
  `if (run.stop !== stop) return;` guard makes it fail with `failed` /
  `schema_timeout` (mutation-checked).
- **Codex diff review (NOT READY, 4 findings, all confirmed and fixed):**
  1. **When the `run.stop !== stop` guard fired, `finish()` returned and
     `dispose()` could write `run_store_failed`** while `abandon()` was
     still in its cleanup. The guard is gone. The check now runs before
     `run.finishing = true`, after the workspace snapshot. A stop during the
     check then takes the same path as a stop during the snapshot today:
     - an ordinary cancel of a settled run records `reviewStop`, and the
       outcome stands;
     - `abandon()` sets `run.stop`, and `finish()` then writes `cancelled`
       like `abandon()` does.

     This replaces the plan's "Shutdown during the check" decision, which
     returned from `finish()`.
  2. **The check started even when an earlier reason had already decided
     the verdict,** holding the slot for up to 5 s. `finish()` now runs it
     only when `run.stop` is unset and `verdict()` without a schema would
     succeed. New test: `a run that already failed doesn't wait for its
     schema check (#82)`.
  3. **The shutdown test's fixed 1.5 s sleep didn't prove the check was
     running.** It now waits until the fake backend's process group is
     gone, plus 500 ms for the snapshot. The `review === undefined`
     assertion, which proved nothing for an `ask`, is removed.
  4. **A failure to load ajv in the worker read as `mismatch`.** The
     `require` moved outside the validation `try`, so it is a worker error
     and gives `timeout`. There is no automated test (making ajv
     unavailable to a single worker needs a test hook). Checked by hand,
     with `ajvPath` pointed at a missing file: `mismatch` before the fix,
     `timeout` after.

## Evidence

- 1 red: `node --test test/schema-check.test.ts` failed: `SyntaxError: The
  requested module '../src/policy.ts' does not provide an export named
  'schemaMatch'`.
- 1 green: `node --test test/schema-check.test.ts test/policy.test.ts`
  passed 16/16. The slow-match test took 2.9 s and the subprocess test
  0.6 s.
- 2 red: with `src/runs.ts` and `src/policy.ts` from 0846dfc,
  `timeout 60 node --test --test-name-pattern='schema_timeout' test/runs.test.ts`
  exited 124. The synchronous match blocked every timer, including the
  test's own 30 s timeout.
- 2 green: `node --test --test-name-pattern="#82|#64" test/runs.test.ts`
  passed 6/6: `schema_timeout` in 0.6 s, the abandon test in 5.8 s, and
  the #64 and batch tests unchanged.
- 3: `npm run check`: tsc clean, 393/393 tests pass.
- Diff-review fixes:
  - Mutation 1: the check moved back after `finishing`, without the guard.
    The shutdown test and the short-circuit test fail.
  - Mutation 2: the precedence gate dropped. The short-circuit test fails
    (4.3 s).
  - `npm run check`: 394/394.
