---
status: draft
issue: 34
spec: spec/2026-12-03-34-worktree-lifecycle.md
# coders: none. Every step builds on the one before (config → creation → clean all share src/worktrees.ts and the record format), so the manager implements them in order.
tiers:
  1: standard   # config schema plus path validation, with tests
  2: heavy      # copies secrets into a child's reach and creates branches; a wrong path check leaks files
  3: heavy      # deletes worktrees and branches; a wrong check loses work
  4: light      # documentation and skill text
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-03-34-worktree-lifecycle.md
  - src/config.ts
  - src/worktrees.ts            # new: create, copy/symlink, record, clean
  - src/runs.ts
  - src/server.ts
  - src/commands.ts
  - src/cli.ts
  - schema/config.schema.json   # regenerated with npm run schema
  - test/fixtures/tool-input-schemas.json   # regenerated with UPDATE_TOOL_SCHEMAS=1
  - test/configure.test.ts      # loosening table rows for the new keys
  - test/config.test.ts
  - test/worktrees.test.ts      # new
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

# Plan: Worktree lifecycle

Approved decisions (intent and spec):

- **Input.** `run_start` gains `worktree: "new"` (a literal) and `base`
  (only with `worktree`), for `implement` only. `cwd` may be the main
  checkout. `base` must match `^[^\s\0-][^\s\0]*$` and is passed after
  `--end-of-options`; the default is `cwd`'s `HEAD`.
- **Refusals**, fixed text, never echoing input:
  - `worktree_unsupported`: `worktree` on `ask`/`review`, or `base` without
    `worktree`;
  - `invalid_base`: `base` doesn't resolve to a commit;
  - `worktree_create_failed`: `git worktree add`, a copy or a symlink failed.
  - `protected_path` applies to the source `cwd` and to the created path.
- **Placement.** `<root>/<repo>/agent/<kind>-<short>`, branch
  `agent/<kind>-<short>`, `<short>` = run id's first 8 characters, `<repo>` =
  the git common dir's parent name reduced to `[A-Za-z0-9._-]`.
- **Config** `worktrees` (strict, `prefault({})`): `root` (absolute or `~/`,
  default `$XDG_DATA_HOME/agent-mcp/worktrees`, else
  `~/.local/share/agent-mcp/worktrees`), `copy: string[]`,
  `symlink: string[]`, `retain_days` (default 7, `0` = never by age). Every
  key is **loosening**. A `copy`/`symlink` entry must be relative,
  normalized, with no `..` component, no leading `-`, and not `.git` or under
  it.
- **Creation.** Write the record first, then
  `git -c core.hooksPath=/dev/null -c core.fsmonitor=false worktree add -b <branch> -- <path> <commit>`
  with the `GIT_*`-stripped env, then copy and symlink. Then `cwd` becomes the
  new path and `checkWorkspace` runs unchanged. If anything later refuses,
  remove it again: `git worktree remove --force`, `git branch -D` (the branch
  still points at the base commit), the record.
- **Copy and symlink.** Source `top/<entry>` must realpath inside `top` (the
  source checkout's top level); a missing source is skipped. `copy`: regular
  files only, `COPYFILE_EXCL`, mode kept. `symlink`: an absolute link to the
  source's realpath. The destination must not exist; its parent is created
  inside the worktree and must realpath inside it.
- **Record.** `<stateDir>/worktrees/<run_id>.json` (dir 0700, file 0600,
  atomic): `run_id, path, branch, common_dir, base_commit, base_ref?,
  created_at`. `meta.json` and the result gain `worktree: { path, branch }`.
- **Clean.** `agent-mcp worktree clean [--dry-run]`, manual only. Per record,
  oldest first:
  1. path gone and not in `git worktree list --porcelain` → drop the record;
  2. keep when the common dir or branch differs, the `agent-mcp.lock` is
     live, `git status --porcelain --untracked-files=all` isn't empty, or it
     is neither merged nor abandoned;
  3. merged: `base_ref` resolves and the branch is its ancestor;
  4. abandoned: no commits past `base_commit` and older than `retain_days`;
  5. remove with `git worktree remove -- <path>` (no `--force`), then
     `git branch -d -- <branch>` (kept and reported if git refuses), then
     the record.
  Prints `removed <path>`, `kept <path> (<why>)`, then `removed <n> worktrees`;
  `--dry-run` prints `would remove` and changes nothing.

## Steps

1. **Config section** (`src/config.ts`, `schema/config.schema.json`,
   `docs/config.md`, `test/configure.test.ts`, `test/config.test.ts`).
   - `src/config.ts`: a `worktrees` strict object next to `policy`
     (`:50-63`), added to `configSchema` with `.prefault({})`. `root` is
     `absolutePath.optional()`; the entry schema is a `name` refined by a
     `safeRelative(path)` helper (rules above).
   - `loadConfig` (`:203-206`): `worktrees.root = expand(root)` when set,
     else `join(xdg(env, "XDG_DATA_HOME", ".local/share"), "agent-mcp",
     "worktrees")`.
   - `npm run schema`.
   - `test/configure.test.ts` (`:60-95`): `add("worktrees", {}, undefined)`,
     `add("worktrees.root", "/a", "/b")`, `add("worktrees.copy", [], [".env"])`,
     `add("worktrees.symlink", [], ["node_modules"])`,
     `add("worktrees.retain_days", 7, 1)`. All loosening.
   - `docs/config.md`: `## worktrees` with one `###` per key, each ending
     "Changes are **loosening**." (`test/package.test.ts:107`).
   - `test/config.test.ts`: the default root with and without
     `XDG_DATA_HOME`; `~/` expansion; rejected entries `../x`, `/abs`,
     `a/../b`, `./a`, `-x`, `.git`, `.git/config`, `a//b`, `""`; accepted
     `.env`, `config/local.json`.
   → verify: `npm run check`.
   Traps: `test/package.test.ts` requires every schema key in
   `docs/config.md`; the loosening table test fails on any key without a row.

2. **Create the worktree in `run_start`** (`src/worktrees.ts`,
   `src/runs.ts`, `src/server.ts`, tests).
   - New `src/worktrees.ts`:
     - `createWorktree({ source, runId, kind, base, config, stateDir })`
       returning `{ path, branch, remove(): Promise<void> }`, implementing
       creation, copy/symlink and the record as decided. Its `git` helper
       copies the env rules of `src/policy.ts:121-129` (export that helper
       instead of duplicating it).
     - Errors are `PolicyError` with the three new reasons; any unexpected
       error during creation becomes `worktree_create_failed` after
       `remove()`.
     - Create `root` with `mkdir(..., { recursive: true, mode: 0o700 })`, then
       run `resolveCwd(path, config)` on the created worktree **before**
       copying anything, so a root under `protected_paths` is refused with
       nothing copied (and removed again).
   - `src/runs.ts`:
     - `runRequestSchema` (`:27`): `worktree: z.literal("new").optional()`,
       `base: z.string().refine((v) => /^[^\s\0-][^\s\0]*$/.test(v)).optional()`.
       A `base` failing the regex is `invalid_base`, not a schema error: do
       the regex check in `prepare`, and keep the schema `z.string()`.
     - `prepare` (`:424`): after `resolveCwd(request.cwd)`, if
       `request.worktree`: refuse `worktree_unsupported` unless
       `kind === "implement"`; then `created = await createWorktree(...)`
       and `cwd = created.path`. If `request.base` without `worktree`:
       `worktree_unsupported`.
     - The `finally` (`:470-475`): when not accepted, `await created?.remove()`
       after `release?.()`.
     - `Meta` and `RunResult` gain `worktree?: { path: string; branch: string }`;
       set it in `meta` (`:442`); `toResult` (`:814`) passes it through.
   - `src/server.ts`: `runResult` (`:37`) gains
     `worktree: z.strictObject({ path: text, branch: text }).optional()`.
     `UPDATE_TOOL_SCHEMAS=1 npm test` regenerates the input fixture.
   - `test/worktrees.test.ts` (real temporary repos, `{ skip: !linux }`
     like `test/runs.test.ts`):
     - creation from a main checkout on `main`: branch at the base commit,
       path under root, record fields, dir 0700 and file 0600;
     - `base`: a branch (`base_ref` `refs/heads/x`), a commit (no
       `base_ref`), unknown → `invalid_base`, `-x` → `invalid_base`;
     - copy: a regular file (mode kept); missing source skipped; a symlink
       source pointing outside the checkout → refused; a directory → refused;
       a tracked destination left untouched; a tracked symlinked parent
       directory pointing outside the worktree → refused, nothing written
       outside;
     - symlink: a directory gets an absolute link to its realpath;
     - hooks: a repo with `core.hooksPath` set to a committed directory with
       an executable `post-checkout` that writes a marker file → no marker;
     - `remove()` leaves no worktree, branch or record.
   - `test/runs.test.ts`:
     - `implement` with `worktree: "new"` against the fake backend that
       edits a file: `succeeded`, `changed_files` non-empty, the new
       worktree's index empty, `result.worktree` set, the source checkout
       unchanged;
     - `ask` with `worktree` → `worktree_unsupported`; `base` alone →
       `worktree_unsupported`;
     - source under `protected_paths` → `protected_path`, nothing created;
       `worktrees.root` under `protected_paths` → `protected_path`, no
       worktree, branch or record left;
     - a guard refusal after creation leaves no worktree, branch or record.
   - `test/server.test.ts`: `run_start` returns `worktree` on
     `run_start.result`, `run_result` and terminal `run_status.result`.
   → verify: `npm run check`.
     Red first: the hooks test and the escaping-symlink copy test, run
     against a version without `core.hooksPath=/dev/null` and without the
     realpath check, must fail.
   Traps:
   - Never follow a symlink from the repository when copying.
   - Error text never carries a path, the base or the branch.
   - `git worktree add` must get `--` before the path.
   - `cwd` stays `""` in a refusal record until resolved (`:391`); the
     created path is agent-mcp's own and may be recorded.

3. **`agent-mcp worktree clean`** (`src/worktrees.ts`, `src/commands.ts`,
   `src/cli.ts`, tests).
   - `src/worktrees.ts`: `cleanWorktrees({ stateDir, config, dryRun, now })`
     returning `{ path, outcome: "removed" | "would remove" | "kept" |
     "dropped", why? }[]`, rules 1–5 as decided. Read records with `lstat`
     (regular file), validate the JSON shape and that `run_id` equals the
     file name; skip anything else. The lock check uses
     `removeStaleLock`'s liveness logic from `src/policy.ts` without
     removing anything (export a read-only `lockLive(path)`).
   - `src/commands.ts`: a `worktree` command with action `clean` and
     `--dry-run`; usage error `worktree takes clean`. Prints the lines and
     total as decided. A store error prints
     `agent-mcp worktree clean: could not read the worktree records` and
     exits 1.
   - `src/cli.ts`: dispatch `worktree` (`:50-56`) and the help text.
   - `test/worktrees.test.ts`:
     - merged branch (merge commit into `main`) → removed with its branch;
     - no commits, older than `retain_days` → removed; younger → kept;
     - a commit not merged → kept;
     - a modified tracked file → kept; an untracked file → kept; an ignored
       file only → removed;
     - a live `agent-mcp.lock` → kept;
     - branch switched in the worktree → kept;
     - path deleted and pruned from git → record dropped, branch kept;
     - a worktree not in any record → untouched;
     - `git branch -d` refusing (branch merged into base but not into the
       main checkout's `HEAD`) → worktree removed, branch kept and reported;
     - `--dry-run` changes nothing (records, worktrees, branches identical);
     - `retain_days: 0` never removes by age.
   - `test/cli.test.ts`: an empty store prints `removed 0 worktrees` and
     `would remove 0 worktrees`; an unknown action exits 2.
   → verify: `npm run check`.
     Red first: the "commit not merged" and "untracked file" tests against a
     version that removes by age alone must fail.
   Traps:
   - Never `--force` or `-D` in clean.
   - A record is data written earlier: validate it, never trust its path
     without checking the common dir and branch.

4. **Docs and skills** (`docs/tools.md`, `docs/security.md`,
   `skills/agent-mcp-delegate/SKILL.md`, `CHANGELOG.md`).
   - `docs/tools.md`: `worktree`, `base`, the three refusals, the
     `worktree` result field, and `agent-mcp worktree clean` under the CLI
     section.
   - `docs/security.md`: copy/symlink rules, hooks off, the record, what
     clean never removes.
   - Delegate skill: prefer `worktree: "new"`; run `agent-mcp worktree
     clean` after merging.
   - `CHANGELOG.md` under Unreleased.
   → verify: `npm run check` (`test/package.test.ts` checks the skill and
   docs).

## Tests

- `npm run check`: all green.
- `nix build`.
- Live on p620 after deploy: `implement` with `worktree: "new"` from a clean
  `main` checkout of a scratch repo → non-empty diff, empty index, `worktree`
  in the result; then `agent-mcp worktree clean --dry-run` keeps it (one
  commit, unmerged), and after merging, `clean` removes it and its branch.

## Rollback

Revert the merge commit. Created worktrees stay on disk as ordinary linked
worktrees; remove them with `git worktree remove` and delete
`~/.local/state/agent-mcp/worktrees/`.

## Deviations

None yet.
