---
status: approved
issue: 120
author: olafkfreund
---

# Intent: an agy ACP run without usage figures does not look free

## Problem

When agy's `session/prompt` reply carries no `inputTokens` or `outputTokens`, the ACP adapter
(`src/backends/agy-acp.ts:363-368`) counts the missing figure as 0. The run then reports
`usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }`, so `runs report`, the route report and run labels
count it as a free run, not as one whose cost is unknown. Routing picks rungs from labelled history, so a run with
unknown cost that looks free makes a rung seem cheaper than it is.

## Proposed outcome

- **O1.** An agy ACP run whose replies carry no token figures has no `usage` in its result and no `usage` event.
- **O2.** A run with figures on some turns only reports the sum of the turns that had them, as today.
- **O3.** Runs with full usage figures, and the other backends, report exactly as today.

## Affected users and systems

agent-mcp's agy ACP adapter; `run_result.usage`, `runs report` and routing labels read from it. Hosts that run
agent-mcp (p620, razer) after the next nixos_config bump.

## Constraints

- Nothing that works today may break: the report and label code already treat missing usage as unknown, and must
  keep doing so.
- No new fields or schema changes.

## Open questions

- O2: a run where only some turns report usage gives a partial sum, which still undercounts. Keep the partial sum
  (proposed, smallest change), or drop usage for the whole run once any turn lacks it?
