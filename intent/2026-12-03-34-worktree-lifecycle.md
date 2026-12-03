---
status: draft
issue: 34
author: olafkfreund
---

# Intent: Worktree lifecycle

## Problem

`implement` only runs in a linked git worktree that the caller made first.
The check is in `src/policy.ts:162-168`; otherwise the run is refused with
`linked_worktree_required`. That was a deliberate 0.1.0 decision
(`spec/2026-11-30-1-agent-mcp.md`, decision 4): agent-mcp didn't create
worktrees in phase 1.

The cost shows in every delegation. Before an `implement` run, the caller
must:

1. choose a path and a branch name;
2. run `git worktree add -b <branch> <path> <base>`;
3. copy or link what the project needs but git doesn't carry (`.env`,
   `node_modules`, local config);
4. pass the absolute path as `cwd`;
5. remove the worktree and branch afterwards.

Today's sessions did steps 1, 2 and 5 by hand for every task. Every caller
reimplements this, and the leftovers pile up. The roadmap metric is
"steps before `implement`: manual → 0". Tools such as workmux and
claude-squad do this for the user.

## Proposed outcome

- A caller can ask `run_start` for a new worktree instead of passing one.
  agent-mcp creates a linked worktree on a fresh branch from a base,
  prepares it, runs the `implement` there, and returns the worktree's path
  and branch with the result.
- Files the project needs, such as `.env`, are copied or linked into the
  new worktree, but only those named in the owner's own config.
- `agent-mcp worktree clean` removes worktrees agent-mcp created once they
  are merged or abandoned, never with uncommitted work.
- Every existing `implement` guarantee still holds in a created worktree:
  never on a protected branch, an empty index at the start, the lock, and
  the verdict checks.

## Affected users and systems

- agent-mcp: `src/policy.ts` (workspace checks), `src/runs.ts` (run start
  and result), `src/server.ts` (input and output schemas), `src/config.ts`
  (a new `worktrees` section), `src/commands.ts` and `src/cli.ts` (the
  `worktree clean` command), docs and skills.
- Callers: the `handoff` skill and the bundled delegate skill could drop
  their manual worktree steps.
- Disk: each worktree is a full checkout. Cleanup matters.
- p620, razer and p510 after deploy.

## Constraints

- **Security.**
  - What to copy or link, and any hook, comes from the owner's config
    only, never from the repository being worked on. A repository must not
    be able to make agent-mcp copy secrets or run commands.
  - Copying `.env` hands secrets to the child agent, so it is opt-in.
  - The worktree root is checked against `protected_paths`.
  - No path from caller input is used without the same checks `cwd` gets.
- **Policy unchanged.** A created worktree gets the same checks as one
  passed in. The base can be a protected branch such as `main`; the new
  branch never is.
- **No data loss.** `clean` never removes a worktree with uncommitted or
  unpushed-and-unmerged work, or one agent-mcp didn't create.
- **Backward compatible.** Passing your own worktree as `cwd` keeps working
  unchanged.
- **Error text** never echoes paths or caller input (security §10).

## Open questions

1. **Where do created worktrees live?** Suggestion: a configurable
   `worktrees.root`, defaulting to
   `~/.local/share/agent-mcp/worktrees/<repo>/<branch>`, outside any
   repository.
2. **Base.** Suggestion: the base is `cwd`'s current `HEAD` by default,
   with an optional `base` input (a branch or commit). `cwd` may then be
   the main checkout, because agent-mcp creates the linked worktree
   itself.
3. **Which kinds?** Suggestion: `implement` only. `review` and `ask` read
   the existing checkout.
4. **Post-create hook.** Suggestion: leave it out of this change. Copy and
   symlink cover `.env` and `node_modules` without running commands. A
   hook can follow as its own issue if needed.
5. **What `clean` removes.** Suggestion: worktrees agent-mcp created (it
   keeps a record), whose branch is merged into its base, or which are
   older than `worktrees.retain_days` with no commits and a clean tree. It
   removes the branch too when it is merged. `--dry-run` lists without
   removing.
6. **Branch name.** Suggestion: `agent/<kind>-<shortid>`, as in the issue,
   with the run id's first 8 characters.
