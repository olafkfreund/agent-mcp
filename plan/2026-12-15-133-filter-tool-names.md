---
status: approved
issue: 133
spec: spec/2026-12-15-133-filter-tool-names.md
coders:
  1: codex   # another provider named: the owner wants Codex coding on agent-mcp
tiers:
  1: "heavy — filters untrusted model-chosen text before it is stored (security), with red and green tests"
  2: "light — one test in one file for behaviour that already holds"
  3: "light — one changelog line, checked by grep and npm run check"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer); step 1 is heavy
  - agy-diff    # agent-team diff review: Codex implements, so agy reviews; the owner wants agy reviewing
files:
  - src/states.ts
  - src/runs.ts
  - test/runs.test.ts
  - test/agy-acp.test.ts
  - CHANGELOG.md
  - plan/2026-12-15-133-filter-tool-names.md
dependencies: []
---

# Plan: Tool names are stored in the run log unfiltered

Approved decisions (spec r2):

- One helper, `safeToolName(name: unknown): string` in `src/states.ts` next to `toolName` (line 33): the name
  when it is a string matching `toolName` (`/^[\w.:@/-]{1,64}$/`), else the fixed value `"unknown"` (owner's
  decision). Nothing of a failing name is kept.
- It is applied once, in `record()` in `src/runs.ts` (lines 855-883), before `JSON.stringify`, to `name` on
  `tool_call`, `tool_result`, `tool_denied`, `tool_rules` and `permission_denied` events, and to every entry of
  `tool_rules.tools`. The `permission_denied` copy for `pendingDenials` is taken from the filtered event, so
  `run_result.denials` matches the log. `toolCalls++` is unchanged.
- `run_status` (`src/runs.ts:1440-1442`) keeps its own `toolName` check unchanged (it guards older logs). On new
  logs a bad name now shows as `name: "unknown"` in `run_status` events and `progress.last_tool`
  (`src/report.ts:26`), where today it is omitted; four existing tests change with it, for bad names only.
- No backend changes. agy ACP already filters its names (`safeName`, fallback `tool`,
  `src/backends/agy-acp.ts:31-39`) and its `denied <name>` warning (line 331) uses that name, so O2 already holds
  and only gets a test.
- Rejected: filtering in each backend, keeping a cleaned copy, changing agy ACP's `tool` fallback, filtering
  `denied_actions` (never stored; `src/policy.ts:697` only counts it).
- Accepted risk: a real name over 64 characters or with a space is stored as `unknown`, in the log, the result's
  `denials` and `run_status`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 every stored tool name matches the rule or is `unknown` | `node --test test/runs.test.ts` | pre-merge |
| O2 agy's `denied <name>` warning stores only a passing name | `node --test test/agy-acp.test.ts` | pre-merge |
| O3 `run_status` and `run_result.denials` show the stored name | `node --test test/runs.test.ts` | pre-merge |
| O4 ordinary names unchanged, `npm run check` passes | `npm run check` | pre-merge |

## Steps

1. `src/states.ts:33`, `src/runs.ts:855-862`, `test/runs.test.ts`:
   - `src/states.ts`: after `toolName`, add
     `export const safeToolName = (name: unknown): string => typeof name === "string" && toolName.test(name)
     ? name : "unknown";` with a one-line comment citing #133;
   - `src/runs.ts` `record()`: as its first statement after the `finishing` return, when `event.type` is one of
     the five types, replace the event with a copy whose `name` is `safeToolName(event.name)` and, for
     `tool_rules`, whose `tools` is `event.tools.map(safeToolName)`; the rest of `record()` (counting,
     `run.pending.push`, the `permission_denied` copy) then uses that copy. Do not mutate the backend's object.
     Import `safeToolName` from `./states.ts` next to the existing `toolName` import;
   - tests, after the #123 denial tests (around line 4120), using `fakeAdapter()` with a `start` that sinks
     events, as `denyingAdapter` does (line 4044):
     - (O1) one run sinks, for each bad name `"x".repeat(100)`, `"a\nb"` and `"a b"`: a `tool_call`,
       `tool_result` (`ok: true`), `tool_denied`, `permission_denied` (`kind: "other"`) and
       `tool_rules` `{ name: <bad>, tools: ["ok_tool", <bad>] }` (every event with `t`); read
       `events.ndjson` and assert every `name` of those types is `"unknown"` and every `tool_rules` `tools`
       is `["ok_tool", "unknown"]`;
     - (O3) in the same run, `meta.result.denials` and `manager.result(...).denials` names equal the logged
       `permission_denied` names in order, and `run_status`'s events (call it with `after_event: 0`, as the
       existing `run_status` event tests do) show `name: "unknown"` for the bad ones;
     - (O4) a second run sinks `tool_call` and `tool_result` for `Read`, `mcp__server__tool`, `srv/tool`,
       `run_command` and `commandExecution` plus a `permission_denied` named `Read`; assert the log, the result's
       `denials` and `run_status` show those names unchanged and `meta.result.tool_calls` (read `meta.json` as
       at line 4067) equals the number of `tool_call` events sunk;
     - (legacy guard) plant a run with `pruneStore`'s `plant` and a raw `events.ndjson`, as the test near line
       3107 does, holding a `tool_call` `Bash` then a `tool_call` named `"bad name!"`; assert `run_status`
       events omit the bad name and `progress.last_tool` is `"Bash"`;
   - existing tests that assert the old behaviour for bad names, changed to the new one and nothing else:
     - near line 598: the event for `` `${longName}a` `` now carries `name: "unknown"`;
     - near lines 3074-3084: the first run's last call is `"bad name!"`, so its expected `last_tool` becomes
       `"unknown"`; the second run's progress gains `last_tool: "unknown"`; the "no `bad name` in the text"
       assertion stays;
     - near line 3821: the third `tool_denied` now carries `name: "unknown"`;
     - near line 4131: the 65-character denial's `run_status` event carries `name: "unknown"` and
       `run_result.denials[0].name` is `"unknown"`;
   - verify by `node --test test/runs.test.ts` then `npm run check` (all pass). Red: the O1 and O3 assertions
     fail against `git show HEAD:src/runs.ts`.
   Deps: none
   Traps: `npm run check` runs oxlint `--type-aware --deny-warnings` and both `tsc` configs, so the copy must
   type-check against the `RunEvent` union (narrow on `event.type`); keep lines ≤ 120; `git stash` is blocked, so
   for the red run swap the file from `git show HEAD:<file>` and restore it; change no existing test beyond the
   four listed.
   Skills: none
2. `test/agy-acp.test.ts`, next to the "answerPermission ... safeName (#114)" test (line 613): a harness test
   (as at line 124) whose turn has `permissions: [{ name: "bad name\n", kind: "other" }]` and `chunks: ["done"]`,
   run with `kind: "review"`; assert an event `{ type: "warning", text: "denied tool" }` is sunk and no
   `warning` text contains `bad name` (O2). → verify by `node --test test/agy-acp.test.ts`.
   Deps: none
   Traps: the run may fail on `denied_actions`; assert on events, not on success; lines ≤ 120.
   Skills: none
3. `CHANGELOG.md` under `## Unreleased`: a `- Fixed:` line (the style used there), "tool names that fail the
   `run_status` name rule are now stored as `unknown` in the run log and `run_result.denials` (#133)." → verify by
   `grep -n "#133" CHANGELOG.md` and `npm run check`.
   Deps: 1
   Traps: keep the existing Unreleased entries and the heading style already used there; line ≤ 120.
   Skills: none

## Post-merge

1. With the next agent-mcp bump in nixos_config (check `pkgs/agent-mcp/herdr-observation.patch` applies), deploy
   to p620 and razer; no runtime check beyond 0 failed units, as the tests cover the behaviour.

## Tests

- `node --test test/runs.test.ts test/agy-acp.test.ts` → all pass, including the new tests.
- `npm run check` → 0 fail.
- Red: the new O1 and O3 assertions fail against the old `src/runs.ts`.

## Rollback

Revert the squash commit; no state or config migration. Logs written meanwhile keep `unknown` names.

## Deviations

None yet.

## Evidence

- 1: `node --test test/runs.test.ts` → 183 pass, 0 fail
- 1: `npm run check` → 608 pass, 0 fail (oxlint and both tsc clean)
- 1 red: `node --test --test-name-pattern="#133" test/runs.test.ts` with old src/runs.ts → fail 3 (O1, O3)
- O1: `node --test test/runs.test.ts` → "bad tool names are filtered before storage (#133)" passes
- O3: `node --test test/runs.test.ts` → "O3 shows the logged names in denials and status" passes
- 2: `node --test --test-name-pattern="#133" test/agy-acp.test.ts` → 1 pass, 0 fail
- O2: test/agy-acp.test.ts
- 3: `grep -n "#133" CHANGELOG.md` → 6:  `unknown` in the run log and `run_result.denials` (#133).
- 3: `npm run check` → 609 pass, 0 fail
- O4: `npm run check` → 609 pass, 0 fail

## Review triage

- codex-plan r1: 3 findings
- codex-plan r1 F1 [blocker] four existing tests assert a bad name is omitted; O4 said none changes => fixed (066c959)
- codex-plan r1 F2 [blocker] the O1 tool_rules name "srv" passes the rule, so its assertion fails => fixed (066c959)
- codex-plan r1 F3 O4 cites line 2572, which reads started.result, not meta.json => fixed (066c959)
- agy-diff r1: 0 findings
