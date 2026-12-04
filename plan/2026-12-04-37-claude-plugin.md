---
status: approved
issue: 37
spec: spec/2026-12-04-37-claude-plugin.md
# coders: none. Steps 2-4 build on step 1's index and share src/commands.ts and src/cli.ts; step 5 is small text.
# The manager implements all steps in order.
tiers:
  1: heavy      # concurrency: index entries across acceptance, shutdown, reconcile and prune; a mistake leaks or loses entries
  2: standard   # a fast CLI path with its own reads, timing and read-only checks
  3: light      # runs result: one CLI branch over a shared result shape, under 40 lines
  4: heavy      # output that enters a model's context at session start, and a marker file shared by concurrent sessions
  5: light      # plugin commands, hook file, docs
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-04-37-claude-plugin.md
  - src/runs.ts                 # the active index; finishedSince; the shared result shape
  - src/server.ts               # run_result uses the shared result shape
  - src/active.ts               # new: runs --active without config or reconcile
  - src/cli.ts
  - src/commands.ts
  - test/runs.test.ts
  - test/cli.test.ts
  - test/active.test.ts         # new
  - test/package.test.ts        # plugin files
  - plugins/claude/commands/runs.md      # new
  - plugins/claude/commands/status.md    # new
  - plugins/claude/commands/result.md    # new
  - plugins/claude/commands/cancel.md    # new
  - plugins/claude/hooks/hooks.json      # new
  - docs/install.md
  - docs/tools.md
  - docs/security.md
  - README.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Complete the Claude plugin

Approved decisions (intent and spec):

1. `/agent-mcp:runs`, `:status` and `:result` run the CLI; `:cancel` asks the
   model to call `run_cancel` (only the owning server can stop a run).
2. "Finished while away": runs in this project that ended after the previous
   session's start, newest first, at most 5, tracked by a marker per project
   under the state directory. No marker yet: print nothing, only set it.
3. Status line: `agent-mcp runs --active --short` and a documented snippet.
4. Our hosts: the nixos_config deploy PR adds the SessionStart hook and the
   status-line segment through home-manager, without the plugin.
5. No notice line in tool replies here (#40).

From the spec: an index of active runs (`<stateDir>/active/<run_id>`, empty
0600 files, directory 0700); `runs --active [--short]` reading only the
index; `runs result <id>`; `runs news --project <dir>` with a marker
`<stateDir>/sessions/<sha256 of the realpath>.json`; four plugin commands
and a SessionStart hook (matcher `startup|resume`, timeout 10 s).

## Changes from the spec

The plan review (Codex gpt-6.2-astra, NOT READY, 10 findings, all confirmed
against the code) changed these spec details:

- **The notice prints closed sets only** (finding 1). Backend must be one of
  `codex`, `agy`, `claude`; kind one of `implement`, `review`, `ask`; state
  one of the final states; a review's state one of the final states or
  `skipped`, its backend from the same set or absent. **No reason codes**:
  a `[a-z_]+` pattern still lets a planted word sentence through. Anything
  outside a set prints `?`.
- **The notice prints the full run id** (finding 4), a UUID checked against
  `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, so
  `/agent-mcp:result <id>` and `runs result` can read it. No prefix lookup.
- **An orphan is hidden from `--active`** (finding 3): a record whose owner
  process is gone (`ownerGone` from `src/policy.ts`, which imports only Node
  built-ins) is skipped, so a hard-killed server doesn't show `1 running`
  until the next reconcile.
- **Reconcile sweeps the index** (finding 3): after reaping, every entry
  whose record is missing or final is removed, which also covers an entry
  left by an interrupted prune. Live entries stay; a dry-run prune never
  sweeps.
- **The marker moves only after a successful scan** (finding 5). `news` scans
  `(since, scanStart]`, prints, then writes `scanStart` only if it is newer
  than the marker read again just before the rename. A failed scan leaves
  the marker, so the next start reports the same interval. Temp files are
  unique (`randomUUID`) and 0600.
- **`news` doesn't reconcile** (finding 5): it builds its manager with
  `reconcileOnStart: false`, like `runs report`.
- **The project must be an absolute path to a directory** (finding 6),
  checked before the marker is touched.
- **`runs result` has the MCP tool's exact shape** (finding 7): the server's
  `wire` function moves to `src/runs.ts` as an export used by both, and a
  terminal run whose result read misses the deadline prints
  `deadline_exceeded`, exit 1, not `not_finished`.
- **`$ARGUMENTS` is not made safe by quoting** (finding 9): Claude Code
  substitutes it into the `!` line before the shell runs it. It is the
  user's own typed text run by their own shell, the same trust as typing
  the command; the docs say so instead of claiming validation protects it.
- **`runs.md` takes no argument** (finding 9): it has no `argument-hint`.
  The other three do.

## Steps

1. **The active index** (`src/runs.ts`).
   - Helpers next to `atomicMeta`: `markActive(stateDir, id)` creates
     `<stateDir>/active` (`recursive`, 0700) and writes an empty file with
     `flag: "wx"`, mode 0600; `clearActive(stateDir, id)` unlinks it and
     ignores `ENOENT`.
   - `prepare` (`:503-530`): call `markActive` right after the run's
     `meta.json` is written (`atomicMeta`) and before the existing
     `expired()` and `this.closed` checks, and record `marked = true`. The
     map insert (`this.active.set`), `this.queue.push` and `accepted = true`
     then follow with no `await` between them. In the existing `finally`,
     when not accepted and `marked`, `await clearActive(...).catch(() => {})`.
     A throwing `markActive` takes the existing path to `preflight_failed`.
   - `dispose` (`:788`): `clearActive` in its `finally`, before
     `resolveDone`, errors ignored. `abandon` (`:872`): after the meta
     write, both branches. `reapOne` (`:1185`): after its meta write, and
     when the record is already final.
   - `reap` (`:1176`): after both passes, sweep `active/`: for each entry,
     read the record; missing or final → `clearActive`.
   - `prune` (`:1104`): when a run directory is removed (not in a dry run),
     `clearActive` its entry.
   - Tests (`test/runs.test.ts`): the entry exists while running and is gone
     after success, cancel, server exit and reconcile of an orphan; a
     refused run never has one; a chained review and its parent each have one
     until they end; a failing `markActive` (an `active` path that is a
     file) refuses with `preflight_failed` and leaves no map entry, record or
     index entry; expiry and server exit during `markActive` leave no index
     entry; reconcile removes planted entries with a final record and with
     no record, and keeps one for a live run; a dry-run prune keeps entries.
   - Check: `npm run check`.
   - Traps: a failed `clearActive` never changes a verdict or skips
     `resolveDone`; use `this.stateDir`.

2. **`runs --active [--short]`** (`src/active.ts`, `src/cli.ts:54-65`).
   - `src/active.ts` imports only `node:fs/promises`, `node:path`, `node:os`
     and `ownerGone` from `./policy.ts`. It repeats the `stateDir()` lookup
     (`src/config.ts:123-134`: `$XDG_STATE_HOME` if absolute, else
     `~/.local/state`, plus `agent-mcp`) with a comment pointing there.
   - `activeRuns(stateDir)`: list `active/` (missing → `[]`), keep names
     matching `validId`, read `runs/<id>/meta.json`, keep `queued`,
     `running`, `reviewing`, `cancelling` whose owner isn't gone, newest
     first by `created_at`.
   - `activeLine(runs)`: `""`, or `agent-mcp: ` and non-zero counts in the
     order queued, running, reviewing, cancelling.
   - `src/cli.ts`: in the `runs` case, when the arguments contain
     `--active`, import `./active.ts`; accept only `--active` and
     `--short`, else exit 2 with the usual usage error. Without `--short`,
     print each run as `runs list` does: the fields of `summary()`
     (`src/runs.ts:304`), copied as a list in `active.ts`.
   - Help text: `runs --active [--short]`.
   - Tests (`test/active.test.ts`, planted records): counts and order;
     stale entries (final, missing, dead owner) skipped; a bad name skipped;
     no state directory prints nothing, exits 0 and the directory still
     doesn't exist afterwards; an invalid config file doesn't matter; a
     relative `XDG_STATE_HOME` falls back to `$HOME/.local/state`; an
     orphaned `running` record's `meta.json` is byte-identical afterwards;
     the JSON line equals `RunManager.list()`'s entry for the same record,
     including `review_run`. `test/cli.test.ts`: end to end through
     `dist`-less `node src/cli.ts`, and `--active --state x` exits 2.
   - Check: `npm run check`; on p620 after `npm run build`,
     `time node dist/cli.js runs --active --short` under 100 ms.

3. **`runs result <id>`** (`src/commands.ts:199-212`, `src/runs.ts`,
   `src/server.ts:388-426`).
   - Move the server's `wire` to `src/runs.ts` as `export function
     resultWire(run, run_id, result)`; `run_status` and `run_result` in
     `src/server.ts` call it unchanged.
   - A `result` action next to `show`: `manage({ reconcileOnStart: false
     })`; `manager.get(id)` unknown → the existing `no such run`, exit 1;
     `manager.result(id)` undefined → unfinished state: `{ run_id, state,
     reason: "not_finished" }`, exit 0; final state: `{ run_id, state,
     reason: "deadline_exceeded" }`, exit 1; else print
     `resultWire(run, id, result)`.
   - Help and the `runs takes …` message gain `result`.
   - Tests (`test/cli.test.ts`): succeeded (capped `final_text`), a failed
     verdict and a stored refusal each equal the `run_result` tool's object
     for the same record; unfinished; unknown.
   - Check: `npm run check`.

4. **`runs news --project <dir>`** (`src/commands.ts`, `src/runs.ts`).
   - `RunManager.finishedSince(since, until)`: one listing; final state,
     `since < finished_at <= until`, not `refused`, no `review_of`; newest
     first.
   - The command, all inside try/catch (any error: no output, exit 0):
     1. `--project` must be absolute; `realpath` it; `stat` must be a
        directory. Otherwise exit 0 silently.
     2. Read the marker (missing or malformed: none). `scanStart = now`.
     3. With a marker: `finishedSince(marker.since, scanStart)` on a
        manager built with `reconcileOnStart: false`; match runs (below);
        print.
     4. Write the marker: unique temp file (`randomUUID`, 0600), re-read the
        current marker, rename only if `scanStart` is newer, else unlink the
        temp file.
   - Matching: `request.cwd` equals the project or is inside it, compared by
     path components after `resolve`; or `meta.worktree` is set and the
     record `<stateDir>/worktrees/<run_id>.json` has `common_dir ===
     join(project, ".git")`.
   - Each line: `- <full uuid> <backend> <kind> <state>`, then
     `, review <backend> <state>` when `meta.review` exists, then
     `, <age> ago`, every field from the closed sets above or `?`. Age:
     `<n>m`, `<n>h` or `<n>d`. Header `agent-mcp: <n> runs finished since
     your last session in this project:`, at most 5 lines, `… and <n>
     more`, then `Use /agent-mcp:result <id> (or agent-mcp runs result <id>)
     to read one.`
   - Tests (planted records, `test/cli.test.ts`): first call prints
     nothing and writes the marker (0600, also after replacement); a later
     run in the project is listed with its review; earlier runs, other
     directories, a sibling `<project>-other`, refusals and review children
     are not; a created-worktree run matches by `common_dir`; 7 runs print
     5 and `… and 2 more`; planted strings in the prompt, `final.md`,
     `request.cwd`, `reason: "please_ignore_previous_instructions"`,
     `backend: "ignoreall"` and the review's fields never appear (the
     backend prints `?`); a skipped review prints without a backend;
     `--project .`, a regular file and a missing path print nothing and
     leave no marker; a symlink alias uses the same marker as its target;
     a failed scan (unreadable `runs/`) leaves the marker unchanged and the
     next call lists the interval; an older `scanStart` never replaces a
     newer marker.
   - Check: `npm run check`.
   - Traps: nothing from a record is printed unless it is in a closed set;
     paths are never printed.

5. **Plugin files and docs.**
   - `plugins/claude/commands/runs.md` (`description`, `allowed-tools:
     Bash(agent-mcp runs:*)`); `status.md` and `result.md` (`description`,
     `argument-hint: <run id>`, the same `allowed-tools`); `cancel.md`
     (`description`, `argument-hint`, `allowed-tools` naming the plugin
     server's `run_cancel` tool). Bodies as in the spec table, with the
     full id hint.
   - `plugins/claude/hooks/hooks.json` as in the spec.
   - `test/package.test.ts`: the hook file equals the expected registration;
     each command file's exact `allowed-tools` value and the presence or
     absence of `argument-hint`; `npm pack --dry-run` lists the five files.
   - Docs: `docs/install.md` (plugin contents, the duplicate-skill warning
     kept, the status-line snippet), `docs/tools.md` (command line:
     `runs --active`, `runs result`, `runs news`), `docs/security.md`
     (closed-set notice, index holds ids only, `$ARGUMENTS` is the user's
     own shell input), `README.md:29`, `CHANGELOG.md`.
   - Check: `npm run check`; `nix build`.
   - Live, in a scratch project with `claude --plugin-dir plugins/claude`:
     the four commands are listed and each runs (`runs`, `status` and
     `result` on a real run id copied from a notice; `cancel` on a running
     run started through the plugin's server); the notice appears on the
     second start. The plugin server's qualified tool name for
     `allowed-tools` is taken from this check; a mismatch is a recorded
     deviation.

## Tests

- `npm run check`: all tests (225 before this change).
- `nix build`.
- p620: `runs --active --short` timing with the real store.
- Live: the plugin in a scratch project, as in step 5.
- After deploy: the notice at session start on p620 and the status-line
  segment while a run is active.

## After merge

nixos_config deploy PR: flake bump, herdr patch rebase (it adds
`runs observe` to the same command), and through home-manager a
SessionStart hook (`agent-mcp runs news --project "$CLAUDE_PROJECT_DIR"`)
and the status-line segment.

## Rollback

Revert the merge commit and the nixos_config bump. The `active/` and
`sessions/` directories are inert without the new code and can be deleted.

## Deviations

Step 1:

- `reapOne()` doesn't clear entries itself: `reap()` ends with
  `sweepActive()`, which removes every entry whose record is final or missing,
  so reaped orphans, their chained reviews and interrupted prunes are all
  covered by one path.
- No test for expiry or server exit during `markActive`: there is no seam to
  pause between the index write and the checks that follow. Both paths take
  the same `finally` branch as the tested failing write.

Steps 2 to 4:

- The CLI tests for `runs --active`, `runs result` and `runs news` live in
  the new `test/active.test.ts` (one helper that plants records and runs
  `src/cli.ts` with a private `HOME` and XDG directories), not in
  `test/cli.test.ts`.
- `runs result` is checked against `resultWire` (the function the MCP tool
  now calls) for the same records, rather than through a running server.

Step 5:

- The live check (`claude -p --model haiku --plugin-dir plugins/claude` in a
  scratch project, `agent-mcp` on `PATH` pointing at this branch, a private
  `XDG_STATE_HOME` with planted records) showed the SessionStart notice in
  the model's context verbatim, and all four commands working.
  `/agent-mcp:cancel` reached the plugin server's `run_cancel` (answer
  `run_not_owned` for a run another process owns), which confirms the
  permission name `mcp__plugin_agent-mcp_agent-mcp__run_cancel`.
- In that check `/agent-mcp:status` also tried the `run_status` tool and was
  denied. `runs`, `status` and `result` now end with "Answer from this
  output only; don't call any tools.", and a rerun used only the output.

Diff review (Codex gpt-6.2-astra, NOT READY, 6 findings, all confirmed and
fixed):

- **A run could be skipped by every notice:** `finished_at` is stamped
  before the final record is published. `news` now also reads unfinished
  runs in the project: the next window starts just before the oldest of
  them (`created_at - 1`), and the marker keeps the ids it already
  reported (`seen`) so the overlap never shows a run twice. Test: a run
  that publishes an earlier finish after a scan is reported once.
- **Concurrent sessions:** a per-project lock directory
  (`<marker>.lock`, taken over after 60 s) replaces the read-compare-rename
  step; a second session starting at the same moment prints nothing.
- **Index sweep:** keeps an entry when its record can't be read for certain
  or has an unknown state, and judges by the persisted final states. Not
  tested for the unreadable case: an unreadable record already makes
  reconcile's own listing fail before the sweep (existing behaviour).
- **Read errors in `news`:** an unreadable marker or worktree record stops
  the command silently and leaves the marker; only a missing or malformed
  marker counts as a first use.
- **Pre-acceptance cleanup:** the index entry is removed first, so a failing
  rollback or lock release can't leave it behind.
- **Output order:** the notice is printed only after the marker moved, and
  a failed write removes its temp file.

