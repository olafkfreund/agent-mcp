---
status: approved
issue: 34
intent: intent/2026-12-03-34-worktree-lifecycle.md
---

# Spec: Worktree lifecycle

Decisions from intent review (all suggestions accepted):

1. Created worktrees live under `worktrees.root`, default
   `~/.local/share/agent-mcp/worktrees`, at `<root>/<repo>/<branch>`.
2. The base is `cwd`'s `HEAD`, or an optional `base` input. `cwd` may be the
   main checkout.
3. `implement` only.
4. No post-create hook.
5. `agent-mcp worktree clean [--dry-run]` removes only worktrees agent-mcp
   created: merged into their base, or older than `worktrees.retain_days`
   with no commits. Never one with uncommitted work.
6. Branch `agent/<kind>-<first 8 characters of the run id>`.

## Design

### 1. Config

A new top-level `worktrees` section in `src/config.ts` (strict object,
`prefault({})`):

- `root`: `absolutePath`, default `~/.local/share/agent-mcp/worktrees`
  (`$XDG_DATA_HOME` when set). Created with mode 0700 on first use.
- `copy`: `string[]`, default `[]`. Paths relative to the source checkout's
  top level, such as `.env`.
- `symlink`: `string[]`, default `[]`. Same form, such as `node_modules`.
- `retain_days`: `z.int().nonnegative().default(7)`. How long a worktree
  with no commits is kept; `0` never removes one by age.

A `copy` or `symlink` entry must be relative, normalized, without `..`
components or a leading `-`, and not `.git` or under it. Anything else fails
config validation. `schema/config.schema.json` is regenerated and
`docs/config.md` gets a `## worktrees` section.

These lists come only from the owner's agent-mcp config. Nothing in the
repository being worked on can add to them.

### 2. Input

`runRequestSchema` (`src/runs.ts:27`) gains:

- `worktree: z.literal("new").optional()`. A literal, not a boolean, so a
  later `"reuse"` stays possible without a breaking change.
- `base: z.string().optional()`, only together with `worktree`. It must match
  `^[^\s\0-][^\s\0]*$` (no leading dash, so it can't be read as an option),
  and is passed after `--end-of-options`.

New refusals, each with fixed text and no echo of the input:

| Reason | When |
|---|---|
| `worktree_unsupported` | `worktree` with a kind other than `implement`, or `base` without `worktree` |
| `invalid_base` | `base` doesn't resolve to a commit in the repository |
| `worktree_create_failed` | `git worktree add`, a copy or a symlink failed |

`protected_path` still applies, twice: to the source `cwd` (so a worktree is
never made from a protected checkout such as `~/.config/nixos`) and to the
created path (through the existing `checkWorkspace`).

### 3. Creating the worktree

In `RunManager.prepare` (`src/runs.ts:383`), after the version gate and
`resolveCwd(request.cwd)`, and only when `worktree === "new"`, a new
`createWorktree(source, run_id, kind, base, config)` in `src/worktrees.ts`:

1. `source` must be inside a git work tree. Reads its top level and
   `--git-common-dir`.
2. Resolves the base: `rev-parse --verify --end-of-options <base>^{commit}`,
   default `HEAD`. Records the commit and, when the base names a branch
   (`--symbolic-full-name` gives `refs/heads/…` or `refs/remotes/…`), that
   ref. With no `base`, the ref is `cwd`'s current branch, if any.
3. Path: `<root>/<repo>/agent/<kind>-<short>`, where `<repo>` is the common
   dir's parent directory name reduced to `[A-Za-z0-9._-]`, and `<short>` is
   the run id's first 8 characters. Branch `agent/<kind>-<short>`.
4. Writes the record (section 5) before touching git, so a crash leaves
   something `clean` can find.
5. Runs `git -c core.hooksPath=/dev/null -c core.fsmonitor=false worktree add
   -b <branch> -- <path> <commit>` with the existing git environment (no
   `GIT_*`, `LC_ALL=C`). Hooks are off because a repository can point
   `core.hooksPath` at committed files (husky), and the intent forbids the
   repository running commands through agent-mcp.
6. Copies and links the configured files (section 4).

Then `cwd` becomes the new path and the existing `checkWorkspace` runs
unchanged: linked worktree, lock, branch not protected, empty index. If any
later preflight step refuses, `prepare`'s cleanup removes what it made:
`git worktree remove --force` and `git branch -D` (safe here: the branch
still points at the base commit and the tree holds only the copies), then
the record.

`snapshot`, the verdict, `changed_files` and the diff (#33) all run against
the new path, as for a worktree passed in.

### 4. Copy and symlink

For each entry, against `top` (the source top level, realpath) and `dest`
(the new worktree, realpath):

- The source is `top/<entry>`. Its realpath must stay inside `top`, so a
  committed symlink can't make agent-mcp read `~/.ssh` or `/run/agenix`.
  A missing source is skipped silently.
- `copy`: the source must be a regular file (`lstat` after the realpath
  check). Directories are not copied; use `symlink` for those.
- The destination must not exist (a tracked file wins and is left alone).
  Parents are created inside `dest`, and the parent's realpath must stay
  inside `dest`, so a tracked symlinked directory in the checkout can't
  redirect the write.
- `copy` uses `copyFile` with `COPYFILE_EXCL`, keeping the mode.
  `symlink` creates an absolute link to the source's realpath.

Any failure other than a missing source refuses the run with
`worktree_create_failed`.

### 5. The record

One file per created worktree, `<stateDir>/worktrees/<run_id>.json`, mode
0600 in a 0700 directory, written atomically:

```json
{ "run_id": "…", "path": "…", "branch": "agent/implement-1a2b3c4d",
  "common_dir": "…", "base_commit": "…", "base_ref": "refs/heads/main",
  "created_at": 1764720000000 }
```

It lives outside the run store, so pruning runs (#33) never loses it, and
outside the worktree, so the child agent can't edit it. `meta.json` gains
`worktree: { path, branch }`.

### 6. Result

`toResult` and the `runResult` output schema gain `worktree?: { path,
branch }` for runs that created one. `run_start`'s immediate reply carries
it too, so a caller that doesn't wait still learns where the work is. The
path is agent-mcp's own, not caller input.

### 7. `agent-mcp worktree clean [--dry-run]`

A new `worktree` command in `src/cli.ts` and `src/commands.ts`. For each
record, in `created_at` order:

1. **Gone:** the path no longer exists and `git worktree list --porcelain`
   in `common_dir` no longer lists it → delete the record only. The branch
   is kept.
2. **Skip, keep the record**, when any of these holds:
   - the path's `--git-common-dir` isn't `common_dir`, or its branch isn't
     the recorded one (someone reused or moved it);
   - its `agent-mcp.lock` is held by a live process (a run is active);
   - `git status --porcelain --untracked-files=all` isn't empty (uncommitted
     or untracked work; ignored files such as the copied `.env` don't count);
   - it is neither merged nor abandoned.
3. **Merged:** `base_ref` is set and still resolves, and the branch tip is an
   ancestor of it (`merge-base --is-ancestor`). GitHub merge commits count;
   a squash merge isn't detected and falls to the next rule or is kept.
4. **Abandoned:** the branch has no commits past `base_commit` and the record
   is older than `retain_days`.
5. **Remove:** `git worktree remove -- <path>` without `--force` (git itself
   refuses a dirty tree, a second check), then `git branch -d -- <branch>`
   (lowercase: git refuses an unmerged branch; on refusal the branch is kept
   and reported), then the record.

Output, one line per worktree, then a total:

```text
removed /home/u/.local/share/agent-mcp/worktrees/repo/agent/implement-1a2b3c4d
kept    /home/…/agent/implement-9f8e7d6c (uncommitted changes)
removed 1 worktrees
```

`--dry-run` prints `would remove` and changes nothing. It is manual only:
no timer, unlike run pruning. Paths are printed because this is the
owner's own terminal, not a tool reply.

### 8. Docs and skills

- `docs/tools.md`: the `worktree` and `base` inputs, the three refusals and
  the `worktree` result field.
- `docs/security.md`: copy and symlink rules, hooks disabled, the record,
  what `clean` will never remove.
- `docs/config.md`: the `worktrees` section.
- `skills/agent-mcp-delegate/SKILL.md`: use `worktree: "new"` instead of
  creating one by hand; run `agent-mcp worktree clean` after merging.
- `CHANGELOG.md`.
- The `handoff` skill in nixos_config follows in the deploy PR, as for #30.

## Alternatives rejected

- **A marker file in the worktree's git dir.** The child agent can rewrite
  the worktree's `.git` file to point anywhere, so `clean` would trust data
  the child controls.
- **Keeping the record in `meta.json` only.** Run pruning (#33) deletes it
  after 30 days while the worktree may still exist.
- **Worktrees inside the repository (`.worktrees/`).** They show up as
  untracked files in the main checkout and inside its tools' scans.
- **`git branch -D` or `worktree remove --force` in `clean`.** They bypass
  git's own check for unmerged or dirty work, the one guarantee the owner
  asked for.
- **Running `clean` on the daily timer.** Deleting worktrees without the
  owner asking is a bigger step than pruning run logs; it can follow once the
  manual command has been used for a while.
- **Copying directories.** `node_modules` can be gigabytes; a symlink does
  the job.
- **Detecting squash merges** (patch-id or tree comparison). Costly and
  error-prone; the owner merges with merge commits.

## Risks

- **Secrets in the child's reach.** A configured `.env` copy hands secrets to
  the child agent. Opt-in, owner config only, regular files inside the
  checkout only.
- **Disk use.** Every run makes a full checkout. Mitigated by `clean`;
  nothing is removed automatically.
- **A crash between record and `worktree add`.** The record points at a path
  that never existed: `clean` drops it under rule 1.
- **A crash after the copies, before the run starts.** The worktree has an
  untracked copied file that isn't git-ignored: `clean` keeps it forever
  (rule 2). The owner removes it by hand; rare.
- **LFS or other filter drivers** still run on checkout. They come from the
  owner's git config, not from repository content alone.
- **Hosts:** p620, razer and p510 after deploy. Nothing changes for a caller
  that doesn't pass `worktree`.

## Verification

- `npm run check` (typecheck, lint, tests) with new tests against real
  temporary git repositories:
  - `implement` with `worktree: "new"` from a main checkout on `main`
    creates `agent/implement-<short>` at the base commit, runs there, ends
    with a non-empty diff and an empty index, and returns `worktree`;
  - with `base`: a branch, a commit, an unknown ref (`invalid_base`), a value
    starting with `-` (`invalid_base`);
  - `ask` or `review` with `worktree` (`worktree_unsupported`);
  - source under `protected_paths` (`protected_path`); root under
    `protected_paths` (`protected_path`, nothing left behind);
  - a refusal after creation leaves no worktree, branch or record;
  - copy: a regular file, a missing source, a symlink escaping the checkout,
    a tracked destination, a tracked symlinked parent; symlink: a directory;
  - a repository with `core.hooksPath` pointing at a committed
    `post-checkout` hook that writes a file: the file is never written;
  - `clean`: merged (removed with branch), abandoned past `retain_days`
    (removed), with a commit and unmerged (kept), dirty or untracked (kept),
    locked by a live run (kept), not in a record (untouched), path gone
    (record dropped), `--dry-run` (nothing changes);
  - the tool input schema fixture (`UPDATE_TOOL_SCHEMAS=1`) and the config
    schema.
- `nix build`.
- Live on p620 after deploy: an `implement` with `worktree: "new"` from a
  clean `main` checkout of a scratch repository, then `agent-mcp worktree
  clean --dry-run` and `clean` after merging.
- The roadmap metric: steps before `implement` go from five (intent) to zero.
