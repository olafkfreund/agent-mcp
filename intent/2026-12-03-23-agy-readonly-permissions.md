---
status: approved
issue: 23
author: olafkfreund
---

# Intent: agy review and ask runs that can run shell commands

## Problem

An agy `review` or `ask` run fails as soon as agy wants a shell command that
its plan mode does not allow by itself. Reproduced on 2026-12-03 with agy
1.5.20 and agent-mcp's exact arguments: `git` and `grep` ran, `find` was
denied. agy then ended its turn with an empty reply and
`denied_actions: [{"action":"command","display_name":"Bash"}]`, and
agent-mcp failed the run with `denied_actions`.

agent-mcp never passes `--dangerously-skip-permissions` to read-only kinds
(rule A5), so in practice agy cannot be used as a reviewer. The owner wants
all three agents routable, including agy as a reviewer.

## Proposed outcome

An agy `review` or `ask` run can use the shell commands a reviewer needs and
finishes with an answer. A read-only run that changes the workspace still
fails.

## Affected users and systems

- Every agent-mcp caller that routes `review` or `ask` to agy.
- The team policy, which names agy as the diff reviewer when Codex and
  Claude implemented.
- nixos_config's `agy-review` script already runs this way
  (`--mode plan --dangerously-skip-permissions`, owner decision #2812).

## Constraints

- Owner decision (2026-12-03): option c from the issue. Read-only kinds run
  in plan mode with permissions skipped, like `agy-review`.
- `implement` stays as it is.
- The MCP allowlist must still hold. Its deny rules block calls even with
  `--dangerously-skip-permissions` (spike c).
- The verdict's workspace checks stay the backstop: `modified_workspace`,
  `head_moved`, `branch_changed`.

## Open questions

None. The owner chose option c and accepts that a read-only agy run can now
write outside the repository without agent-mcp noticing.
