---
status: approved
issue: 82
intent: intent/2026-12-08-82-schema-check-time-limit.md
---

# Spec: Bound the time a caller's output_schema check can block the server

## Design

Run the verdict's schema match in a short-lived worker thread. The main
thread waits for its answer asynchronously, with a fixed time limit, and
ends the worker when the limit is reached. Admission is unchanged: the
`runRequestSchema` refine still compiles the schema with `schemaCheck` on
the main thread. Compiling doesn't match anything, so it is cheap.

### The worker (intent question 1: a worker thread)

- **New function `schemaMatch(schema, value, limitMs)`** in
  `src/policy.ts`. It returns `Promise<"match" | "mismatch" | "timeout">`.
  - It starts `new Worker(code, { eval: true, workerData, resourceLimits })`.
    `code` is a short CommonJS string. It `require`s ajv from an absolute
    path, resolved once with `createRequire(import.meta.url)`. It applies
    the same rules as `schemaCheck` (the `__proto__` refusal, the same ajv
    options, the `$async` refusal), validates, and posts back a boolean.
  - An eval worker with an absolute ajv path works both from the `.ts`
    sources under `node --test` and from the built `dist/` in the Nix
    package, with no second entry file to ship.
  - **On `message`:** `true` gives `match`, `false` gives `mismatch`.
  - **On timeout:** the main thread calls `worker.terminate()`, which
    interrupts a running regex, and answers `timeout`.
  - **On a worker `error` or `exit` before an answer** (for example the
    memory limit): `timeout`. The check didn't finish, so the run can't be
    called a match.
  - The timer is cleared and the worker terminated on every path, so no
    thread is left behind.
  - `value === undefined` (no structured output) answers `mismatch`
    without a worker, as today.
  - The ajv path resolves once at module load. If it fails to resolve,
    the server fails to start, as a missing ajv does today.
- **`resourceLimits: { maxOldGenerationSizeMb: 128 }`** stops a huge
  schema or output from taking the server's memory with it.
- **`schemaCheck` stays.** Admission and its existing tests still use it
  for compiling. The worker repeats the same compile steps so both apply
  one rule.

Measured on p620 (Node 24, prototype in a scratch directory):

| Case | Result | Time |
|---|---|---|
| ordinary `pattern: "^x"` schema | match | ~100–115 ms (worker start plus ajv load) |
| `pattern: "^(a+)+$"` against 40 `a`s then `b` | timeout | 1000 ms limit, ended cleanly |
| same regex under `patternProperties` | timeout | 1000 ms limit |
| a 10 ms main-thread interval during the slow match | 99 ticks in 1 s | not blocked |

About 100 ms per run that has an `output_schema` is small next to a model
turn.

### The verdict

- `verdict()` stays synchronous. Its `schema` parameter changes from the
  schema object to the match result (`"match" | "mismatch" | "timeout" |
  undefined`). Its precedence is unchanged: earlier reasons such as
  `unsupported` or `modified_workspace` still win.
  - `mismatch` gives `failed` / `schema_mismatch`, as today.
  - `timeout` gives `failed` / **`schema_timeout`** (intent question 2: a
    distinct reason, so a caller can tell "the output was wrong" from
    "the schema was too slow to check").
- `finish()` (`src/runs.ts`) calls `await schemaMatch(...)` just before
  `verdict(...)`, only when `run.spec.output_schema` is set. That is after
  `run.finishing = true` and the `run.stop` read. A cancel arriving during
  the check is handled the way any cancel during finishing is handled
  today.
- `final_text` and `structured_output` are kept on `schema_timeout`, as on
  `schema_mismatch`.
- `run_batch` members (the findings schema) go through the same path. Their
  verdicts don't change; each member pays the ~100 ms.

### The limit (intent question 3: fixed)

- **5 s, fixed** (`SCHEMA_LIMIT_MS` in `src/policy.ts`). That is larger
  than the 2 s floated in the intent: while the check runs the server is
  not blocked, so a longer limit only delays that one run's result.
  Meanwhile, a false timeout on a loaded host (razer) would fail a run
  whose output was correct.
- A `schemaLimitMs` option on `RunManager`, next to `killAfterMs`, exists
  only so tests can use a short limit. It isn't a config key.

### Docs

- `docs/tools.md`: replace "the check runs on the server thread, so a slow
  `pattern` regex blocks the server while it matches (#82)" with: the check
  runs in a worker thread limited to 5 s; a check that doesn't finish is
  `failed` / `schema_timeout`, keeping the output. Add `schema_timeout` to
  the reasons list.
- `CHANGELOG.md`: one Unreleased entry.

## Alternatives rejected

- **A linear-time regex engine through ajv's `code.regExp`** (`re2`): a
  native module complicates the Nix build (intent constraint). It covers
  only regexes, not other slow keywords. RE2 also rejects backreferences
  and lookaround, which would change which schemas compile.
- **Node's experimental linear engine** (`--enable-experimental-regexp-engine`,
  the `l` flag): behind a V8 flag, it doesn't support every regex feature,
  and ajv would need a custom `regExp` wrapper.
- **Refusing risky patterns at admission:** no reliable test exists for
  "can backtrack catastrophically", and it would refuse schemas that
  compile today (intent constraint).
- **`vm.runInNewContext` with `timeout`:** bounds the time, but still
  blocks the main thread for up to the limit, so other requests and timers
  still stall (intent outcome).
- **One long-lived worker reused across checks:** saves ~100 ms per run,
  but after a timeout it must be replaced anyway, and it adds lifecycle
  code (crash restart, queueing) that this rate of use doesn't need.
- **Reusing `schema_mismatch` on timeout:** the caller couldn't tell a
  wrong answer from a slow schema.

## Risks

- **Every run with `output_schema` gets ~100 ms slower to finish**, and
  more on a loaded host. That is accepted (see the table). `run_batch` with
  `findings` pays it per member.
- **False `schema_timeout`** if a host is so loaded that starting a worker
  and loading ajv takes 5 s. That is unlikely; the result is a failed run
  with its output kept, and the caller can retry.
- **`terminate()` and regexes:** the prototype shows V8 interrupts a
  backtracking match on terminate. A future V8 that didn't would let a
  worker thread spin, but would still not block the main thread. The test
  below catches it.
- **Nix packaging:** the eval worker needs ajv resolvable from the
  installed `dist/`. The package already ships `node_modules` with ajv,
  which `policy.ts` imports today. The verification includes a live run on
  the deployed build.
- **The herdr patch** in nixos_config touches `src/runs.ts`, but not
  `finish()` or `verdict()` (checked against the current patch). A
  `git apply --check` at bump time confirms it still applies.

## Verification

- **Unit (`test/schema-check.test.ts`):** `schemaMatch` gives `match` and
  `mismatch` on the existing cases, and `timeout` within the limit plus a
  margin for `^(a+)+$` under `pattern` and under `patternProperties`. A
  10 ms interval keeps ticking during the slow match (the "server stays
  responsive" check from the issue).
- **Policy (`test/policy.test.ts`):** `verdict` maps
  `match`/`mismatch`/`timeout` to succeeded, `schema_mismatch`,
  `schema_timeout`, with earlier reasons still taking precedence.
- **Runs (`test/runs.test.ts`):** a fake-adapter run with a slow schema,
  `schemaLimitMs: 300` and output that triggers backtracking ends `failed`
  / `schema_timeout` with `final_text` and `structured_output` kept. The
  existing `schema_mismatch` and batch tests stay green.
- **Red evidence:** the new runs test against the base commit fails, or
  hangs until the test timeout.
- `npm run check` and `nix build` pass. A live `run_start` on the deployed
  build with a slow schema (in a scratch repo) returns `schema_timeout`
  while `runs_list` stays responsive.
