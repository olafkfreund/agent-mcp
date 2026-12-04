---
status: draft
issue: 40
author: olafkfreund
---

# Intent: Completion notifications

## Problem

A run takes minutes. When it finishes, nothing tells anyone:

- The caller learns about it only by polling (`run_status`) or by asking
  later. A session that started a run and moved on has no reminder.
- The SessionStart notice (#37) reports finished runs, but only when the next
  session starts in that project.
- The owner, at the desktop, sees nothing until they look.

The roadmap (C2) and the Codex and ccmanager comparisons name this gap: tools
that run agents in the background tell you when one is done.

## Proposed outcome

- When a run reaches its final state, agent-mcp runs an `on_finish` command
  from the owner's config once, with fixed facts about the run (id, backend,
  kind, state). A desktop notification through `notify-send` is the
  documented example.
- The next agent-mcp tool reply in the session that started the run ends with
  one short line, such as `agent-mcp: run <id> succeeded`, so a model-driven
  session learns about it without polling. This is the codelegate "notice
  line" that #37 left to this item.
- Nothing changes for an owner who configures nothing.

## Affected users and systems

- agent-mcp: `src/runs.ts` (one place every finished run passes through),
  `src/config.ts` and `schema/config.schema.json` (a new section),
  `src/configure.ts` (whether setting it loosens policy), `src/server.ts`
  (the notice line), docs.
- p620, razer and p510: nixos_config can turn on the desktop notification.

## Constraints

- **Owner config only.** The command comes from the owner's agent-mcp config,
  never from a repository, a request or a per-project file (#38).
- **No shell, no child text.** The command is an argv array run without a
  shell. It receives only validated fixed fields (run id, backend, kind,
  final state) as environment variables, never prompts, answers, reasons or
  paths.
- **Never affects a run.** It runs detached with a timeout, its output is
  discarded, and a failure is logged without changing any verdict.
- **Once per run**, after the final record is written; a chained review
  (#35) notifies with its `implement` run, not on its own.
- **Error text** never echoes input or config (security §10).

## Open questions

Each has a suggested answer; approving the intent as written accepts them.

1. **Default.** The issue says `on_finish` defaults to `notify-send`.
   *Suggested:* off by default (no command), with `notify-send` as the
   documented example; nixos_config turns it on for our hosts. A default that
   runs a program surprises other users.
2. **Which runs.** *Suggested:* every run that started (not refusals), in
   any final state, fired by the server that finished it. Runs that a later
   start's reconcile ends (`server_exited`) don't notify: no session is
   waiting for them, and #37's notice covers them.
3. **The agent bus.** There is no agent-bus command-line tool on our hosts,
   only its MCP server. *Suggested:* no built-in bus posting; an owner who
   wants it points `on_finish` at a script.
4. **The notice line.** *Suggested:* include it here: appended to the text
   reply (and a structured `finished` list) of the next tool call to the
   server that owns the run, once per run, fixed fields only.
