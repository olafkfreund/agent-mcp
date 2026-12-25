---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
spec: spec/2026-12-25-deep-dive-structure.md
tiers:
  1: "standard — tests only, of branches that must fail closed"
  2: "standard — a test-only option and the tests that use it"
  3: "heavy — concurrency and security: moves the lock, process-identity and environment-stripping code"
  4: "heavy — security and process control: moves the code that strips keys from a child's environment and signals its group"
  5: "standard — local helpers in place of copies, with existing tests"
  6: "heavy — `readJson()` also feeds the code that decides what to delete"
  7: "heavy — moves the code that deletes runs"
  8: "heavy — concurrency and data loss: one claim sequence for two callers"
  9: "standard — one filter and one list function, with new cases for three callers"
  10: "light — eleven `export` keywords; tsc is the check"
  11: "light — a skill and three sentences of documentation, with a package test"
reviewers:
  - codex  # the diff: a provider other than the implementer
files:
  - intent/2026-12-25-deep-dive-structure.md
  - spec/2026-12-25-deep-dive-structure.md
  - plan/2026-12-25-deep-dive-structure.md
  - src/owner.ts               # new
  - src/prune.ts               # new
  - src/backends/transport.ts  # new
  - src/policy.ts
  - src/secrets.ts
  - src/denials.ts
  - src/active.ts
  - src/probes.ts
  - src/git-env.ts
  - src/herdr.ts
  - src/orphans.ts
  - src/process-group.ts
  - src/prune-claims.ts
  - src/run-schemas.ts         # one import
  - src/runs.ts
  - src/run-store.ts
  - src/cleanup.ts
  - src/configure.ts
  - src/commands.ts
  - src/project-filter.ts
  - src/project.ts
  - src/terminal.ts
  - src/cli.ts
  - src/worktrees.ts
  - src/backends/codex.ts
  - src/backends/claude.ts
  - src/backends/agy.ts
  - src/backends/agy-acp.ts
  - test/*.test.ts             # import lines in most; new tests as each step says
  - docs/adapters.md
  - docs/config.md
  - docs/tools.md
  - skills/agent-mcp-delegate/SKILL.md
dependencies: []
---

# Plan: one place for each rule, and tests that do not depend on the clock

Line numbers are at 9eeb71e (17b1d5d, the clash fixes, came after); each step moves the ones after it, so search for the name. Runs on Node 24 directly from TypeScript. The
owner approved all stages of this deep dive in advance.

## Decisions carried from the spec

1. Nothing a caller sees changes, with two exceptions. `runs list --project` and `runs news` also show runs that worked in a worktree
   another run made, as `docs/tools.md:840` says and `runs_list` does. A file in place of a run folder is "not found", not an internal error.
2. A move is its own commit and changes only imports, `export` words and, for the prune code, `this.` references. Comments, error handling and
   validation move with the code. No re-exports: importers name the new module.
3. `src/owner.ts` imports only `node:` modules. `acquireLock()` and `worktreeLocked()` stay in `policy.ts`, because they throw `PolicyError`.
4. The prune functions take `{ stateDir, now, retainDays }` with `retainDays` a function, read where the setting is read today: by `pruneConfirmed()` at each check and
   recheck, by `prune()` once, after the previews.
5. `pruneFiles()` and `pruneRuns()` share one claim helper. `pruneConfirmed()` keeps its own sequence: it takes all items or none.
6. The product's stop limits stay at 1.5 s and 0.5 s. Only a test-only option changes them.
7. The backend gate stays in three places; only its four written-out `gate` literals in `prepareRun()` are joined.
8. agy's `unsupported:` prefix stays. Claude and Codex keep strict JSON parsing.
9. `list()` keeps its lazy loop from the newest run on: `shows` counts what it hides (`src/server.ts:723-731`).
10. The skill names `tier`, `escalated_from`, `dry_run`, `fork` and `compact`, but not `service_tier`, which can spend quota faster.
11. `CHANGELOG.md` is not edited here: the manager writes it at merge time. It needs the two exceptions of decision 1.
12. The steps run in order in one session: most share `src/runs.ts` and `src/policy.ts`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The untested branches have tests | step 1, each seen to fail with its branch broken | pre-merge |
| O2 Stop tests tolerate a slow machine | step 2: a final write delayed by 0.7 s, and 20 repeats | pre-merge |
| O3 The status line and its siblings load no policy | import guard in `test/follow.test.ts` (step 3) | pre-merge |
| O4 No import cycle, no adapter through another adapter | cycle test in `test/package.test.ts` (step 3); `grep` of step 4 | pre-merge |
| O5 Small rules written once | step 5: existing tests and its `grep` | pre-merge |
| O6 One meaning of "missing" | new test in `test/runs.test.ts` (step 6) | pre-merge |
| O7 Prune is a module with one claim sequence | line comparison of step 7; prune tests of steps 7 and 8 | pre-merge |
| O8 One project rule | the cases already on the base branch in `test/cli.test.ts` and `test/active.test.ts` still pass after step 9 | pre-merge |
| O9 Skill and documentation match the code | new assertion in `test/package.test.ts` (step 11) | pre-merge |

## Steps

Write the named test first and see it fail. Steps 1, 4, 5, 7, 8 and 10 must not change behaviour, so no test of theirs can fail first. For steps 1 and
8, break the branch by hand, see the test fail, and restore it; for 4, 5, 7 and 10 the existing tests and the named comparison are the proof. Say in Evidence
which it was. Before each commit also run `npm run lint`, `npx tsc --noEmit` and `npx tsc --noEmit -p tsconfig.test.json`.

1. **Pin the untested branches** (design:14). Tests only.
   - `test/runs.test.ts`: a held run whose handle's `send()` rejects with `new Error("SENTINEL message")`. `manager.send()` answers
     `not_accepting_input`, and the sentinel is nowhere in the answer (`src/runs.ts:1885`).
   - `test/policy.test.ts`, beside `:411`: `capFor("implement", "other", {})` and `capFor("implement", "codex", { sandbox: "nope" })`
     throw `invalid_permissions` (`src/policy.ts:617,642`).
   - `test/codex.test.ts`: a `turn/completed` for the active turn with `status: "failed"` and no `error` ends the run `failed` with
     `Codex turn status: failed` (`src/backends/codex.ts:690`).
   - `test/codex.test.ts`: `launch()` with herdr on, `HERDR_ENV=1`, a passed probe on file, and a wrapper script whose `#!` line names a missing
     interpreter. The spawn gives ENOENT and the binary itself runs (`codex.ts:380-384`). Copy the set-up from `test/probes.test.ts:123-146`.
   - `test/runs.test.ts`, beside `:1936`: an expired run and an expired batch, with an `afterCheck` hook that removes `prune-owners/`, so that `owner.commit()`
     fails. Counts are 0, both items are back under their names, no `.pruning-*` is left, and stderr has
     `could not recheck or commit run prune claim` and the `file` line (`src/runs.ts:2753-2766,2829-2841`). I ran this on a copy: it holds.
   → verify by `node --test --test-name-pattern="not_accepting_input|invalid_permissions|turn status|interpreter|commit fails" test/runs.test.ts test/policy.test.ts test/codex.test.ts`
     (put these words in the test names)
   Items: design:14
   Deps: none
   Traps: `herdrWarn()` prints once per backend and reason in a process, so use a label of its own. `probes.json` is read from `XDG_STATE_HOME`: point it
   at a temporary folder. The `source-turn` fixture at `test/codex.test.ts:505` is another turn on purpose; do not reuse it.
   Docs: none
   Skills: none
2. **Stop tests without a race** (design:15). `src/runs.ts:278-279,405-420,467-492,2026,2034,2052`; `test/runs.test.ts`; `test/server.test.ts:1763-1766`; `test/policy.test.ts:863`.
   - Replace the two constants by `const STOP_BUDGET = { save: 1_500, takeover: 500 }`, keeping the comment. Add the constructor option
     `stopBudget?: typeof STOP_BUDGET` with the comment `Tests only: ...`, as for `unsavedRetryMs`, and use `this.stopBudget` at the three places.
   - In `test/runs.test.ts` add `const PATIENT_STOP = { save: 4_000, takeover: 3_900 }`, let `setup()` and `chained()` pass the option on, and set it for the tests that expect a
     **saved** record after `shutdown(deadline(50))` or `deadline(100)`: `:6058`, `:6081`, `:6112`, `:6161`, `:7129`, `:7167`, `:7219` (only `answers: true`), `:7253`, `:7468`, `:7540`.
   - Those stops may now take up to 4 s, so raise `< 2_500` to `< 5_000` at `:7130`, and at `:7222` for `answers: true` only.
   - Keep the real limits at `:7219` for `answers: false`, and at `:7424` and `:7444`: there something never ends, and the test is that the stop gives up in time.
   - Upper bounds under 0.5 s measure the machine, not the code. Raise `+ 40` and `+ 100` at `:209`, `:271`, `:873`, `:878`, `:3416` and `:3440` to `+ 2_000`, as at `:899`; `< 400` at
     `:1726` to `< 1_500` (the wait would end by itself 2 s later; `nextDelay` has its own test), and take `within 400ms` out of that test's name; `< 200` in `test/policy.test.ts:863` to `< 2_000`.
   - `test/server.test.ts:1764`: instead of `sleep(200)`, call `agents_list` every 25 ms until `reason` is `server_exiting`, at most 100 times.
   Test first: in the test at `:7529`, delay `writeMeta` by 700 ms once the stop has begun. It fails today with `running`; keep the delay in the test.
   → verify by `(for i in $(seq 20); do node --test --test-name-pattern="server stop|server stops|stop with 12|failed lock release|middle of a line|a stop while" test/runs.test.ts || exit 1; done)`
     (19 tests, about 33 s each time, so run it in the background), then `test/policy.test.ts` and `test/server.test.ts`, one file at a time
   Items: design:15
   Deps: none
   Traps: do not make `PATIENT_STOP` the default of `setup()`: on a copy that made the never-ending cases take 4 to 10 s and broke `:7222`. Leave the other fixed sleeps alone. I read those
   of both files: nearly all come before "nothing happened", which a slow machine cannot turn into a failure. Do not touch `within()`.
   Docs: none
   Skills: none
3. **Leaf modules for owners, secrets and denials** (design:9, spec 60). Three moves, in one commit without any other change.
   - New `src/owner.ts`: `src/policy.ts:24-230` verbatim, under a header comment that says it may import `node:` modules only. Newly exported, because `policy.ts` needs them: `LockOwner`, `KeptRuns`,
     `readLockOwner`. `policy.ts` imports what it still uses and drops the unused `node:fs` and `node:crypto` names.
   - `src/secrets.ts` gets `stripSecrets()` and `strippedEnv` with both comments (`policy.ts:741-742,768-771`).
   - `src/denials.ts` gets `namesCredential()` and `tildes()` (`src/backends/agy-acp.ts:104-122`); export both, because `agy-acp.ts:126,294,350` use them.
   - Importers of the moved names: `active`, `probes`, `git-env`, `herdr`, `orphans`, `process-group`, `prune-claims`, `run-schemas`, `commands`, `runs`, `worktrees`, `backends/codex`, `backends/agy-acp`; and
     the tests `active`, `agy-acp`, `cancel`, `cli`, `codex`, `crash-recovery`, `follow`, `orphans`, `policy`, `probes`, `process-group`, `prune-claims`, `runs`, `server`, `worktrees`.
   Tests first: add `policy` to the forbidden files of `importGuard()` (`test/follow.test.ts:71`); and in `test/package.test.ts` a test that reads the static value imports of `src/**/*.ts` (not `import type`, not lists of only
   `type` names, not `codex-protocol/`) and finds no cycle. Today it finds three: policy and probes, policy and git-env, agy-acp and denials.
   → verify by `diff <(git show HEAD:src/policy.ts | sed -n '24,230p') <(sed '1,/^import { join }/d' src/owner.ts)` (before the commit; only the new `export` words and blank lines differ), then
     `node --test` on each of `test/follow`, `package`, `policy`, `probes`, `prune-claims`, `orphans`, `process-group`, `denials`, `crash-recovery` and `worktrees` `.test.ts`, one file at a time
   Items: design:9
   Deps: 1
   Traps: `test/policy.test.ts:216,699` import names from `policy.ts` inside child-process source text, which tsc does not see: split them. `selfOwner()` caches one record per process; there must be one copy of the module. Keep the dynamic
   import at `policy.ts:299`: `config.ts` still reaches `policy.ts`.
   Docs: none (`docs/adapters.md:73` still names `capFor` in `policy.ts` correctly)
   Skills: none
4. **The child-process transport** (design:9). New `src/backends/transport.ts` with, verbatim from `src/backends/codex.ts`: `Launch` (`:154-155`), `CLOSE_GRACE_MS` (`:317-318`), `MAX_LINE_CHARS`, `readLines()`, `launch()`,
   `deeper()`, `checkOutcome()` and `outcomeOf()` (`:323-512`). `INSPECT_KILL_MS` (`:320-321`) stays in `codex.ts`. `codex.ts`, `claude.ts:13`, `agy.ts:8`, `agy-acp.ts:15`, `test/codex.test.ts:11` and `test/runs.test.ts:27` import from it.
   → verify by `grep -n 'from "./codex.ts"' src/backends/{claude,agy,agy-acp}.ts` (no hit), the comparison of the moved lines as in step 3, then `node --test` on `test/codex`, `claude`, `agy`, `agy-acp`, `crash-recovery` and `package` `.test.ts`, one file at a time
   Items: design:9
   Deps: 3
   Traps: `launch()` sets `AGENT_MCP_RUN_ID` and `detached`, which recovery relies on; no line of it changes. The comment "The agy adapter uses it too" becomes "Every adapter uses it".
   Docs: `docs/adapters.md:35`: `Use launch from src/backends/transport.ts`. `docs/adapters.md:72`: `backendAdapters` is in `src/backends/all.ts` since the cli package.
   Skills: none
5. **Small rules once** (design:10, design:2, and design:6's fourth copy from the security package).
   - `src/terminal.ts`: `terminalSafe(text)` with the pattern of `cli.ts:60`. Use it in `cli.ts:59-60`, `worktrees.ts:681-686` and `project.ts:50`. The reason in the comment at `worktrees.ts:681` moves to the function.
   - `transport.ts`: `stderrTail(patterns)`, an object with `read(text)`, `text` (the last 4,096 characters) and `transient` (the first configured pattern seen, kept). Use it in `claude.ts:331-332,348-355`, `agy.ts:137-138,147-151` and `agy-acp.ts:565,567,585-589`,
     with the comment that stderr may name accounts or paths.
   - `agy-acp.ts`: `parseFenced(text)` from `:908-909`, used there and at `agy.ts:225-226`. It throws as `JSON.parse` does; the callers keep their `catch` and warning.
   - `src/runs.ts:861,869,883-888,892-896`: one local function after `installed` is known, `gateOf(state, tested)`, which builds the object. The two handshake refusals leave out `tested_version`, as now.
   → verify by `grep -c 'u2028' src/cli.ts src/worktrees.ts src/project.ts` (0 each) and `node --test` on `test/claude`, `agy`, `agy-acp`, `worktrees`, `project` and `runs` `.test.ts`, one file at a time
   Items: design:10, design:2
   Deps: 4
   Traps: `configure.ts:218` `printable()` keeps line feeds and escapes more; do not join it. Nor `jsonLine()` at `commands.ts:33`: it has the same pattern, but writes each UTF-16 unit as `\uXXXX`, because `\u{...}` is not valid JSON. `transient ??=` keeps the first match even when later text pushes it out of the tail. Claude's `onStderr` also reads the tail for
   `skipDangerousModePermissionPrompt`. The order of the refusals and the second read of the probes file (`runs.ts:867`, after the handshake) stay.
   Docs: none
   Skills: none
6. **One meaning of "missing"** (design:13). `src/run-store.ts:6-12`: export `isMissing(error: unknown)`, true for ENOENT and ENOTDIR, and use it in `readJson()`. Move `missingFile()` from `src/runs.ts:80-82` to `run-store.ts`, built on it, and use
   `isMissing` in `finishedFile()` (`runs.ts:2316`) and in the `final.md` read of `result()` (`:2291`).
   Test first, in `test/runs.test.ts`: a regular file at `runs/<id>`. `get`, `result`, `status`, `events` and `cancel` answer as for an unknown id, `finalText` stays undefined and `list` stays empty. Today the first five throw ENOTDIR.
   → verify by `node --test --test-name-pattern="file in place of a run folder|prune|orphan|reconcile" test/runs.test.ts`
   Items: design:13
   Deps: 5
   Traps: "missing" lets some code go on to delete. The paths that do so check the folder first: `sweepActive()` (`:2921-2924`), `expired()` (`:2862`) and `indexedRecords()` (`:2441`) use `lstat`.
   `batchExpired()` (`:2628`, `:2649`) does not: a file in place of a member now counts as missing instead of throwing. It still keeps the batch, because a missing member whose name is in the listing is read again and
   gives `false`. Pin that in the test: an old batch with such a member stays after `prune()`. Do not touch `clearActive()`, the lock code or the
   other ENOENT checks: the 60-odd casts stay, because each asks its own question.
   Docs: none
   Skills: none
7. **Move the prune code** (design:1). A move only, in one commit.
   - `previewSchema` with its `json` helper goes from `src/configure.ts:178-185` to `src/cleanup.ts`, which already holds the token schemas. `configure.ts` imports it, and both dynamic imports of `configure.ts` (`src/runs.ts:2455,2672-2674`) end.
   - New `src/prune.ts`: the types and `pruneFolders` (`runs.ts:58-74`), and `previewPrune`, `pruneConfirmed`, `checkPruneItem`, `pruneFileBytes`, `batchExpired`, `prune`, `pruneFiles`, `pruneRuns` and `expired` (`:2450-2653`, `:2661-2873`) as functions whose first
     argument is `store: { stateDir: string; now: () => number; retainDays: () => number }`. `this.directory` becomes `join(store.stateDir, "runs")`, `this.meta(id)` a `readJson` of that run's `meta.json`. `READ_CONCURRENCY` moves to `run-store.ts`, because both files use it.
   - `RunManager` keeps `previewPrune`, `pruneConfirmed`, `previewClaims` and `prune` with the same signatures. `prune()` and `previewClaims()` still await `this.ready` first, and `prune()` turns the options into a deadline with `this.deadline()`. `unreadableRecords()` stays.
   → verify by `diff -w <(git show HEAD:src/runs.ts | sed -n '2450,2653p;2661,2873p' | sed 's/this\.//g; s/private async/async function/') <(sed 's/store\.//g; s/export async/async/' src/prune.ts)` (before the commit; read every line that differs), then
     `node --test --test-name-pattern="prune|preview|claim|batch" test/runs.test.ts`, and `node --test` on `test/prune-claims`, `configure`, `cli` and `package` `.test.ts`, one file at a time
   Items: design:1
   Deps: 6
   Traps: `retainDays` must be called where `this.setup.config.policy.retain_days` is read today (`:2453`, `:2584`, `:2679`), not once at the start. `prune()` reads it **after** the previews are done.
   Pass the clock itself (`now: this.now`), not a wrapper: the test at `test/runs.test.ts:6211` finds the caller of the clock at a fixed line of the stack, and with a wrapper it would pass without testing the recheck. The order previews, runs, batches, cleanup previews stays.
   `prune.ts` must not import `runs.ts` or `configure.ts` (the cycle test of step 3 fails then).
   Docs: none
   Skills: none
8. **One claim sequence** (design:1). `src/prune.ts`: from `pruneFiles()` (`runs.ts:2735-2778` before the move) and `pruneRuns()` (`:2808-2854`) take one function
   `claimAndDelete(store, item, hooks): Promise<"deleted" | "kept" | "no_owner">` with `item: { id, path, claim: (uuid) => string, what: "file" | "run", recheck: (claim) => Promise<boolean>, putBack, remove }`. The order is: publish the owner; rename to the claim; `afterClaim`; recheck;
   `afterCheck`; commit; `afterCommit`; delete; release. When the recheck or the commit fails: put back, then release, or abandon when it could not be put back. When the delete fails: abandon. The callers `break` on `no_owner` and count `deleted`.
   → verify by `node --test --test-name-pattern="prune|claim|commit fails" test/runs.test.ts` and `node --test test/prune-claims.test.ts`
   Items: design:1
   Deps: 1, 7
   Traps: a failed `afterCommit` hook counts as a failed delete, as today: it is inside that `try`. The recheck of a run compares `dev` and `ino` with what was seen before the claim. Every message keeps its words (`could not claim a run to prune`,
   `could not recheck or commit file prune claim`, and so on). Tests pin only the recheck lines (step 1) and `failed to put back claim` (`test/runs.test.ts:2066`), so compare the others with the old text by eye. ENOENT on the rename is silent. `pruneConfirmed()` is not changed.
   Docs: none
   Skills: none
9. **One list function** (handed over by the cli package). `src/runs.ts` (`list()`, `select()`), `src/commands.ts` (`listFilter()`).
   The project rule itself (`inProject()` in `src/project-filter.ts`, used by `runs list`, `runs news` and `runs_list`) is already on the base branch, with its tests and docs: do not change it.
   - `runs.ts`: delete `select()`; `list()` takes `where?: (meta: Meta) => boolean`, applied with the state, backend and kind filters, so before the sort. `listFilter()` gives `--backend` and `--kind` to `list()` after checking them, and builds `where` from `--since`, `--unlabelled` and `--project`, in the order of today, so that a run another filter leaves out is not named on stderr.
   No behaviour changes, so there is no failing test to write first: the existing tests are the check. If one gap in them shows (a filter order nobody tests), pin it before the change.
   → verify by `node --test --test-name-pattern="runs list|runs news|JSON lines" test/cli.test.ts test/active.test.ts`, `node --test --test-name-pattern="list|filter" test/runs.test.ts` and `node --test --test-name-pattern="runs_list" test/server.test.ts`
   Items: none (leftover of cli step 9)
   Deps: 6
   Traps: the reads of `runs_list` stay inside `bounded()`. `runs list` names an unreadable worktree record on stderr only when no other filter already left the run out.
   Docs: none
   Skills: none
10. **Exports nobody uses** (design:17). Remove `export` from the eleven values: `ACP_PROTOCOL`, `ACP_AGENT_NAME`, `agySettingsPaths` (`agy-acp.ts:20,21,180`), `READ_TOOLS`, `claudeFailure` (`claude.ts:23,127`), `failureOf`, `execUnauthorized` (`codex.ts:139,152`), `SKILL_TEXT_LIMIT`
    (`policy.ts:662`), `patchesDir`, `journalName`, `worktreeCleanItemSchema` (`worktrees.ts:44,45,308`).
    → verify by `npx tsc --noEmit && npx tsc --noEmit -p tsconfig.test.json && npm run lint`
    Items: design:17
    Deps: 3, 4
    Traps: search `test/` and `scripts/` for each name again first: an earlier package may have started to use one.
    Docs: none
    Skills: none
11. **Skill and documentation** (features-caller:3, gap-config-lifecycle:7).
    - `skills/agent-mcp-delegate/SKILL.md:100-101`: "`how: steer` changes the turn in progress: Codex at once, Claude at its next tool result. agy, a native Codex review or a run with no turn in progress answers `unsupported`."
    - `:75`, the `route` bullet, on the same line: "`tier` (`light`, `standard` or `heavy`) says where the pick starts. To retry a failed routed run, label it first, then send the same `route` with `escalated_from: \"<its run_id>\"`: after a `model-fail` label the retry climbs to the next rung."
    - Two new bullets after it: "`dry_run: true`: run the admission checks and start nothing; no `prompt` needed." and "`fork: true` or `compact: true`, with `resume_session`: work in a copy of that session, or shorten its history first."
      Pay for them by joining lines 64-66 into one line.
    - `docs/config.md:678-679`: replace the sentence on floors with "Every change under `routing` is **loosening**, raising a floor included." `:681`: `memory_days` is 1 to 3650. `:613`: `folders` must not be an empty list.
    Test first, in `test/package.test.ts`: the delegate skill names `tier`, `escalated_from`, `dry_run`, `fork` and `compact`, each a field of the published `run_start` input schema, and does not say `Only Codex supports`.
    → verify by `node --test test/package.test.ts test/config.test.ts`
    Items: features-caller:3, gap-config-lifecycle:7
    Deps: none
    Traps: the test counts `split("\n").length <= 150`, and the file is at 150 now, so every added line needs one removed. Keep `docs/config.md` in the owner's words: the rest of its routing section is right. Do not add a safe class for floors to `safeChange()`: that is a
    feature for the owner to decide.
    Skills: none

## Not done here

- **design:16**, dropped. A record of another shape does not crash a reader: null, an array, `{}` and wrong field types were tried. Records that cannot be read are counted and logged since the lifecycle package, and unknown keys no longer fail a reply since the server
  package. A schema at the read boundary would add a zod parse for every record of every list, and could turn a record of a newer version into an unreadable one. The compiler flag gives 69 errors now, 17 of them in `routing.ts`, where the config check already guards them; none of
  those read was a reachable bug.
- **design:2**, one shared `backendGate()`: dropped, except the four literals (step 5). `gateState()` is already the shared decision. Admission asks "may it run", `agents_list` shows two fields on purpose (`docs/tools.md`), and `doctor` asks what to probe.
- **design:10**, `UnsupportedError` everywhere: dropped. In `agy-acp.ts` the error is turned into text before anyone could see its class (`:887-888`), and `doctor.ts:132` reads the prefix. Fenced JSON for Claude and Codex: dropped, both constrain their output natively. Codex's stderr is not
  scanned for transient errors, because its protocol reports them. The `version()` timeouts stay as they are.
- **design:17**, the 25 exported types and interfaces without an importer: dropped. They are gone at run time and name the arguments and results of exported functions.
- **design:14**, the Codex start refusals and the prune put-back: already tested (`test/codex.test.ts`, `test/runs.test.ts:1936-2150`).
- **design:13**, one helper for all errno casts: dropped, see the trap of step 6.
- **design:15**, the other fixed sleeps: kept, see the trap of step 2.
- **design:1**, a lighter way for `doctor` to count unreadable records than a `RunManager`: dropped; it needs the same reader and works.
- **gap-config-lifecycle:7**, points 1 and 3 (binary lookup, queued runs): already right in `docs/config.md` (`:320-322`, `:17-20`) since the other packages.

## Overlap with other packages

None is open: the other eight are merged into the base. Rebase before merging if `main` gets another change to `src/runs.ts` or `src/policy.ts`, and redo a move from the new text instead of merging it by hand.

## Tests

`npm run lint`, both `tsc --noEmit` commands, and at the end each file of `test/*.test.ts` on its own: 0 failures. The machine is shared: never the whole suite at once. Temporary folders and fake backends only.

## Rollback

Each step is one commit. Revert from the last one back: 8 needs 7, 7 needs 6, 5 and 10 need 4, 4 needs 3. Steps 1, 2, 9 and 11 can go alone. No stored file, lock or claim changes its format, so older and newer servers can share a store throughout.

## Deviations

- Step 2: the delayed write is in "a settled run keeps its result when the server stops before it is saved" (`:7129`), not in the test at `:7529`. That one passes
  today with a 700 ms delay: its write is the stop's only work and fits in 1.5 s. It still gets `PATIENT_STOP`, as `:7540` in the list says.
- Step 4: besides the imports, one line of a step 1 test changed, "a send() that rejects answers not_accepting_input" in `test/runs.test.ts`. It waited for the state `running`, but the record says so
  (`src/runs.ts:1280`) before the handle is set (`:1404`), so `send()` could answer `not_running`. It now repeats `send()` until the handle is there; the assertions are the same. It can move to the commit of step 1.
- Step 6: `finishedFile()` had two such checks; the second, on its last `readFile`, now uses `missingFile` too. The new test also pins the `final.md` read of `result()`, with a record held in memory only.
- Step 7: `pruneFileBytes()` and `expired()` take no `store`, because they use none of it. Three tests in `test/runs.test.ts` replaced the private methods `expired` and `meta` of `RunManager`, which are gone or no longer called by the prune:
  "a prune past its deadline claims nothing", "prune keeps an eligible replacement placed before the claim" and "keeps the batch when a hidden member is put back between its reads". They now wrap `readFile` or `rename` of `node:fs/promises`
  (new helper `patchFs()`, the way the `/proc` test already does it); their assertions are the same.
- Step 8: one test added, "automatic prune releases its owner after a delete, a lost claim and a put-back, and stops without an owner" in `test/runs.test.ts`. The existing tests did not notice a dropped `owner.release()` or a loop
  that went on without an owner. It also passes on the code from before the step.
- Step 10: the plan says this step has no failing test, but the work order asks for one. Added `values nobody imports are not exported` to `test/small-rules.test.ts`, which asserts the eleven names are absent from their modules. Worktree export lines are at `:46,47,310` (the plan says `:44,45,308`, which predate step 5); found by name.

## Evidence

- 1: tests only. Each branch was broken by hand, its new test failed, and the file was restored (`send()` answering the raw error; each `capFor` throw removed; the turn-status line removed; the ENOENT fallback rethrowing; each prune put-back skipped). With the code restored: the step's check 5/5, `runs.test.ts` 379/379, `policy.test.ts` 36/36, `codex.test.ts` 135 pass and 1 skipped, lint and both `tsc` clean. A first `runs.test.ts` run under load had 5 timing failures and did not finish; the rerun passed all.
- 2: with a 700 ms write delay the settled-run test failed with `running`; with the option it passes. The 19-test loop: 20 of 20 clean after one failed first iteration (load average 19; `stop with 12` counted 3 `/proc` walks, not 1); that test then passed 8 of 8 alone with the option and 8 of 8 without. `runs.test.ts` 379/379, `policy.test.ts` 36/36, `server.test.ts` 96/96, lint and both `tsc` clean.
- 3 red: `node --test test/package.test.ts` failed the new cycle test with exactly `policy.ts > probes.ts > policy.ts`, `policy.ts > git-env.ts > policy.ts` and `denials.ts > backends/agy-acp.ts > denials.ts`; `node --test test/follow.test.ts` failed its two `importGuard()` tests with `unexpected import` (19 pass, 2 fail).
- 3: the `diff` of the step shows only a blank line and `export` before `LockOwner`, `KeptRuns` and `readLockOwner`. One file at a time, 0 failures: `follow` 21, `package` 9, `policy` 36, `probes` 11, `prune-claims` 15, `orphans` 9, `process-group` 9, `denials` 5, `crash-recovery` 4, `worktrees` 144, `secrets` 55, `active` 16, `schema-check` 3, `cancel` 9, `cli` 89, `codex` 135 and 1 skipped, `agy-acp` 156, `agy` 33, `claude` 57, `offline-e2e` 17, `server` 96, `runs` 379. Two reruns under load (average 30 to 50): `agy-acp` had hit a 280 s limit of the caller with 128 passed; `runs` had one `deadline_exceeded` in "a stalled repository probe" (#176), which then passed 5 of 5 alone and in the full rerun. Lint and both `tsc` clean.
- 4 red: no test of a move can fail first. Before it, the step's `grep` printed the import from `./codex.ts` in `claude.ts:13`, `agy.ts:8` and `agy-acp.ts:16`.
- 4: that `grep` now has no hit. The `diff` of the moved lines shows two blank lines and the reworded comment; the rest of `codex.ts` differs only in its imports. One file at a time, 0 failures: `package` 9, `codex` 135 and 1 skipped, `claude` 57, `agy` 33, `agy-acp` 156, `crash-recovery` 4, `orphans` 9, `offline-pins` 5, `runs` 379. The first `runs` run had 1 failure, a race in a step 1 test that also failed 1 of 10 alone (see Deviations): with a delayed start the old test failed and the new one passes; with `send()` answering the raw error the new one fails; then 20 of 20 alone and the full rerun. Lint and both `tsc` clean.
- 5: `test/small-rules.test.ts` (new) failed first: `agy-acp.ts` exported no `parseFenced`. Then `grep -c 'u2028'` on `cli.ts`, `worktrees.ts` and `project.ts` gave 0 each. One file at a time, 0 failures: `small-rules` 3, `package` 9, `follow` 21, `cli` 89, `configure` 22, `project` 9, `worktrees` 144, `claude` 57, `agy` 33, `agy-acp` 156, `codex` 135 and 1 skipped, `runs` 379. Lint and both `tsc` clean.
- 6 red: `node --test --test-name-pattern="file in place of a run folder" test/runs.test.ts` failed with `ENOTDIR` for `get`, `result`, `status`, `events` and `cancel`; `finalText` and `diffText` were already undefined.
- 6: the step's check 58/58. Broken by hand and restored: without the second read in `batchExpired()` the new test counts 1 batch to prune, not 0; with only ENOENT at the `final.md` read it throws `ENOTDIR`. One file at a time, 0 failures: `active` 16, `package` 9, `follow` 21, `project` 9, `prune-claims` 15, `crash-recovery` 4, `cli` 89, `runs` 380 (second run). The first `runs` run had 1 failure under load (average 20 to 25), "cancel lets the graceful cancel run before signalling the group". It is a race in the test, not from this step: alone it failed 1 of 20, and 1 of 60 in a copy with the old ENOENT-only check. The record says `running` (`src/runs.ts:1273`) before the backend starts (`:1396`), so an early cancel starts nothing and the test's `cancel` is never called. The test is unchanged. Lint and both `tsc` clean.
- 7 red: no test of a move can fail first. After it, the three tests named under Deviations failed until their hooks were moved, because they replaced private methods.
- 7: the step's `diff -w` shows only signatures, the `store` argument, `retainDays()`, `readJson` for `meta()`, a local `directory`, the ended dynamic imports with their comment, and the `ready` and `deadline()` lines of `prune()`, which stay in `runs.ts`. The step's pattern: 61/61. Broken by hand in a copy, one at a time: the inode recheck of the automatic and of the confirmed prune, the deadline check in the run loop and the recheck of a claimed file each fail the matching tests, the clock test at "swapped for a fresh one" included. Without the second member read only the step 6 test fails; the "put back between its reads" test passes then, as it does with the same break at HEAD. One file at a time, 0 failures: `runs` 380, `package` 9, `cleanup` 13, `prune-claims` 15, `configure` 22, `cli` 89, `active` 16, `follow` 21, `worktrees` 144, `server` 96. `crash-recovery` had 1 failure in its first run under load (average 22): `ENOTEMPTY` when the test's own cleanup removed the temporary folder, which it does before it closes the servers; then 10 of 10 alone (4 tests each). Lint and both `tsc` clean.
- 8 red: no test of this step can fail first. In a copy, the new helper was broken in 14 ways, one at a time: put-back skipped, recheck ignored, commit skipped, `release()` in place of `abandon()` (failed put-back, failed delete), a failed delete or a lost claim counted, each `release()` dropped (three), no inode check, no stop without an owner, `afterClaim` after the recheck, commit before `afterCheck`. Ten failed the existing prune tests; the other four (the dropped releases and the missing stop) fail the new test.
- 8: the helper and both old copies were compared by eye: same order and same messages. The step's pattern: 50/50. One file at a time, 0 failures: `prune-claims` 15, `package` 9, `cleanup` 13, `cli` 89, `runs` 381. Lint and both `tsc` clean.
- 9: no behaviour change, so no red. One gap pinned first and passing before the change: a run left out by `--backend`, `--kind`, `--state` or `--since` is not named on stderr. After it the step's three patterns passed (12, 13, 3), `runs` 381/381, `cli` 89/89, `active` 16/16; lint and both `tsc` clean.

- 10 red: `node --test --test-name-pattern="not exported" test/small-rules.test.ts` before the change failed: `../src/backends/agy-acp.ts still exports ACP_PROTOCOL` (0 pass, 1 fail)
- 10: `npm run lint`, `npx tsc --noEmit` and `npx tsc --noEmit -p tsconfig.test.json` exit 0; one file at a time: agy-acp 156 pass, claude 57, codex 135, policy 36, worktrees 144, small-rules 4; 0 fail in all
- 11: red first: the new test in `test/package.test.ts` ("the delegate skill names only run_start fields that exist, ...") failed on `` `tier[`:]`` `` (the skill named no such field). Then the skill's route, dry_run, fork and compact lines, the steer line, and the three `docs/config.md` sentences (`folders`, floors, `memory_days`) were changed as the step says; the field names are in the `run_start` input schema. `SKILL.md` is 148 lines (limit 150). The step's check: `test/package.test.ts` 10 of 10, `test/config.test.ts` 25 of 25, one file at a time; lint and both `tsc` exit 0.

## Review triage

None yet.
- claude-diff r1: 1 findings
- claude-diff r1 F1 The comment above `current()` became untrue in step 7. It says "recovery, prune and labels need what the disk says, so they use meta()", but the prune no longer calls `RunManager.meta()`. Nothing breaks at run time. => fixed (review fixes commit)
- claude-diff r2: 0 findings
- codex-diff r1: not obtained (quota_exhausted until 2026-12-27 16:23)
