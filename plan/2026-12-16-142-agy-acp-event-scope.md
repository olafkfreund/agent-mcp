---
status: approved
issue: 142
spec: spec/2026-12-16-142-agy-acp-event-scope.md
coders:
  1: codex   # another provider named: owner wants a Codex/agy team per finding; agy reviews its own protocol
tiers:
  1: "heavy — concurrency of a live event stream and the denial record; no reliable live check pre-merge"
  2: "light — changelog only"
reviewers:
  - codex    # plan review (team policy)
  - agy      # diff review: Codex implemented step 1; agy knows its ACP behaviour
files:
  - src/backends/agy-acp.ts
  - test/agy-acp.test.ts
  - test/fixtures/agy/fake-acp.mjs
  - CHANGELOG.md
  - plan/2026-12-16-142-agy-acp-event-scope.md
dependencies: []
---

# Plan: agy ACP records only its own turn

Approved decisions (spec, probe on agy 1.5.31): `session/load` replays history before answering; agy
advertises `loadSession`; prompt results carry `inputTokens`, `outputTokens`, `cachedReadTokens`,
`cachedWriteTokens`, `thoughtTokens`, `totalTokens`. Changes, all in `src/backends/agy-acp.ts`:
(1) message chunks and tool calls are handled only while `prompting` and for this run's `sessionId`;
(2) at most one `tool_result` per tool-call id; (3) a resume against an agy whose `initialize` does not
advertise `loadSession` (or `load_session`) fails with `unsupported: agy acp cannot resume`; (4) a permission
request that arrives after a cancel is answered `cancelled` and records nothing (early and foreign-session
requests are still recorded, as today); (5) usage (owner-approved change):
`input = inputTokens + cachedReadTokens + cachedWriteTokens`, `output = outputTokens + thoughtTokens`,
`total = input + output`, a missing field counts 0, no finite field at all leaves usage unknown (#120).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 only this session's notifications during its own prompts reach the log | agy-acp.test.ts with replay and a foreign session | pre-merge |
| O2 at most one tool_result per call | agy-acp.test.ts duplicate completed update | pre-merge |
| O3 resume without loadSession fails with a fixed reason | agy-acp.test.ts, result error unsupported | pre-merge |
| O4 no denial after a cancel | agy-acp.test.ts permission after cancel | pre-merge |
| O5 usage follows the approved sums | agy-acp.test.ts with all six fields | pre-merge |
| O6 a live resumed agy review has no replayed events; npm run check passes | live run on p620 from the branch; `npm run check` | pre-merge |

## Steps

1. `src/backends/agy-acp.ts`:
   - `receive`, the `session/update` branch (lines ~370-397): return unless `prompting && !cancelled &&
     message.params?.sessionId === sessionId`; the image tracking's own check (line ~383) then reduces to
     `implement && typeof call.toolCallId === "string"`.
   - keep a `finished = new Set<string>()`; emit `tool_result` only when the id is not yet in it, then add it.
   - `receive`, the permission branch (lines ~334-353): when `cancelled`, answer `cancelled` and record
     nothing (no `denied.push`, no `warning`, no `tool_denied`, no `permission_denied`). Other non-live
     requests keep today's behaviour (`test/agy-acp.test.ts:390-395` stays unchanged).
   - `flow` (lines ~450-456): keep the `initialize` result; before `session/load`, if
     `agentCapabilities.loadSession !== true && agentCapabilities.load_session !== true`, throw
     `new Error("unsupported: agy acp cannot resume")` (already mapped to `unsupported` by `errorCode`).
   - `prompt` (lines ~401-411): the usage sums above.
   Fake agy `test/fixtures/agy/fake-acp.mjs`: new scenario keys as needed, e.g. `replayOnLoad` (updates sent
   before the `session/load` answer), `foreignSession` (an update with another `sessionId` during a turn),
   `duplicateResult`, `noLoadSession`, `permissionAfterCancel`, and `usage` with all six fields.
   Tests in `test/agy-acp.test.ts`, red on `origin/main` first:
   - O1: the fake sends distinct text and a tool call during `session/load` (resumed run) and, during the
     prompt, a text chunk and a tool call for another `sessionId`; assert the run's exact `final_text`, its
     `tool_call`/`tool_result` events and `tool_calls` count hold only the own-turn ones (positive control:
     the own-turn text and tool call are present).
   - O2: two `completed` updates for one id → one `tool_result`.
   - O3: adapter harness (`harness().start`): resume with `initialize` lacking `agentCapabilities`, and with
     `loadSession: false` → `done` error `unsupported: agy acp cannot resume` and the transcript has no
     `session/load`; resume with only `load_session: true` → succeeds. Manager level (`test/runs.test.ts`):
     the result's error is `unsupported`.
   - O4: the fake, on receiving `session/cancel`, sends a permission request, records the `cancelled` reply,
     then answers the prompt; assert the reply and that no denial, warning or `permission_denied` event was
     recorded. A same-session update sent in that window is not recorded either.
   - O5: a prompt result with all six fields → the approved sums.
   → verify by `node --test test/agy-acp.test.ts test/runs.test.ts`, then `npm run check`.
   Deps: none
   Traps: the #120 rule stays (no figures → no `usage` event); the doctor probe (`acp_probe`) and the #136
   prompt tests must pass unchanged; `sessionId` is set from `spec.resume_session` before `session/load` on a
   resume, so check that the scope test covers a resumed run; #144 edits the same functions in a parallel
   branch: keep changes inside the named blocks; oxlint `--deny-warnings`.
   Skills: none
2. `CHANGELOG.md` Unreleased: Fixed lines for scope, duplicate results, resume check, cancel, usage (#142);
   the usage line says agy token counts now include cached input and thinking. → verify by
   `grep -n "#142" CHANGELOG.md`.
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the other wave-1 fixes (p620, razer). Route-outcome history shows higher agy token counts
   from this deploy on.

## Tests

- `npm run check` → 0 fail.
- Live (O6) on p620 from the branch, scratch `XDG_STATE_HOME`: an agy ask "Reply with exactly: FIRST-MARK",
  then a `kind: review` run with `resume_session` set to its session and the prompt "Reply with exactly:
  SECOND-MARK" → both succeeded, the second on the original session; its `events` contain SECOND-MARK and no
  FIRST-MARK.

## Rollback

Revert the squash commit.

## Deviations

- `test/runs.test.ts` is changed by step 1 (the manager-level `unsupported` check the step asks for) but is
  not in `files:`.

## Evidence

- 1: `npm run check` → 630 pass, 0 fail
- 1 red: `node --test test/agy-acp.test.ts test/runs.test.ts` (old src) → 5 fail
- 2: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c '#142'` → 2
- O1: `node --test test/agy-acp.test.ts` → replay during load and foreign-session updates are not recorded (in the 630 pass)
- O2: `node --test test/agy-acp.test.ts` → duplicate completed update gives one tool_result
- O3: `node --test test/agy-acp.test.ts test/runs.test.ts` → resume without loadSession fails unsupported; load_session spelling resumes
- O4: `node --test test/agy-acp.test.ts` → permission sent on cancel answered cancelled, no denial recorded
- O5: `node --test test/agy-acp.test.ts` → six usage fields give the approved sums
- O6: live p620, branch RunManager, scratch state: ask FIRST-MARK (run 6212666b), then review resuming its session (run 9f61b4d0) → both succeeded on session 272f4e2f; the review's events contain SECOND-MARK 1 time, FIRST-MARK 0 times

## Review triage
- codex-plan r1: 5 findings
- codex-plan r1 F1 [blocker] O4 as planned breaks the early-permission test => fixed (spec reopened: after-cancel only)
- codex-plan r1 F2 O1 check covered only the log, not tools or final text => fixed (plan r2)
- codex-plan r1 F3 O4 test would not exercise the cancel race => fixed (plan r2: request sent on cancel)
- codex-plan r1 F4 O3 needs adapter and result assertions, both spellings => fixed (plan r2)
- codex-plan r1 F5 O6 live check could pass vacuously => fixed (plan r2: two markers, review kind)
- agy-diff r1: 1 finding
- agy-diff r1 F1 test/runs.test.ts changed but not in files: => fixed (recorded under Deviations)
