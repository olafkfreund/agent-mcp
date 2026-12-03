---
status: approved
issue: 33
intent: intent/2026-12-03-33-run-housekeeping.md
---

# Spec: Run housekeeping

Decisions from intent review (all suggestions accepted):

- `retain_days: 30`, where `0` keeps runs forever.
- Prune at server start and once a day, plus `agent-mcp runs prune`.
- An `agent-mcp://runs/{id}/final` resource holds the full answer.
- `diff.patch` is written when a run ends, capped at 1 MiB.
- `max_result_chars: 20000`.

## Design

### 1. Config

Two keys join `policy` in `src/config.ts:50-63`:

- `retain_days: z.int().nonnegative().default(30)`. `0` disables pruning.
- `max_result_chars: z.int().positive().default(20000)`.

Both hot-reload like the rest of the config (#29). The running
`RunManager` reads them from its current setup snapshot when it uses them,
not once at start. `docs/config.md` `## policy` documents them.

### 2. Pruning

`RunManager.prune(options?: Deadline): Promise<number>` returns how many
run directories it removed.

- **Deletes** a directory only when all of these hold:
  - its name passes `validId`, and it is a real directory (the existing
    `readdir(..., { withFileTypes: true })` with `isDirectory()` skips
    symlinks);
  - its `meta.json` parses and its `run_id` matches the directory name;
  - the state is terminal;
  - `finished_at` (or `created_at` when `finished_at` is missing) is older
    than `retain_days`.
- **Removes** with `rm(join(this.directory, id), { recursive: true })` on
  that checked path only. `rm` doesn't follow symlinks inside the
  directory.
- **Skips** runs that are queued, running or cancelling, whoever owns
  them, along with directories without a readable `meta.json` and anything
  that isn't a valid id. A deletion error for one run is logged and the
  pass continues.
- **Does nothing** when `retain_days` is `0`.
- **Concurrency.** Several servers share the store. Deleting a terminal
  run is harmless if two servers race. A run in flight is never terminal,
  so it is never touched.

When it runs:

- At server start, after `reconcile()` (`src/server.ts:636`).
- Every 24 h after that, on an unref'd timer.
- `agent-mcp runs prune` (`src/commands.ts`) runs one pass and prints
  `pruned <n> runs`. `--dry-run` prints the count without deleting.

### 3. Result size cap

`toResult` (`src/runs.ts:752-758`) is the one place every result passes
through: `run_result`, `run_start`'s inline result, a terminal
`run_status`, and the CLI. When `final_text` is longer than
`max_result_chars`:

- it is cut to that length;
- the result gets `truncated: true` and `final: "agent-mcp://runs/{id}/final"`.

`final.md` on disk keeps the full text. `structured_output` is not cut,
because its shape comes from the caller's schema. `runResult` in
`src/server.ts:37-48` gains `truncated` (literal true) and `final`
(string), both optional.

New resource `agent-mcp://runs/{id}/final`, `text/markdown`: the full
`final.md` of a finished run. Unknown runs, unfinished runs and a missing
file all give `ResourceNotFoundError`, like the existing run resources
(`src/server.ts:498-516`).

### 4. Diff

When a run ends (`src/runs.ts:571-580`), if `changed_files` is non-empty and
both snapshots are verified, agent-mcp runs
`git -C <cwd> diff --no-ext-diff --no-color -M <before.tree> <after.tree> --`
(the same trees `changedFiles` already uses, `:199-215`). The output goes
to `diff.patch` in the run directory, mode 0600.

- Output is read with a 1 MiB cap. If it was longer, the file ends with
  one line: `# agent-mcp: diff truncated at 1 MiB`.
- The result gains `diff: "agent-mcp://runs/{id}/diff"` only when the file
  was written. `runResult` gains `diff` (optional string).
- A failure to produce the diff never fails the run. The run simply has no
  `diff` field.
- New resource `agent-mcp://runs/{id}/diff`, `text/x-diff`. It returns
  `ResourceNotFoundError` when there is no file.
- The diff can contain secrets from the worktree. It stays in the private
  run directory and is only reachable through the resource, never in a
  tool reply, just like the event transcript.

### 5. Docs

- `docs/tools.md`: the two new resources, and `truncated`, `final` and
  `diff` in the `run_result` output.
- `docs/config.md`: the two policy keys.
- `docs/security.md` §10: the diff and full-answer resources hold worktree
  and child content, like the events resource.
- The `agent-mcp-delegate` skill §6: read `final` when `truncated`, and
  `diff` to review a change.
- `CHANGELOG.md` Unreleased.

## Alternatives rejected

- **Computing the diff on demand from stored tree ids.** `git gc` deletes
  unreferenced trees, and the worktree may be gone.
- **Size-based retention (a store cap in MB).** Age is simpler to reason
  about, and 530 runs are only 22 MB.
- **Capping in `server.ts` only.** The CLI would still print huge answers,
  and three handlers would each need the cap.
- **Deleting by `created_at` for every run.** A run that has been running
  for a long time could look old.
- **A systemd timer for pruning.** The server already lives as long as
  the session. A CLI command covers hosts with no long sessions.

## Risks

- **Pruning deletes a run someone still wants.** Mitigated by the 30-day
  default and `0` to disable. A dry run shows the count first.
- **A bug deletes the wrong directory.** Deletion is limited to `validId`
  names directly under the runs directory, with a real directory and
  matching `meta.json`. Tests cover a symlink, a bad name and a
  non-terminal run.
- **The diff write slows the end of every changing run.** It's one `git
  diff` between two trees, capped at 1 MiB.
- **Existing callers that read `final_text` in full** now get it cut above
  20 000 characters, with a flag and a resource to fetch the rest.
- **First start after deploy** prunes old runs. Today nothing on p620 is
  older than three days.

## Verification

- Unit tests (`test/runs.test.ts`):
  - prune removes a terminal run older than `retain_days`;
  - it keeps a recent one, a running old one, a symlinked directory, a
    bad-name directory and a directory without metadata;
  - `retain_days: 0` keeps everything;
  - a hot-reloaded `retain_days` is used on the next pass.
- `final_text` over the cap: cut, with `truncated`/`final` set; the
  resource returns the full text. Under the cap: unchanged, no flags.
- An `implement` run in a scratch git worktree that changes a file has
  `diff`, and the resource returns a unified diff containing the change. A
  run without changes has no `diff`. An over-cap diff ends with the
  marker.
- CLI: `agent-mcp runs prune --dry-run` and `prune` (`test/cli.test.ts`).
- `npm run check` and `nix build`.
- Live: `agent-mcp runs prune --dry-run` on p620 prints a count and
  deletes nothing.
