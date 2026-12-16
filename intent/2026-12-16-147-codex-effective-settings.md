---
status: approved
issue: 147
author: olafkfreund
---

# Intent: Codex effective thread settings are never checked

## Problem

`thread/start` and `thread/resume` answers report the effective cwd, approval policy, sandbox, model and
provider. agent-mcp keeps only the thread id (`src/backends/codex.ts:497`). A resumed thread could keep an
older, wider policy (or another cwd) and agent-mcp would not notice; `docs/security.md:421` asserts the resume
policy on the strength of the request alone.

## Proposed outcome

- **O1.** Before the first turn, the effective cwd, approval policy and sandbox are compared with what
  agent-mcp asked for; a wider or different value fails the run with a fixed reason.
- **O2.** The effective model and provider are recorded in the run's events for diagnosis.
- **O3.** Runs where Codex applies what was asked are unchanged; `npm run check`.

## Affected users and systems

Codex app-server path; exec is out of scope (it has no such answer). p620 and razer at the next bump.

## Constraints

A field Codex doesn't report is not treated as a mismatch.

## Open questions

None.
