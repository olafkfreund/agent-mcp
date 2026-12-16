---
status: approved
issue: 142
intent: intent/2026-12-16-142-agy-acp-event-scope.md
---

# Spec: agy ACP records only its own turn

## Evidence from the #144 probe (agy 1.5.31)

- `session/load` sent 6 `session/update` notifications (user and agent chunks, session info) before its
  answer: replay is real, so today a resumed run's log gets the old conversation.
- `initialize` advertises `agentCapabilities.loadSession: true`.
- Every `session/prompt` result carries `inputTokens`, `outputTokens`, `cachedReadTokens`,
  `cachedWriteTokens`, `thoughtTokens` and `totalTokens`. `totalTokens` = input + output + cachedRead +
  cachedWrite (66,683 = 5,752 + 591 + 60,340 + 0); `thoughtTokens` is **not** in it (32,752 = 32,704 + 48 with
  46 thought tokens).

## Design

1. **Scope** (`src/backends/agy-acp.ts`, `receive`, lines 358-378): `agent_message_chunk`, `tool_call` and
   `tool_call_update` are handled only when `prompting` is true and `params.sessionId` is this run's session.
   Anything else is ignored. Image tracking keeps its own check.
2. **One result per call:** a `tool_result` is emitted once per tool-call id (a `Set` of finished ids).
3. **Resume capability:** before `session/load`, if `initialize` did not advertise `loadSession` (either
   spelling), the run fails with `Error("unsupported: agy acp cannot resume")`, which maps to the fixed code
   `unsupported`.
4. **No denial after a cancel** (`agy-acp.ts:335-339`, reopened after the plan review): a request that
   arrives after the run was cancelled is answered `cancelled` and nothing is recorded. Other non-live
   requests (before the prompt, or for another session) are still answered `cancelled` **and** recorded as a
   denial, as today (`test/agy-acp.test.ts:390-395`): agy asking before it was given work is suspicious, and
   recording it fails the run.
5. **Usage — owner approved this change to the intent's decision 1 (2026-12-16).** The probe shows agy's
   `totalTokens` includes cache
   reads, and `inputTokens` excludes them; Codex's `input_tokens` includes cached input and its output
   includes reasoning. To make the two comparable in `agent-mcp report`, proposed:
   `input_tokens = inputTokens + cachedReadTokens + cachedWriteTokens`,
   `output_tokens = outputTokens + thoughtTokens`, `total_tokens = input + output`; missing fields count 0, and
   no usage at all stays unknown (#120). This replaces "use agy's totalTokens", which would leave out thought
   tokens and mix definitions.
6. `CHANGELOG.md`: Fixed lines.

## Alternatives rejected

- **Use `totalTokens` as is** (the intent's decision): excludes thought tokens; inconsistent with Codex.
- **Separate cache and thought fields:** more API surface; no caller needs them yet.

## Risks

- Reported agy token counts rise (cache reads are often 10x the fresh input); route-outcomes history will show
  a step change at the deploy. The change makes agy and Codex comparable.
- Hosts: p620 and razer at the next bump.

## Verification

- O1: fake agy replays history before answering `session/load` and sends an update for another session; the
  run's events hold only its own turn. Red first.
- O2: two `completed` updates for one id give one `tool_result`.
- O3: fake agy without `loadSession` fails a resume with `unsupported`.
- O4: a permission request after cancel records no denial.
- O5: a prompt result with all six fields gives the proposed sums.
- O6: live resumed agy review on p620 from the branch: its event log has no replayed messages; `npm run check`.
