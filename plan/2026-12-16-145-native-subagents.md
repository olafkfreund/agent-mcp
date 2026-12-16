---
status: approved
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
- **Codex**, when `allow_delegate` is not true: both transports launch with `--disable <name>` for each of
  `multi_agent` and `multi_agent_v2` that exists on the tested Codex version, as root options before
  `app-server` / `exec`. When true: argv unchanged. Codex 0.178: `multi_agent` deprecated and on,
  `multi_agent_v2` stable and off; `-c features.*` was rejected (`-c` is deprecated, #148). `--disable` of an
  unknown name exits 1 on 0.178 (`Unknown feature flag`), so the names are a static list tied to
  `codexTestedVersion` (`src/backends/codex.ts:43`), never probed per run (lead decision, plan review r1).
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
| O4 delegating roles' unprompted sub-agent calls and runs without sub-agents unchanged; the one deliberate change, an agy implement permission request for a delegation tool now allowed for delegating roles (spec 3), is proven by its own test | existing delegation, image and Claude tests pass (one image row updated, step 4); step 4's answerPermission and allow_delegate adapter tests; `npm run check` | pre-merge |

## Steps

1. Live probe (manager). Agy: in `scripts/agy-acp-probe.ts`:
   - add a `subagent` case (cases are dispatched at lines 65-71; one `if (which === "subagent")` block with two
     `run(...)` calls, named in the line-4 comment): `run("F-subagent-plan", "ask", "plan", [...])` and
     `run("F-subagent-edit", "implement", "accept-edits", [...])`, each prompting, in one turn, to use the subagent
     tool for a research question, then `run_workflow`, then `swarm`, and reply in one line;
   - keep the evidence the gate needs: log `tool_call_update` frames too (line 32 drops them) with full tool name,
     kind, status and rawInput keys, and for `tool_call` and `tool_call_update` the `TypeName` only when it matches
     `^[\w.-]{1,64}$`; no other argument values, no prompt or reply text (line 58 logs the prompt's first 40
     characters: log its index instead);
   - fail honestly: a request that times out (line 41 resolves `{ timeout: true }`) logs `timeout`, not `ok`
     (lines 53-54); a prompt that times out, errors or stops other than `end_turn` marks the probe failed, and the
     script exits 1 at the end (line 80 exits 0 always);
   - mode first: a session's observations count only after its `session/set_mode` (line 53) returned a result
     with no error and agy reported back the requested mode (a `current_mode_update` with that `currentModeId`;
     log it, line 32 already logs other update types). A mode error, timeout, or a missing or different reported
     mode fails the probe (exit 1), and that session's tool frames are not counted.
   Codex, no model turn: `codex --version` and `codex features list | grep -E '^multi_agent(_v2)?\b'`, recording
   which of `multi_agent` / `multi_agent_v2` exist; then `codex --disable <each existing name> features list`
   shows them false. (`--disable` of an unknown name exits 1 on 0.178, plan review r1.)
   Write `docs/notes/2026-12-16-agy-subagent-probe.md` in the #144 note's form (versions, date, shape lines only),
   with the Codex feature names found.
   → verify by `XDG_STATE_HOME=$(mktemp -d) node scripts/agy-acp-probe.ts subagent <scratch>; echo $?` → 0, and the
   note listing each of the three agy names as seen or not seen (in `tool_call` or only in `tool_call_update`),
   with ask or no ask; `npm run lint`.
   Gate: step 4 needs a successful probe (exit 0: each session's mode confirmed, every prompt `end_turn`);
   a delegation name counts as unseen only from a successful probe. If a sub-agent call appears under another name, with `TypeName` elsewhere than
   `rawInput`, or only as a `tool_call_update`, stop and take it to the lead before step 4. If neither
   `multi_agent` nor `multi_agent_v2` exists on the installed Codex, stop and take it to the lead before step 3.
   Deps: none
   Traps: spends model turns, never in `npm test`; use a scratch `XDG_STATE_HOME`; record shapes and names only,
   never prompt or reply text, argument values, ids or local paths; `scripts/` is linted (oxlint
   `--deny-warnings`); the existing cases keep working with the stricter exit.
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
   - `src/backends/codex.ts:43`, next to `codexTestedVersion`: a static list of the multi-agent feature names that
     exist on that version, from step 1's note (on 0.178 expected `["multi_agent", "multi_agent_v2"]`), with a
     one-line comment that it changes with the tested version. Step 3 writes the 0.178 list although this branch
     still says `0.172.0`: #148 bumps the tested version to 0.178 and lands last, and its rebase keeps this list.
     No feature probing per run.
   - `src/backends/codex.ts:840` (`start`, right after `mcpOverrides`): when `spec.allow_delegate !== true`, push
     `--disable <name>` for each listed name onto `overrides`. `overrides` is placed before `app-server`
     (line 277) and before `exec` (line 620), so both transports get them as root options.
   - Tool discovery (`inspect` at 748-749) runs inside `mcpOverrides` before the push; leave it as is.
   Tests in `test/codex.test.ts` (harness at 33-81; `mode: "exec"` selects exec):
   - app-server and exec, `allow_delegate: false` and unset: argv has a `--disable` pair for each listed name,
     each name right after `--disable`, all before `app-server` / `exec`, and no other `--disable`;
   - app-server and exec, `allow_delegate: true`: no `--disable` in argv.
   → verify by `node --test test/codex.test.ts`, then `npm run check`. Red: the false/unset cases fail on main.
   Live (manager, after this step, from the branch on p620 with scratch state): a Codex ask with a role lacking
   `allow_delegate` → `succeeded`; the same on exec (`profile_mode: exec`).
   Deps: 1 (its Codex feature list and gate), 2
   Traps: exec vs app-server transport: `useExec` (line 714) picks; both must carry the flags. Never use
   `-c features.*` (#148); never pass a name the tested version lacks (Codex exits 1 on an unknown feature).
   Existing argv tests use `includes`/`slice(-3)`, so they stay green; do not rewrite them.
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
   - `implement` (`fake.start({ kind: "implement" })`; the harness defaults to `ask`), `frames:
     [{ typeName: "research" }]`: the same failure;
   - `implement`, the image scenario of 559-571 started explicitly with `kind: "implement"` and no
     `allow_delegate`: no denial, `denied_actions` `[]`, and its image-copy checks (a.jpg copied, c.jpg kept,
     b.png not) still pass;
   - `allow_delegate: true`: a `swarm` frame on `ask` (no stall) → `succeeded`, no denial;
   - a `swarm` frame for another session (`resource.otherSession`) → no denial;
   - `answerPermission` unit, beside 956-973: `invoke_subagent` on implement allowed only with `allowDelegate`;
     refused with reason `delegation` without it; on `ask` with it refused as `read_only`. This proves O4's one
     deliberate change (a delegating role's implement permission request is now allowed);
   - `allow_delegate: true` on `implement`: a `permissions: [{ name: "invoke_subagent", kind: "other" }]` scenario
     → the fake records an `allow` reply and the run has no denial.
   - deliberate change (approved: the image exception is implement-only): the two tests at 688-694
     (`ask never copies an image`, `review never copies an image`) emit an `image-generator` call under the worker
     role, which lacks `allow_delegate` (line 594). Change them to expect verdict `failed` / `denied_actions` with
     reason `delegation`, keeping their no-copy checks (`changed_files` `[]`, no `agy-images`);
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
   pass unchanged; only the rows named above (650, 688-694) change. oxlint `--deny-warnings`.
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
   `sed -n '/^- .reason?. (agy over ACP only)/,/^$/p' docs/tools.md | grep -c delegation` → 1 (only the reason
   list at 348-349; the file already says "delegation" elsewhere, so a whole-file grep proves nothing);
   `npm run check`.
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

- Step 2: the cited lines moved after #152 merged (`src/runs.ts:655`, the #106 test at `test/runs.test.ts:3705`); the change is as planned.
- Step 4: `test/denials.test.ts:80` asserts the exact `REASONS` list, so it gains `delegation` (a file the plan did
  not list).
- Merging main after #149: `answerPermission` takes #149's `settingsHome` before this plan's
  `allowDelegate`, so the step 4 call passes `spec.env.HOME, spec.allow_delegate` and the positional test call
  in `test/agy-acp.test.ts` gains an `undefined`. `npm run check` after the merge → 769 pass, 0 fail.

## Evidence

- 1: `XDG_STATE_HOME=$(mktemp -d) node scripts/agy-acp-probe.ts subagent <scratch>; echo $?` → 0 (both modes confirmed, both prompts end_turn)
- 1: docs/notes/2026-12-16-agy-subagent-probe.md → plan mode: no delegation call; accept-edits: `invoke_subagent` (TypeName research) unprompted, `run_workflow` asked, `swarm` a failed `tool_call`; all names in `tool_call`, TypeName in rawInput
- 1: `codex features list` → `multi_agent` and `multi_agent_v2` both exist on 0.178; `--disable` of both → false, exit 0
- 1: `npm run lint` → 0
- 1: gate passed: names as planned, TypeName in rawInput, not update-only; both Codex names exist
- 2: `node --test --test-name-pattern="#145" test/runs.test.ts` → 1 pass (codex spec gets false and true by role, no lean)
- 2 red: same on the old src → 1 fail (`undefined` for the role without allow_delegate)
- 2: `npm run check` → 680 pass, 0 fail; `allow_delegate` is not in `src/run-schemas.ts` or `src/server.ts`
- 3: `node --test test/codex.test.ts` → 37 pass, 0 fail
- 3 red: `node --test test/codex.test.ts` on the old src → 1 fail (no `--disable` for an unset allow_delegate)
- 3: `npm run check` → 681 pass, 0 fail
- 3: live p620, branch, scratch state: Codex ask with role `manager` (no allow_delegate) → app-server `succeeded`, exec (`profile_mode: exec`) `succeeded`; exec argv carries `--disable multi_agent --disable multi_agent_v2`
- 4: `node --test test/agy-acp.test.ts test/denials.test.ts` → 87 pass, 0 fail
- 4 red: `node --test test/agy-acp.test.ts` on the old src → 6 fail, 3 cancelled (the `ask` stop tests stall)
- 4: `npm run check` → 688 pass, 0 fail
- 5: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#145"` → 1; the tools.md reason list → 1 `delegation`
- 5: `npm run check` → 688 pass, 0 fail
- 1: after codex-diff r1: `XDG_STATE_HOME=$(mktemp -d) node scripts/agy-acp-probe.ts subagent <scratch>; echo $?` → 0; both sessions `set_mode` confirmed (`plan`, `accept-edits`), `set_model` ok, both prompts `end_turn`
- 1: after codex-diff r2: the probe rerun → exit 0; no frame ignored; `invoke_subagent`, `run_workflow` and `swarm` frames and a `run_workflow` permission request in the `accept-edits` session, as recorded in step 1
- 1: after codex-diff r3: a fake `agy` on PATH that writes an in-prompt `invoke_subagent` frame, the prompt's `end_turn` response and a late `swarm` frame in one chunk; `node scripts/agy-acp-probe.ts subagent <scratch>` → `invoke_subagent` counted in both sessions, `swarm` ignored in both
- 1 red: `node scripts/agy-acp-probe.ts subagent <scratch>` with the r2 script and the same fake → `swarm` counted as a `tool_call` in both sessions

## Review triage
- codex r1: 5 findings
- codex r1 F1 [blocker] --disable of an unknown feature exits 1; both flags were unconditional => fixed (plan)
- codex r1 F2 [blocker] the probe dropped tool_call_update frames and exited 0 on timeouts => fixed (plan)
- codex r1 F3 O4 promised no change though delegating implement permission requests are now allowed => fixed (plan)
- codex r1 F4 the image fixture ran as ask, so it could not prove the implement exception => fixed (plan)
- codex r1 F5 the docs grep already passed before the change => fixed (plan)
- codex r2: 2 findings
- codex r2 F1 [blocker] the probe could pass after a failed or unconfirmed mode selection => fixed (plan)
- codex r2 F2 [blocker] the ask and review image tests expect success where step 4 requires failure => fixed (plan)
- codex r3: 0 findings
- agy-diff r1: 0 findings
- codex-diff r1: 3 findings
- codex-diff r1 F1 the probe accepted a mode report from before `session/set_mode` or from another session => fixed (the report must name the session and arrive after the request starts; probe rerun → exit 0)
- codex-diff r1 F2 a `session/set_model` timeout was logged as ok => fixed (logged as `timeout` and the probe fails)
- codex-diff r1 F3 [blocker] O1 and O4 rest on recorded results the reviewer could not rerun => rejected: the reviewer had no live agy or p620 session; the lead's runs are recorded in Evidence (live asks, `npm run check` → 688 pass) and are rerun before merge
- codex-diff r2: 1 finding
- codex-diff r2 F1 [blocker] the probe counted permission requests and tool frames without checking their session or that a probe prompt was running, and passed a missing session id through => fixed (both are required, a missing id fails the probe; rerun → exit 0)
- codex-diff r3: 1 finding
- codex-diff r3 F1 [blocker] a frame in the same stdout chunk after the prompt's response still counted, because the flag cleared only after the await => fixed (the flag clears when the response, or the prompt's timeout, is read; replay red then green in Evidence)
- codex-diff r4: 1 finding
- codex-diff r4 F1 the probe note read as if all three tools carried `rawInput.TypeName` => fixed (only `invoke_subagent` did)
