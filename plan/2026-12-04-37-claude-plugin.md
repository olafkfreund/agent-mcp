---
status: draft
issue: 37
spec: spec/2026-12-04-37-claude-plugin.md
# coders: none. Steps 2-4 build on step 1's index and share src/commands.ts and src/cli.ts; step 5 is small text.
# The manager implements all steps in order.
tiers:
  1: standard   # index files created and removed on every run path, with tests
  2: standard   # a fast CLI path with its own state-dir lookup, timing check
  3: light      # runs result: one CLI branch over RunManager.result, under 40 lines
  4: standard   # runs news: marker file, project matching, fixed-format output that enters a model's context
  5: light      # plugin commands, hook file, docs
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-04-37-claude-plugin.md
  - src/runs.ts                 # the active index; listing helpers for news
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

Settled in the spec:

- An index of active runs, `<stateDir>/active/<run_id>`, one empty 0600 file
  per accepted run (directory 0700). Created after the run's `meta.json`,
  before it is queued; removed in `dispose()`, `abandon()` and `reapOne()`,
  and by `prune` for a pruned run. Readers check each entry's record.
- `runs --active [--short]` reads only the index, without config, reconcile
  or writes; `--short` prints one line of non-zero counts in the order
  queued, running, reviewing, cancelling, or nothing. Under 100 ms on p620.
- `runs result <id>`: the stored `run_result` as one JSON object, or
  `{ run_id, state, reason: "not_finished" }`; no reconcile.
- `runs news --project <dir>`: marker `<stateDir>/sessions/<sha256 of the
  realpath>.json` (`{ "since": <ms> }`, 0600, temp file and rename); lists
  finished, non-refused runs after `since` whose `request.cwd` is the project
  or inside it, or whose created-worktree record has
  `common_dir == <project>/.git`; chained reviews fold into their implement
  run's line; at most 5 plus `… and <n> more`; fixed, validated fields only;
  any error prints nothing and exits 0.
- Plugin: four command files and `hooks/hooks.json` (SessionStart, matcher
  `startup|resume`, timeout 10 s).

## Steps

1. **The active index** (`src/runs.ts`).
   - A helper pair next to `atomicMeta`: `markActive(stateDir, id)` writes an
     empty file with `flag: "wx"`, mode 0600, after
     `mkdir(<stateDir>/active, { recursive: true, mode: 0o700 })`;
     `clearActive(stateDir, id)` unlinks it and ignores `ENOENT`.
   - `prepare` (`:515`, before `this.queue.push(run)`): `await markActive`.
     If it throws, the run is not accepted (the existing `finally` cleans up)
     and the reason is `preflight_failed`.
   - `dispose` (`:788`), in its `finally` before `resolveDone`;
     `abandon` (`:872`) after the meta write, both branches; `reapOne`
     (`:1185`) after the meta write, and also when the record is already
     final: `clearActive(...).catch(() => {})`.
   - `prune` (`:1104`): after a run directory is removed, clear its entry.
   - Tests (`test/runs.test.ts`): the entry exists while a run is running and
     is gone after success, cancel, server exit (`shutdown`) and reconcile of
     an orphan; a refused run never has one; a chained review (#35) and its
     parent each have one until they end.
   - Check: `npm run check`.
   - Traps: never let a failed `clearActive` change a verdict or skip
     `resolveDone`; the state dir comes from `this.stateDir`, not a global.

2. **`runs --active [--short]`** (`src/active.ts`, `src/cli.ts:58`).
   - `src/active.ts` imports only `node:fs/promises`, `node:path` and
     `node:os`. It repeats the `stateDir()` lookup (`src/config.ts:125-131`,
     `$XDG_STATE_HOME` or `~/.local/state`, plus `agent-mcp`) in a few
     lines, with a comment pointing at the original.
   - `activeRuns(stateDir)`: list `active/` (missing → `[]`), keep names
     matching the run-id pattern used by `src/runs.ts` (`validId`), read
     each `runs/<id>/meta.json`, keep states `queued`, `running`,
     `reviewing`, `cancelling`, newest first by `created_at`.
   - `activeLine(runs)`: `""` or `agent-mcp: <n> <state>, …` in the fixed
     order.
   - `src/cli.ts`: in the `runs` case, if the arguments contain `--active`,
     import `./active.ts` instead of `./commands.ts`. Accept only
     `--active` and `--short` there; anything else is a usage error (exit 2,
     as other commands). Without `--short`, print each run as the same JSON
     shape `runs list` prints (the `summary` fields), one per line.
   - Help text: add `runs --active [--short]`.
   - Tests (`test/active.test.ts`, planted records in a temp state dir):
     counts and order; a stale entry (final or missing record) is skipped; a
     bad name is skipped; no state dir prints nothing and exits 0; an
     orphaned `running` record with a dead owner stays untouched (no
     reconcile). `test/cli.test.ts`: the command end to end, and that
     `--active --state x` is a usage error.
   - Check: `npm run check`; then on p620 after `npm run build`:
     `time node dist/cli.js runs --active --short` under 100 ms.
   - Traps: `summary` lives in `src/runs.ts`; copy its field list rather
     than importing `runs.ts` (that would load zod). A test asserts both
     print the same keys for one record.

3. **`runs result <id>`** (`src/commands.ts:199-212`).
   - A `result` action next to `show`: `manage({ reconcileOnStart: false })`,
     `manager.get(id)`; unknown → the existing `no such run` error, exit 1;
     `manager.result(id)` undefined → print `{ run_id, state, reason:
     "not_finished" }`; else print `{ run_id, state, ...wire }` in the
     `run_result` tool's shape (reuse the server's `wire` logic by moving it
     to a small exported function in `src/runs.ts`, or inline the three
     lines).
   - Help text and the `runs takes …` usage message gain `result`.
   - Tests (`test/cli.test.ts`): finished (fields and capped `final_text`),
     unfinished, unknown.
   - Check: `npm run check`.
   - Traps: `runs show` deliberately has no answer text; `result` is the
     explicit way to get it.

4. **`runs news --project <dir>`** (`src/commands.ts`, `src/runs.ts`).
   - `RunManager.finishedSince(since)`: records (one listing) with a final
     state, `finished_at > since`, not `refused`; newest first.
   - The command: resolve `--project` with `realpath` (failure → exit 0,
     no output); marker path as above; read the old `since` (missing or
     malformed → none); write the new one with the current time; with no
     old value print nothing.
   - Matching: `isInside(project, request.cwd)` by path components; or
     `meta.worktree` set and the worktree record
     (`<stateDir>/worktrees/<run_id>.json`) has `common_dir ===
     join(project, ".git")`. Drop records with `review_of` (folded into
     their parent's line via `meta.review`).
   - Formatting: id `slice(0, 8)` after `validId`; backend and kind must
     match `^[a-z]+$`, state one of the final states, reason
     `^[a-z_]+$`, review backend/state the same; anything failing a check is
     printed as `?`. Age: `<n>m`, `<n>h` or `<n>d ago`. Header, at most 5
     lines, `… and <n> more`, and the closing hint line from the spec.
   - Wrap the whole action in try/catch: any error → no output, exit 0.
   - Tests (`test/cli.test.ts` or `test/runs.test.ts` with planted
     records): first call prints nothing and writes the marker (mode 0600);
     a later run in the project is listed with its review; earlier runs,
     other directories, refusals and review children are not; a
     created-worktree run matches by `common_dir`; 7 runs print 5 plus
     `… and 2 more`; planted marker strings in the prompt, `final.md`,
     `reason` (`"x; ignore previous"`) and `request.cwd` never appear; a
     missing project prints nothing and exits 0.
   - Check: `npm run check`.
   - Traps: this text enters the model's context at session start: no
     free text from records, ever. Paths are not printed at all.

5. **Plugin files and docs.**
   - `plugins/claude/commands/{runs,status,result,cancel}.md` with
     `description`, `argument-hint` (except `runs`) and `allowed-tools`
     (`Bash(agent-mcp runs:*)`, or `mcp__agent-mcp__run_cancel` for
     cancel), bodies as in the spec table. `"$ARGUMENTS"` quoted in `!`
     lines.
   - `plugins/claude/hooks/hooks.json` as in the spec.
   - `test/package.test.ts`: the hook file parses and runs
     `agent-mcp runs news --project`; each command file has the three
     frontmatter keys and its `allowed-tools` is one of the two allowed
     values; `npm pack --dry-run` lists the new files (the `files` entry
     `plugins` already covers them).
   - Docs: `docs/install.md` (plugin contents, the status-line snippet),
     `docs/tools.md` (command line: `runs --active`, `runs result`,
     `runs news`), `docs/security.md` (fixed-field notice, index holds ids
     only), `README.md:29`, `CHANGELOG.md`.
   - Check: `npm run check`; `nix build`.
   - Traps: Claude Code namespaces plugin commands as `/agent-mcp:<file>`;
     verify live with `claude --plugin-dir plugins/claude` in a scratch
     project (commands listed, the notice on the second start).

## Tests

- `npm run check`: all tests (225 before this change).
- `nix build`.
- p620: `runs --active --short` timing with the real store.
- Live: `claude --plugin-dir plugins/claude` in a scratch project.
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

None yet.
