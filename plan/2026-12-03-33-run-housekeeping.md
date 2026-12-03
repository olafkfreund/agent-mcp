---
status: approved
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
  - schema/config.schema.json   # regenerated with npm run schema
  - test/configure.test.ts      # loosening table rows for the new keys
  - test/config.test.ts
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

Approved decisions (intent and spec), with the details settled in plan
review:

- **Config.**
  - Two new `policy` keys: `retain_days` (default `30`; `0` keeps runs
    forever) and `max_result_chars` (default `20000`).
  - Both hot-reload; `RunManager` reads them from its current setup when it
    uses them.
  - Changing either counts as **loosening**: no safe rule covers them, and
    the loosening table test proves it.
  - `schema/config.schema.json` is regenerated, and `docs/config.md`
    documents both keys in the same step.
- **Pruning.** A run directory is removed only if all of these hold:
  1. its name passes `validId`, and the entry is a real directory
     (`withFileTypes` `isDirectory()`, which is false for a symlink);
  2. `meta.json` inside it is a regular file (`lstat`, not a symlink) that
     parses, with `run_id` equal to the name;
  3. `state` is one of the four persisted terminal states: `succeeded`,
     `failed`, `cancelled` or `timed_out`. A missing or unknown state is
     kept;
  4. `finished_at`, or `created_at` if that is missing, is a finite number
     older than `now - retain_days * 86_400_000`. Any other value is kept;
  5. this pruner wins an **exclusive claim**: `rename` the directory to
     `.pruning-<id>-<uuid>` in the same runs directory. That name fails
     `validId`, so nothing else reads it. Then
     `rm(claimed, { recursive: true, force: true })`. Only a successful
     rename counts. When two servers race on one run, exactly one
     `rename` succeeds, so their counts sum to one.

  A failure for one run is logged without paths, and the pass continues.
  Nothing happens at `retain_days: 0`.
- **When pruning runs.**
  - At server start: `void manager.reconcile().then(() => manager.prune()).catch(log)`.
  - Every 24 h on an unref'd timer. The server calls `source.refresh()`
    first, so a `retain_days: 0` written on disk applies even if no tool
    call happened since.
  - `agent-mcp runs prune [--dry-run]`. It builds the manager with
    `reconcileOnStart: false` (as `runs report` does), so a dry run never
    changes the store. It prints `pruned <n> runs` or
    `would prune <n> runs`.
- **Size cap.**
  - In `toResult`, a `final_text` longer than `max_result_chars` is cut to
    that length. The result gains `truncated: true` and
    `final: "agent-mcp://runs/{id}/final"`.
  - `final.md` keeps the full text, and `structured_output` isn't cut.
  - The CLI is unaffected. `run` and `runs show` don't print `final_text`
    (`test/cli.test.ts:760`), so this was never a CLI issue.
- **`final` resource.** `agent-mcp://runs/{id}/final` is `text/markdown`
  and returns the full `final.md` of a terminal run, including an empty
  file. An invalid id, an unknown or unfinished run, or a missing file
  gives `ResourceNotFoundError(uri.href)`.
- **Diff.**
  - When a run ends with a non-empty `changed_files` and both snapshots
    verified, agent-mcp runs
    `git -C <cwd> diff --no-ext-diff --no-textconv --no-color -M <before.tree> <after.tree> --`
    with the same `GIT_*`-stripped env as `changedFiles`.
  - `--no-textconv` is added to the spec's argv: it stops configured
    converters from running, and only tightens what runs.
  - Capture:
    - keep at most 1,048,576 bytes of stdout. Overflow is detected on the
      first extra byte, and the child is then killed;
    - ignore stderr;
    - await the child's `close`;
    - exactly 1 MiB of output is not truncated;
    - a kill caused by truncation is success; any other non-zero exit or
      signal is failure.
  - Publishing:
    - write `diff.patch.tmp-<uuid>` with mode 0600, followed by
      `# agent-mcp: diff truncated at 1 MiB\n` if output was cut;
    - `rename` it to `diff.patch`, and only then record `has_diff: true`;
    - on any failure, delete the temp file, set no `has_diff` and don't fail
      the run.
  - The result gains `diff: "agent-mcp://runs/{id}/diff"` only when
    `has_diff`.
- **`diff` resource.** `agent-mcp://runs/{id}/diff` is `text/x-diff`, with
  the same not-found rules as `final`. A diff never appears in a tool reply
  or a log line.

## Steps

1. **Config keys and pruning** (`src/config.ts`, `schema/config.schema.json`,
   `docs/config.md`, `src/runs.ts`, `src/server.ts`, `src/commands.ts`,
   `src/cli.ts`, tests).
   - `src/config.ts:50-63` `policy`: add
     `retain_days: z.int().nonnegative().default(30)` and
     `max_result_chars: z.int().positive().default(20000)`.
   - Run `npm run schema` to regenerate `schema/config.schema.json`.
   - `test/configure.test.ts` (near `:74-77`):
     `add("policy.retain_days", 30, 7);` and
     `add("policy.max_result_chars", 20000, 10000);`. No `safe` argument,
     so both are expected to be loosening.
   - `docs/config.md` `## policy` (`:156+`): `### retain_days` and
     `### max_result_chars`, each ending "Changes are **loosening**."
     (`test/package.test.ts:107` requires every schema key there.)
   - `src/runs.ts`, next to `reconcile` (`:858`):
     `async prune(options: Partial<Deadline> & { dryRun?: boolean } = {}): Promise<number>`,
     implementing the decision's checks 1–5 in order.
     - Await `this.ready` first.
     - Use `lstat(join(dir, "meta.json")).isFile()` before reading it.
     - Accept states from the set
       `["succeeded", "failed", "cancelled", "timed_out"]` only, not
       `terminal()`.
     - Use a `Number.isFinite` timestamp.
     - In a dry run, count the candidates that pass checks 1–4 and skip
       check 5.
     - Bound the pass by the deadline the same way `records()` is
       (`:845-856`). Don't call `records()`.
   - `src/server.ts:636`: replace `void manager.reconcile().catch(log);`
     with `void manager.reconcile().then(() => manager.prune()).catch(log);`.
     Add
     `setInterval(() => { source.refresh(); void manager.prune().catch(log); }, 86_400_000).unref();`,
     using the server's existing `source`. The interval value comes from
     `ServeOptions.pruneIntervalMs`, default 86_400_000, so tests can
     shorten it.
   - `src/commands.ts:163-200` `runsCommand`: add a `prune` action with an
     optional `--dry-run`. Use
     `manage({ reconcileOnStart: false })` (as `report` does at `:177`).
     Update the usage error at `:186` to
     `runs takes list, show, report or prune`, and the help text in
     `src/cli.ts:13` and `:23`.
   - Tests in `test/runs.test.ts` (fake clock via the manager's `now`
     option):
     - **removed:** an old run in each terminal state.
     - **kept:**
       - a recent terminal run;
       - an old `running` run;
       - an old record with a missing state, and one with an unknown
         state;
       - a record whose timestamp is a string, and one with no timestamp;
       - a symlink to a run directory;
       - a run directory whose `meta.json` is a symlink;
       - a directory with an invalid name;
       - a directory without `meta.json`;
       - a record whose `run_id` differs from its directory name.
     - `retain_days: 0` keeps everything.
     - `useConfig` with a smaller `retain_days` takes effect on the next
       pass.
     - `dryRun` returns the count and changes nothing, including an orphan
       running record from a dead owner: its `meta.json` is byte-identical
       afterwards.
     - Two managers on one store and one expired run: run both passes
       concurrently, and the counts sum to 1.
   - Test in `test/server.test.ts`: with a short `pruneIntervalMs`, write
     `retain_days: 0` to the config file with no tool call in between. An
     old run planted in the store survives the next timer pass.
   - Tests in `test/cli.test.ts`:
     - an empty store prints `would prune 0 runs` and `pruned 0 runs`;
     - `--dry-run` against an orphan running record leaves its
       `meta.json` unchanged.
   → verify: `npm run check`.
     Red first: write the "old running run is kept", "symlinked meta.json is
     kept" and "two managers sum to 1" tests before implementing, and see
     them fail against a naive age-only version.
   Traps:
   - Never follow symlinks.
   - Don't use `terminal()`, because it accepts unknown states.
   - Error text and logs never carry paths or caller input.

2. **Result size cap and the `final` resource** (`src/runs.ts`,
   `src/server.ts`, tests).
   - `RunResult` (`src/runs.ts:72-76`): add `truncated?: true; final?: string`.
   - `toResult` (`:757-763`): read `max_result_chars` from
     `this.setup.config.policy` at call time. When
     `final_text.length > max`, use `final_text.slice(0, max)` and add
     `truncated: true, final: \`agent-mcp://runs/${run_id}/final\``.
   - `async finalText(id)` returns the `final.md` text for a terminal run.
     It returns `undefined` when:
     - the id fails `validId` (check it before `dir()`, which throws,
       `:283`);
     - there is no metadata, or the run isn't terminal;
     - the file is missing (ENOENT).
   - `src/server.ts` `runResult` (`:37-48`): add
     `truncated: z.literal(true).optional(), final: maybe`.
   - Register a `run-final` resource at `agent-mcp://runs/{id}/final`
     (`text/markdown`). It returns
     `{ contents: [{ uri: uri.href, mimeType, text }] }`, or throws
     `ResourceNotFoundError(uri.href)`.
   - Tests in `test/server.test.ts`:
     - **Parity** (extend the test near `:633`): with
       `policy.max_result_chars: 5`, a run whose answer is longer comes back
       cut to 5 characters, with `truncated: true` and the same `final` URI,
       on `run_start.result`, `run_result` and terminal `run_status.result`.
       `structured_output` is intact. Read the `final` resource with the
       raw `client.readResource()`, not the JSON helper at `:107`; it
       returns the full text with MIME type `text/markdown`.
     - The default cap leaves a short answer without `truncated`/`final`.
     - After `useConfig` with a different cap, the next `run_result` uses it.
     - The `final` resource for an invalid id, an unknown run, an unfinished
       run or a missing `final.md` is not found; an empty `final.md`
       returns `""`.
   → verify: `npm run check`.

3. **Diff at run end and the `diff` resource** (`src/runs.ts`,
   `src/server.ts`, tests).
   - `src/runs.ts`: add a helper `captureDiff(cwd, before, after, runDir)`
     that implements the capture and publishing decisions above, using
     `spawn` with the same env as `changedFiles` (`:199-215`). It returns
     a boolean.
   - In finish (`:571-581`), after `files` and before `run.release`, call
     it when `files.length > 0` and both snapshots are verified. Set
     `has_diff: true` on the stored meta only if it returns true.
   - `Meta` gains `has_diff?: true`. `toResult` adds
     `diff: \`agent-mcp://runs/${run_id}/diff\`` when it is set.
   - Add `async diffText(id)` with the same rules as `finalText`.
   - `src/server.ts`: `runResult` gains `diff: maybe`. Register a `run-diff`
     resource at `agent-mcp://runs/{id}/diff` (`text/x-diff`).
   - Tests:
     - `test/runs.test.ts`, with a scratch repo and linked worktree via the
       existing implement-run helpers:
       - a fake adapter that edits a file produces `diff`, and `diffText`
         has a `diff --git` header and the changed line;
       - no change produces no `diff`;
       - output of exactly 1,048,576 bytes is stored whole with no marker
         (build it by injecting a fake git, or by sizing a file so the
         diff is exactly that long; prefer a small injectable runner);
       - over-cap output is cut to 1,048,576 bytes plus the marker;
       - a git failure after partial stdout gives no `diff`, no
         `diff.patch` and no temp file;
       - the stored file has mode 0600.
     - `test/server.test.ts`:
       - reading the advertised `diff` URI through the raw
         `client.readResource()` returns that URI, `text/x-diff` and the
         changed line;
       - a run without a diff, and an invalid id, are not found.
   → verify: `npm run check`.
   Traps:
   - The env and argv must match the decision exactly, including
     `--no-textconv`.
   - Diff content never goes into a reply or a log line.

4. **Docs and skills** (light).
   - `docs/tools.md`:
     - add the `final` and `diff` resources next to the run resources
       (`:240`);
     - add `truncated?`, `final?` and `diff?` to `run_result` (`:125`);
     - list `agent-mcp runs prune [--dry-run]` with the CLI (`:263`).
   - `docs/security.md` §10 (`:102`): the `final` and `diff` resources hold
     child and worktree content, like the events resource. The diff is
     stored 0600 and never put in a tool reply.
   - `skills/agent-mcp-delegate/SKILL.md` §6: if `truncated`, read
     `final`; use `diff` to review an implement run.
   - `CHANGELOG.md` Unreleased: one entry (#33).
   → verify: `npm run check`.

## Tests

- `npm run check` passes.
- `nix build .#default` succeeds.
- Live, with the built binary on p620:
  - record the directory count and a checksum of every `meta.json`;
  - run `agent-mcp runs prune --dry-run`. It prints
    `would prune <n> runs`, with `n >= 0`;
  - the count and checksums are unchanged afterwards.

## Rollback

Revert the merge commit. Runs that were already pruned are gone. To keep
everything before deploying, set `retain_days: 0`.

## Deviations

- Step 2: the parity test doesn't assert that `structured_output` stays
  intact. The fake Claude backend in `test/server.test.ts` returns none.
  `toResult` copies `structured_output` from the stored result unchanged,
  and only `final_text` is cut.
- Step 2: the test cap is 2, not 5, because the fake answer is 3
  characters long.
- Step 3: the MCP `diff` resource test reads a planted finished-run record
  with a `diff.patch`. A live implement run in a scratch worktree is covered
  in `test/runs.test.ts` (through `diffText`).
- Step 3: the exact-cap and failure tests call the exported `captureDiff`
  with `sh -c` commands, as the injectable runner the plan preferred.
- Step 3: the no-change implement run ends `failed` (`empty_diff`), not
  `succeeded`; the test asserts that it has no `diff`.
- Codex diff review fixes (all 8 findings confirmed):
  - **Prune identity.** After claiming a run, prune re-checks the claimed
    directory: same device and inode as the one validated, and still an
    expired, finished run with the same id. Otherwise the directory is
    renamed back. The replacement race itself isn't unit-tested, because no
    hook sits between the check and the rename.
  - **Timer.** `ConfigSource.refresh(force)` bypasses the 2 s cache. The
    timer forces a reload and skips pruning while the config is invalid. It
    is tested with the default TTL, a cached check just before the edit,
    and a broken config file.
  - **Null timestamp.** `finished_at` falls back to `created_at` only when
    it is absent; `null` is kept. Tested.
  - **Dry run.** A new `RunManager` option `createStore: false` keeps a dry
    run from creating or `chmod`-ing the store. Tested on an empty home.
  - **Resources.** `final` and `diff` require a persisted terminal state, a
    matching `run_id`, and regular files (`lstat`). Tests assert a real
    not-found for an unknown state and for a symlinked `final.md`.
  - **Diff.** Publishing is allowed only on a clean exit, or on the
    function's own SIGKILL after the cut. Tested with a background writer
    that overflows after the shell exits 3.
  - **Prune errors.** A lost claim (ENOENT) is silent; other claim errors
    are logged. A run counts only after `rm` succeeds. Leftover
    `.pruning-*` claims are removed by later non-dry passes and never
    counted. Store-wide read errors become fixed messages in the CLI
    (exit 1) and the server log. Tested with an unremovable subdirectory.
  - **Docs.** A cut diff is 1 MiB of diff plus the marker line.
