---
status: draft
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
- The verdict still fails any `denied_actions`, for example an MCP call
  blocked by the allowlist.
- Read-only runs still fail with `modified_workspace`, `head_moved` or
  `branch_changed`.

**Rule A5 is amended.** For agy, "read-only" now means plan mode plus
agent-mcp's workspace checks, not a permission prompt. Codex (read-only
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

- **Writes outside the repository.** A read-only agy run can now write
  to ignored files, files outside the repository, push, or call the
  network. agent-mcp notices none of these (`docs/security.md`, "What is
  not protected"). The owner accepted this, as for `agy-review` (#2812).
- **Writes inside the repository** are noticed after the fact: the run
  fails with `modified_workspace`. They are not undone.
- **agy changes plan mode.** If a future agy lets plan mode edit files,
  the workspace checks still catch edits inside the repository.

## Verification

- `npm run check`. Tests assert that `review` and `ask` include
  `--dangerously-skip-permissions` after `--mode plan`, whatever the
  role, and that `implement` keeps its current rules.
- Live: `agent-mcp run --backend agy --kind ask --role reviewer` in a
  scratch repository with a prompt that needs `find`. It finishes
  `succeeded` with a non-empty answer.
- Live: a read-only agy run asked to `touch` a file in the repository
  ends `failed: modified_workspace`.
