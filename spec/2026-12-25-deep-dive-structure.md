---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-structure.md
---

# Spec: one place for each rule, and tests that do not depend on the clock

Line numbers are at 9eeb71e.

## Design

### Tests first (O1, O2)

Branches without a test are pinned before anything moves: a send the backend rejects (`src/runs.ts:1885`), `capFor()` for an unknown
backend and sandbox (`src/policy.ts:617,642`), a Codex turn that ends neither completed nor with an error (`src/backends/codex.ts:690`), a
herdr wrapper that cannot be started (`codex.ts:380-384`), and a prune whose commit fails (`src/runs.ts:2753,2829`).

The stop tests are slow-machine failures by design of the product: a stop has 1.5 s, and the last 0.5 s of it is for taking runs over
(`STOP_SAVE_MS`, `TAKEOVER_MS`, `src/runs.ts:278-279`). Those limits stay. `RunManager` gets the test-only option `stopBudget`, like
`schemaLimitMs` and `unsavedRetryMs`. With `{ save: 4_000, takeover: 3_900 }` a test waits 0.1 s for a run that never saves itself, and
then has about 2 s to take it over (half of `takeover`; reviewing parents get the rest), where it has 0.25 s today. I tried this on a copy: with a final write delayed by 0.7 s the test fails today with `running` and
passes with the option.

### Modules (O3, O4)

| New or changed | Takes | From |
|---|---|---|
| `src/owner.ts` (new, `node:` imports only) | process identity, owner state, the reap lock, reading and removing a stale lock | `src/policy.ts:24-230` |
| `src/secrets.ts` | `stripSecrets()` and its pattern | `src/policy.ts:741-742,768-771` |
| `src/denials.ts` | `namesCredential()`, `tildes()` | `src/backends/agy-acp.ts:104-122` |
| `src/backends/transport.ts` (new) | `Launch`, `readLines()`, `launch()`, `outcomeOf()` and what only they use | `src/backends/codex.ts:155,317-318,323-512` |
| `src/prune.ts` (new) | the prune functions and types | `src/runs.ts:58-74,2450-2653,2661-2873` |
| `src/cleanup.ts` | `previewSchema` | `src/configure.ts:178-185` |

`acquireLock()` and `worktreeLocked()` stay in `policy.ts`, because they throw `PolicyError`. Importers change to the new module; there are no
re-exports, so a name has one home. `active.ts` then imports `states.ts`, `run-store.ts` and `owner.ts`. This spec replaces the
sentence in spec 60 that allows only the first two; the older file is not edited.

On a copy, the first two rows removed two of the three cycles, and the import guard of `test/follow.test.ts` passed with `policy.ts`
forbidden. The third row removes the third cycle. The dynamic import of `config.ts` in `policy.ts:299` stays.

`RunManager` keeps `previewPrune()`, `pruneConfirmed()`, `previewClaims()` and `prune()` as short methods, so no caller changes. The prune
functions take `{ stateDir, now, retainDays }`, where `retainDays` is a function: today `pruneConfirmed()` reads the current setting at each check and
recheck, so a policy that is reloaded to "keep" before the commit still saves the run. `prune()` reads it once, after the previews, and stays so.

### One claim sequence (O7)

`pruneFiles()` and `pruneRuns()` (`src/runs.ts:2735-2778,2808-2854`) share one helper that claims, rechecks, commits and deletes one item, and puts it
back when the recheck fails. The two callers keep their own listing, their own test of what is expired and their own words in messages.
`pruneConfirmed()` is not folded in. It takes all items or none and rolls back across them, so it would need a mode flag.

### Small rules once (O5, O6)

- `terminalSafe()` in `src/terminal.ts` replaces the copies in `cli.ts:59`, `worktrees.ts:681-686` and `project.ts:50`. `printable()` keeps its own pattern: it
  keeps line feeds and escapes more characters.
- `stderrTail(patterns)` in the transport keeps the last 4,096 characters and the first configured pattern found. The three adapters use it.
- `parseFenced()` in `agy-acp.ts` serves both agy transports. Claude and Codex have native schema output and stay strict.
- A local function in `prepareRun()` builds the `gate` details that are written out four times.
- `isMissing()` in `src/run-store.ts` (ENOENT or ENOTDIR) is used by `readJson()`, `missingFile()` and `finishedFile()`.

Reading ENOTDIR as "missing" deletes nothing new: the reconcile, the index sweep and the prune of runs each check with `lstat` that the run
folder is a folder before they read the record. The prune of batches does not, but it keeps a batch when a missing member's name is still in `runs/`.

### One project filter (O8)

`inProject()` in `src/project-filter.ts` becomes the only rule: the run's folder is in the project or in a worktree agent-mcp made of it, or
the run's own worktree record names the project. It answers `undefined` when that own record is unreadable and nothing else matched.
`runs_list` leaves such a run out, as now. `runs list` leaves it out and names it on stderr, as now. `runs news` stops silently and keeps its
marker, as now.

`RunManager.select()` goes away: `list()` takes `where`, which sees every record that passes the plain filters, before the sort and the limit.
The project check and `shows` stay lazy, from the newest run on, because `runs_list` counts the rows it could not show.

### Exports, skill and documentation (O9)

Eleven values lose an `export` that nothing uses. The skill is corrected line by line within its limit, with a test that it names the
options. `docs/config.md` gets the two limits and a plain sentence on routing changes.

## Decisions taken for the owner

1. **One output changes on purpose (O8).** `runs list --project` and `runs news` also show runs that worked in a worktree another run made. The documentation
   already says so, and `runs_list` already does it.
2. **A second one (O6):** a file in place of a run folder is "not found" instead of an internal error. Only tampering makes such a file.
3. The product's stop limits stay at 1.5 s and 0.5 s. Only tests can change them.
4. The backend gate stays in three places. Admission, `agents_list` and `doctor` ask different questions, the shared decision is already
   `gateState()`, and no input was found on which they disagree.
5. agy's `unsupported:` errors keep their prefix: they pass through a text field, where an error class is lost.
6. No schema check when records are read, and no `noUncheckedIndexedAccess`. See "Not done here" in the plan.
7. The skill does not mention `service_tier`: it can spend quota faster, and the owner should choose it.

## Alternatives rejected

- **Splitting `RunManager` further** (admission, recovery, review): these share live state. The prune code does not.
- **Re-exports in `policy.ts`** to leave the tests alone: one line instead of 15 changed import lists, but every name would have two homes.
- **An injected clock for the stop tests:** `within()` arms real timers, so a fake `now` alone does not move them.
- **Keeping the narrow project rule in the CLI** to change no output: it would keep two rules, one of which contradicts the documentation.
- **One prune helper with an "all or none" mode:** a flag that changes the rollback of code that deletes files.

## Risks

- A move that drops a line from the lock or prune code would lose data. Each move is its own commit, checked by a textual comparison
  with the old lines before the tests run.
- A bug in the shared prune helper would affect runs and files alike. The hook-driven tests cover each point of the sequence for both,
  and the commit failure is pinned before the change.
- Two versions side by side are not affected: no stored format, lock or claim name changes.

## Verification

- O1: the new tests in `test/runs.test.ts`, `test/policy.test.ts` and `test/codex.test.ts`, each seen to fail with its branch broken.
- O2: the stop tests with a delayed final write, and repeated runs of the test that failed.
- O3: the import guard in `test/follow.test.ts`, with `policy.ts` forbidden.
- O4: a new test in `test/package.test.ts` that searches `src/` for static import cycles; `grep` for adapters that import `codex.ts`.
- O5: the existing adapter, worktree and CLI tests; `grep` for the old copies.
- O6: a new test in `test/runs.test.ts` with a file at `runs/<id>`.
- O7: the comparison of the moved lines, then the prune tests in `test/runs.test.ts` and `test/prune-claims.test.ts`.
- O8: new cases in `test/cli.test.ts` and `test/active.test.ts`, and the existing `runs_list` tests.
- O9: a new assertion in `test/package.test.ts`; the documentation read against `src/config.ts`.
