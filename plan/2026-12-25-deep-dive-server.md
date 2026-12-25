---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
spec: spec/2026-12-25-deep-dive-server.md
tiers:
  1: "standard — one condition in the shared reply path, with a new regression test"
  2: "heavy — process lifetime: child agents must not outlive the client"
  3: "heavy — security: what the owner confirms and which policy is in force"
  4: "standard — one counter, with a test on both protocols"
  5: "standard — a new function on every reply, with a test over seeded records"
  6: "standard — new optional reply fields and the error flag"
  7: "standard — what a poll returns and when it ends"
  8: "heavy — concurrency: a wait raced against finish notices"
  9: "standard — incremental reads of an append-only log"
  10: "standard — optional filters on a read-only tool"
  11: "standard — one more git call and a new record field"
  12: "light — a fixed text and three lines of a skill, with existing length checks"
reviewers:
  - codex-diff  # diff review; Claude implements
files:
  - intent/2026-12-25-deep-dive-server.md
  - spec/2026-12-25-deep-dive-server.md
  - plan/2026-12-25-deep-dive-server.md
  - src/server.ts
  - src/runs.ts
  - src/run-schemas.ts
  - src/configure.ts
  - src/diff.ts
  - src/policy.ts          # PolicyError.detail.field and the rules that set it
  - src/reply-fit.ts       # new
  - src/project-filter.ts  # new
  - test/server.test.ts
  - test/runs.test.ts
  - test/cli.test.ts       # exact invalid_request replies
  - test/fixtures/tool-input-schemas.json
  - docs/tools.md
  - docs/config.md
  - skills/agent-mcp-delegate/SKILL.md
dependencies: []
---

# Plan: the MCP surface tells callers the truth, and tells it cheaply

Line numbers are at 5b0a273; find the code by name once earlier steps have moved it. `CHANGELOG.md` is written by the manager
at merge time, not here.

## Decisions carried from the spec

- A cancelled `run_start` keeps its run. Its finish notice goes out with the next delivered reply.
- The server stops when its transport closes, whatever the cause. `prompt` and `message` get no length limit.
- Only the reply path removes unknown keys, driven by the output schema. New record data goes to the top level of `meta.json`,
  never into `request`, `result` or `label`, because running older servers reject unknown keys there.
- `state` stays `failed` on a tool failure; `isError` tells the two apart.
- `field` on `invalid_request` comes from the schema issue or from the rule that refused, never from a guess.
- `run_status` still wakes on streamed text by default. Without a cursor, `until: "terminal"` returns no events.
- A batch carries answers only when it is `done`.
- `until: "any"` covers runs of the same server only.
- `runs_list` keeps its default limit of 50 and gets no `before` cursor.
- Resuming by run id is a line in the skill, not a new `run_send` mode.

## Not in this plan

- performance:9 (the answer is sent as text and as structured content; large output schemas): deferred. Shortening the text could
  hide the answer from a client that reads only text. It first needs a live check of what Claude Code, Codex and agy forward.
- Parts of items: waking less often on streamed text (server-api:4), a lower default limit and a `before` cursor
  (server-api:9), a file position kept between `run_status` calls and the reader of `runs observe` (server-api:10,
  persistence:4), a length limit on `prompt` (server-api:1), `how: "resume"` (features-caller:5), line counts per file
  (features-caller:7). The spec gives the reasons.
- `--cwd` for `runs list` on the command line (features-caller:6): the cli package adds filters there (features-operator:4).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 notices survive a cancelled call | step 1 test | pre-merge |
| O2 the server stops when the connection closes | step 2 tests | pre-merge |
| O3 configuration tools confirm, retry and name the cause | step 3 tests | pre-merge |
| O4 `held` drops with the answer | step 4 test | pre-merge |
| O5 newer records never break a reply through unknown keys | step 5 test | pre-merge |
| O6 error replies say what failed | step 6 tests | pre-merge |
| O7 smaller polls, full final read | step 7 tests | pre-merge |
| O8 `until: "any"` answers on the first finished run | step 8 test | pre-merge |
| O9 a tick reads only new log lines | step 9 test | pre-merge |
| O10 `runs_list` filters | step 10 tests | pre-merge |
| O11 the size of a change on the result | step 11 tests | pre-merge |
| O12 instructions and the resume note | step 12 test | pre-merge |
| O13 agy loads all tools with the instructions | agy lists the tools of the merged build, before the release | post-merge |

## Steps

Each step starts with its failing test. `S` stands for `node --test test/server.test.ts`, `R` for `node --test test/runs.test.ts`.
Run `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npm run lint` once per step as well.

1. **A cancelled call keeps its notices** (server-api:0). `src/server.ts:485-499`, in `answer()`: read
   `ctx.mcpReq.signal.aborted` once, after the handler has finished. When it is set, skip `notices.reported()` and use an empty
   list instead of `notices.take()`. Nothing else changes; the run is not cancelled.
   Test first, in `test/server.test.ts` next to "the next reply announces a finished run once": a fake with a `startDelayMs` of
   about 800; call `run_start` with `wait_s: 20` through `client.callTool(..., { signal })` and abort after 200 ms; then poll
   `runs_list` until the run is final and assert that one reply carries it in `finished`, once. Repeat with a cancelled
   `run_status` on `until: "terminal"`. → verify by `S`
   Docs: `docs/tools.md` "Finished runs in replies" and "Run lifecycle": a cancelled call keeps its run and its notices.
   Deps: none
   Traps: the notice can come before or after the handler ends, so test the outcome, not the order. `setup().call` has no signal
   argument; use `client.callTool`.
   Skills: none
2. **Stop when the transport closes** (server-api:1). `src/server.ts:1014-1033`: create `const wire = new StdioServerTransport()`
   (same import as `serveStdio`), pass `{ transport: wire, onerror: log }`, and after `stop` is defined chain it:
   `const closed = wire.onclose; wire.onclose = () => { closed?.(); stop(); }`. Keep the stdin and signal handlers.
   Tests first, with a raw child process of `test/fake-server.ts` (pattern: "serve speaks only protocol on stdout and exits when
   stdin closes") and a sleeping backend: (a) destroy the read end of stdout, send one request, keep stdin open; (b) send one
   line of 11 MiB, keep stdin open. In both the server exits, the backend's process is gone and the run's record is `cancelled`.
   → verify by `S`
   Docs: `docs/tools.md:32-36`: "when the client goes away" includes a broken pipe and a request over 10 MiB.
   Deps: none
   Traps: `serveStdio` returns only `{ close }` and overwrites `onclose`, so chain after the call. `stop()` writes to a broken
   stdout: check that the exit code is 0 and no unhandled stream error appears on stderr. Kill the backend's group in `t.after`.
   Skills: none
3. **Configuration tools** (gap-config-lifecycle:2, gap-config-lifecycle:3, gap-config-lifecycle:4).
   - `src/server.ts:416-419`: `supportsForm` returns true when `elicitation` exists and has `form`, or has neither `form` nor `url`.
   - `src/server.ts:964-967`: in the `catch` of `refresh()` also set `identities = []`.
   - `src/configure.ts:336-338`: wrap `loadRawBase()`, the hash check and `readOverlay()` in one `try`; a `ConfigError` returns
     `{ reason: "invalid_config" } as const`, anything else is thrown again.
   - `src/configure.ts:365`: a `ConfigError` from the two reads counts as `target_changed`.
   - `src/configure.ts`: new exported `baseConfig()`: the parsed base config, or undefined for a `ConfigError` or a failed
     `configSchema.safeParse`. `src/server.ts:685-694`: the form branches call it before they ask, and return
     `{ reason: "invalid_config", target }` when there is none.
   Tests first, in `test/server.test.ts`: `setup` gets an option that declares `elicitation: {}`; with it, a safe patch is
   confirmed through a form on both protocols. A truncated base and a broken overlay after the preview give `invalid_config`. A
   base with `max_depth: "two"` gives `invalid_config` from the guided form, without a question. For the retry: a temporary
   module, loaded through `env: { NODE_OPTIONS: "--import=<file>" }`, makes `fs.readFileSync` of `config.json` throw `EMFILE`
   once when a flag file exists (then `syncBuiltinESMExports()`); the first `run_start` after the change still uses the old
   policy, the second uses the new one, and `config_error` is gone. → verify by `S`
   Docs: `docs/config.md:14-22`: a failed load is tried again on the next check. `docs/tools.md` `config_preview` and
   `config_apply`: `invalid_config`.
   Deps: none
   Traps: keep the order in `prepareConfigApply`: the hash is compared before the overlay is read, so a different but valid base
   stays `target_changed`. `src/commands.ts:546` throws `prepared.reason`, so the CLI needs no change. Never put the parser's
   message in a reply: it can quote the file. Loosening still needs the owner on every path.
   Skills: none
4. **Held confirmations** (gap-config-lifecycle:5). `src/server.ts:350-351`, `:437-447`, `:748`, `:996-1009`: `calls.leave(id, key?)`
   parks the call under `key` when there is one, and a new `calls.release(key)` clears it; `enter(id)` releases `id`. In `tool()`
   the key of an input-required reply is `ctx.mcpReq.id` on the older protocol, and `reply.requestState` when the request carries
   the capability envelope that `supportsForm` reads. `requestState.verify` (`:395-400`) calls `calls.release(token)`.
   Test first: on the `auto` mode, one confirmed `config_apply`, then `agents_list` reports `held: 0` at once, and `held: 1` while the
   form is open. The guided form reports `held: 0` afterwards too. The existing legacy test stays as it is. → verify by `S`
   Docs: `docs/tools.md:90-94`: `held` counts pending confirmations.
   Deps: 3
   Traps: the timer stays, for a client that never answers. Resource reads call `leave` without a key.
   Skills: none
5. **Replies fit their schema** (server-api:3, design:0). New `src/reply-fit.ts`:
   `dropUnknownKeys(schema, value): boolean` runs `schema.safeParse(value)` and, for each issue with code `unrecognized_keys`,
   deletes `issue.keys` from the object at `issue.path`. In `answer()` (`src/server.ts:476`), right after `structuredContent` is
   built, call it with the tool's output schema and log one fixed line when it removed something, once per tool and server
   process. For `runs_list`, then leave out the rows that still fail `outputSchemas.runs_list.shape.runs.element` and log their
   number.
   Test first: seed records (pattern: "run_result advertises a stored diff") with an extra key in `request`, `label`, `result`,
   `result.usage`, `result.changed_files[0]`, `verdict`, `worktree` and `review`; `runs_list`, `run_status` and `run_result`
   answer without error and without those keys, and stderr does not name them. A record with an unknown state and one without
   `model` are missing from `runs_list` while the others are listed. In `setup()`, `t.after` fails a test whose server logged
   the fixed line unless the test passed `drops: true` (this test does), so a reply field that is missing from a schema still
   fails the suite. → verify by `S`
   Docs: `docs/tools.md` `runs_list`: records this version cannot show are left out.
   Deps: none
   Traps: zod reports nested and outer keys as separate issues in one parse, also inside a one-object union (checked with zod
   4.6). Keys inside a union of two objects (`child_mcp_tools`) are not covered; they never come from the store. `ignored_input`
   and `finished` are added after this and must stay. The log holds no key names: they are stored data.
   Skills: none
6. **Error replies say what failed** (server-api:5, server-api:7, gap-config-lifecycle:6).
   - `src/server.ts:461-483`: remember that the reply came from `stopping()` or from the `catch`; for `run_status`, `run_result`,
     `run_send` and `run_cancel` that also sets `isError`.
   - `src/runs.ts:500-510`, in `start()`: `invalid_request` gains `field`. For a schema failure it is the first issue's
     `path[0]` when that is a key of `runRequestSchema.shape`; for a missing prompt `prompt`.
   - A rule that refuses names its own field, as a routing refusal already carries `floor`: `PolicyError.detail`
     (`src/policy.ts:182`) gains `field?: string`. The throws at `src/runs.ts:703-706` pass `fork`, `compact` and `read_dirs`;
     `bad()` in `resolveImages` (`src/policy.ts:283`) passes `images`; the six throws in `resolveReadDirs` (`:324-343`) pass
     `read_dirs`. `prepareRun` reads it next to `floor` (`src/runs.ts:978`) and returns it with the reason (`:991`). Nothing is
     derived from the input afterwards.
   - `src/server.ts:115-117`, `:157`: `field` in `run_start`'s output schema and `ORDINARY_KEYS`; `fallbackText` (`:890`) adds
     `field: <name>` to the first line.
   - `config_error` (the literal `invalid_config`) in `SHARED_KEYS`, `run_start`'s schema and `batchOutput`; set from the
     snapshot's `error` in the handlers and failure replies of `run_start` and `run_batch` (`:606-616`). `fallbackText` adds
     `\nhint: the config file does not load; the previous policy is in force`.
   Tests first: a damaged `meta.json` of a live run gives `isError` with `internal_error` on `run_status` and `run_result`; a
   table of the bare fields (`service_tier`, `cwd`, `skills`, `images`, `read_dirs`, `output_schema`, `fork`, `compact`) names
   each one, and a planted value never appears; in `test/runs.test.ts`, a request with both `images` and `read_dirs` names
   `read_dirs` when its entry is relative and `images` when only the image is bad, and `read_dirs` on an `implement` run names
   it too; after a broken config, `run_start` and `run_batch` carry `config_error` and the hint, and stop doing so after the
   repair. → verify by `node --test test/server.test.ts test/runs.test.ts test/cli.test.ts`
   Docs: `docs/tools.md` "Tool errors" (the new cases, and that `state` then describes the call), `run_start`, `run_batch`,
   `:46-49`; `docs/config.md:18-21`.
   Deps: 5
   Traps: "a read past the deadline is not an unknown run" (`test/server.test.ts:1063`) now expects `isError`. Exact
   `invalid_request` replies are asserted at `test/runs.test.ts:1231`, `:1236`, `:1450`, `:3447`, `:3829`, `:3830`,
   `test/server.test.ts:1047`, `:1058` and `test/cli.test.ts:1295`. A handler that itself returns `deadline_exceeded` with the
   real state is not an error. `run_start`'s input is at 970 of 1000 bytes: add no input. "could not resolve a credential
   location" (`src/policy.ts:230`) is also `invalid_request` and names no field: it is not about the caller's input. A batch
   copies only `reason` from a refusal (`src/runs.ts:565`), so `field` never reaches a member.
   Skills: none
7. **Cheaper polls** (features-caller:0, server-api:4, server-api:6, features-caller:1). `src/runs.ts`:
   - `status()` (`:1917-1924`): end the poll 300 ms before the deadline, `Math.max(0, Math.min(at - now - 300, wait))`, and pass
     an absent `after_event` on as undefined.
   - `poll()` (`:1940-2007`): in `terminal` mode without a cursor keep no lines, and return `events: []` with `after_event` set to
     the line count. In every other case nothing about the cursor changes.
   - `poll()` (`:1984-1998`): merge consecutive `message_delta` entries into the first one and count them in `n`, only when
     there is more than one. `n?` goes into `Status.events` (`src/run-schemas.ts:190`) and the event schema (`src/server.ts:186`).
   - `batchReply()` (`src/run-schemas.ts:100-102`): leave `result` out of the members until all are final.
   Tests first: `until: "terminal"` without a cursor on a log of 250 lines returns no events and 250; with `after_event: 0` it
   returns the first 100 lines' entries and 100. Three deltas, a tool call and one delta give three entries, `n: 3` on the first, and
   the cursor 5. `wait_s: 3` with `deadlineMs: 2000` keeps `progress`. A batch with a fast and a slow member shows the fast one as
   `succeeded` without `result`, then `result` on both when `done`. → verify by `node --test test/runs.test.ts test/server.test.ts`
   Docs: `docs/tools.md:19-21`, `:287`, `:290-300`, `:323-325`, `:344`.
   Deps: 6
   Traps: the CLI passes `after_event: Number.MAX_SAFE_INTEGER` (`src/commands.ts:190`), which is a cursor. Damaged lines still
   count (#222). The in-memory reply of `startBatch` (`:595`) goes through `batchReply` too. `test/runs.test.ts:912` polls with a
   cursor and stays as it is. The server tests that poll with `until: "terminal"` and no cursor (`test/server.test.ts:763` to
   `:1688`) get no events now: one that reads `events` passes `after_event: 0`. A wait longer than the budget returns up to
   300 ms earlier, and with a test deadline under 300 ms the poll reads once and returns. `fallbackText`
   (`src/server.ts:838-843`) reads a member's classified hint and answer from `result`, and a refused member's `floor` is in
   `result` (`docs/tools.md:287`): in a running batch they now come with `done`, so tests that read them wait for `done`.
   Skills: none
8. **Wait for any run** (features-caller:4). `src/server.ts`: `until` gains `any` (`:626`) and the description one clause.
   `notices` (`:349`, `:933-947`) gains `waiting()`, true when a notice is queued, and `next()`, a promise that the next
   queued notice resolves (one shared promise, replaced after it resolves). In the `run_status` handler, `any` polls as
   `terminal`; with a queued notice it uses `wait_s: 0`, otherwise it races the poll against `next()` followed by a status read with
   `wait_s: 0`.
   Test first: a slow and a fast fake; `run_status` of the slow run with `until: "any"` answers soon after the fast one ends, shows
   the slow run as `running` and names the fast one in `finished`. A second call then waits again. A notice queued before the call
   answers it at once. The run's own end returns its `result` and no `finished` entry for it. → verify by `S`
   Docs: `docs/tools.md` `run_status`: `any`, runs of this server only, and that one of two concurrent waits may answer without
   `finished`.
   Deps: 1, 7
   Traps: the poll that lost the race runs on until its own end; that is harmless and gets a comment. Regenerate the fixture with
   `UPDATE_TOOL_SCHEMAS=1` and check that only this enum changed. `Promise.withResolvers` is not in the ES2023 types. A notice
   that a reply already reported never enters the queue and must not wake a wait.
   Skills: none
9. **Read the log once per tick** (server-api:10, persistence:4). `src/runs.ts:1927-1938`: `describe(id, tail = newTail())`,
   where a tail is `{ cursor, activity }` (the same pair `poll()` starts with, `:1944-1945`), read with `readNewLines`. The
   progress closure in `src/server.ts:515-539` makes one tail for its call. `events()` (`:1760-1768`) reads with `readNewLines`
   too, keeping only the lines of its page and the count. Remove `log()` (`:1907-1915`), which then has no caller.
   Test first: call `describe` with one tail, overwrite the already read bytes with other text of the same length, append a tool
   call, and call it again: the count is the old one plus one. A page of `events()` over a log with a damaged and a partial last
   line returns what it returns today. → verify by `R`
   Docs: none
   Deps: none
   Traps: a missing log counts as empty (`missingFile`). `poll()` stays as it is: it does not block. `runs observe` has its own
   reader on purpose (plan 2026-12-23-234). `asking` already keeps two `describe` calls of one tail apart.
   Skills: none
10. **Filters for `runs_list`** (features-caller:6, server-api:9). New `src/project-filter.ts`: `inProject(stateDir, dir)` returns a
    check for a record: its `request.cwd` is inside `dir`, or `worktrees/<id>.json` names `<dir>/.git` as `common_dir`. `dir` goes
    through `realpath`, or `resolve` when it is gone; a missing or damaged worktree record does not match. `list()`
    (`src/runs.ts:2083-2093`) takes `cwd`, `backend`, `kind` and the state `active` (`UNFINISHED`): the plain filters first, then
    the sort, then the directory check from the newest on, until `limit` is reached. `src/server.ts:667-669`: the four inputs;
    `cwd` with a refine for an absolute path.
    Tests first: in `test/runs.test.ts`, records of two directories, a subdirectory, a sibling with the same prefix and a
    worktree run, for each filter and with a `limit` that the filter must apply before; in `test/server.test.ts` a relative `cwd` is
    refused without echoing it. → verify by `node --test test/runs.test.ts test/server.test.ts`
    Docs: `docs/tools.md` `runs_list`.
    Deps: 5
    Traps: regenerate the fixture as in step 8; a refine publishes no pattern (agy, #10). The reads stay inside `bounded()`. Leave
    `news()` in `src/commands.ts:262-279` alone: the structure package joins the two.
    Skills: none
11. **Size of a change** (features-caller:7). `src/diff.ts`: new `diffSize(cwd, before, after, file)`, which runs
    `git diff --shortstat` with the flags of `changedFiles()` and `LC_ALL=C`, reads the size of `file`, and returns
    `{ added, deleted, bytes, cut? }`, or undefined on any failure; `cut` is true when the file is larger than `DIFF_CAP`.
    `src/runs.ts:1408`: call it when `has_diff`, and store it as top-level `diff_size` in `meta` (`:1426`). `toResult()`
    (`:2009-2025`) copies it. Add it to `Meta` and `RunResult` (`src/run-schemas.ts`) and to `runResult` (`src/server.ts:58`).
    Tests first: an implement run that adds 3 lines and deletes 1 gives those numbers and the stored size; a rename and a binary
    file do not fail it; a diff over 1 MiB has `cut: true` and the full line counts; a run without a diff and an older record have no
    `diff_size`. → verify by `R`
    Docs: `docs/tools.md` `run_result`.
    Deps: 5
    Traps: never put it in `result`: older servers reject unknown keys there. The shortstat leaves out a part that is zero. A
    file of exactly `DIFF_CAP` bytes is whole. A failure must not change the verdict or add a warning.
    Skills: none
12. **Guidance** (server-api:8, features-caller:5). `src/server.ts:393`: `instructions` in the `McpServer` options, fixed text of at
    most 700 characters: what the server does; `agents_list`, then `run_start` with its three kinds and an absolute `cwd`, then
    `run_status` with `until: "terminal"`, then check the verdict and the files yourself; `run_batch` for several opinions;
    `runs_list` for a lost id; fix the cause of a refusal, do not repeat it. `skills/agent-mcp-delegate/SKILL.md:128-130`: after a
    created worktree, resume with `cwd` set to `result.worktree.path` and without `worktree`.
    Test first: `client.getInstructions()` names those tools and is at most 700 characters. → verify by
    `node --test test/server.test.ts test/package.test.ts`
    Docs: `docs/tools.md`, "Prompts": the server also sends instructions.
    Deps: 8, 10
    Traps: the skill has 150 lines by the test's count, which is the limit: rewrite the three lines in place.
    Skills: none

## Post-merge

1. O13: with the merged build and before it is released, let agy list the tools of agent-mcp once. All of them must be
   there. If not, remove the `instructions` option before the release.

## Tests

The step checks above, then `npm run check` once by the manager after the merge with the other packages. At the end, record the
size of `tools/list` in the evidence of step 12: about 40.4 KB before, at most 43 KB after this package.

## Rollback

Revert the merge. Records written meanwhile carry a top-level `diff_size`, which older builds ignore.

## Deviations

- 5: the `setup()` check also fails a test on the `runs_list left out` line, so a row hidden by a schema gap is caught too.
- 7: `test/runs.test.ts` "terminal status waits a second through a queued run's start and first event" reads events on a
  `terminal` poll without a cursor, which the trap did not list: it now passes `after_event: 0`.
- 5: `runs_list` checks each row before the limit is reached, not after: a record it cannot show no longer uses up `limit`.
  `list()` takes the check as `shows`; the log line counts the records skipped on the way to the limit.
- 6: a reply that says the tool failed no longer drops the run's own finish notice: it carries it in `finished`.
- 10: `inProject()` matches by worktree path instead of by the run's own id, so chained reviews and runs resumed in a worktree
  that agent-mcp created are listed too. It reads the worktree records once per call. A record without a string `cwd` never
  matches; before, it failed the whole call.

## Evidence

- 1: `node --test test/server.test.ts` 73 pass, 0 fail; lint and both tsc runs clean. The new test failed first (0 !== 1 notices).
- 2: `node --test test/server.test.ts` 75 pass, 0 fail; lint and both tsc runs clean. In both cases the server exits with code 0,
  the backend's process is gone, the record is `cancelled` and stderr has no unhandled stream error.
- 2 red: `node --test --test-name-pattern="while stdin stays open" test/server.test.ts` before the change: 2 fail, both
  `'still running' !== 0` 8 s after `write EPIPE` and after `ReadBuffer exceeded maximum size of 10485760 bytes`.
- 3: `node --test test/server.test.ts` 82 pass, 0 fail; `node --test test/configure.test.ts` 20 pass, 0 fail; lint and both tsc
  runs clean. Bare `elicitation: {}` gets the form on both protocols, a failed load is retried on the next forced check, and a
  broken base or overlay answers `invalid_config` without quoting the file.
- 3 red: `node --test --test-name-pattern="bare elicitation|guided setup names|broken after the preview|between the
  confirmation|failed once" test/server.test.ts` before the change: 6 fail, 1 pass (the bare capability on the legacy protocol
  already worked). On the modern protocol the safe patch was applied without a form (`undefined !== 'owner_action'`); broken files
  gave `internal_error`, or an uncaught `ConfigError` at the write; the second `run_start` still ran on the old policy.
- 4: `node --test test/server.test.ts` 84 pass, 0 fail; lint and both tsc runs clean. `held` is 0 right after the answer and
  after the guided form on both protocols.
- 4 red: `node --test --test-name-pattern="held drops" test/server.test.ts` before the change: the `auto` case failed with
  `1 !== 0` after the confirmed `config_apply`; the legacy case passed.
- 5: `node --test test/server.test.ts` 85 pass, 0 fail; `node --test test/cli.test.ts test/doctor.test.ts` 70 pass, 0 fail; lint
  and both tsc runs clean. The new test failed first with `Output validation error` for `runs_list` (unrecognized key, unknown
  state, missing `model`).
- 6: `node --test test/server.test.ts test/runs.test.ts test/cli.test.ts` 477 pass, 0 fail; lint and both tsc runs clean. The
  four new tests failed first: `internal_error` without `isError`, and replies without `field` or `config_error`.
- 7: `node --test test/runs.test.ts test/server.test.ts` 414 pass, 0 fail; `node --test test/cli.test.ts test/doctor.test.ts`
  70 pass, 0 fail; lint and both tsc runs clean. The four new tests failed first: events without a cursor, five unmerged
  entries, no `progress` under a 2 s deadline, and `result` in a running batch. One earlier full run had one failure in "a
  full queue returns promptly" (a `start()` with a 180 ms deadline, under load); it passed alone and in the last run.
- 8: `node --test test/server.test.ts` 90 pass, 0 fail; `node --test test/package.test.ts test/cli.test.ts test/doctor.test.ts`
  78 pass, 0 fail; lint and both tsc runs clean. The new test also passed three times alone. In the input schema fixture only
  the `until` enum changed.
- 8 red: `node --test --test-name-pattern="until any answers" test/server.test.ts` before the change: refused with `until: Invalid
  option: expected one of "event"|"terminal"`; with only the enum added, `answered after 4015 ms`, the whole `wait_s: 4`.
- 9: `node --test test/runs.test.ts test/server.test.ts` 416 pass, 0 fail; lint and both tsc runs clean. The new test failed
  first: the second `describe` with the same tail answered `1 tool calls`, not 3, because it read the whole log again.
- 10: `node --test test/runs.test.ts test/server.test.ts test/cli.test.ts`: 482 of 484 pass; the two #224 stop tests timed
  out at load average 63 and pass when run alone. lint and both tsc runs clean. Before the change the new filter test got every
  run back and the relative `cwd` call was not refused.
- 11: `node --test test/runs.test.ts test/server.test.ts test/diff.test.ts` at load average 69: 422 pass, six tests failed or
  timed out (#63, two #224 stop tests, #40, the batch tools test, the #126 ACP hint test); all six pass when run alone.
  lint and both tsc runs clean. Before the change the run_result test failed on the missing `diff_size` and the new test on the
  missing `diffSize` export.
- 12: `node --test test/server.test.ts test/package.test.ts` 99 pass, 0 fail (exit 0); lint and both tsc runs clean. The new test
  failed first with `0 characters`: the server sent no instructions. The instructions are 521 characters. `tools/list` is 42656 B
  over stdio (before: about 40.4 KB; the limit is 43 KB), and this step does not change it. The skill stays at 149 lines.
- Review fixes (5, 6, 10): with the fixes taken out in a scratch copy, the three changed or new tests fail; with them they pass.

## Review triage

- codex-plan r1: not obtained (quota_exhausted; weekly quota used up until 2026-12-27 16:23)

None yet.
- claude-diff r1: 6 findings
- claude-diff r1 F1 The new config_preview text says an unreadable or invalid config file returns `invalid_config` "before any settings form is shown". That holds only for the base file. The new `baseConfig()` guard in src/server.ts reads only config.json. With a broken AGENT_MCP => fixed (review fixes commit)
- claude-diff r1 F2 A tool-error reply still swallows the run's queued finish notice. Step 6 defines such a reply as describing the call and not the run (`toolFailed`), but the notice code still treats it as a report on the run: `own` contains its run_id, so `notices.take()` remo => fixed (review fixes commit)
- claude-diff r1 F3 `runs_list` leaves out records it cannot show only after `manager.list()` has applied `limit`, so hidden records use up the limit. With a newer server sharing the state directory, `runs_list {limit: 1}` answers an empty list while a showable run exists, and la => fixed (review fixes commit)
- claude-diff r1 F4 The `until: "any"` text says that when another run finishes, `finished` names that run, and gives two simultaneous `any` waits as the only exception. In fact any tool reply delivered at the same moment can take the notice, including the `run_start` that is wai => fixed (review fixes commit)
- claude-diff r1 F5 `runs_list` with `cwd` set to a repository misses most runs that work in that repository's worktrees. Only the run that created a worktree has a `worktrees/<run_id>.json` record. These runs are left out: the chained review of that run (`review_by`), a follow-u => fixed (review fixes commit)
- claude-diff r1 F6 One stored record whose `request` has no string `cwd` makes every `runs_list` call with `cwd` fail, unless `limit` is reached before that record. `inside(root, undefined)` throws in `path.relative`, and `list()` only guards against a missing `request`. This go => fixed (review fixes commit)
- claude-diff r2: 0 findings
- codex-diff r1: not obtained (quota_exhausted until 2026-12-27 16:23)
