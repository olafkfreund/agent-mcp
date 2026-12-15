---
status: approved
issue: 133
intent: intent/2026-12-15-133-filter-tool-names.md
---

# Spec: Tool names are stored in the run log unfiltered

## Design

One helper, applied once in `record()` before an event is serialised.

1. `src/states.ts`, next to `toolName` (line 33): add
   `safeToolName(name: unknown): string`, which returns `name` when it is a
   string matching `toolName`, else `"unknown"` (the owner's decision).
2. `src/runs.ts` `record()` (lines 855-883): before `JSON.stringify`, when
   the event is `tool_call`, `tool_result`, `tool_denied`, `tool_rules` or
   `permission_denied`, replace `event.name` with `safeToolName(event.name)`.
   For `tool_rules`, also map each entry of `tools` through it. The
   `permission_denied` copy pushed to `pendingDenials` is taken from the
   filtered event, so `run_result.denials` gets the same name (O3).
   `toolCalls++` stays where it is, so counting does not change.
3. `run_status` (`src/runs.ts:1440-1442`) keeps its own `toolName` check
   unchanged: it still guards logs written before this change. On new logs
   every name passes, so `run_status` events and `progress.last_tool`
   (`src/report.ts:26`) show the stored name, `unknown` for a bad one (O3).
   Today they omit a bad name instead (corrected after codex-plan r1).
4. No backend changes. Where the names come from today:
   - Claude: `block.name` (`src/backends/claude.ts:277`) and the denial's
     `tool_name` (`claudeDenial`, line 68): unfiltered.
   - Codex: `${item.server}/${item.tool}` for MCP calls
     (`src/backends/codex.ts:433`, `:612`): unfiltered; other item types are
     fixed words.
   - agy print: step names (`src/backends/agy.ts:174-177`): unfiltered.
   - agy ACP: already filtered by `safeName` (`/^[\w.-]{1,64}$/`, stricter
     than `toolName`) with the fallback `tool`
     (`src/backends/agy-acp.ts:31-39`). The `denied <name>` warning
     (line 331) uses that filtered name, so **O2 already holds**; the spec
     only adds a test that proves it.

A name that fails `toolName` is stored as `unknown`; nothing of it is kept.

## Alternatives rejected

- **Filter in each backend.** Four places to keep in step, and a new
  backend could forget it. `record()` is the one path every event takes.
- **Keep a cleaned copy** (drop bad characters, cut to 64). Rejected by the
  owner: a cleaned string can still carry text the model chose.
- **Change agy ACP's fallback `tool` to `unknown`.** It already passes the
  rule; changing it would alter output that works today.
- **Filter `denied_actions`.** It is not stored: `src/policy.ts:697` only
  counts it, and `src/runs.ts` never writes it to `meta.json` or the log.

## Risks

- A real tool name longer than 64 characters or with other characters
  (for example a space) is now logged as `unknown`; the raw log and
  `run_result.denials` lose it. Accepted by the intent (O1).
- Visible change in `run_status` for a bad name: an event shows
  `name: "unknown"` where it showed no `name`, and `progress.last_tool`
  becomes `unknown` where it kept the last good name. Four existing tests
  assert the old behaviour and change with it (`test/runs.test.ts` near
  lines 598, 3074-3084, 3821 and 4131).
- Hosts: p620 and razer, at the next agent-mcp bump. No config or state
  migration; old logs are read as before.

## Verification

- O1: a new test in `test/runs.test.ts` feeds a fake backend events
  with a bad name (100 characters, a newline, a space) for each of the five
  types, each `tool_rules` also with one bad entry in `tools`; it reads `events.ndjson` and asserts each is
  `unknown`.
- O2: a test in `test/agy-acp.test.ts` sends a permission request whose
  tool name fails the rule and asserts the warning text is `denied tool`.
- O3: the O1 test also asserts `run_result.denials[0].name` and the
  `run_status` event name equal the stored name, for both a bad and a good
  name.
- O4: the O1 test asserts `Read`, `mcp__server__tool`, `srv/tool` and
  `run_command` are stored unchanged and `tool_calls` counts every
  `tool_call`; `npm run check` passes, with only the four tests named under
  Risks changed, and only for bad names.
- Legacy guard: a new test plants a run whose raw `events.ndjson` holds a
  bad name (as the planted-log test near line 3107 does) and asserts
  `run_status` still omits it and `last_tool` keeps the last good name.
