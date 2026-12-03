---
status: approved
issue: 23
intent: intent/2026-12-03-23-agy-readonly-permissions.md
---

# Spec: agy review and ask runs that can run shell commands

## Design

In `src/backends/agy.ts`, `review` and `ask` runs always get
`--dangerously-skip-permissions`. They are already forced into `--mode plan`
by `capFor` (`src/policy.ts:259`), so the argv for a read-only kind becomes:

```
--mode plan ... --dangerously-skip-permissions --print-timeout <n>s --print=
```

`implement` is unchanged: it skips permissions only when the role sets
`permission_mode: "bypassPermissions"` and the mode is not `plan`.

Nothing else changes:
- MCP deny rules still go in `--settings`.
- An MCP call outside the allowlist is still blocked. The tool call fails;
  the run itself may still succeed, as it does today.
- The verdict still fails any `denied_actions` agy reports.
- Read-only runs in a Git worktree still fail with `modified_workspace`,
  `head_moved` or `branch_changed`.

**Rule A5 is amended.** For agy, "read-only" now means plan mode plus
agent-mcp's after-the-fact workspace checks, not a permission prompt. Those
checks detect net changes to tracked or non-ignored files, the index, HEAD
and the branch in a Git worktree. They do not enforce read-only access. Codex (read-only
sandbox) and Claude (`--permission-mode plan`) keep vendor-enforced
read-only runs.

Evidence (agy 1.5.20, `gemini-4-neon-medium`, scratch repository,
agent-mcp's argv):

| Flags | `find`, `ls`, `cat` | `touch y.txt && echo done > z.txt` |
| --- | --- | --- |
| plan | `find` denied, empty reply | — |
| plan + skip | ran, answer returned | ran; files created |

## Alternatives rejected

- **a. A `permissions.allow` list of read-only commands.** The owner
  chose c. An allow list also has to guess every command a reviewer
  wants, and `find -delete` or `git diff --output` would still write.
- **b. Treat denials as warnings for read-only kinds.** On its own it
  turns `denied_actions` into `empty_response`, because agy still ends
  its turn.
- **Making it a role setting.** Reviewers would stay broken by default,
  and the owner wants agy routable without extra configuration.

## Risks

- **Writes agent-mcp cannot see.** A read-only agy run can now write
  ignored files, files outside the repository, or anything at all when
  its `cwd` is not a Git worktree (there is no workspace check there). It
  can also push or call the network. agent-mcp notices none of these (`docs/security.md`, "What is
  not protected"). The owner accepted this, as for `agy-review` (#2812).
- **Writes to tracked or non-ignored files in a Git worktree** are
  noticed after the fact: the run fails with `modified_workspace`. They
  are not undone.
- **agy changes plan mode.** If a future agy lets plan mode edit files,
  the workspace checks still catch edits inside the repository.

## Verification

- `npm run check`. Tests assert that `review` and `ask` include
  `--dangerously-skip-permissions` after `--mode plan`, whatever the
  role, and that `implement` keeps its current rules.
- Live: `agent-mcp run --backend agy --kind ask --role reviewer` in a
  scratch repository with a prompt that needs `find`. It finishes
  `succeeded`, and its events show a successful `run_command`.
- Live: a read-only agy run asked to create a fresh, non-ignored file. If
  the file was created, the run ends `failed: modified_workspace`. If agy
  declines, the check is inconclusive; `test/policy.test.ts` covers the
  verdict.
