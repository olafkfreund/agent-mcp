---
status: approved
issue: 67
author: olafkfreund
---

# Intent: `agent-mcp runs why <id>` and an owner-only debug log

## Problem

Two failure reasons are opaque by design, and the owner has nowhere to
read their cause:

- **`preflight_failed`.** When admission throws anything that is not a
  `PolicyError` (`src/runs.ts:915`), or when writing a refusal record
  fails (`src/runs.ts:941`), the run returns `preflight_failed`. The
  exception is dropped, and the half-created run directory is removed.
  Nothing on disk says what went wrong. The next incident leaves no
  evidence, as with the `backend_unavailable` mystery in the roadmap
  research.
- **`backend_error`.** `errorCode` (`src/runs.ts:434`) maps every
  unclassified adapter error to the fixed `backend_error`, by design,
  because backend text can name accounts. The raw text survives only
  inside that run's event log, mixed with transcript events. Finding it
  means knowing the run directory and grepping `events.ndjson`.

Fixed codes in tool replies are right: replies reach the calling agent
and must not echo backend or caller text. But the owner, at their own
terminal, should be able to see the cause.

During #87, two live `doctor --probe` failures each took manual digging
to explain: a CLI exit code 13 and a refused `touch`.

## Proposed outcome

- The causes of `preflight_failed` and `backend_error` are written to a
  private log in the state directory, readable only by the owner.
- `agent-mcp runs why <id>` prints, for one run, its state and reason,
  and the logged cause when there is one. For a backend error it also
  prints the raw error line from the event log. A `preflight_failed`
  that never got a run id can still be found, for example by time.
- None of this reaches an MCP tool reply, resource or `doctor` line.
  It is read only through the CLI, by the owner.

## Affected users and systems

- agent-mcp: `src/runs.ts` (the catch sites), `src/cli.ts` (a new
  `runs why` command), the state directory, `docs/tools.md`,
  `docs/security.md`, `CHANGELOG.md`, tests.
- The owner, when a delegated run fails without a clear reason.
- Deployed through nixos_config. p510 needs the owner's OK.

## Constraints

- **Never through MCP.** No tool reply, resource, progress message or
  `doctor` line may carry the logged text. The fixed codes in replies
  stay exactly as they are.
- **Private.** The log is `0600` in the owner's state directory, created
  without following symlinks, like the run store.
- **Bounded.** The log can't grow without limit; it follows
  `retain_days` or a size cap.
- **No prompts.** The log never holds a prompt or a child's answer.
  Exception text can still name accounts or paths: the owner reads it
  at their own terminal, and the docs say so.
- **Display.** Text printed to the terminal has control characters
  escaped, as `agent-mcp project check` does.
- **Plan roles.** Per the owner's request, the plan names Codex and agy
  in `coders:` for handed-off steps and in `reviewers:`.

## Open questions

1. **One log or per run?** A single `debug.log` (one JSON line per
   event) also holds failures that never got a run directory. A
   `debug.json` inside each run directory is easier to prune with the
   run. Which one?
2. **Scope.** Only the two catch sites from the issue, or every place
   that maps an exception to a fixed code (for example `cleanup_failed`
   and `schema_timeout`)?
