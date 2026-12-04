---
status: approved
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
  - src/policy.ts              # export the git helper and the lock acquisition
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

Approved decisions (intent and spec), with the details settled in plan
review (Codex, 11 findings, all addressed below).

## Changes from the spec

Plan review found holes in the approved spec. These settle them; approving
this plan approves them:

1. **One input, not two.** `run_start` gains `worktree: string`, the base to
   branch from (`"HEAD"` for `cwd`'s `HEAD`). Present means "create a new
   worktree". This replaces `worktree: "new"` plus `base`: `run_start`'s
   published declaration is 959 of its 1,000-byte budget today
   (`test/server.test.ts:199-202`, agy drops larger tools, #17), and the two
   fields need about 1,030. One string field fits at about 990.
2. **The record is written after `git worktree add` succeeds**, not before,
   so `clean` can never drop the record of a worktree still being created.
   A crash between the two leaves an unrecorded worktree: a leak the owner
   sees under `worktrees.root`, never a deletion.
3. **A copied file must be git-ignored** in the new worktree
   (`git check-ignore -q`), else `worktree_create_failed`. Otherwise the
   pre-run snapshot (`git add -A` into a temporary index,
   `src/policy.ts:233`) writes the secret into the repository's shared
   object store, and `clean` would keep the worktree forever.
4. **"Merged" needs at least one commit past `base_commit`.** A fresh branch
   at the base tip is trivially an ancestor of its base; it falls under the
   age rule only.
5. **Ignored files are disposable.** `clean` removes a worktree whose only
   untracked content is git-ignored (copies, build output), as
   `git worktree remove` does. Untracked, unignored files keep it.
6. **`clean` takes the worktree's implement lock** (the same `agent-mcp.lock`
   and `link()` acquisition as `checkWorkspace`) before checking and holds it
   through removal, so no run can start in a worktree being removed.
7. **Placement is checked before anything is written.** The planned path is
   checked against `protected_paths` before any directory, branch or file is
   created; directories under the root are created one component at a time
   and each must be a real directory, not a symlink.

## Decisions

- **Input.** `worktree?: string` on `run_start`, `implement` only. It must
  match `^[^\s\0-][^\s\0]*$`, checked in `prepare` (not the schema), and
  is passed after `--end-of-options`. `cwd` may be the main checkout or any
  linked worktree of the repository, and must be inside a git work tree.
- **Refusals**, fixed text, never echoing input:
  - `worktree_unsupported`: `worktree` on `ask` or `review`;
  - `invalid_base`: the value fails the regex or doesn't resolve to a
    commit;
  - `worktree_create_failed`: placement exists already, `git worktree add`,
    a copy or a symlink failed;
  - `protected_path`: the source `cwd` or the planned path is protected.
- **Base.** `rev-parse --verify --end-of-options <value>^{commit}` gives
  `base_commit`. `base_ref`: for `HEAD`, `cwd`'s current branch
  (`refs/heads/<b>`), none when detached; otherwise
  `rev-parse --symbolic-full-name --end-of-options <value>` when it gives
  `refs/heads/…` or `refs/remotes/…`, else none.
- **Placement.** `<root>/<repo>/agent/<kind>-<short>`, branch
  `agent/<kind>-<short>`, `<short>` = the run id's first 8 characters,
  `<repo>` = the common dir's parent name reduced to `[A-Za-z0-9._-]`, or
  `repo` when that is empty, `.` or `..`. If the path or the branch already
  exists: `worktree_create_failed`, and nothing is rolled back because
  nothing was created.
- **Git commands** all use one exported helper from `src/policy.ts`: no
  `GIT_*`, `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0`, and secrets stripped
  (`stripSecrets`). `worktree add` adds
  `-c core.hooksPath=/dev/null -c core.fsmonitor=false`. Trust boundary:
  the owner's git config (global and the checkout's `.git/config`) is
  trusted, as for every existing implement run; committed content alone
  (hooks under `core.hooksPath`) is not. `worktree remove`, `branch -d`,
  `status` and `check-ignore` run no hooks.
- **Creation order.** Check placement → create root components → `worktree
  add -b <branch> -- <path> <base_commit>` → write the record → copy and
  symlink → `cwd` becomes the path → `checkWorkspace` unchanged (lock,
  branch, empty index).
- **Rollback**, when anything after `worktree add` refuses, before the lock
  is released: only if the branch tip is still `base_commit`, run
  `git worktree remove --force -- <path>` (the tree holds only our copies),
  `git branch -D -- <branch>`, and delete the record; otherwise keep all
  three and log a fixed line. Then release the lock (ENOENT tolerated:
  the lock lived in the removed worktree's git dir).
- **Copy.** For entry `e`: source `top/e` (`top` = the source checkout's top
  level, realpath). Missing source → skipped. Its realpath must stay inside
  `top` and not inside the common dir. Open it with
  `O_RDONLY|O_NOFOLLOW` at its realpath, `fstat` must be a regular file,
  read from that fd. Destination parents are created one component at a
  time under the worktree, each `lstat` a real directory; then
  `open(dest, O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, mode)`. A tracked
  destination already exists → left alone. Then `check-ignore` (change 3).
- **Symlink.** Source as above, any type, realpath inside `top`, not inside
  the common dir and not under `protected_paths`. An absolute link to that
  realpath; the parent rule as for copy. The child sees the live source
  (intended for `node_modules`); documented.
- **Record.** `<stateDir>/worktrees/<run_id>.json` (dir 0700, file 0600,
  temp file then `rename`): `run_id, path, branch, common_dir, base_commit,
  base_ref?, created_at`. Trusted like the run store: a same-user process
  can edit either. `meta.json` gains `worktree: { path, branch }`.
- **Result.** `worktree: { path, branch }` on `run_start`'s top-level reply
  (also while the run is still running) and in every result
  (`run_start.result`, `run_result`, terminal `run_status.result`).
- **Config** `worktrees` (strict, `prefault({})`): `root`
  (`absolutePath.optional()`; default `join(xdg(env, "XDG_DATA_HOME",
  ".local/share"), "worktrees")`, `xdg()` already appends `agent-mcp`),
  `copy` and `symlink` (`z.array(entry).default([])`), `retain_days`
  (`z.int().nonnegative().default(7)`, `0` = never by age). An entry is
  relative, normalized, no `..` component, no leading `-`, not `.git` or
  under it. Every key is **loosening**.
- **Clean.** `agent-mcp worktree clean [--dry-run]`, manual only. Per valid
  record (regular file via `lstat`, shape checked, `run_id` = file name),
  oldest first:
  1. **Gone:** path missing and not in `git worktree list --porcelain` of
     `common_dir` → drop the record; keep the branch.
  2. **Lock:** take the worktree's `agent-mcp.lock`; held → kept (`in use`).
     Everything below runs under it; the lock goes away with the worktree.
  3. **Kept** when its `--git-common-dir` differs from `common_dir`, its
     branch differs, `git status --porcelain --untracked-files=all` isn't
     empty, or any git command fails.
  4. **Merged:** at least one commit past `base_commit`, `base_ref` resolves,
     and the branch is its ancestor. **Abandoned:** no commits past
     `base_commit` and the record older than `retain_days` (`> 0`).
     Neither → kept.
  5. **Remove:** `git worktree remove -- <path>` (no `--force`), then
     `git branch -d -- <branch>` (on refusal kept and reported), then the
     record. `--dry-run` takes no lock-and-remove: it reports
     `would remove` and changes nothing.
  Output `removed <path>`, `would remove <path>`, `kept <path> (<why>)`,
  `dropped <path>`, then `removed <n> worktrees` / `would remove <n>
  worktrees`.

## Steps

1. **Config section** (`src/config.ts`, `schema/config.schema.json`,
   `docs/config.md`, `test/configure.test.ts`, `test/config.test.ts`).
   - `src/config.ts`: `worktrees` next to `policy` (`:52-66`), added to
     `configSchema` with `.prefault({})`; the entry schema is `name` refined
     by a `safeRelative()` helper.
   - `loadConfig` (`:203-206`): `worktrees.root = root ? expand(root) :
     join(xdg(env, "XDG_DATA_HOME", ".local/share"), "worktrees")`.
   - `npm run schema`.
   - `test/configure.test.ts` (`:60-95`): rows `worktrees`, `.root`,
     `.copy`, `.symlink`, `.retain_days`, all loosening.
   - `docs/config.md`: `## worktrees`, one `###` per key, each "Changes are
     **loosening**."
   - `test/config.test.ts`: default root with and without `XDG_DATA_HOME`
     (`…/agent-mcp/worktrees`, once); `~/` expansion; `retain_days` `-1` and
     `1.5` rejected; entries `../x`, `/abs`, `a/../b`, `./a`, `-x`, `.git`,
     `.git/config`, `a//b`, `""` rejected; `.env`, `config/local.json`
     accepted; `copy`/`symlink` default `[]`.
   → verify: `npm run check`.
   Traps: `test/package.test.ts:107` needs every schema key in
   `docs/config.md`; the loosening table fails on a key without a row.

2. **Create the worktree in `run_start`** (`src/policy.ts`,
   `src/worktrees.ts`, `src/runs.ts`, `src/server.ts`, tests).
   - `src/policy.ts`: export the git helper (`:123-130`) with
     `stripSecrets` applied; extract lock acquisition from `checkWorkspace`
     (`:169-188`) into exported `acquireLock(gitDir, owner)` returning the
     lock path, used by `checkWorkspace` unchanged in behaviour.
   - New `src/worktrees.ts`: `createWorktree({ source, runId, kind, base,
     config, stateDir })` → `{ path, branch, rollback(): Promise<void> }`,
     per the decisions (placement, creation order, copy, symlink, record).
   - `src/runs.ts`:
     - `runRequestSchema` (`:27`): `worktree: z.string().optional()`.
     - `prepare` (`:424`): after `resolveCwd(request.cwd)`, when
       `request.worktree !== undefined` (presence, so `""` is
       `invalid_base`): `worktree_unsupported` unless `implement`; else
       `made = await createWorktree(...)`, `cwd = made.path`.
     - `finally` (`:474-479`): when not accepted, `await made?.rollback()`
       **before** `release?.()`. `made` is a new variable; `created` already
       means the run directory (`:396`, `:451`, `:477`).
     - `Meta`, `RunResult` and `start`'s reply (`:378-380`) gain
       `worktree?: { path, branch }`; `toResult` (`:814`) passes it.
   - `src/server.ts`: `runResult` (`:37`) and the `run_start` output
     (`:76-79`) gain `worktree: z.strictObject({ path: text, branch: text
     }).optional()`. If `run_start` passes 1,000 bytes, shorten its
     description (`:373`) until the existing budget test passes.
     `UPDATE_TOOL_SCHEMAS=1 npm test` regenerates the fixture.
   - `test/worktrees.test.ts` (real temporary repos, `{ skip: !linux }`):
     - from a main checkout on `main`, `HEAD`: branch at the base commit,
       path under root, record fields, modes 0700 and 0600, `base_ref`
       `refs/heads/main`; from a detached `HEAD`: no `base_ref`;
     - `base` a branch, a remote-tracking branch (`refs/remotes/…`), a
       commit (no `base_ref`); unknown, `-x` and `""` → `invalid_base`;
     - an existing branch or path with the same name →
       `worktree_create_failed`, the existing branch and directory
       untouched;
     - root, or an intermediate directory, a symlink into a protected path
       → `protected_path`, nothing written there;
     - copy: an ignored regular file (mode kept); missing source skipped; a
       source symlink pointing outside the checkout, a directory, a file not
       ignored → refused; a tracked destination untouched; a tracked
       symlinked parent → refused, nothing written outside;
     - symlink: a directory gets an absolute link; a source inside `.git` →
       refused;
     - hooks: `core.hooksPath` set to a committed directory whose
       `post-checkout` writes a marker → no marker;
     - `rollback()` leaves no worktree, branch or record; with the branch
       moved, it keeps all three.
   - `test/runs.test.ts`:
     - `implement` with `worktree: "HEAD"` and the fake backend editing a
       file: `succeeded`, `changed_files` non-empty, the new worktree's
       index empty, `worktree` in the result, the source checkout unchanged;
     - with `wait_s: 0` and a backend held running: the immediate reply has
       `worktree`;
     - `ask` and `review` with `worktree` → `worktree_unsupported`;
     - source under `protected_paths` → `protected_path`, nothing created;
     - a guard refusal after creation leaves no worktree, branch or record,
       and the lock is gone.
   - `test/server.test.ts`: `worktree` on the `run_start` reply,
     `run_start.result`, `run_result` and terminal `run_status.result`; the
     existing budget and keyword tests pass.
   → verify: `npm run check`.
     Red first: the hooks test, the escaping-symlink copy test and the
     existing-branch test fail against a version without
     `core.hooksPath=/dev/null`, without the realpath check, and with
     rollback by name.
   Traps:
   - Never follow a repository symlink when copying; bind checks to the
     opened fd.
   - Error text never carries a path, the base or the branch.
   - `--` before every path, `--end-of-options` before every ref.
   - `cwd` stays `""` in a refusal record until resolved (`:391`).

3. **`agent-mcp worktree clean`** (`src/worktrees.ts`, `src/commands.ts`,
   `src/cli.ts`, tests).
   - `cleanWorktrees({ stateDir, config, dryRun, now })` → entries
     `{ path, outcome, why? }`, rules 1–5 as decided, using `acquireLock`.
   - `src/commands.ts`: `worktree` in `commands` (`:266`), action `clean`,
     `--dry-run`; usage `worktree takes clean`; a store error prints
     `agent-mcp worktree clean: could not read the worktree records`, exit 1.
   - `src/cli.ts`: dispatch `worktree` (`:52-59`) and the help text.
   - `test/worktrees.test.ts`:
     - one commit, merged with a merge commit into `main` → removed with its
       branch;
     - no commits, merged trivially: younger than `retain_days` → kept;
       older → removed; `retain_days: 0` → kept;
     - a commit, unmerged → kept;
     - a modified tracked file → kept; an untracked file → kept; only
       ignored files → removed;
     - a held `agent-mcp.lock` → kept; a stale one → taken, then the normal
       rules;
     - branch switched in the worktree, or a record whose `common_dir`
       differs → kept;
     - path deleted and pruned from git → record dropped, branch kept;
     - a worktree with no record → untouched; a malformed record, a
       symlinked record, a record whose `run_id` differs from its name →
       skipped;
     - `git branch -d` refusing → worktree removed, branch kept and
       reported;
     - `--dry-run`: records, worktrees and branches identical afterwards.
   - `test/cli.test.ts`: an empty store prints `removed 0 worktrees` and
     `would remove 0 worktrees`; an unknown action exits 2.
   → verify: `npm run check`.
     Red first: "commit unmerged", "untracked file" and "fresh branch
     younger than retain_days" fail against an age-or-ancestor-only version.
   Traps: never `--force` or `-D` in clean; never trust a record's path
   without the common-dir and branch checks.

4. **Docs and skills** (`docs/tools.md`, `docs/security.md`,
   `skills/agent-mcp-delegate/SKILL.md`, `CHANGELOG.md`).
   - `docs/tools.md`: `worktree`, the refusals, the `worktree` result
     field, `agent-mcp worktree clean`.
   - `docs/security.md`: the git trust boundary, hooks off, copy and
     symlink rules (copies must be ignored; symlinks expose the live
     source), the record's trust level, what clean never removes.
   - Delegate skill: prefer `worktree: "HEAD"`; run `agent-mcp worktree
     clean` after merging.
   - `CHANGELOG.md` under Unreleased.
   → verify: `npm run check`.

## Tests

- `npm run check`: all green. `nix build`.
- Live on p620 after deploy, in a scratch repo on `main`:
  1. `implement` with `worktree: "HEAD"` → `succeeded`, non-empty diff,
     empty index, `worktree` in the result;
  2. `agent-mcp worktree clean --dry-run` → kept (uncommitted changes);
  3. the owner commits in the worktree; `clean --dry-run` → kept (unmerged);
  4. merge into `main`; `clean` → removed with its branch.

## After merge

- nixos_config deploy PR: bump agent-mcp, rebase the herdr patch, and update
  the `handoff` skill to use `worktree: "HEAD"` instead of creating
  worktrees by hand.

## Rollback

Revert the merge commit. Created worktrees stay as ordinary linked
worktrees; remove them with `git worktree remove` and delete
`~/.local/state/agent-mcp/worktrees/`.

## Deviations

From the Codex diff review (7 findings, 6 fixed, 1 partly refuted):

- **Hooks and fsmonitor are off for every git command** agent-mcp runs, in
  the shared `git()` helper (`src/policy.ts`), not only for
  `worktree add`. This also tightens existing implement snapshots:
  `git add -A` could run `post-index-change`, `branch -d` could run
  `reference-transaction`.
- **Snapshots leave copied and linked paths out** (`snapshot(cwd, exclude)`,
  a `:(top,exclude,literal)` pathspec for entries that aren't ignored at
  that moment), so a child unignoring `.env` can't put it in the object
  store or `diff.patch`. `Run` keeps the list as `exclude`.
- **Rollback** now also requires that no other run holds the lock and that
  `git status` shows only the placed entries; a failed `git worktree add`
  rolls back nothing. Entries are recorded as placed before anything is
  written.
- **Placement:** the root is checked, created, resolved and checked again;
  every directory below it must be a real directory (an existing symlink
  below the root was followed before).
- **The record gains `marker`**, a UUID also written to
  `<worktree git dir>/agent-mcp-created`; `clean` checks it, the common dir
  and the branch **after** taking the lock.
- Copy opens its source with `O_NONBLOCK` (a FIFO hung creation), and the
  descriptor check also excludes the common dir.
- `gitEnv()` in `src/runs.ts` (diff capture, changed files) strips API keys.
- Not fixed: a same-user process racing a parent directory between check and
  write during copy. It could read the source file directly, so the race
  grants nothing; documented in `docs/security.md`.
