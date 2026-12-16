---
status: approved
issue: 142
author: olafkfreund
---

# Intent: agy ACP records events outside the run's own turn

## Problem

1. `session/update` notifications are recorded whatever their session or turn (`src/backends/agy-acp.ts:358`
   to `:378`); only image tracking checks `prompting` and the session id. The ACP spec says `session/load`
   replays the earlier conversation as `session/update` notifications, so a resumed run's event log, tool
   count and results can include the old session's events. A tool call that reports `completed` twice also
   emits two `tool_result` events. agent-mcp never checks `agentCapabilities.loadSession` before
   `session/load`.
2. After a cancel, a permission request is answered `cancelled` but still recorded as a denial
   (`agy-acp.ts:335-339`), so a cancelled run lists denials it never made.
3. `total_tokens` is computed as input + output (`agy-acp.ts:392-399`); agy's own `totalTokens` is ignored, so
   thinking tokens (if agy counts them there) are missing.

## Proposed outcome

- **O1.** Only notifications for this run's session, during this run's own prompts, reach the event log, the
  tool count and the result.
- **O2.** Each tool call gives at most one `tool_result`.
- **O3.** A resume against an agy that does not advertise `loadSession` fails with a clear fixed reason instead
  of an unknown error.
- **O4.** No denial is recorded after a cancel.
- **O5.** When agy reports `totalTokens`, `usage.total_tokens` uses it.
- **O6.** A live resumed agy review on p620 shows no replayed events in its log; `npm run check` passes.

## Affected users and systems

The agy ACP adapter, `run_status` progress, `run_result` usage and denials. p620 and razer at the next bump.

## Constraints

The doctor probe and the #126 gate keep working; image tracking unchanged.

## Open questions

None open. Owner's decisions:

1. **Thinking tokens.** If agy sends `thoughtTokens` separately, proposed: add them to `output_tokens` only when
   `totalTokens` is absent; otherwise trust `totalTokens`. No new usage field.
