---
status: approved
issue: 174
author: olafkfreund
---

# Intent: mask secret patterns before they reach a run's event log

## Problem

Each run writes `events.ndjson` under the state folder: tool calls with their inputs, tool output, warnings
and errors, as the child saw them. `docs/security.md` says the log may contain anything the child read. If a
child prints a private key, a token or the contents of a credential file, that text is stored on disk in
plain form for the retention period (30 days by default), and it reaches anyone who reads the log: the
caller through `agent-mcp://runs/{id}/events`, `runs why`, `runs observe`, and the manager's own context.

agent-mcp redacts only long prompts in error messages and the config in `config show`. The idea comes from
alanperius/claudexx, which masks private key blocks, common token formats and credential paths before
storing a conversation (`plugins/claudexx/codexp_cli/history.py`, reviewed 2026-12-17).

## Proposed outcome

- **O1.** A private key block, a common token format (GitHub, OpenAI, Anthropic, Google, AWS, Slack, JWT,
  `Bearer`) or a long secret value assigned to a key named like `token`, `secret`, `password` or `api_key`
  in any event text is stored as `[redacted:<kind>]`, not as the value.
- **O2.** What the masking changed is visible: the event records that it masked something and which kind,
  never the value.
- **O3.** `final_text`, the diff and the review text are not changed silently: masking applies to the event
  log only, and the docs say so.
- **O4.** A normal run (no secret patterns) has the same events as today, byte for byte.

## Affected users and systems

- `src/runs.ts` `record()` and the event log; `runs why`, `runs observe`, the events resource.
- `docs/security.md` (what is masked and what is not).
- Every host that runs agent-mcp (p620, razer) at the next deploy.

## Constraints

- Masking is defence in depth, not a promise: patterns miss things. The docs must say so.
- No secret value may be written to the log, an error message or a test fixture in the clear; test fixtures
  use fake values that match the pattern shape.
- Must not slow the event path noticeably on large outputs (bounded regex, no catastrophic backtracking).
- Must not change the shape of event objects that tools and tests read.

## Open questions

None. Settled by the owner on 2026-12-17 ("use your recommendations"):

1. `final_text` (the child's answer) is not masked; a match there is flagged in the event log by kind only,
   because masking a reviewer's answer can hide what it found and the caller sees that answer anyway.
2. Existing logs are not rewritten: only new events are masked, and `runs prune` ages out old ones.
