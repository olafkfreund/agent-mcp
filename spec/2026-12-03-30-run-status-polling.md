---
status: approved
issue: 30
intent: intent/2026-12-03-30-run-status-polling.md
---

# Spec: Polling that says something

Decisions from intent review: no child-text summaries in this change
(question 1). The result is included by default once the run is terminal
(question 2).

## Design

### 1. `until` input on `run_status`

`run_status` gains `until?: "event" | "terminal"`, default `"event"`.

- `"event"`: today's behaviour. Return on new events, a state change, a
  terminal state or the end of `wait_s` (`src/runs.ts:733`).
- `"terminal"`: return only when the run is terminal or `wait_s` has run
  out. New events and non-terminal state changes do not end the wait.

The deadline is unchanged: `wait_s` stays capped at 50 s and the call is
still bounded by the tool deadline through `within()` (`src/runs.ts:714`).
`until` is passed from the handler (`src/server.ts:359-369`) through
`status()` to `poll()`, which only changes the exit condition on line 733.

The returned `events` are still the slice from `after_event`, at most 100,
read on the final pass. A long hold that produces more than 100 events
returns the first 100 and the cursor carries on, as today.

### 2. Result on a terminal run

When the state is terminal, `run_status` adds `result`: the same object
`run_result` returns (`manager.result()`, `src/runs.ts:747`), without the
repeated `run_id` and `state`. This is the same shape `run_start` already
uses for its own `result` field, so callers handle one shape.

- Added always on a terminal status, for both `until` values. No new input.
- Not added while the run is queued, running or cancelling.
- `run_result` is unchanged and still works.
- The `run_status` output schema (`src/server.ts:73-76`) gains
  `result: runResult.optional()`, reusing the existing `runResult` fields.
- `fallbackText` (`src/server.ts:557`) prints `result.final_text` for
  `run_status` as it already does for `run_start`, so text-only clients get
  the answer too.

### 3. Tool names in events

Events gain `name?` for `tool_call` and `tool_result` only. Backends already
record it (`src/backends/claude.ts:179,186`, `codex.ts:309-310`,
`agy.ts:171,174`).

- The name is untrusted: it comes from the child or its MCP servers. It is
  included only if it is at most 64 characters and matches the existing
  `safeName` pattern (`/^[\w.:@\/-]+$/`, `src/server.ts:28`). Otherwise it is
  omitted, never rewritten or echoed.
- `safeName` moves to a shared spot both files import (or a copy in
  `src/runs.ts`), whichever the plan finds smaller.
- No other event field is added: no `input`, `output`, `text` or `ok`. Child
  text stays in the events resource (`docs/security.md` §10).
- The `run_status` event schema becomes
  `{ t, type, name?: text }`.

### 4. Docs and skills

- `docs/tools.md` `run_status` section: `until`, `result`, `name`.
- `docs/security.md` §10: one line that tool names (validated) are the only
  child-supplied value in status events.
- `CHANGELOG.md` Unreleased.
- The bundled skills `skills/agent-mcp-delegate/SKILL.md` and
  `skills/agent-mcp-review/SKILL.md`, and the server's own prompt text
  (`src/server.ts:503,516`): poll with `until: "terminal"`, read `result`
  from the terminal status, and only call `run_result` if it is missing.
- The `handoff` skill lives in nixos_config, not this repo. Its update is a
  small follow-up PR there after this release is deployed, so the skill
  never asks for an input the installed server does not have.

## Alternatives rejected

- **A separate `run_wait` tool.** Duplicates `run_status` and adds a tool to
  every client's list. `until` does the same with one input.
- **`until: "terminal"` as the default.** Changes behaviour for every
  existing caller that shows progress between events.
- **Child-text summaries now.** Declined in intent review; tool names first.
- **Tool inputs or `ok` in events.** Inputs can carry file contents and
  secrets; `ok` adds little to a poll. Both stay in the events resource.
- **MCP Tasks / push notifications.** Roadmap D2; client support is
  unverified.
- **Multiple run IDs per call (fan-out).** Roadmap A4 (#31), only if `until`
  proves insufficient.

## Risks

- **Larger `run_status` responses** once terminal: the same size as
  `run_result` today, sent once per run, in place of that call.
- **A caller that ignores `result`** still works; it just makes the extra
  `run_result` call as before.
- **Old servers** ignore `until` (unknown input keys are dropped,
  `src/server.ts:98`), so an updated skill against an old server falls back
  to returning on events. Correct, just more calls.
- **Name validation too strict** for some MCP tool names (for example ones
  with spaces). They are omitted, which is safe; the pattern can be widened
  later.
- Hosts: none until deploy; p510 deploy needs the owner's OK.

## Verification

- Unit tests (`test/runs.test.ts`, `test/server.test.ts`):
  - `until: "terminal"` keeps waiting through events and returns on the
    terminal state with `result`.
  - `until: "terminal"` returns at the end of `wait_s` on a running run,
    without `result`.
  - The default (`"event"`) still returns on the first new event.
  - A terminal status carries `result` equal to `run_result` minus
    `run_id`/`state`.
  - A valid tool name appears; an over-long or invalid name is omitted.
  - `fallbackText` for a terminal `run_status` includes the final text.
- `npm run check` passes; `nix build` succeeds.
- Live: one read-only review through MCP, counting calls. Target:
  `run_start` plus at most 2 calls (today 3–12). Recorded in the PR.
