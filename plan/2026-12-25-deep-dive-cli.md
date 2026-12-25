---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
spec: spec/2026-12-25-deep-dive-cli.md
tiers:
  1: "standard — import changes in five files, with an import guard as the check"
  2: "heavy — security: a hand-written check at a fail-closed boundary"
  3: "standard — three local fault fixes with regression tests"
  4: "standard — option mapping and help text"
  5: "standard — new doctor checks and a signal path, no change to what is recorded"
  6: "standard — read paths only"
  7: "standard — read-only views"
  8: "standard — a new read-only command"
  9: "heavy — security: `runs diff` writes a child's text to the owner's terminal, and the escaping is the only guard"
  10: "heavy — input from another host decides which model later runs use"
  11: "heavy — concurrency: a new channel between processes that stops runs"
  12: "standard — an opt-in Nix module with a build check"
reviewers:
  - codex  # the diff: a provider other than the implementer
files:
  - intent/2026-12-25-deep-dive-cli.md
  - spec/2026-12-25-deep-dive-cli.md
  - plan/2026-12-25-deep-dive-cli.md
  - src/policy.ts            # the Ajv import only
  - src/tool-gate.ts
  - src/backends/all.ts      # new
  - src/server.ts            # the backendAdapters export only
  - src/cli.ts
  - src/commands.ts
  - src/active.ts
  - src/doctor.ts
  - src/install.ts
  - src/runs.ts              # select() and watchCancels() only
  - src/cancel.ts            # new
  - src/label-transfer.ts    # new
  - src/route-memory.ts      # export of `valid` and MAX_RECORD only
  - test/cli.test.ts
  - test/follow.test.ts
  - test/active.test.ts
  - test/doctor.test.ts
  - test/package.test.ts
  - test/tool-gate.test.ts   # new
  - test/cancel.test.ts      # new
  - test/label-transfer.test.ts  # new
  - test/fake-adapter.ts     # step 5 only, if a doctor fixture needs a quota answer
  - test/fake-backend.ts     # step 5 only, as above
  - plugins/claude/commands/*.md
  - skills/agent-mcp-delegate/SKILL.md
  - docs/*.md
  - flake.nix
  - nix/home-manager.nix     # new
  - .github/workflows/ci.yml # one line in the nix job
dependencies: []
---

# Plan: command line faults, gaps and start-up cost

Line numbers are at 5b0a273. Runs on Node 24 directly from TypeScript. The owner approved all stages of this deep dive in advance.

## Decisions carried from the spec

1. Ajv is loaded on first use inside `src/policy.ts`. The owner functions stay where they are, because the lifecycle package edits them.
2. The tool gate checks its rules by hand, refuses on any doubt, and still uses the one `toolAllowed()`.
3. `runs cancel` writes the file `runs/<id>/cancel`. Only the owning manager acts on it, through its existing `cancel()`. The MCP tool
   `run_cancel` does not change.
4. `runs cancel` refuses when `AGENT_MCP_DEPTH` is set and not 0. This guards against mistakes; it is not a security boundary.
5. `runs wait` exits 0 for success, 1 for another end, 2 for usage, 3 for gone or unknown.
6. The follow view prints one `message` line per 10 s of a stream. Replay of a finished run is opt-in (`--replay`).
7. `doctor` fails when no role names a model for an enabled backend, warns on unlisted models, and warns on quota only when a window is used up or cannot be
   read. With `policy.quota_check` off the quota line never warns. This is the one existing exit status that changes.
8. `allowed_models` is not checked against a CLI's list, because it does not name a backend.
9. An import of labels refuses another ladder, with no override.
10. The Home Manager module covers the package, `config.json` and the skill links. Client registration stays with `agent-mcp install`.
11. No compile cache. The events resource keeps line numbers.
12. Approved older specs are not edited. This task's spec names the three sentences it replaces: spec 39 line 65 (one `message` line per tick), spec 37
    line 47 (`runs --active` lines equal those of `runs list`; they gain `idle_s`) and spec 37 line 110 (the plugin's `Bash(agent-mcp runs:*)` rule).
    `active.ts` keeps its import of `policy.ts`, so spec 60 lines 192-194 stay unmet until the structure package moves the owner functions.
13. `CHANGELOG.md` is not edited here: the manager writes it at merge time.
14. `install` checks every parent folder before the first write only with `--yes`. The preview keeps its output: `docs/install.md:96` runs it in an empty home.
15. `run --help` and `run -h` are help only as the first argument. Any later `-h` keeps the JSON failure line and exit 1, because `run` is for scripts.
16. The steps run in order in one session. They share `src/commands.ts`, `src/cli.ts`, `test/cli.test.ts` and `docs/tools.md`, so none is handed to a
    worker that runs beside another in this worktree.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Cancel works whichever server owns the run | `test/cancel.test.ts`: two managers on one store; an owner that ignores the request; a dead owner | pre-merge |
| O2 Wait by id with a useful exit status | `test/follow.test.ts`: statuses 0, 1, 2, 3 and `--any` | pre-merge |
| O3 No unused libraries at start-up | import guards in `test/follow.test.ts`, `test/tool-gate.test.ts` and `test/cli.test.ts` | pre-merge |
| O4 The gate is as strict as the schema | one table of bad rules against both in `test/tool-gate.test.ts` | pre-merge |
| O5 Faults end cleanly | tests of steps 3 and 5 | pre-merge |
| O6 Help and `run` options | tests of step 4 | pre-merge |
| O7 Doctor shows quota and config gaps | tests of step 5 | pre-merge |
| O8 Reads are current and done once | tests of step 6 | pre-merge |
| O9 Live views | tests of step 7 | pre-merge |
| O10 Answer, diff and filters from the shell | tests of step 9 | pre-merge |
| O11 Labels move between hosts | `test/label-transfer.test.ts` | pre-merge |
| O12 Home Manager module | the `home-module` check builds; its invalid-settings variant fails | pre-merge |

## Steps

Write the named test first and see it fail. Two tests cannot fail first, because they pin output that must not change: the `runs why` test of step 6 and
the "byte for byte" test of step 9. Run them before the change, see them pass, and say so in Evidence. Each check runs one test file, or a few tests of it. Before the last step is handed back, also
run `npm run lint`, `npx tsc --noEmit` and `npx tsc --noEmit -p tsconfig.test.json`.

1. **Start-up imports.** `src/policy.ts:1,798`; `src/server.ts:12-14,907-909`; new `src/backends/all.ts`; `src/commands.ts:16`; `src/active.ts:2`.
   - `policy.ts`: replace the value import of `Ajv2020` with a type import. In `schemaCheck()` load it with `createRequire(import.meta.url)(ajvPath)`,
     **before** the `try`. `ajvPath` is already at `:816`.
   - `src/backends/all.ts`: move `backendAdapters` there unchanged. `server.ts` imports it for its own use and re-exports it, and drops the three adapter
     imports at `:12-14` if nothing else uses them (the lint fails on an unused import). `commands.ts` imports the new file.
   - `active.ts:2`: the comment also names Ajv.
   - Test first: in `test/follow.test.ts:238-247` add a `load` hook that throws for `/node_modules/ajv/`. In `test/cli.test.ts` add a test that
     runs `config show` with a hook that throws for `/node_modules/@modelcontextprotocol/`.
   → verify by `node --test test/follow.test.ts`, `node --test test/schema-check.test.ts` and `node --test --test-name-pattern="MCP SDK" test/cli.test.ts`
   Items: cli:5, performance:3, persistence:3, performance:4
   Deps: none
   Traps: `:816` resolves the Ajv path at import, and the `resolve` hook of `registerHooks` also sees `require.resolve` (checked on Node 24.22), so the guard
   must use `load`, not `resolve`. `schemaCheck()` runs inside a zod `refine` (`src/run-schemas.ts:49`): the three tests of `test/schema-check.test.ts` must stay green. A `require` inside the `try` would turn a
   broken install into "schema refused". Do not move `ownerGone`, `ownerState` or `processIdentity`. `tsc` output must keep the type import out of `dist`.
   Docs: none.
   Skills: none

2. **Tool gate without zod.** `src/tool-gate.ts:1,9`; new `test/tool-gate.test.ts`.
   - Replace `childMcpTools.parse(...)` with a local `validRules(value: unknown): value is ToolRules`: a plain object, not an array; for every own key a
     non-empty name and a plain object with exactly one own key, `allow` or `block`; its value an array of 1 to 64 strings, each matching
     `/^[A-Za-z0-9_.*-]{1,128}$/`. Refuse a `__proto__` key at both levels. Not valid means `{ code: 2 }`. Keep the `try/catch`.
   - Comment: the rule is the one at `src/config.ts:49`, and the shared test keeps the two equal.
   - Test first: a table of bad values (`null`, `[]`, a string, `{a:{}}`, `{a:{allow:[]}}`, 65 patterns, a number as pattern, `"a b"`, a 129-character pattern,
     both keys, an unknown key, `{"":{allow:["x"]}}`, a `__proto__` server). Each must give code 2 from `toolGate()`, and each but the last must fail
     `childMcpTools.safeParse()`. Good rules must pass both. An import guard throws in `load` for zod and Ajv.
   → verify by `node --test test/tool-gate.test.ts` and `node --test --test-name-pattern="tool-gate" test/cli.test.ts`
   Items: cli:1, claude-probes:4, design:8
   Deps: 1
   Traps: use `Object.hasOwn`, never `in`. The refusal text and exit code are read by `src/backends/claude.ts`; do not change them. Heavy: record the red run.
   Docs: `docs/security.md`, in the tool rules section: the gate checks its rules itself and blocks on anything it does not know.
   Skills: none

3. **Three faults.** `src/cli.ts:104-106`; `src/active.ts:146-149,209-211`; `src/commands.ts:188-199`; `src/install.ts:262-283,290-325`.
   - *Closed pipe.* In the entry block, unless the command is absent or `serve`: `process.stdout.on("error", ...)` that rethrows anything but `EPIPE`. In
     `followCommand` add `process.stdout.on("error", interrupt)` beside the SIGINT handler and remove it in `finally`.
   - *Vanished record.* In the wait loop, when `status` is undefined, call `manager.get(run_id, deadline())`; a throw means "still there". When it answers undefined:
     `await manager.shutdown({ deadlineAt: Date.now() + 1_500 })`, print `{run_id, state: "failed", reason: "run_not_found"}`, return 1. Use the same rule after the loop.
   - *Install.* When `yes` is set, run the `stat(dirname(target))` check for every changed target in the loop at `:264-266`, before the first write, and remove it
     from the write loop. Without `--yes` nothing is checked there and the preview prints what it prints today. In
     `linkSkills`, catch the refusal of `writable()` per skill and print `  <name>: skipped (protected or managed by Nix)`.
   - Tests first, in `test/cli.test.ts`: `runs --follow | head -n 1` on a planted live run gives 0 and an empty stderr; `run` with the fake agy whose run
     folder is removed ends within 10 s with `run_not_found`; `install agy --allow-tools --yes` without `antigravity-cli` writes nothing; a Codex skills folder
     linked into a protected path writes `config.toml` and reports the skill as skipped.
   → verify by `node --test --test-name-pattern="closed pipe|vanished|install" test/cli.test.ts`, `node --test test/follow.test.ts` and
   `node --test --test-name-pattern="install output" test/package.test.ts`
   Items: cli:2, cli:4, design:7, cli:3
   Deps: none
   Traps: an undefined status alone is **not** the end: a slow disk gives it for a live run. Tests call `main()` many times, so the pipe listener belongs in the entry block.
   `test/package.test.ts:151` runs `install <client> --print` in an empty home, where `.codex` and `.gemini` do not exist, and compares the output with
   `docs/install.md`: a folder check in the preview would fail it, and would break the command at `docs/install.md:96`. Run that test too. The Nix case needs a
   protected path in the test config, not a real store path.
   Docs: `docs/install.md` (what `--yes` checks first; skipped skills); `docs/tools.md`, the `run` bullet: `run_not_found`.
   Skills: none

4. **Help and `run` options.** `src/cli.ts:5-44,51-101`; `src/commands.ts:124-204`.
   - `main()`: `-h` and `help` as `--help`. For every other known command but `tool-gate` and `run`, `--help` or `-h` among its arguments prints the usage and returns 0.
     For `run`, only when it is the first argument (`argv[1]`). With no command and
     `process.stdin.isTTY`, write `agent-mcp: serving MCP on stdin; see agent-mcp --help` to stderr, then serve.
   - `runOnce()`: `--worktree <base>`, `--review-by <backend>`, repeatable `--read-dir <dir>` (resolved against the current directory, as `--image` is), mapped to
     `worktree`, `review_by` and `read_dirs`, for a dry run too.
   - The printed line gains `worktree: result?.worktree` and `review`, with only its `run_id`, `backend`, `state`, `reason` and `error`.
   - Usage: the three options, `--image F` and `--compact`.
   - Tests first, in `test/cli.test.ts:30-51`: the help forms give 0 and the usage; an unknown command still gives 2; `run --kind ask --prompt -h` still prints
     `{"state":"failed","reason":"invalid_input"}` and gives 1. A dry run with `--worktree HEAD --review-by` answers
     `worktree: "new"` and the reviewer. A fake implement run in a temp repository prints the created worktree's path. Without the options the line has the same keys as before.
   → verify by `node --test --test-name-pattern="help|worktree and review" test/cli.test.ts`
   Items: cli:8, cli:10
   Deps: 3
   Traps: `serve` stays the default, and stdout stays empty before it. `run` keeps "exactly one JSON line" for every case but help as its first argument. Undefined fields must stay
   absent. `test/cli.test.ts:43-49` pins seven usage lines by pattern: add to the usage text, do not reword those lines. The review's text is another agent's output: leave it out.
   Docs: `docs/tools.md` `run` options, exit status with a review; `docs/onboarding.md` one example.
   Skills: none

5. **Doctor.** `src/doctor.ts:86-164,205,216-227,269-281`; `src/commands.ts:67-86`.
   - *Interrupt.* In `modelProbe()`, around the `try` at `:128`: handlers for SIGINT, SIGTERM and SIGHUP set `interrupted` and call `manager.shutdown({ deadlineAt: Date.now() + 1_500 })`.
     The loop at `:146` also ends on `interrupted`. After `start()` and after the loop, throw a new exported `ProbeInterrupted` when it is set. `finally` removes the
     handlers and then cleans up as today. `doctorCommand` returns 130 for it.
   - *Quota.* Keep the manager of `:205` in a variable. After the `models` check, when `adapter.quota` exists, `version` is set, and neither `unforced` nor `auto` holds:
     `await manager.quota(adapter)`. Keep windows with a plain name (`/^[\w.:@/-]+$/`) and a finite percentage. Message: `weekly 14% used (resets 2026-12-28T06:00Z), 5h 3% used`.
     `warn` for a window with `used_percent >= 100` that has not reset, else `ok`; `warn` with `quota cannot be read` when the read gives nothing.
     When `config.policy.quota_check` is false, admission ignores quota (`src/runs.ts:910`): the status is always `ok`, and nothing is printed when the read gives nothing.
   - *Roles.* Beside the tool rules: when no role has an entry with a `model` for any backend that is not disabled (the rule of `resolveModel()`, `src/policy.ts:560-563`) → `fail`,
     check `roles`, `no role is configured: every run is refused; start from examples/config.example.json`.
   - *Models.* For `codex` and `agy` with a non-empty `info.models`: one `warn`, check `role-models`, per `roles.<role>.<backend>.model` and
     `routing.ladder[<index>].<backend>.model` that is not listed. Name the config path with the rung's position, never its id or the model.
   - Tests first, in `test/doctor.test.ts`: with `fakeAdapter({ quota })` a used-up, a half-used, an unreadable and a hidden quota (`probeIfChanged`); a used-up and an unreadable quota with
     `quota_check: false`; no roles; a role without a model for any enabled backend; a role and a rung with an unlisted model;
     a Claude role gives no `role-models` line. In `test/cli.test.ts`: SIGINT during `doctor --probe` with a fake agy that hangs gives 130, no `agent-mcp-doctor-*` folder in the
     test's own `TMPDIR`, no `active/` marker, no `probes.json` entry, and no probe lock.
   → verify by `node --test test/doctor.test.ts` and `node --test --test-name-pattern="doctor" test/cli.test.ts`
   Items: cli:0, features-operator:1, features-operator:3
   Deps: none
   Traps: an interrupted probe must **throw**; returning `passed: false` would record the version as failed. Do not write a second quota timeout. Existing doctor tests use configs without roles and
   a fake Codex that does not answer a quota read: give the fixtures a role and an answer, do not weaken the assertions. A fake that hangs on the read costs every doctor test 5 s:
   it must answer or fail at once (`test/fake-backend.ts:79` exits 1). The file's rule is fixed messages only. `scripts/e2e.ts:66` fails on any `fail` line of `doctor`; it runs by hand
   with a config that has roles, so it does not change.
   Docs: `docs/install.md` doctor section, `docs/onboarding.md` step 2, `docs/tools.md` near the quota text.
   Skills: none

6. **Current and single reads.** `src/commands.ts:337-350,365-374,511-516`; `src/active.ts:245-303`.
   - `runs show` and `runs list`: `manage({ reconcileOnStart: false })`, then `await manager.reconcile().catch(() => {})`, then read.
   - `runs why`: replace the paging loop by one `readNewLines()` pass over `runs/<id>/events.ndjson`, after the record was found. A missing log prints nothing; any other error prints
     `events: unavailable`; a line that `parsed()` of `src/report.ts` refuses is skipped, as `events()` does today. The output does not change.
   - `observe()`: read the records in groups of 16 with `Promise.all`, then sort as today. `--limit <n>` (a whole number from 1, not with an id) cuts after the sort. Without it the output does not change.
   - Tests first: an orphaned `running` record **without** an `active/` marker is `failed` with `server_exited` on the first `runs show`, and absent from `runs list --state running`;
     `runs why` prints an error event at line 1200 and skips a damaged line (a pin: it passes before the change too); `runs observe --limit 2` of five runs.
   → verify by `node --test --test-name-pattern="runs why|first runs show" test/cli.test.ts` and `node --test --test-name-pattern="observe" test/active.test.ts`
   Items: performance:1, performance:2, performance:5
   Deps: none
   Traps: not `scope: "index"`: it misses a record without a marker. Do not leave the constructor's pass on, or the store is scanned twice. `observe` must not import `runs.ts`. Leave `events()`, `describe()` and `poll()` to the server package.
   Docs: `docs/tools.md`, the `observe` bullet.
   Skills: none

7. **Live views.** `src/active.ts:45-59,81,112-130,133-144,173-176`.
   - `Cursor` gains `delta?: number`, the event time of the last printed `message` line. A `message_delta` prints when `delta` is unset or its time is at least 10 000 ms later. Any other event clears it.
   - `runs --follow <id> --replay`: for a run that is final at the first read, print its events, then the summary. A missing log is no error there. `--replay` without an id is a usage error.
   - `activeCommand` without `--short`: add `idle_s`, whole seconds since the `mtime` of `events.ndjson`, read with `lstat`; leave it out when that is no regular file, and for a queued run.
   - Tests first, in `test/follow.test.ts`: 20 deltas over 2 s of event time in several ticks give one line, over 25 s three lines, and a tool call between them starts a new one; replay with
     and without a log; the existing summary-only test stays as it is. In `test/active.test.ts`: `idle_s` for a running run, none for a queued one or a linked log.
   → verify by `node --test test/follow.test.ts` and `node --test test/active.test.ts`
   Items: cli:6, features-operator:5, features-operator:6
   Deps: 3
   Traps: `test/active.test.ts:107` compares `--active` with `runs list`: allow the one new field only. Use event time, not the clock, so a replay gives the same lines. A damaged time prints nothing extra.
   `--short` must not change.
   Docs: `docs/tools.md` both bullets; `docs/security.md:108-109`: the non-short view also reads the event log's time.
   Skills: none

8. **`runs wait`.** `src/active.ts` (new `waitCommand` after `followCommand`); `src/cli.ts:74-80`; usage.
   - `waitCommand(args, { tickMs, out, stateDir })`: one or more ids and `--any`. Each tick reads the records still awaited. Final state → `finalLine()`. No record, an unknown state, or a dead owner after a second read → `gone`.
     Return the status of spec O2. Dispatch it in `cli.ts` next to `observe`.
   - Tests first, in `test/follow.test.ts`: two runs, one ends later; one failed gives 1; an unknown id gives 3; a dead owner gives 3; a record that turns final between the two reads is not `gone`; `--any` returns after the first;
     no id, a bad id and an unknown option give 2; the import guard covers it.
   → verify by `node --test --test-name-pattern="wait" test/follow.test.ts`
   Items: cli:9, features-caller:2
   Deps: 1, 7
   Traps: the exit status of `--follow` must not change. No config, no reconcile, no write. `sleep` must hold the process open.
   Docs: `docs/tools.md` with the status table; `docs/workflow.md`; `skills/agent-mcp-delegate/SKILL.md:93`: add to the existing line that a manager with a shell can wait in the background with this command. That file is at its limit of 150 lines.
   Skills: none

9. **Answer, diff and filters.** `src/commands.ts:50-58,226-279,356-391,491-510`; `src/runs.ts` (new `select()` after `list()` at `:2093`); usage.
   - `runs result <id> --full`: when the result is `truncated`, set `final_text` from `manager.finalText(id)` and drop `truncated` and `final`.
   - `runs diff <id>`: write `manager.diffText(id)` as it is. When stdout is a terminal, escape each part between tabs with `printable()`. No diff: `agent-mcp runs: no stored diff` on stderr, exit 1.
   - `utcTimestamp()` also takes `^\d+[mhd]$` as an age. The error text keeps its start and adds `, or an age such as 24h`.
   - `select(where, { state, limit })`: as `list()`, but awaits `where(meta)` per record before the sort and the slice. `list()` itself does not change.
   - `runs list` builds `where` from `--backend`, `--kind`, `--since` (on `created_at`), `--project <dir>` and `--unlabelled` (rung and work class set, no label, not refused, final), and uses `select()` when one is given.
     Lift `inside` and `madeHere` out of `news()` into one helper that both use.
   - Tests first, in `test/cli.test.ts`: `--full` with `max_result_chars: 2`; without it the output is byte for byte the same; `runs diff | git apply --check` in a clean checkout; an escape sequence in a diff is escaped with a fake TTY and raw in a pipe;
     each filter; a match older than the newest 200 is found; `--project` finds a run in an agent-made worktree; `report --since 24h`; `--since 24x` gives 2.
   → verify by `node --test --test-name-pattern="full answer|stored diff|runs list|report" test/cli.test.ts` and `node --test --test-name-pattern="news" test/active.test.ts`
   Items: features-operator:0, features-operator:4
   Deps: 6
   Traps: filters before the slice. `--full` stays out of `plugins/claude/commands/result.md`: that output enters a model's context. `news` must still never fail a session. The limit of 200 stays.
   `test/cli.test.ts:44` pins the usage line `runs report --since <UTC timestamp> [--until <UTC timestamp>]`: keep it and name the age form on a line of its own. Heavy: record the red run
   of the escape test.
   Docs: `docs/tools.md` command list, the report's time rule (`:804-806`), and that a stored diff is cut at 1 MiB and holds no binary changes.
   Skills: none

10. **Labels between hosts.** New `src/label-transfer.ts`; `src/route-memory.ts:9,31` (export `MAX_RECORD` and `valid`); `src/commands.ts` (new action `labels`); usage.
    - `exportLabels(stateDir, routing)`: a header `{"agent_mcp_labels":1,"ladder":"<sha256>"}`, then `readAll()` as NDJSON. The hash is over `JSON.stringify` of the parsed ladder, each rung rebuilt in a fixed key order.
    - `importLabels(stateDir, routing, text, now)`: refuse with `not_a_label_export` or `ladder_mismatch` before any write. Per line: `valid()`, `backend` in `BACKENDS`, `rung` in the local ladder, `validTier` for
      `work_class` and `domain`, `validId` for `run_id` and `root`, `tokens` absent or a finite number from 0, not dated later than `now` plus one day, under `MAX_RECORD`. Build a new object from the known fields with dates in ISO form. Skip it when the local log
      or an earlier line of this input has that `run_id` with the same or a later date. Append the rest with `appendLabel()`. Return `{ imported, skipped, invalid }`.
    - `runs labels export | import <file|->`. No routing block: `routing_unconfigured`, exit 1. A refusal gives exit 1; invalid lines are only counted.
    - Tests first, in `test/label-transfer.test.ts`: a round trip changes the second host's pick; import twice adds nothing; an older label never replaces a newer one; another ladder and a missing header write nothing; an unknown
      backend, a foreign rung, control characters in `work_class`, a date in 2099, an unknown extra field and a line over 4 KiB.
    → verify by `node --test test/label-transfer.test.ts test/route-memory.test.ts`
    Items: features-operator:7
    Deps: 9
    Traps: `readAll()` takes the last line per run in file order, so a stale line that is appended wins. That is why the date check comes first. `valid()` checks types only. A concurrent `runs label` can still land between the read and the append: say so in a `shortcut:` comment.
    Heavy: record the red run.
    Docs: `docs/config.md` near `:629` and `docs/tools.md`: the `ssh other agent-mcp runs labels export | agent-mcp runs labels import -` example; `runs report --by route` counts imported attempts; `runs next` and `runs show` do not know their ids.
    Skills: none

11. **`runs cancel`.** New `src/cancel.ts`; `src/runs.ts:964` (one call) and a new `watchCancels()` beside `cancel()` at `:1628`; `src/commands.ts`; `plugins/claude/commands/*.md`; `test/package.test.ts:83-88`; usage.
    - `src/cancel.ts`: `requestCancel(stateDir, id)` (exclusive create, 0600; an existing regular file is fine, anything else there is `request_failed`), `takeCancel(stateDir, id)` (true when a regular file was there and is now removed; `lstat`, then `unlink`; a missing file or any error is false).
    - `RunManager.watchCancels()`: starts one unref'd 1 s interval if none runs. Each tick: clear the interval when `active` is empty, else for each active id `takeCancel()`, and when true `void this.cancel(id, { deadlineAt: this.now() + 50_000 }).catch(() => {})`. A tick that finds the last one still busy does nothing.
      Call it right after `this.active.set(...)`.
    - The CLI action, in its own function: refuse when delegated; read the record (`runs/<id>/meta.json`); none → `no such run`, exit 1; final → print and exit 0; dead owner → `reconcile()`, print, exit 0 when final; else request, then poll every 200 ms by the rules of the spec.
      At 10 s, `takeCancel()` from the CLI side decides: true means nobody picked it up. The function takes `{ tickMs, pickupMs, stopMs }` (200, 10 000 and 50 000 by default), so no test waits 10 s or 50 s.
      The owner's 1 s interval gets no option: `runs.ts` stays at one call and one method, and a test waits about a second for it.
    - Plugin: `runs.md`, `status.md` and `result.md` allow only `Bash(agent-mcp runs list:*)`, `Bash(agent-mcp runs show:*)` and `Bash(agent-mcp runs result:*)`. `cancel.md`: on `run_not_owned`, tell the user that `agent-mcp runs cancel <id>` in their own terminal stops it; do not run it.
    - Tests first, in `test/cancel.test.ts` with the fake adapter: manager B's store request stops manager A's running run with state `cancelled`, its lock released and one notice; the same for a queued and a reviewing run; the CLI prints the final state and 0; with an owner that never looks (a planted record
      with a live foreign pid) it prints `not_picked_up`, exits 1 and leaves no file; a finished run gives its state and creates no file; a dead owner is reconciled; `AGENT_MCP_DEPTH=1` refuses and creates no file; `../x` is refused; a folder or a link named `cancel` does nothing; a manager never touches
      the file of a run it does not own; the interval ends when the last run ends.
    → verify by `node --test test/cancel.test.ts` and `node --test --test-name-pattern="commands are registered" test/package.test.ts`
    Items: cli:7, features-operator:2
    Deps: 9, 10 (the same lines: the action guard at `src/commands.ts:491` and the usage text)
    Traps: remove the file **before** `cancel()`, so one request acts once. `cancel()` on a run whose backend already ended keeps that run's result: print the real state, never assume `cancelled`. `run` in a terminal owns its run through a manager too, so it needs no extra code. The timer must
    not keep a server alive. `run_cancel` must still answer `run_not_owned` (`test/runs.test.ts:906`). The depth rule is the one of `src/configure.ts:332`: only unset, empty or `0` passes.
    `test/package.test.ts:83-88` pins the three allow rules: change it with the command files. The lifecycle package edits `runs.ts`: only the one call and the new method. Heavy: record the red run.
    Docs: `docs/tools.md:410` and the command list; `docs/security.md`, plugin section: the file, who can write it, and that the depth check is no boundary; `docs/onboarding.md` one line.
    Skills: none

12. **Home Manager module.** New `nix/home-manager.nix`; `flake.nix:18-42`; `.github/workflows/ci.yml:44`.
    - Options under `programs.agent-mcp`: `enable`; `package` (default: this flake's package for the host system); `settings` (JSON, default `{}`); `skills` (list of `claude`, `codex`, `agy`; default empty).
    - Config: `home.packages`; when `settings` is not empty, `xdg.configFile."agent-mcp/config.json"` from a derivation that writes the JSON, runs `agent-mcp config show >/dev/null` on it with `HOME`, `XDG_CONFIG_HOME` and `XDG_STATE_HOME` in the build folder, and
      fails when that fails; `home.file` links for each skill in `./skills`, into `.claude/skills`, `.codex/skills` or `.gemini/config/skills`, from the package's own store path.
    - `flake.nix`: `homeManagerModules.default` and a check `home-module` that evaluates the module with `lib.evalModules` and stub options for `home.*` and `xdg.*`, builds the config file and the links, and also asserts with `pkgs.testers.testBuildFailure` that an unknown key is refused.
    - `ci.yml`, nix job: `nix build .#checks.x86_64-linux.home-module`.
    → verify by `S=/tmp/claude-1000/s/407629712274/scratchpad/plan-cli/hm; rm -rf "$S"; mkdir -p "$S"; tar --exclude=./node_modules --exclude=./.git --exclude=./dist -cf - . | tar -xf - -C "$S"; nix build --no-link "path:$S#checks.x86_64-linux.home-module"`
    Items: cli:11
    Deps: none
    Traps: the worker may not stage files, and a git flake does not see untracked ones: use the `path:` form. `path:$PWD` would copy `node_modules` (102 MB) into the store and into the package source on every try, so build from the copy above. No new flake input. Do not link `config.toml` or `mcp_config.json`: the clients write them. `config show` must read the file under test, not an overlay: unset `AGENT_MCP_CONFIG`. The machine is shared: one build, no
    `nix flake check` for all systems.
    Docs: `docs/install.md`: a Home Manager section, with the limit that `install` still registers clients, and that `settings` is stored in the Nix store, which every user of the host can read (keep `policy.coder_markers` values out of it); `docs/guided-setup.md:56-64` links to it.
    Skills: home-manager

## Item coverage

| Step | Items |
|---|---|
| 1 | cli:5, performance:3, persistence:3 (one finding, reported three times), performance:4 |
| 2 | cli:1, claude-probes:4, design:8 (one finding, reported three times) |
| 3 | cli:2, cli:3, cli:4, design:7 (cli:4 and design:7 are one finding) |
| 4 | cli:8, cli:10 |
| 5 | cli:0, features-operator:1, features-operator:3 |
| 6 | performance:1, performance:2, performance:5 |
| 7 | cli:6, features-operator:5, features-operator:6 |
| 8 | cli:9, features-caller:2 (one feature) |
| 9 | features-operator:0, features-operator:4 |
| 10 | features-operator:7 |
| 11 | cli:7, features-operator:2 (one feature) |
| 12 | cli:11, reduced: no client registration |

Parts of items left out, each with its reason:

- performance:4, compile cache: it writes to a shared temp folder on every call for under 50 ms.
- performance:5, byte offsets in the events resource: the line number is public. Its other two reads belong to the server package (server-api:10, persistence:4).
- features-operator:3, `no role uses this backend`: backends are enabled by default, so it would warn for ever. `allowed_models`: it names no backend.
- cli:11, client registration: Codex and agy write those files themselves.

## Overlaps with other packages

- `src/runs.ts`: lifecycle edits admission near `:964` and may edit `cancel()`; server may give `list()` filters (server-api:9, features-caller:6). Keep both; the structure package joins `select()` with them.
- `src/policy.ts`: lifecycle edits `ownerState()`; security edits other functions. This plan changes line 1 and `schemaCheck()` only.
- `src/doctor.ts`: claude-agy edits the result handling after `modelProbe()` (claude-probes:6); lifecycle may add `--repair`. If claude-agy gives Claude a `quota()` that only knows past runs, `doctor` would warn for it: skip Claude then.
- `src/server.ts`: only the lines of `backendAdapters`.
- `src/configure.ts`: security joins the terminal sanitizers (design:6); step 9 uses `printable()` and follows a rename.
- `src/runs.ts:1730`, `label()`: routing-usage may narrow which runs can be labelled (routing:4). `--unlabelled` should then use the same rule.
- `src/doctor.ts`, the new `roles` check: any package whose doctor tests use a config without roles gets one more `fail` line after the merge.

## Post-merge

1. The manager writes `CHANGELOG.md` and checks `runs cancel` once between two real sessions.
2. The structure package joins the project filters and may move the owner functions.

## Tests

Single files only, on this shared machine, with a state directory, home and `TMPDIR` of their own. No live provider runs. The manager runs `npm run check` once after the merge of all packages.

## Rollback

Each step is one commit and can be reverted alone; 8 needs 7, and 10 needs 9. Steps 9, 10 and 11 each add a word to the action guard at `src/commands.ts:491`, so reverting one of them alone needs that line merged by hand. No stored format changes: a leftover `runs/<id>/cancel` file is ignored by older versions and goes with the run when it is pruned. Imported labels stay in `route-memory.ndjson`; keep a copy of the
file before the first import to undo one.

## Deviations

- Step 3: the vanished-record test passes `--wait-s 0`. Without it `manager.start` itself waits `defaults.wait_s` (20 s) before the wait loop, so a record removed early is reported only after that; `src/runs.ts` is outside this step.
- Step 9, not in the plan: with `--project`, a run whose worktree record cannot be read is left out and named on stderr, so one damaged file does not fail the whole list. `news` still fails silently on it, as before.
- Step 10, not in the plan: the one-day limit also covers `attempt_at`, because a future attempt would sort last in its task and distort `runs report --by route`; and `import` creates a missing state directory (0700), so it works on a host that has run nothing yet.
- 12: the copy for the build is under `scratchpad/code-cli/hm`, not `plan-cli/hm`. The invalid variant asserts the message "config file is invalid": `config show` does not name the unknown key.
- Code review, step 5: the `quota` line prints whole percentages, rounded down (agy's own arithmetic gives `14.000000000000002`); the used-up check keeps the raw value.
- Code review, step 6: the usage error of `runs observe` names `--limit N`, and the pinned test string changed with it.
- Code review, step 11, not in the plan: `runs cancel` answers `reason: "not_recovered"` (exit 1) when the run's server is dead and reconcile could not finish the record; before, it printed the state with no reason.

## Evidence

- 1: both new guards failed first with `unexpected import` (follow CLI loading `ajv`, `config show` loading the MCP SDK); after the change `test/follow.test.ts` 14/14, `test/schema-check.test.ts` 3/3, `--test-name-pattern="MCP SDK" test/cli.test.ts` 1/1; `active`, `cli`, `policy`, `server`, `doctor`, `package` tests 186/186; lint and both `tsc` runs clean.
- 2 red: `node --test test/tool-gate.test.ts` against the old gate: 1 pass, 2 fail. The rule table failed on the `__proto__` server only (code 0, expected 2; zod drops that key), and the import guard failed with `unexpected import .../node_modules/zod/index.js`. The other bad rules already gave code 2 through zod, so those rows pin behaviour that must not change.
- 2: `test/tool-gate.test.ts` 3/3; `--test-name-pattern="tool-gate" test/cli.test.ts` 1/1; `cli`, `claude`, `package`, `policy` tests 139/139; lint and both `tsc` runs clean.
- 3: the four new tests failed first (`Error: write EPIPE` on stderr; `run` still running after 10 s; `mcp_config.json` written before the refusal; the skill link refusal aborting `install codex`); after the change `--test-name-pattern="closed pipe|vanished|install" test/cli.test.ts` 13/13, `cli` 72/72, `follow` 14/14, `active` 13/13, `package` 8/8, `tool-gate` 3/3; lint and both `tsc` runs clean.
- 4: the two new tests failed first (`-h`: unknown command, exit 2; `Unknown option '--worktree'`); after the change `--test-name-pattern="help|worktree and review" test/cli.test.ts` 3/3, `cli` 74/74, `package` 8/8, `follow` 14/14, `active` 13/13; lint and both `tsc` runs clean. The stdin hint was checked by hand under `script`.
- 5: the new tests failed first (no `quota` line; SIGINT ended `doctor --probe` by signal instead of 130); after the change `test/doctor.test.ts`, `cli`, `agy-acp`, `server`, `package`, `offline-e2e` and `offline-pins` tests 327/327, `--test-name-pattern="doctor" test/cli.test.ts` 23/23; lint and both `tsc` runs clean. Fixtures got a role and the fake Codex a quota answer; no assertion changed.
- 6: the orphan test and the `--limit` test failed first (`running` on the first `runs show`; `--limit` refused with exit 2); the line-1200 `runs why` test is a pin and passed before. After the change `--test-name-pattern="runs why|first runs show" test/cli.test.ts` 5/5, `--test-name-pattern="observe" test/active.test.ts` 4/4, `cli` 77/77, `active` 14/14, `follow` 14/14, `package` 8/8, `server` 72/72; lint and both `tsc` runs clean. One earlier `cli` run under load (about 28) timed out two `doctor` tests and hung; the whole file passed when repeated alone.
- 7 red: `node --test test/follow.test.ts test/active.test.ts` before the change: 28 pass, 3 fail (two `message` lines where one was expected; `--replay` exit 2; no `idle_s`).
- 7: after the change `follow` 16/16, `active` 15/15 (31/31 together), `cli` and `package` 85/85; lint and both `tsc` runs clean.
- 8: the wait tests failed first (`src/active.ts` does not provide an export named `waitCommand`); after the change `--test-name-pattern="wait" test/follow.test.ts` 6/6, `follow`, `active`, `cli` and `package` tests 121/121; lint and both `tsc` runs clean.
- 9 red: `node --test --test-name-pattern="full answer|stored diff|runs list filters|takes an age" test/cli.test.ts` with everything in place but the escaping: 4 pass, 2 fail. One was the new report test, whose planted records had no `model` (fixture completed). The escape test got the raw bytes on the fake terminal (`+\x1B]0;title\x07`, U+202E, `\x9B2J`, `\x7F`, `\r`) where it expects `\u001b` and so on.
- 9: the "byte for byte" test is a pin and passed before the change; the five others failed first (unknown options `--full` and `--backend`, unknown action `diff`, `--since 24h` refused). After the change the step's two checks 14/14 and 5/5, `cli` 83/83, `active` 15/15, `package` 8/8, `follow` 21/21; `runs` 320/321, where the `no_diff (#222)` test hit a deadline under load (about 29) and passed three times alone; lint and both `tsc` runs clean.
- 10 red: `node --test test/label-transfer.test.ts` first failed with `ERR_MODULE_NOT_FOUND` (no `src/label-transfer.ts`). Against a naive import that trusts its input: 0 pass, 5 fail (no ladder hash in the header; 4 lines imported where 1 was expected, so older labels replaced newer ones; no refusal of a missing header; a line over 4 KiB aborted the import; `runs labels` unknown, exit 2).
- 10: after the change `test/label-transfer.test.ts` and `test/route-memory.test.ts` 12/12, `cli` 83/83, `package` 8/8, `follow` 21/21, `active` 15/15; lint and both `tsc` runs clean.
- 11 red: `node --test test/cancel.test.ts` first failed with `ERR_MODULE_NOT_FOUND` (no `src/cancel.ts`). With the CLI side in place but no `watchCancels()`: 5 pass, 3 fail, the three that need the owner (the running and the queued run answered `not_picked_up` after 10 s where `cancelled` was expected; no 1 s interval was started).
- 11: after the change `test/cancel.test.ts` 8/8, `--test-name-pattern="commands are registered" test/package.test.ts` 1/1, `cli`, `package`, `follow` and `active` tests 127/127, `runs` 321/321, `server` 72/72 (load about 55); lint and both `tsc` runs clean.
- 12: `nix build --no-link "path:$S#checks.x86_64-linux.home-module"` on a copy of the tree passes. Before `nix/home-manager.nix` existed it failed with "path ... does not exist"; with the `config show` line removed it failed with "The builder did not fail, but a failure was expected!".

## Review triage

- codex-plan r1: not obtained (quota_exhausted; weekly quota used up until 2026-12-27 16:23)

None yet.
- claude-diff r1: 5 findings
- claude-diff r1 F1 Step 4 inserted HELPABLE between the existing doc comment of `printable` and `printable` itself. The comment about parse errors now sits above the help table, and `printable`, which decides whether an error's own message or the fixed one is printed, has lost i => fixed (review fixes commit)
- claude-diff r1 F2 The new `quota` line of `doctor` prints `used_percent` without rounding. agy's adapter computes it as `(1 - remaining_fraction) * 100` (src/backends/agy.ts, parseQuota), so ordinary values show floating-point noise. docs/install.md and the plan promise `weekly => fixed (review fixes commit)
- claude-diff r1 F3 Step 6 added `runs observe --limit N`, but the command's own usage error still leaves the option out. Someone who types `runs observe --limit 0` or `runs observe <id> --limit 5` is told the usage is `runs observe [<id> [--after-event N]]`, as if `--limit` did  => fixed (review fixes commit)
- claude-diff r1 F4 When a run's server is dead and reconcile cannot finish the record, `runs cancel` prints `{"run_id","state"}` and exits 1 with no reason. Any error from reconcile is swallowed as well. This is the only exit 1 on stdout without a `reason`, and the answer table  => fixed (review fixes commit)
- claude-diff r1 F5 The new `HELPABLE` constant (step 4) was inserted between the doc comment of `printable` and `printable` itself. The comment "A parse error's own message can quote the file; such errors carry a fixed one to print instead." now sits on `HELPABLE`, where it is w => fixed (review fixes commit)
- claude-diff r2: 0 findings
- codex-diff r1: not obtained (quota_exhausted until 2026-12-27 16:23)
