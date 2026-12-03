---
status: draft
issue: 33
spec: spec/2026-12-03-33-run-housekeeping.md
# coders: none. Steps 2 and 3 both edit toResult, runResult and the resources, and every step builds on step 1's config, so the manager implements them in order.
tiers:
  1: heavy      # deletes directories in a store shared by several servers; a wrong check loses data
  2: standard   # local new logic in toResult plus one resource, with tests
  3: standard   # git diff at run end plus one resource, with tests
  4: light      # documentation and skill text
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-03-33-run-housekeeping.md
  - src/config.ts
  - src/runs.ts
  - src/server.ts
  - src/commands.ts
  - src/cli.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/cli.test.ts
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Run housekeeping

Approved decisions (intent and spec):

- **Config.** Two new `policy` keys: `retain_days` (default `30`; `0` keeps
  runs forever) and `max_result_chars` (default `20000`). Both hot-reload;
  `RunManager` reads them from its current setup when it uses them. Changing
  them counts as **loosening**: the existing `loosening()` classifies any
  key that `safeChange` doesn't cover that way.
- **Pruning.** A run directory is deleted only if all of these hold:
  - its name passes `validId` and it is a real directory, not a symlink;
  - its `meta.json` parses and its `run_id` equals the name;
  - its state is terminal;
  - `finished_at` (or `created_at` if that is missing) is older than
    `retain_days`.

  Deletion is `rm(join(this.directory, id), { recursive: true })`. A failure
  for one run is logged, and the pass continues. Nothing happens at
  `retain_days: 0`. Pruning runs at server start after `reconcile()`, then
  every 24 h on an unref'd timer, and on demand with `agent-mcp runs prune`
  (`--dry-run` counts only). It prints `pruned <n> runs`, or
  `would prune <n> runs` with `--dry-run`.
- **Size cap.**
  - In `toResult`, a `final_text` longer than `max_result_chars` is cut to
    that length. The result gains `truncated: true` and
    `final: "agent-mcp://runs/{id}/final"`.
  - `final.md` keeps the full text. `structured_output` isn't cut.
  - The new resource `agent-mcp://runs/{id}/final` (`text/markdown`)
    returns the full `final.md`. An unknown or unfinished run, or a missing
    file, returns `ResourceNotFoundError`.
- **Diff.**
  - When a run ends with a non-empty `changed_files` and both snapshots
    verified, agent-mcp writes the output of
    `git -C <cwd> diff --no-ext-diff --no-color -M <before.tree> <after.tree> --`
    to `diff.patch` (mode 0600).
  - Output over 1 MiB is cut, and the file then ends with
    `# agent-mcp: diff truncated at 1 MiB`.
  - The result gains `diff: "agent-mcp://runs/{id}/diff"` only when the file
    was written. A failure here never fails the run.
  - The new resource `agent-mcp://runs/{id}/diff` (`text/x-diff`) returns
    `ResourceNotFoundError` when there is no file. The diff never appears in
    a tool reply.

## Steps

1. **Config keys and pruning** (`src/config.ts`, `src/runs.ts`,
   `src/server.ts`, `src/commands.ts`, `src/cli.ts`).
   - `src/config.ts:50-63` `policy`: add
     `retain_days: z.int().nonnegative().default(30)` and
     `max_result_chars: z.int().positive().default(20000)`.
   - `src/runs.ts`: add `async prune(options: Partial<Deadline> & { dryRun?: boolean } = {}): Promise<number>`
     next to `reconcile` (`:858`).
     - Read `retain_days` from `this.setup.config.policy` at call time;
       return 0 if it is 0.
     - Cutoff: `this.now() - retain_days * 86_400_000`.
     - Iterate `readdir(this.directory, { withFileTypes: true })` and keep
       only `entry.isDirectory() && validId.test(entry.name)`.
     - Read `this.meta(name)`. Require `meta?.run_id === name`, a terminal
       state, and `(meta.finished_at ?? meta.created_at) < cutoff`.
     - Unless `dryRun`, call `rm(join(this.directory, name), { recursive: true, force: true })`.
     - Catch per entry: log and continue. Return the count.
     - Bound the pass by the deadline the same way `records()` is.
   - `src/server.ts:636`: after
     `void manager.reconcile().catch(log);`, chain
     `.then(() => manager.prune())`. Also start
     `setInterval(() => void manager.prune().catch(log), 86_400_000).unref()`,
     cleared on server close if there is a close hook; otherwise unref is
     enough.
   - `src/commands.ts:163-200` `runsCommand`: add an action `prune` with an
     optional `--dry-run`. It builds the manager the same way `list` does
     and prints `pruned <n> runs` or `would prune <n> runs`. Update the
     usage error at `:186` to
     `runs takes list, show, report or prune`, and the CLI usage text in
     `src/cli.ts` if it lists `runs` actions.
   - Tests:
     - `test/runs.test.ts`:
       - an old terminal run is removed;
       - a recent terminal run, an old **running** run (write `meta.json`
         with state `running`), a symlink to a run dir, an invalid-name
         directory, a directory without `meta.json`, and a directory whose
         `meta.run_id` differs are all kept;
       - `retain_days: 0` keeps everything;
       - after `useConfig` with a smaller `retain_days`, the next pass
         uses it;
       - `dryRun` counts and deletes nothing.

       Use a fake clock (the manager's `now` option, as other tests do) to
       age runs instead of sleeping.
     - `test/cli.test.ts`: `runs prune --dry-run` prints
       `would prune 0 runs`, and `runs prune` prints `pruned 0 runs`, in an
       empty state directory.
   → verify: `npm run check`. Red first: write the "old running run is
     kept" and "symlink is kept" tests before the implementation, and run
     them against a naive version that deletes by age only, so they are
     seen to fail.
   Traps:
   - Never follow symlinks: `isDirectory()` from `withFileTypes` is false
     for one.
   - Don't use `records()`, which throws on mismatches when reporting.
   - Error text must never echo paths or caller input.

2. **Result size cap and the `final` resource** (`src/runs.ts`,
   `src/server.ts`).
   - `RunResult` (`src/runs.ts:71-75`): add `truncated?: true; final?: string`.
   - `toResult` (`:752-758`): read `max_result_chars` from
     `this.setup.config.policy`. If `final_text.length` is larger, return
     `final_text.slice(0, max)`, `truncated: true` and
     `final: \`agent-mcp://runs/${run_id}/final\``.
   - Add `async finalText(id: string): Promise<string | undefined>`: return
     the full `final.md` only when `meta(id)` is terminal; ENOENT gives
     `undefined`.
   - `src/server.ts` `runResult` (`:37-48`): add
     `truncated: z.literal(true).optional()` and `final: maybe`.
   - `src/server.ts` resources (`:498-516`): register `run-final` at
     `agent-mcp://runs/{id}/final` with `mimeType: "text/markdown"`. It
     returns `{ contents: [{ uri, mimeType, text }] }`, or throws
     `ResourceNotFoundError(uri.href)`.
   - Tests in `test/server.test.ts`:
     - with `policy.max_result_chars: 5` in the test config, a run's result
       has `final_text.length === 5`, `truncated: true` and `final`, and
       reading `final` returns the full text;
     - with the default, a short answer has no `truncated`/`final`;
     - `final` for an unknown run is not found.
   → verify: `npm run check`.
   Traps: the text fallback prints `final_text`, so it is cut too. That's
   intended. Don't cut `structured_output`.

3. **Diff at run end and the `diff` resource** (`src/runs.ts`,
   `src/server.ts`).
   - `src/runs.ts:571-580` (finish): after `files` is known, if
     `files.length && !run.before.workspace_unverified && !after.workspace_unverified`,
     call a new helper `writeDiff(cwd, before.tree, after.tree, file)`.
     - It spawns `git` with the argv from the decisions above, using the
       same env handling as `changedFiles` (`:199-215`).
     - It reads stdout up to 1 MiB, then kills the process if it is still
       writing.
     - It writes the bytes, plus the marker line if they were cut, with
       `writeFile(..., { mode: 0o600 })`.
     - It returns true on success; any error gives false and is not
       rethrown.
   - Record `has_diff: true` in `Meta` when it succeeds. `toResult` adds
     `diff: \`agent-mcp://runs/${run_id}/diff\`` when `has_diff`.
   - Add `async diffText(id)`, like `finalText`, reading `diff.patch`.
   - `src/server.ts`: `runResult` gains `diff: maybe`. Register `run-diff`
     at `agent-mcp://runs/{id}/diff` with `mimeType: "text/x-diff"`.
   - Tests:
     - `test/runs.test.ts`: an `implement` run in a scratch repo and linked
       worktree (use the existing helpers for implement runs), where the
       fake adapter changes a file, has `diff`, and `diffText` contains a
       `diff --git` header and the change;
     - a run with no change has no `diff`;
     - with a change over 1 MiB (one large file), the stored diff ends with
       the marker and is at most about 1 MiB plus the marker.
     - `test/server.test.ts`: the `diff` resource for a run without a diff
       is not found.
   → verify: `npm run check`.
   Traps:
   - `git diff` must use `--no-ext-diff` and `--no-color`, and run with the
     same `GIT_*` env cleanup as `changedFiles`.
   - Never put diff content in a tool reply or a log line.

4. **Docs and skills.**
   - `docs/config.md` `## policy` (`:156+`): `retain_days` and
     `max_result_chars`, each saying "Changes are **loosening**."
   - `docs/tools.md`:
     - the `final` and `diff` resources next to the existing run resources;
     - `truncated?`, `final?` and `diff?` in the `run_result` output;
     - `agent-mcp runs prune` wherever the CLI `runs` actions are listed.
   - `docs/security.md` §10: the `final` and `diff` resources hold child
     and worktree content, like the events resource. The diff is stored
     0600 and never put in a tool reply.
   - `skills/agent-mcp-delegate/SKILL.md` §6: if `truncated`, read `final`;
     use `diff` to review an implement run's change.
   - `CHANGELOG.md` Unreleased: one entry (#33).
   → verify: `npm run check`.

## Tests

- `npm run check` passes.
- `nix build .#default` succeeds.
- Live, with the built binary on p620:
  `agent-mcp runs prune --dry-run` prints `would prune 0 runs` and leaves
  the store untouched (directory count before = after).

## Rollback

Revert the merge commit. Runs that have already been pruned are gone.
Keep the 30-day default, or set `retain_days: 0` before deploying, if that
matters.

## Deviations

None yet.
