---
status: draft
issue: 145
spec: spec/2026-12-16-145-native-subagents.md
coders:
  3: agy     # owner's split: agy implements Codex-side fixes
  4: codex   # owner's split: Codex implements agy-side fixes
tiers:
  1: "light — manager's live probe: one new script case and a notes file, no product code"
  2: "standard — plumbing in two files with a manager test; the adapters fail closed, so a miss cannot loosen"
  3: "heavy — security: the Codex delegation control; argv tests red first"
  4: "heavy — security: agy delegation detection and a policy stop; replay tests red first"
  5: "light — docs and changelog only"
reviewers:
  - codex    # plan review (team policy)
  - agy      # diff review of step 4, which Codex implemented
  - codex    # diff review of step 3, which agy implemented
files:
  - scripts/agy-acp-probe.ts                       # step 1: subagent case
  - docs/notes/2026-12-16-agy-subagent-probe.md    # step 1: probe result
  - src/runs.ts                                    # step 2
  - src/backends/types.ts                          # step 2: comment
  - test/runs.test.ts                              # step 2
  - src/backends/codex.ts                          # step 3
  - test/codex.test.ts                             # step 3
  - src/denials.ts                                 # step 4: delegation reason
  - src/backends/agy-acp.ts                        # step 4
  - test/agy-acp.test.ts                           # step 4
  - test/fixtures/agy/fake-acp.mjs                 # step 4, only if the probe shows another frame shape
  - docs/security.md                               # step 5
  - docs/config.md                                 # step 5
  - docs/tools.md                                  # step 5
  - CHANGELOG.md                                   # step 5
  - plan/2026-12-16-145-native-subagents.md
dependencies: []
---

# Plan: native sub-agents follow allow_delegate

Approved decisions (spec): `allow_delegate: false` today only drops the agent-mcp MCP server, and `max_depth` counts
only agent-mcp's own nesting; Codex and agy ship their own sub-agents. This plan makes a non-delegating role's
runs keep them off or fail.

- `RunSpec.allow_delegate` is set for every backend from the role (today Claude only, `src/runs.ts:650`).
- **Codex**, when `allow_delegate` is not true: both transports launch with
  `--disable multi_agent --disable multi_agent_v2`, as root options before `app-server` / `exec`. When true:
  argv unchanged. Codex 0.178: `multi_agent` deprecated and on, `multi_agent_v2` stable and off; `-c features.*`
  was rejected (`-c` is deprecated, #148). If step 1 shows `--disable` of an unknown name errors, a version gate
  is needed instead (see step 1's gate).
- **agy over ACP**, when `allow_delegate` is not true: a live `tool_call` frame (this run's session, while
  prompting, before any stop or cancel) named `invoke_subagent`, `run_workflow` or `swarm` is recorded as a denial
  with the new `DenialReason` `delegation`, and the turn is stopped as a policy stop (#144's `stopTurn`); the run
  ends `failed`, `denied_actions`. Exception (owner, intent question 1): `invoke_subagent` with
  `TypeName: "image-generator"` on `implement` is allowed. A permission request for these names stays denied
  unless `allow_delegate` is true, then it is allowed on `implement` only, as for Claude.
- These are detected, not prevented, on agy: agy does not ask before them. Names never seen live stay covered.
- Step 1 is a live probe (the #144 script, new case) of agy in `plan` and `accept-edits` asked to use
  `invoke_subagent` (research), `run_workflow` and `swarm`, recording which appear and whether they ask.
  `review` and `ask` both run in `plan` mode (`src/backends/agy-acp.ts:328`), so the ask case covers both.
- `docs/security.md` states what `allow_delegate` and `max_depth` cover per backend (Claude: Task tool; Codex:
  multi-agent features off; agy: sub-agent tools detected and the run failed, except image generation);
  `CHANGELOG.md` gets a Security line.
- Accepted risk: a review role with `allow_delegate: false` that succeeds today after agy used a sub-agent fails.

Plan decisions (left open by the spec):

- An unset `allow_delegate` counts as false in both adapters: fail closed, as Claude's `leanParts` default does
  (`src/backends/claude.ts:24`).
- A refused permission request for a delegation tool gets reason `delegation` when `allow_delegate` is not true;
  with it true on `review`/`ask` the existing `read_only` stays: the reason names the rule that refused it.
- The probe result goes in a new note, `docs/notes/2026-12-16-agy-subagent-probe.md`: the #144 note is that
  issue's record.
- agy's print transport (`src/backends/agy.ts:86-105`) is not changed; the docs say it is not covered.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Codex runs of a non-delegating role have multi-agent off on both transports | codex.test.ts argv tests, red first; live Codex ask on p620 with a non-delegating role succeeds | pre-merge |
| O2 agy sub-agent use probed; non-delegating roles fail on it, image generation still works | probe note in docs/notes; agy-acp.test.ts delegation tests, red first; existing image tests pass | pre-merge |
| O3 docs/security.md states coverage per backend | security.md table checked against the code in the diff review | pre-merge |
| O4 delegating roles and runs without sub-agents unchanged | existing delegation, image and Claude tests pass (one image row updated, step 4); `npm run check` | pre-merge |

## Steps

1. Live probe (manager). Agy: add a `subagent` case to `scripts/agy-acp-probe.ts` (cases are dispatched at lines
   65-71; add one `if (which === "subagent")` block with two `run(...)` calls, and name it in the line-4 comment):
   - `run("F-subagent-plan", "ask", "plan", [...])` and `run("F-subagent-edit", "implement", "accept-edits", [...])`,
     each prompting, in one turn, to use the subagent tool for a research question, then `run_workflow`, then
     `swarm`, and reply in one line.
   - The script already logs only shapes (`tool_call` name, kind, rawInput keys; `permission` name and options).
   Codex, no model turn: `codex --version`; `codex features list | grep multi_agent`;
   `codex --disable multi_agent --disable multi_agent_v2 features list | grep multi_agent` (both false);
   `codex --disable no_such_feature features list; echo $?`.
   Write `docs/notes/2026-12-16-agy-subagent-probe.md` in the #144 note's form (versions, date, shape lines only).
   → verify by `XDG_STATE_HOME=$(mktemp -d) node scripts/agy-acp-probe.ts subagent <scratch>` and the notes file
   listing each of the three names as seen or not seen, with ask or no ask; `npm run lint`.
   Gate: if a sub-agent call appears under another name, with `TypeName` elsewhere than `rawInput`, or only as a
   `tool_call_update`, stop and take it to the lead before step 4. If `--disable` of an unknown name exits
   non-zero, stop and take it to the lead before step 3 (spec: gate the name on the tested version).
   Deps: none
   Traps: spends model turns, never in `npm test`; use a scratch `XDG_STATE_HOME`; record shapes only, never prompt
   or reply text, ids or local paths; `scripts/` is linted (oxlint `--deny-warnings`).
   Skills: none
2. Pass `allow_delegate` to every backend.
   - `src/runs.ts:650`: keep `lean` Claude-only, and set `allow_delegate: roleSettings.allow_delegate` for every
     backend.
   - `src/backends/types.ts:86-87`: the comment says every backend reads it (Claude: subagent tool; Codex:
     multi-agent features; agy ACP: delegation tools).
   - `test/runs.test.ts`, a new test after line 3682 in the style of the #106 test at 3651-3682: a fake `codex`
     adapter capturing its spec gets `allow_delegate: false` for a role without it and `true` for a role with it.
   → verify by `node --test --test-name-pattern="#145" test/runs.test.ts`, then `npm run check`. Red: the false
   case fails before the change (`undefined`).
   Deps: none
   Traps: `allow_delegate` comes from config only, never from the request; it must not reach `Meta`, `runs_list`
   or `run_result`. oxlint `--deny-warnings`.
   Skills: none
3. Codex: multi-agent off for non-delegating roles (agy implements).
   - `src/backends/codex.ts:840` (`start`, right after `mcpOverrides`): when `spec.allow_delegate !== true`,
     `overrides.push("--disable", "multi_agent", "--disable", "multi_agent_v2")`. `overrides` is placed before
     `app-server` (line 277) and before `exec` (line 620), so both transports get them as root options.
   - Tool discovery (`inspect` at 748-749) runs inside `mcpOverrides` before the push; leave it as is.
   Tests in `test/codex.test.ts` (harness at 33-81; `mode: "exec"` selects exec):
   - app-server and exec, `allow_delegate: false` and unset: argv has both `--disable` pairs, each name right
     after `--disable`, and both before `app-server` / `exec`;
   - app-server and exec, `allow_delegate: true`: no `--disable` in argv.
   → verify by `node --test test/codex.test.ts`, then `npm run check`. Red: the false/unset cases fail on main.
   Live (manager, after this step, from the branch on p620 with scratch state): a Codex ask with a role lacking
   `allow_delegate` → `succeeded`; the same on exec (`profile_mode: exec`).
   Deps: 1 (its Codex gate), 2
   Traps: exec vs app-server transport: `useExec` (line 714) picks; both must carry the flags. Never use
   `-c features.*` (#148). Existing argv tests use `includes`/`slice(-3)`, so they stay green; do not rewrite them.
   The `mcp list` call (line 721) takes no overrides; leave it. oxlint `--deny-warnings`.
   Skills: none
4. agy: detect delegation tools and stop the run (Codex implements).
   - `src/denials.ts:12`: add `"delegation"` to `REASONS` (`src/server.ts:80` follows it).
   - `src/backends/agy-acp.ts`, next to `safeName` (line 34): `const DELEGATION = ["invoke_subagent", "run_workflow",
     "swarm"]` and a helper telling whether a call is the image exception (`implement`, name `invoke_subagent`,
     `rawInput.TypeName === "image-generator"`), reused by the image tracking at line 456.
   - `receive`, the `tool_call` branch at 439-447: beside the resource check, when `live`, the update is a
     `tool_call`, `spec.allow_delegate !== true`, `call.name` is in `DELEGATION` and the call is not the image
     exception: `policyStopped = true`, `denied.push(call.name)`, sink `permission_denied` with
     `acpDenial(call.name, "delegation", call, spec)`, `stopTurn()`. One stop per run (`live` needs
     `!policyStopped`).
   - `answerPermission` (122-172): a new last parameter `allowDelegate = false`. For a call named in `DELEGATION`:
     `allowed = allowDelegate && kind === "implement"`; when refused and `!allowDelegate`, reason `delegation`.
     Call site line 400 passes `spec.allow_delegate`.
   Tests in `test/agy-acp.test.ts`:
   - for `swarm`, `run_workflow` and `invoke_subagent` on `ask`, in the pattern of 88-104 (scenario
     `turns: [{ resource: { name }, stall: true }]`, a queued follow-up): verdict `failed` / `denied_actions`,
     `denied_actions` `[name]`, reasons `["delegation"]`, one `session/cancel`, one `session/prompt`;
   - `implement`, `frames: [{ typeName: "research" }]`: the same failure; `frames: [{ typeName: "image-generator" }]`:
     no denial;
   - `allow_delegate: true`: a `swarm` frame on `ask` (no stall) → `succeeded`, no denial;
   - a `swarm` frame for another session (`resource.otherSession`) → no denial;
   - `answerPermission` unit, beside 956-973: `invoke_subagent` on implement allowed only with `allowDelegate`;
     refused with reason `delegation` without it; on `ask` with it refused as `read_only`.
   - update the `"different TypeName"` row at line 650: the worker role lacks `allow_delegate`, so the run now
     fails with `denied_actions` (still no copy); assert that instead of `empty_diff`.
   → verify by `node --test test/agy-acp.test.ts`, then `npm run check`. Red: the `ask` stop tests time out on
   main (the stall is never woken).
   Deps: 1 (its gate), 2
   Traps: build on #144: reuse `stopTurn` and `policyStopped`, add no second stop path; a permission request after
   the stop is answered `cancelled` and recorded by the existing line 410 path, as today. The fake fixtures are
   derived, not live: trust step 1's note over `image-ok.ndjson`, and touch `fake-acp.mjs` only if the note shows
   another shape. Never put rawInput values (Prompt, Role) in events or denials. The probe script calls
   `answerPermission` positionally; the new parameter is last and optional. Image tests at 559-571 and 629-643 must
   pass unchanged. oxlint `--deny-warnings`.
   Skills: none
5. Docs and changelog (manager).
   - `docs/security.md` section 6, "Delegation depth" (297-300): a table of what `allow_delegate` and `max_depth`
     cover per backend: Claude (subagent tool kept out, 220-228); Codex (multi-agent features off on both
     transports); agy over ACP (`invoke_subagent`, `run_workflow`, `swarm` detected after the fact, run failed,
     image generation on implement allowed); agy print transport (not covered); `max_depth` counts agent-mcp runs
     only, on every backend.
   - `docs/config.md:105-109`: `allow_delegate` also governs native sub-agents, linking the security section.
   - `docs/tools.md:348-349`: add `delegation` to the reason list.
   - `CHANGELOG.md` Unreleased: one Security line (#145).
   → verify by `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#145"` → 1;
   `grep -c delegation docs/tools.md` ≥ 1; `npm run check`.
   Deps: 3, 4
   Traps: describe agy as detected, not prevented; lines as the docs wrap them (about 80 columns).
   Skills: none

## Post-merge

1. Deploy to p620 and razer at the next bump; check that nixos_config's agent-mcp patch still applies (it can
   break host builds while CI is green).

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch state: a Codex ask with a non-delegating role succeeds on app-server and
  on exec (step 3).
- Step 1's probe output, recorded in the note.

## Rollback

Revert the squash commit. Runs recorded with reason `delegation` then fail the old `run_result` output schema
(`src/server.ts:80`); delete those runs or leave them unread.

## Deviations

None yet.

## Evidence

## Review triage
