---
status: approved
issue: 145
intent: intent/2026-12-16-145-native-subagents.md
---

# Spec: native sub-agents follow allow_delegate

## Facts

- Codex 0.178 (`codex features list`): `multi_agent` deprecated, **on**; `multi_agent_v2` stable, off.
  Global `--disable <FEATURE>` exists on the root command.
- agent-mcp passes `allow_delegate` to the backend only for Claude (`src/runs.ts:649`,
  `src/backends/types.ts:86-87`).
- agy: `invoke_subagent` appears as a `tool_call` (kind `other`, rawInput `Prompt`, `Role`, `TypeName`) with
  no permission request (`test/fixtures/agy/image-ok.ndjson`); `run_workflow` and `swarm` were not observed.
  `answerPermission` is default-deny, so any of them that does ask is already denied on every kind.

## Design

1. `src/runs.ts:649`: pass `allow_delegate` on `RunSpec` for every backend (types comment updated).
2. **Codex**, when `allow_delegate` is false: launch with `--disable multi_agent --disable multi_agent_v2`
   on both transports (app-server process and exec argv), placed with the other root options. When true:
   unchanged. A Codex version whose feature list lacks either name: the flag for that name is left out
   (`--disable` of an unknown feature is checked live in the plan; if it errors, the name is gated on the
   tested version instead).
3. **agy**, when `allow_delegate` is false: a live `tool_call` frame (this run's session, while prompting)
   named `invoke_subagent`, `run_workflow` or `swarm` is recorded as a denial with reason `delegation`
   (new `DenialReason`), and the turn is stopped as a policy stop (the mechanism #144 adds); the run ends
   `failed`, `denied_actions`. Exception (owner's decision 1): `invoke_subagent` with
   `TypeName: "image-generator"` on `implement` is allowed. A permission request for these names stays
   denied unless `allow_delegate` is true (then allowed on `implement` only, as for Claude).
4. Plan step 1 is a live probe (the #144 script, new case) asking agy in `plan` and `accept-edits` to use
   `invoke_subagent` (research), `run_workflow` and `swarm`, to record which appear and whether they ask.
   Names that never appear stay covered by rule 3 anyway.
5. `docs/security.md`: what `allow_delegate` and `max_depth` cover per backend (Claude: Task tool;
   Codex: multi-agent features off; agy: sub-agent tools detected and the run failed, not prevented, except
   image generation). `CHANGELOG.md`: Security line.

## Alternatives rejected

- **Only documenting the gap:** roles that forbid delegation would still delegate on Codex and agy.
- **Disabling Codex features through `-c features.multi_agent=false`:** `-c` is deprecated on 0.178 (#148);
  `--disable` is the dedicated flag.

## Risks

- A review role with `allow_delegate: false` that today succeeds after agy used a sub-agent will now fail.
  Intended; the role forbids it.
- #144 must merge first (policy stop); this plan depends on it.

## Verification

- O1: `test/codex.test.ts`: argv of app-server and exec runs has both `--disable` flags when
  `allow_delegate` is false, none when true; live Codex ask on p620 with a non-delegating role succeeds.
- O2: the probe result recorded in `docs/notes/`; `test/agy-acp.test.ts`: a `swarm` frame fails the run with
  `delegation`; an image-generator call on implement succeeds; with `allow_delegate: true` nothing changes.
- O3: `docs/security.md` table reviewed against the code.
- O4: existing delegation, image and Claude tests unchanged; `npm run check`.
