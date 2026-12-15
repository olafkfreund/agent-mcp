---
status: approved
issue: 123
author: olafkfreund
---

# Intent: Record which call a run was denied

## Problem

When a backend denies a tool call, agent-mcp fails the run with the reason `denied_actions` (`src/policy.ts:697`).
The run record says nothing more. Nobody can tell which call was refused, or why.

- Claude: the adapter keeps only `permission_denials[].tool_name` (`src/backends/claude.ts:288`). The tool's input is
  dropped.
- Codex: the adapter keeps only the approval method it declined (`src/backends/codex.ts:370`), not the command or the
  patch it was asked to approve.
- agy over ACP: the adapter keeps the tool name and emits a `denied <name>` warning event
  (`src/backends/agy-acp.ts:310`). The command or path is not recorded.
- None of these lists reaches `meta.json`, `events.ndjson` (beyond agy's warning) or `run_result`.

Seen on 2026-12-14: Claude worker run 61f201d0 (#122 step 1) ended `failed` / `denied_actions`. Its `meta.json` holds
only the reason, so the denied call could not be found without re-running the step.

## Proposed outcome

Revision r2 (2026-12-15), after three plan reviews and a design review by Fable, Codex and agy: redacting free text
cannot be made safe, so no input text is recorded.

- **O1.** A run with a denied call has an event in `events.ndjson` for each denial. The event gives the tool name,
  the kind of input (command, path, URL, MCP call, patch, permissions or other), where it points (workspace,
  credential, secret, home, tmp or other), the program name for a command, and the workspace-relative path for a
  path inside the workspace. Where the adapter itself decided the denial, the event also gives the reason (for
  example: a credential path, or an MCP server not allowed).
- **O2.** `run_result` for that run lists the same denials, up to 20, in order.
- **O3.** This holds for every backend that reports denials: Claude, Codex and agy (ACP and print). Where a backend
  gives no input (agy print), the denial still has its name and kind.
- **O4.** No input text is recorded. Every recorded value is either from a fixed list, or a single token that passes
  a stated whole-value rule (the program name and the workspace path), or a tool name the run already logs today.
- **O5.** Runs without a denial record the same as today, and no existing event changes.

## Affected users and systems

- agent-mcp: the Claude, Codex and agy adapters, the run record (`src/runs.ts`) and the `run_result` shape.
- The owner and the manager sessions that read run results, through the `handoff` and `second-opinion` skills.
- p620 and razer, through the next agent-mcp bump in nixos_config.

## Constraints

- Nothing that works today may break. The `denied_actions` verdict, its reason, and the doctor probes that look for a
  denial (`src/doctor.ts:96`, `src/doctor.ts:146`) stay as they are.
- Store no input text: no arguments, prose, URLs, external paths or object values.
- New fields only. Existing `run_result` and event fields keep their shape, so current readers still work.
- Out of scope: tool names that today's `tool_call` events and agy's `denied <name>` warning already log unfiltered.
  That is a separate issue, because fixing it changes existing records.

## Open questions

None. The earlier questions (summary length, extra redaction) fall away with r2.
