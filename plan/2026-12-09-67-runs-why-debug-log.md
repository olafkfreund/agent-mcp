---
status: approved
issue: 67
spec: spec/2026-12-09-67-runs-why-debug-log.md
tiers:
  1: heavy    # the confidentiality boundary: file mode, symlink, FIFO and size rules
  2: standard # eight catch sites in src/runs.ts, one regression test per site
  3: standard # new CLI subcommand reading the store, with tests
  4: heavy    # verifies the confidentiality boundary through MCP
  5: light    # docs, usage text and changelog
  6: heavy    # build, scratch checks, deployment
coders:
  1: agy      # Deps: none; its own module and test file, so it passes its own check. Owner asked for agy and Codex as implementers
  3: codex    # Deps: 1 (readDebugLog). Handed off after step 1 is committed; its own command and tests. Owner request
reviewers:
  - codex     # plan review (team policy: steps above light)
  - agy       # plan review (owner request in chat: "use agy and codex in teams")
  - codex     # diff review, fresh: covers step 1 (agy) and the manager's steps
  - agy       # diff review, fresh: covers step 3 (Codex) and the manager's steps
files:
  - plan/2026-12-09-67-runs-why-debug-log.md
  - src/debuglog.ts            # new: debugLog() and readDebugLog()
  - src/runs.ts                # the catch sites
  - src/commands.ts            # runs why
  - src/cli.ts                 # usage text
  - test/debuglog.test.ts      # new
  - test/runs.test.ts
  - test/cli.test.ts
  - test/server.test.ts
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: `agent-mcp runs why <id>` and an owner-only debug log

- **Where:** worktree `/mnt/code/Source-home/GitHub/agent-mcp-67`, branch
  `feat/67-runs-why`, from `origin/main` 5b7cceb.
- **Who and order** (one implement run per worktree, so strictly
  sequential):
  1. agy does step 1. The manager reviews it, reruns its checks and
     commits.
  2. Codex does step 3, on top of step 1.
  3. The manager does steps 2, 4, 5 and 6, writes every Evidence line
     from checks it ran itself, and commits.
  - A handoff that fails returns the step to the manager, and the PR
    says so.
- **History:** the first draft (cf66910) had plan reviews from Codex
  (`gpt-6.2-astra`) and agy, both NOT READY with 8 and 7 findings. All
  are addressed below except one: agy's request for gate-qualified
  `reviewers:` labels. The comments above carry that.

## Decisions carried over from the approved spec

- **One log:** `<stateDir>/debug.log`, outside `runs/`. MCP resources
  (`src/server.ts:667-701`: `run`, `run-final`, `run-diff`,
  `run-events`, `run-events-page`) read only named files inside
  `runs/<id>/`, through `validId`. Nothing reads `debug.log`.
- **What "never through MCP" means here:**
  - the debug log is never read by any MCP path;
  - text that already reaches MCP today keeps doing so, unchanged. An
    adapter's thrown message is an `error` event at
    `src/runs.ts:1093-1096`, served by the events resources.
  - The no-leak test therefore uses a debug-only sentinel (an
    admission failure), not adapter text.
- **Scope, per the spec's "every place":** eight sites where a run's
  exception is dropped, each with a fixed name:

  | Site | `src/runs.ts` | Today |
  |---|---|---|
  | `admission` | 912–915, non-`PolicyError` | `preflight_failed`, cause dropped |
  | `refusal_record` | 940 | `preflight_failed`, cause dropped |
  | `meta_write` | 1042, `advise()` | dropped |
  | `run_execution` | 1017–1025, `execute(run)....catch(() => {})` | dropped |
  | `event_append` | 1062–1065 | dropped (a lost event line) |
  | `adapter` | 1093 | an `error` event; also logged. The catch also covers persistence at 1082, which the site name doesn't distinguish |
  | `follow_review` | 1120 | dropped |
  | `review_chain` | 1253 | `review_failed`, cause dropped |

  `event_append` logs once per run at most, so a full disk doesn't
  flood the log. Reported `backend_error` text stays in `error` events,
  not copied.
- **Entry:** one JSON line, `{"t": <ms>, "site": "<name>",
  "run_id"?: "<id>", "error": "<text>"}`.
  - For an `Error`, the text is `<constructor name>: <message>`.
  - For a non-`Error` value, it is only `non-Error <typeof>`. A thrown
    string could be a prompt or an answer.
  - Text over 4096 characters is cut, ending in `…`.
  - Never a stack, prompt, answer or request.
- **File rules** (`src/debuglog.ts`):
  - `mkdir(stateDir, { recursive: true, mode: 0o700 })` first. An
    admission failure can come before the store exists.
  - Open with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW |
    O_NONBLOCK`, mode `0600`, as `src/project.ts:111` does for
    reading.
  - `fstat` the handle. If it isn't a regular file (a FIFO or a
    directory), close it and write nothing. If its mode isn't `0600`,
    `fchmod` it to `0600`.
  - **Rotation:** `lstat` `debug.log` (never `stat`). If it is a
    regular file and the append would pass `DEBUG_LOG_LIMIT` (1 MiB),
    rename it to `debug.log.1`, replacing any older copy. With the
    4 KiB entry cap, at most about 2 MiB is kept.
  - Best effort: `debugLog` never throws.
- **Reading** (`readDebugLog`):
  - reads `debug.log.1`, then `debug.log`, each opened with `O_RDONLY |
    O_NOFOLLOW | O_NONBLOCK`, and only if `fstat` says it is a regular
    file;
  - keeps only lines whose decoded value has a number `t`, a string
    `site` and `error`, and an optional string `run_id`.
- **Trust:** same-user processes are trusted, as `docs/security.md`
  already states. A substituted `events.ndjson` symlink is out of scope,
  as for the existing event reader (`src/runs.ts:1431`).
- **Command:**
  - `agent-mcp runs why <id>` prints, in order:
    1. the record's `state`, `reason`, `error` and `hint`;
    2. every `error` and `warning` event, with an ISO time;
    3. the debug entries for that `run_id`, from both files.
  - `agent-mcp runs why --last [n]` (default 10) prints the newest
    entries first.
  - Each logged or event text passes through `displayText`
    (`src/project.ts:47`).
  - An unknown id with no entries prints `no record and no debug
    entries for this run` and exits 1. `<id>` together with `--last`
    is a usage error.
- **Hosts:** p510 is built and switched only with the owner's OK for
  this deploy. The owner's earlier "merge then deploy approved" for
  agent-mcp bumps is that OK unless the owner withdraws it. The PR
  records which applied.

## Steps

1. **`src/debuglog.ts`** (new) and **`test/debuglog.test.ts`** (new).
   *Deps: none.*
   - **Exports:**
     - `debugLog(stateDir, site, error, run_id?): Promise<void>`;
     - `readDebugLog(stateDir): Promise<DebugEntry[]>`;
     - `type DebugEntry`;
     - `DEBUG_LOG_LIMIT` and `DEBUG_ENTRY_LIMIT` (4096).
   - Implements the file rules and entry rules above.
   - **Tests:**
     - an `Error` entry's exact shape;
     - a thrown string logs `non-Error string` and not its text;
     - a 10 000-character message is cut to the limit;
     - a missing state directory is created;
     - a new file is `0600`, and an existing `0644` file becomes `0600`;
     - a symlinked `debug.log` isn't followed and isn't renamed;
     - a FIFO at `debug.log` doesn't block or throw, and gets nothing;
     - a directory at `debug.log` doesn't throw;
     - rotation, twice: the second rotation replaces a populated
       `debug.log.1`, and the total stays under 2 MiB + 4 KiB;
     - `readDebugLog` orders the two files, skips bad JSON and wrongly
       typed entries, and returns `[]` when neither file exists.
   - → verify by `node --test test/debuglog.test.ts` and `npx tsc --noEmit`.
   - Traps:
     - no new dependency;
     - test paths come from `mkdtemp`, never home;
     - `O_NONBLOCK` comes from `node:fs` `constants`.
2. **`src/runs.ts`, the eight sites.** *Deps: 1.* Each calls
   `debugLog(this.stateDir, "<site>", error, run_id)`.
   - **Awaited:** where the code awaits already (`admission`,
     `refusal_record`, `review_chain`), so a later CLI process sees the
     entry.
   - **Chained** into the existing promise elsewhere: `meta_write` and
     `event_append` inside `run.writes`; `run_execution` and
     `follow_review` inside their `.catch`. Each keeps its current
     behavior.
   - `event_append` logs at most once per run (a flag on `Run`).
   - **Tests** (`test/runs.test.ts`). Each asserts the fixed site, the
     run id, exactly one entry, and that a prompt sentinel is absent from
     `debug.log`:
     - `admission`: an adapter whose `capabilities()` throws
       `new Error("SENTINEL-ADMISSION")`, as `test/cli.test.ts:334`
       does. The reply is `preflight_failed` with no sentinel.
     - `refusal_record`: make the refused run's directory path
       unwritable after admission: a regular file at `<stateDir>/runs`
       for a refused request (`binary_not_found`).
     - `meta_write`: the queued-run fixture (`queuedBehind`, around
       line 2855); make the queued run's `meta.json` directory
       read-only while it waits.
     - `run_execution`: an adapter whose `done` rejects after
       `finish` has begun, or an injected throw in `finish`, whichever
       the code reaches first.
     - `event_append`: the existing failing-append setup
       (`test/runs.test.ts:2353-2375`). Two failed appends give one
       entry.
     - `adapter`: an adapter whose `start` throws
       `new Error("SENTINEL-ADAPTER")` (`test/runs.test.ts:440-448`).
     - `follow_review`: a chained review (the `chained()` helper near
       line 1595) whose parent run directory becomes read-only before
       the final write at line 1266.
     - `review_chain`: a chained review whose reviewer adapter throws.
   - **Log-failure test:** `debug.log` is a directory, and an adapter
     throw still ends `failed` with the same reason.
   - If a site can't be reached by any test, stop and return to the
     owner rather than leaving it untested.
   - → verify by `node --test test/runs.test.ts`.
   - Traps:
     - `run_id` exists from line 746;
     - never log `request` or `prompt`;
     - never change a reply or a record.
3. **`src/commands.ts`: `runs why`.** *Deps: 1.*
   - Accept `why` at line 344 and update the usage text there and in
     `src/cli.ts:30`.
   - **Parsing:** `--last` is a boolean, and an optional positional
     after it is `n`. `<id>` together with `--last` is a `UsageError`.
   - **Store access:** `manage({ reconcileOnStart: false, createStore:
     false })`.
     - `manager.get(id)` gives the record fields.
     - `manager.result(id)` is tried for `error` and `hint`. If it
       throws (for example an unreadable `final.md`), print the record
       fields alone.
     - Events: page `manager.events(id, after, 500)` until `next` is
       undefined, keeping `error` and `warning`.
     - Debug entries come from `readDebugLog(stateDir())`.
   - **Tests** (`test/cli.test.ts`):
     - the output includes a record's `hint` and an `error` event;
     - it includes a `warning` beyond the first 500 events;
     - debug entries for that run come from both `debug.log.1` and
       `debug.log`, and another run's entries are excluded;
     - a refused run with no record prints its debug entries;
     - escaping covers control, C1 and bidi characters;
     - bare `--last` gives 10, newest first, and `--last 2` gives the
       newest two;
     - an unknown id exits 1 with the fixed text;
     - `<id> --last` is a usage error;
     - the command creates no `runs/` directory in an empty state
       directory.
   - → verify by `node --test test/cli.test.ts`.
   - Traps:
     - no server and no reconcile;
     - never print the prompt or `final.md`.
4. **No-leak test** (`test/server.test.ts`). *Deps: 2, 3.*
   - A real finished implement run with a diff, then a failing
     `run_start` whose admission throws a debug-only
     `SENTINEL-DEBUG`.
   - Read all five run resource templates for both runs, the
     `run_start` reply (text and structured content), `run_status`,
     `run_result`, `runs_list`, `agents_list`, progress messages and
     `doctor` output. The sentinel is absent from all of them.
   - **Positive control:** `runs why --last` prints it.
   - This guard passes on the base by design. Its red run is the
     positive control failing before steps 1–3.
   - → verify by `node --test test/server.test.ts`.
5. **Docs.** *Deps: 3.*
   - `docs/tools.md`: `runs why` next to `runs show`.
   - `docs/security.md`:
     - under "Output hygiene": the debug log, what it holds, `0600`,
       CLI only, the 2 MiB bound;
     - under "What is not protected": exception text can name accounts
       or paths.
   - `CHANGELOG.md`: an Unreleased "Added" entry.
   - → verify by `npm run check`, then grep for `runs why` in
     `docs/tools.md` and `debug.log` in `docs/security.md`.
6. **Ship.** *Deps: 1–5.*
   - **Before merge:**
     - `npm run check` and `nix build` pass.
     - Diff reviews by Codex and by agy, each fresh and read-only,
       given the plan path, the diff and the reviewer contract. agy gets
       the diff pasted.
     - **Scratch check 1,** with the built package. Use a scratch
       `XDG_STATE_HOME` holding a regular file at `<stateDir>/active`
       (as `test/runs.test.ts:1607` does), so `debug.log` stays
       writable.
       - `agent-mcp run --kind ask --backend claude --prompt x` must
         reply `preflight_failed`.
       - A separate `agent-mcp runs why --last 1` must show an
         `admission` entry naming the cause.
     - **Scratch check 2:** an `AGENT_MCP_CONFIG` overlay points the
       Claude binary at a scratch script that prints a version and then
       fails with a fixed line.
       - The run must end `backend_error`.
       - `runs why <id>` must show that line as an `error` event and no
         `adapter` debug entry.
     - The PR goes green.
   - **After merge:**
     - bump nixos_config and check the herdr patch;
     - build p620, razer and p510, and switch p510 only under the OK
       described above;
     - announce on the bus, switch, and post "Done".
   - → verify by the scratch outputs and `systemctl --failed`.

## Tests

`npm run check` passes, and `nix build` succeeds. The red runs:
- step 1's tests fail without the module;
- step 2's eight site tests and the log-failure test fail on the base;
- step 3's CLI tests fail on the base;
- step 4's positive control fails before steps 1–3.

## Rollback

Revert the merge and bump nixos_config back. `debug.log` and
`debug.log.1` can be deleted at any time.

## Evidence

- 1 (agy, `gemini-4-neon-high`, tier heavy, run 6225342d, verdict
  `succeeded`, 96 020 tokens, 16 tool calls): the manager reviewed the
  diff and reran the checks. Red: with `src/debuglog.ts` moved aside,
  `node --test test/debuglog.test.ts` fails. Green: 10/10; `tsc` for
  src and tests clean.
- 3 (Codex, `gpt-6.2-sol` medium, tier standard, run e835fc05,
  verdict `succeeded`, 752 368 tokens, 18 tool calls; the scout ask on
  `gpt-6-luna` answered "I can't inspect the repository in this turn",
  so the manager mapped the step): the manager reviewed the diff and
  reran the checks. Red: the new CLI tests on step 1's `src` fail (3 of
  41). Green: `node --test test/cli.test.ts` 41/41; `tsc` for src and
  tests clean.
- 2 (manager): red: `node --test --test-name-pattern="#67"
  test/runs.test.ts` on the base `src/runs.ts` fails 6 of 7. The
  seventh, the log-failure test, asserts an unchanged outcome and passes
  on the base by design. Green: 7/7; `npm run check` 444/444.
- 4 (manager): red on the base `src` (5b7cceb): the test fails at
  "the admission failure was logged". Green: 1/1, `tsc` clean.
- 5 (manager): `npm run check` 445/445; `runs why` appears in
  `docs/tools.md` (2 matches) and `debug.log` in `docs/security.md`
  (3 matches).
- 6 pre-merge: `nix build` ok (`agent-mcp-0.1.0`).
  - Scratch check 1 (built package; a scratch `XDG_STATE_HOME` with a
    regular file at `active`): the reply is `{"state":"failed",
    "reason":"preflight_failed"}`. A separate `runs why --last 1`
    prints `admission run_id=…: Error: EEXIST: file already exists,
    mkdir '…/active'`. The prompt sentinel is absent from the log, and
    the log is mode 600.
  - Scratch check 2 (an overlay pointing Claude at a failing script):
    the run ends `exit_nonzero` with error `backend_error`.
    `runs why <id>` prints the record and `error: claude result:
    error_during_execution`. The log has no debug entry for the run.
- 6 diff reviews: Codex (`gpt-6.2-astra`) NOT READY, 9 findings; agy
  (model not reported) NOT READY, 4 findings, all among Codex's. 8 were
  fixed and 1 accepted (see Deviations). Red: the 5 new review tests
  fail on the previous `src`. Green: `npm run check` 450/450.

## Deviations

- Step 2:
  - Two tests cover two sites each. A queued run whose directory turns
    read-only logs `meta_write`, then `run_execution` when it can't
    start. A chained review covers `review_chain` and `follow_review`:
    the test stubs `manager.result` for the reviewer's run to throw, and
    the parent's final record write fails.
  - The log-failure test compares the outcome with and without a
    writable log, rather than naming a reason.
  - The `event_append` test waits through `run_start`, because status
    reads the broken event log.
- Step 4: the server runs its adapters in a separate process, so the
  sentinel is planted as debug entries for a real finished run, a
  planted finished run with a diff, and no run. A real admission
  failure (a regular file at `<stateDir>/active`) also gets logged, and
  its cause must be absent from replies. `doctor` is checked in-process
  with a fake adapter, and the positive control runs the CLI.
- Step 6, diff review fixes:
  - a rotated log is made `0600` before it is archived;
  - a run's prompt of 32 characters or more is replaced with
    `[redacted]` in a logged message, as for structured output (#59); a
    shorter prompt is common text and kept;
  - the `adapter` site's log write is chained into `run.writes`, which
    `finish` awaits after the run timer is cleared, so a slow log can't
    turn a failure into a timeout (structural, no timing test);
  - `runs why` prints `events: unavailable` and still prints the debug
    entries when the event log can't be read;
  - entries whose time isn't a valid date are skipped;
  - CLI errors are escaped at the output boundary in `src/cli.ts`;
  - the no-leak test captures real progress and checks the bare cause
    message;
  - more per-site assertions (run id, prompt sentinel).
- Accepted, not fixed: two servers rotating at the same moment can
  replace a populated `debug.log.1` with a nearly empty file, losing up
  to one generation. Coordinating writers needs a lock; for a debug aid
  the loss is accepted, and it is stated here.
