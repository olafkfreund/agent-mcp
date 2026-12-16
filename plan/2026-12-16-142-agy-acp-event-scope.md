---
status: draft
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
request that is not live is answered `cancelled` and records nothing; (5) usage (owner-approved change):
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
   - `receive`, the permission branch (lines ~334-353): when `!live`, answer `cancelled` and record nothing
     (no `denied.push`, no `warning`, no `tool_denied`, no `permission_denied`).
   - `flow` (lines ~450-456): keep the `initialize` result; before `session/load`, if
     `agentCapabilities.loadSession !== true && agentCapabilities.load_session !== true`, throw
     `new Error("unsupported: agy acp cannot resume")` (already mapped to `unsupported` by `errorCode`).
   - `prompt` (lines ~401-411): the usage sums above.
   Fake agy `test/fixtures/agy/fake-acp.mjs`: new scenario keys as needed, e.g. `replayOnLoad` (updates sent
   before the `session/load` answer), `foreignSession` (an update with another `sessionId` during a turn),
   `duplicateResult`, `noLoadSession`, `permissionAfterCancel`, and `usage` with all six fields.
   Tests in `test/agy-acp.test.ts`, one per outcome O1-O5, each red on `origin/main` first.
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
- Live (O6) on p620 from the branch, scratch `XDG_STATE_HOME`: an agy ask, then a resume of its session with a
  follow-up review prompt; the resumed run's `events` contain no `message_delta` from the first run.

## Rollback

Revert the squash commit.

## Deviations

None yet.

## Evidence

## Review triage
