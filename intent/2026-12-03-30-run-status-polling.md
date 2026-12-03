---
status: approved
issue: 30
author: olafkfreund
---

# Intent: Polling that says something

## Problem

Watching a delegated run costs many tool calls and tells the caller almost
nothing.

- `run_status` returns as soon as any event arrives
  (`src/runs.ts:733`). A busy child emits events constantly, so a caller
  that wants to know "is it done yet?" polls again and again. During the
  2026-12-03 research one Claude run took many polls to watch.
- Each event is only `{t, type}` (`src/runs.ts:724-727`). The caller sees
  `tool_call`, `tool_result`, `tool_call` and cannot tell whether the child
  is reading files, running tests or stuck.
- When the run finishes, the caller must make one more call, `run_result`,
  to get the answer it was waiting for.

Measured today: a delegated review is `run_start`, then 2–10 `run_status`,
then `run_result`. The roadmap target is 1–2 calls.

## Proposed outcome

- A caller can ask `run_status` to hold until the run is finished (or its
  wait runs out) instead of returning on every event.
- When a run is finished, `run_status` returns the same result `run_result`
  would, so the extra call is not needed. `run_result` keeps working.
- Each tool event carries the tool's name, so a caller can see what the
  child is doing.
- Existing callers see no change unless they use the new input: the default
  behaviour and the current output fields stay as they are.
- The skills that poll (`agent-mcp-delegate`, `agent-mcp-review`, and the
  `handoff` skill in nixos_config) are updated to use the new path.

Observable check: watching one review run end to end takes `run_start` plus
at most 2 calls.

## Affected users and systems

- agent-mcp: `src/runs.ts` (`status`, `poll`), `src/server.ts` (the
  `run_status` schema), `docs/tools.md`, and the bundled skills.
- Every client that watches runs: Claude Code sessions, Codex, Factory,
  and the `handoff` and `second-opinion` skills.
- p620, razer and p510 after a later deploy (p510 needs the owner's OK).

## Constraints

- Backward compatible: today's `run_status` input and output stay valid.
- Output hygiene (`docs/security.md` §10): child text, tool inputs and
  tool outputs stay in the events resource only. Tool **names** are the only
  new event content.
- Tool names come from the child or its MCP servers, so they are untrusted:
  bounded in length and character set, never echoed raw.
- The full tool deadline still applies (45 s of work plus a reserve, 50 s
  maximum wait); a hold never exceeds it.
- The final result returned by `run_status` is the same data `run_result`
  returns today, with no new fields from the child.

## Open questions

1. **Opt-in child-text summaries** (`summaries: true`, the last text line,
   labelled untrusted) were listed in #30. Include them now, or leave them
   out and keep child text in the events resource only? My suggestion: leave
   them out. Tool names alone may be enough, and adding them later is easy.
2. **Should `run_status` include the result by default once terminal, or
   only when asked?** My suggestion: by default. It only appears on a
   finished run, and it saves the `run_result` call for every existing
   caller.
