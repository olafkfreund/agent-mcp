---
status: approved
issue: 140
author: olafkfreund
---

# Intent: resume_session can be parsed as a CLI option

## Problem

`resume_session` accepts any non-empty string (`src/run-schemas.ts:14`, `:43`), and every backend puts it on
its command line: Codex exec right after `exec resume` and before agent-mcp's own flags
(`src/backends/codex.ts:577`), Claude after `--resume` (`src/backends/claude.ts:195`), agy print after
`--conversation` (`src/backends/agy.ts:122`). A value that starts with `-`, such as
`--dangerously-bypass-approvals-and-sandbox`, can be read by the CLI as an option. That could undo the run's
sandbox or permission policy, which agent-mcp promises the caller can't change.

## Proposed outcome

- **O1.** A `resume_session` that is not session-id shaped (starts with `-`, has whitespace or control
  characters, or is over 128 characters) is refused before any backend starts, with a fixed reason.
- **O2.** Codex exec passes the session id after an end-of-options marker, so even a valid id is never read
  as an option.
- **O3.** Resuming with real ids still works on all three backends: Codex (app-server and exec), Claude, agy
  (ACP and print).
- **O4.** `npm run check` passes; no other request field changes.

## Affected users and systems

agent-mcp's request validation and the Codex, Claude and agy adapters; any caller that resumes runs. p620 and
razer at the next bump.

## Constraints

- Security fix: no weakening of any existing check.
- Real ids from all backends must pass (Codex and Claude use UUIDs; agy uses UUIDs; Codex also accepts thread
  names, which agent-mcp never hands out).

## Open questions

None open. Owner's decisions:

1. **The shape.** Decided (owner, 2026-12-16, as proposed): `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`. This allows every id the three backends
   hand out and refuses option-like and multi-word values.
2. **The reason code.** Decided (owner, 2026-12-16, as proposed): the existing `invalid_request`, as for other malformed fields.
