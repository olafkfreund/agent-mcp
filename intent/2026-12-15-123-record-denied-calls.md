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

- **O1.** A run with a denied call has an event in `events.ndjson` for each denial. The event names the tool and gives
  a short summary of its input, such as the command or the path.
- **O2.** `run_result` for that run lists the same denials: tool name and input summary.
- **O3.** This holds for every backend that reports denials: Claude, Codex and agy over ACP.
- **O4.** The summary carries no secret: it is trimmed to a fixed length, and a credential path or a token in it does
  not appear in full.
- **O5.** Runs without a denial record the same as today.

## Affected users and systems

- agent-mcp: the Claude, Codex and agy ACP adapters, the run record (`src/runs.ts`) and the `run_result` shape.
- The owner and the manager sessions that read run results, through the `handoff` and `second-opinion` skills.
- p620 and razer, through the next agent-mcp bump in nixos_config.

## Constraints

- Nothing that works today may break. The `denied_actions` verdict, its reason, and the doctor probes that look for a
  denial (`src/doctor.ts:96`, `src/doctor.ts:146`) stay as they are.
- Do not store full tool inputs. Inputs can hold file contents, patches or secrets.
- New fields only. Existing `run_result` and event fields keep their shape, so current readers still work.

## Open questions

- How long may an input summary be? I suggest 200 characters.
- Should the summary redact more than credential paths and token-shaped strings (for example, any path under `/run/`)?
