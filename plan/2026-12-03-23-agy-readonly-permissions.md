---
status: approved
issue: 23
spec: spec/2026-12-03-23-agy-readonly-permissions.md
coders:
  1: claude   # a one-condition change and its tests; smaller than a handoff's re-read
  2: claude   # three short doc edits
tiers:
  1: heavy    # security: changes what a read-only agy run may do
  2: light    # documentation only
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: Claude implements every step; agy is the subject of the change
files:
  - plan/2026-12-03-23-agy-readonly-permissions.md
  - src/backends/agy.ts
  - test/agy.test.ts
  - docs/security.md
  - docs/config.md
  - CHANGELOG.md
dependencies: []
---

# Plan: agy review and ask runs that can run shell commands

## Approved decisions (from the spec; implement without reopening them)

- agy `review` and `ask` runs always get `--dangerously-skip-permissions`.
  They already run with `--mode plan`, forced by `capFor`
  (`src/policy.ts:259`).
- `implement` is unchanged: it skips permissions only when the role sets
  `permission_mode: "bypassPermissions"` and the mode is not `plan`.
- Unchanged:
  - MCP deny rules in `--settings`. They hold under skip-permissions
    (spike c). A blocked MCP call fails the tool call, not necessarily the
    run (`test/agy.test.ts:163-172`).
  - The verdict's `denied_actions`, `modified_workspace`, `head_moved` and
    `branch_changed` failures. The workspace checks apply only in a Git
    worktree and see net changes to tracked or non-ignored files, the
    index, HEAD and the branch.
- A5 is amended for agy: "read-only" means plan mode plus the workspace
  checks. Codex and Claude are unchanged.
- Accepted risk, to be documented: a read-only agy run can write ignored
  files, files outside the repository, anything when `cwd` is not a Git
  worktree, push or call the network without agent-mcp noticing. Writes to
  tracked or non-ignored files in a Git worktree fail the run after the
  fact and are not undone.

## Steps

1. **Code and tests.**
   - `src/backends/agy.ts:125-129`: replace the A5 comment and condition
     so that `!implement` also pushes `--dangerously-skip-permissions`.
     Keep the implement branch as it is. Comment:
     `// A5 (#23): review and ask run in plan mode with permissions skipped; the verdict's workspace checks are the backstop.`
   - `test/agy.test.ts:86-114`:
     - `test/agy.test.ts:77-80`: the exact-argv `ask` test (plain role)
       gets `--dangerously-skip-permissions` after
       `--disable-slash-commands` and before `--print-timeout`. That
       covers `ask` with a plain role, the deny settings and `--print=`
       last.
     - The review test (line 98) now asserts that
       `--dangerously-skip-permissions` is present and `--mode plan` is
       still set.
     - Rename the "skips permissions only for an implement role that asks"
       test so it says read-only kinds always skip. Keep both implement
       assertions (accept-edits skips only with bypass; implement with
       mode plan does not).

   → Verify by `node --test test/agy.test.ts` and `npm run check`.

   Traps: `--print=` must stay last (`test/agy.test.ts:114`). Do not touch
   `capFor`.
2. **Docs.**
   - `docs/security.md:44-53`: the agy row becomes
     `--mode plan`, permissions skipped. Replace the sentence after the
     table: agy skips permission prompts on every `review` and `ask` run,
     and on `implement` only when the role sets `bypassPermissions`. A
     read-only agy run relies on plan mode and the after-the-fact workspace
     checks, not on permission prompts. Those checks detect, but do not
     prevent, net changes to tracked or non-ignored files, the index, HEAD
     or the branch in a Git worktree.
   - `docs/security.md:111`: amend the A5 bullet the same way.
   - `docs/security.md` "What is not protected": one bullet stating that
     a read-only agy run can write ignored files, files outside the
     repository, anything when `cwd` is not a Git worktree, push or call
     the network unnoticed; edits to tracked or non-ignored files in a Git
     worktree fail the run but are not undone.
   - `docs/config.md:107-108`: `bypassPermissions` matters for `implement`
     only; review and ask always skip.
   - `CHANGELOG.md`: add `## Unreleased` above `## 0.1.0` with one entry:
     agy review and ask runs skip permission prompts, so reviewers can run
     shell commands (#23).

   → Verify by `npm run check` and reading the rendered table.

   Traps: none.
3. **Live check. Manager, no edits.** In a scratch git repository under
   the scratchpad, run the branch build (`node src/cli.ts run`):
   - `--backend agy --kind ask --role reviewer` with a prompt that needs
     `find`. Expect `succeeded` and a successful `run_command`
     `tool_result` in the run's `events.ndjson`.
   - The same, with a prompt that asks agy to create a fresh,
     non-ignored file. Record whether the file exists. If it does, expect
     `failed: modified_workspace`. If agy declines, record the check as
     inconclusive (`test/policy.test.ts:210-218` covers the verdict).

   → Record both results in the PR.

## Tests

- `npm run check`: tsc is clean and every test passes.
- The two live runs from step 3.
- CI (`node`, `nix`) is green.

## Rollback

Revert the PR. agy review and ask go back to failing on denied commands.

## Deviations

None yet.
