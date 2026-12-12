---
status: approved
issue: 106
spec: spec/2026-12-12-106-lean-claude-starts.md
tiers:
  1: "standard: a new optional zod object on the Claude role block, the regenerated JSON schema, its loosening-table rows and config reference keys; regression checks are test/config.test.ts, test/configure.test.ts and test/package.test.ts"
  2: "standard: one optional field on RunSpec, one line in src/runs.ts and an admission test in test/runs.test.ts; the test is the regression check"
  3: "heavy: enforces read-only for review and ask runs by construction (a security property) and changes every Claude start; red check is the new claude.test.ts cases failing before the change"
  4: "standard: one info line per role in doctor, built from leanParts; regression check is a new doctor case in test/cli.test.ts"
  5: "light: documentation in docs/config.md, docs/security.md and CHANGELOG.md; check is npm run check"
  6: "standard: live token and tool checks on p620 by the manager; no code change"
  7: "heavy: the delegation guard is a security property (in-process subagents bypass agent-mcp's controls); red check is the new leanParts cases failing on the old adapter"
  8: "light: one constant and its test and doctor expectations; check is npm run check"
  9: "light: wording in CHANGELOG.md, docs/security.md and docs/config.md; check is npm run check"
  10: "standard: live LSP and WebSearch checks through agent-mcp by the manager; no code change"
coders:
  3: "codex: small tricky logic (the kind rule and the argv, env and settings merge), and the owner asked for Codex as a coder on agent-mcp plans; independent once steps 1-2 are done, its tests pass on their own"
  4: "agy: the owner asked for agy to code on this task; one computed line per role, independent once step 3 is done, its doctor test passes on its own"
  5: "agy: docs only, and the owner asked for agy as a coder on agent-mcp plans; independent of steps 3-4 once step 1 fixes the field names, so it runs in parallel with step 3"
reviewers:
  - "codex (plan): the agent-team plan review"
  - "agy (plan): the owner asked for agy as a reviewer on this task"
  - "agy (diff): reviews steps 1-3, which the manager and Codex implemented"
  - "codex (diff): reviews steps 4-5, which agy implemented; the owner asked for both providers as reviewers"
files:
  - src/config.ts
  - schema/config.schema.json
  - src/backends/types.ts
  - src/runs.ts
  - src/backends/claude.ts
  - src/doctor.ts
  - test/config.test.ts
  - test/configure.test.ts
  - test/runs.test.ts
  - test/claude.test.ts
  - test/cli.test.ts
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-12-106-lean-claude-starts.md
dependencies: []
---

# Plan: Lean Claude starts

Approved decisions, carried over from the spec, with the plan-review corrections:

- **Config.** The Claude role block (`src/config.ts:26`, `claude: roleBackend.extend({ sandbox: ... })`) gains an
  optional strict object `lean` with five optional fields:
  - `connectors: boolean` (default false): false → env `ENABLE_CLAUDEAI_MCP_SERVERS=false` and settings
    `"disableClaudeAiConnectors": true`; true leaves both alone;
  - `exclude_dynamic: boolean` (default true): → flag `--exclude-dynamic-system-prompt-sections`;
  - `skill_budget: int >= 0` (default 1500, the herdr-spec-kit default): > 0 → env
    `SLASH_COMMAND_TOOL_CHAR_BUDGET=<n>`; 0 removes the variable from the child env, even if `extra_env` or a coder
    marker put it there;
  - `tools: string[] | boolean` (default true): true is the kind default list, false is no `--tools` flag, a list
    replaces the default. Each element is one tool name matching `^[A-Za-z][A-Za-z0-9_]*$`, and `default` is
    refused: Claude Code reads commas and the `default` selector inside `--tools`, so a free string could smuggle
    in a write tool;
  - `slash_commands: boolean`: false → flag `--disable-slash-commands`.
- **Defaults follow the run kind**, since `src/runs.ts:447` already resolves every run's role from its kind:

  | Field | `implement` | `review`, `ask` |
  | --- | --- | --- |
  | connectors | false | false |
  | exclude_dynamic | true | true |
  | skill_budget | 1500 | 1500 |
  | tools | `Bash,Read,Edit,Write,Glob,Grep,ToolSearch` | `Bash,Read,Glob,Grep,ToolSearch` |
  | slash_commands | true | false |

  `manager` gets no special case. A role with no Claude block is refused for Claude runs as today
  (`role_backend_missing`, `src/policy.ts:369`); `lean` only matters for roles that have one.
- **Read-only by kind.** A `review` or `ask` run never gets `Edit`, `Write` or `NotebookEdit`: they are removed from
  any list; `tools: false` gives such a run the read-only default list; and such a run always carries `--tools`,
  as `--tools ""` (no built-in tools) if filtering empties the list. Omitting the flag would mean every tool.
- **Env precedence.** The lean env is applied last, over `spec.env` (`childEnv`, `src/policy.ts:385`): a set value
  replaces an inherited one, and `skill_budget: 0` deletes an inherited `SLASH_COMMAND_TOOL_CHAR_BUDGET`.
- **One pure function.** `leanParts(kind, lean?)` in `src/backends/claude.ts` returns `{ env, flags, settings }`,
  where an `env` value of `undefined` means delete. `start` merges `settings` into the existing `settings(spec)`
  object (hooks and deny paths stay), appends `flags` to the argv, and spawns with the merged env. Doctor uses
  the same function.
- **Values come from config only**, never from the request (`src/run-schemas.ts` has no such field). `RunSpec`
  gains `lean?`, set in `src/runs.ts` from the Claude role settings.
- **Resume.** A `resume_session` request is admitted as a new run (`src/runs.ts:545` builds a fresh spec), so its
  tool list comes from its own kind and its role's current config, through the same `start` path. Same kind, role
  and config give the same `--tools` as the first start. If the kind or config changed, the new value wins: the
  read-only rule outranks continuity. A follow-up (`send`) writes to the live child and starts nothing.
- **Permission modes are unchanged:** `plan` for review and ask, `acceptEdits` by default for implement
  (`src/policy.ts:350`). So are the guard hooks, credential deny paths, `--strict-mcp-config` with `child_mcp`,
  `--append-system-prompt`, Codex and agy.
- **Doctor** adds one computed line per role (`worker` → implement, `reviewer` → review, `explorer` → ask,
  `manager` → implement) with the lean part of the argv and env, whether or not a Claude binary is found.
- **Left out:** `CLAUDE_CODE_PROMPT_CACHE_TTL`; herdr team members and herdr-plus panes (nixos_config).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a worker run and an ask run each use under about 20k tokens per request on the #106 prompt | step 6 live implement and ask runs on Haiku, each with exactly one usage event (one request), usage read from the result | pre-merge |
| O2 reviewer, explorer and ask runs have no Edit or Write tool | claude.test.ts review and ask cases (role lists naming them, tools false, a list emptied by filtering); step 6 live: the init event's tools list for the reviewer argv | pre-merge |
| O3 each lean item is a per-role option with the #106 defaults | claude.test.ts one case per field; config.test.ts schema cases; runs.test.ts admission case showing config lean reaching the adapter | pre-merge |
| O4 a resumed run starts with the same tool list | runs.test.ts: a resume_session request with the same kind and role gets the same --tools as the first start | pre-merge |
| O5 workers keep /clear and /effort | claude.test.ts implement argv has no --disable-slash-commands | pre-merge |
| O6 the guards still apply to lean starts | claude.test.ts: --permission-mode present; settings JSON keeps hooks and deny next to disableClaudeAiConnectors | pre-merge |
| O7 doctor shows each role's lean argv | cli.test.ts doctor case for the reviewer line without a Claude binary; agent-mcp doctor output in step 6 | pre-merge |
| O8 no Claude run gets Task or Agent unless its role allows delegation; review and ask never | claude.test.ts leanParts cases for review, ask, implement with and without allow_delegate, tools false; runs.test.ts admission case | pre-merge |
| O9 workers get LSP by default; LSP in a worker and WebSearch on an opted-in ask work headless | claude.test.ts implement default; step 10 live agent-mcp runs without denials | pre-merge |

## Steps

1. `src/config.ts:26`: add `lean: z.strictObject({ connectors, exclude_dynamic, skill_budget, tools,
   slash_commands }).optional()` (all fields optional, no zod defaults, so the kind decides; `tools` elements as in
   the decisions above) to the Claude role block only; export its inferred type as `ClaudeLean`. Run `npm run
   schema` to regenerate `schema/config.schema.json`. Add the new schema paths to the loosening table in
   `test/configure.test.ts` (near line 119, which asserts the table covers every schema path). Add the six new key
   names to `docs/config.md` in a short `lean` subsection of the role section (`test/package.test.ts:130` requires
   every schema key there; step 5 expands the prose). Add to `test/config.test.ts`: a config with
   `roles.reviewer.claude: { model: "sonnet", lean: {} }` loads; `lean: { colour: 1 }` is refused; `tools:
   ["Read"]`, `tools: []` and `tools: false` load; `tools: ["Read,Edit"]` and `tools: ["default"]` are refused.
   → verify by `npm run check`
   Deps: none
   Traps: `role` is `.object(...).catchall(roleBackend)`; put `lean` on the Claude extension, not on `roleBackend`,
   so Codex and agy blocks still refuse it. Don't validate tool names against a list of known tools (Claude Code
   adds tools between versions); the regex only keeps one name per element.

2. `src/backends/types.ts:43` `RunSpec`: add `lean?: ClaudeLean` with a one-line doc comment (config only, never
   the request). `src/runs.ts` (spec literal near line 550): add `...(backend === "claude" && { lean:
   roleSettings.claude?.lean })`. Add to `test/runs.test.ts`, with the fake adapter's `start` wrapped as at line
   132: a config whose `worker` Claude role sets `lean: { tools: ["Read","Edit"] }`, a request with `role:
   "worker"`, `kind: "review"`; assert the adapter received `spec.kind === "review"` and `spec.lean` from config.
   A second request with `resume_session` and the same role and kind receives the same `spec.lean` and kind.
   → verify by `npm run check`
   Deps: 1
   Traps: nixos_config's `herdr-observation.patch` patches `RunManager.start` in `src/runs.ts`; keep the edit to
   one added line inside the existing literal, so the patch's context lines don't move. Note it in the PR.

3. `src/backends/claude.ts`: add and export `leanParts(kind: RunKind, lean?: ClaudeLean)` and the constants
   `WRITE_TOOLS` and `READ_TOOLS`, applying every rule in the decisions above (kind defaults, read-only filter,
   `--tools ""` when emptied, `undefined` env values for deletion). In `start` (`src/backends/claude.ts:105`):
   merge `parts.settings` into the object written by `settings(spec)`, push `parts.flags` after the existing
   flags and before `--resume`, and spawn with `spec.env` plus `parts.env`, deleting `undefined` entries (line
   150). Tests in `test/claude.test.ts`:
   - on `leanParts` directly (env values, since `test/fake-backend.ts:48` captures env names only): implement,
     review and ask defaults; review with `tools: ["Read","Edit","Write","NotebookEdit"]` gives `--tools Read`;
     review with `tools: ["Edit"]` gives `--tools ""`; ask with `tools: false` gives `READ_TOOLS`; implement with
     `tools: false` has no `--tools`; each of `connectors: true`, `exclude_dynamic: false`, `skill_budget: 0`,
     `slash_commands: true` on a review;
   - through `start`: the default argv has `--permission-mode` and the lean flags, and an `implement` argv has no
     `--disable-slash-commands`; the settings JSON keeps the hooks and deny paths next to
     `disableClaudeAiConnectors`; a spec env holding `SLASH_COMMAND_TOOL_CHAR_BUDGET` with `skill_budget: 0`
     reaches the child without that name; a `resume_session` start has the same `--tools` as the first.
   - Update the existing exact-match assertions at `test/claude.test.ts:78`, `:85`, `:120` and `:133` for the new
     default flags and settings, keeping their guard checks.
   → verify by `node --test test/claude.test.ts` then `npm run check`
   Deps: 1, 2
   Traps: `spec.env` is the complete child environment (`childEnv` allow-list); add or delete the two variables
   only in the adapter, after it. Keep `writeJson` for the settings file. Record the red run (new tests failing on
   the old adapter) in Evidence as `3 red`.

4. `src/doctor.ts`: emit one `ok` line per role, backend `claude`, check name `lean-<role>`, text `<lean flags
   joined by space>; env <K=V ...>`, from `leanParts(kindFor(role), config.roles[role]?.claude?.lean)`. Emit them
   once, outside the per-backend loop (after it), so they show even when the Claude binary is missing or its
   version check fails (`if (!version) continue;` at `src/doctor.ts:281`). Add a case to `test/cli.test.ts` that
   runs doctor with a default config and no Claude binary and asserts the `lean-reviewer` line contains `--tools
   Bash,Read,Glob,Grep,ToolSearch` and `--disable-slash-commands`.
   → verify by `npm run check`
   Deps: 3
   Traps: doctor must not start Claude for these lines; they are computed only.

5. `docs/config.md` (the `lean` subsection from step 1): document the fields, the kind defaults table, the tool
   name rule, env precedence and the read-only rule. `docs/security.md`: one paragraph that review and ask runs
   lack write tools by construction. `CHANGELOG.md`: an Unreleased entry naming #106 and its measured drop (39.7k
   to 15.5k tokens per request for a worker, from the issue), the tools workers lose (`Agent`, `WebFetch`,
   `TodoWrite`, `NotebookEdit`) and how to opt back in, and a note for packagers that `src/runs.ts` changed near
   `RunManager.start`, so downstream patches there may need a refresh.
   → verify by `npm run check`
   Deps: 1
   Traps: docs describe behavior, not this task's history.

6. Live check on p620 by the manager, after `npm run build`, using this checkout's `dist/cli.js` explicitly:
   - `node dist/cli.js doctor`: record the four lean lines.
   - One `kind: ask` and one `kind: implement` run (the latter with `worktree` set, since implement needs a linked
     worktree; it will end `empty_diff`, which is expected) on `haiku` with the prompt `Reply with the single word
     ok.`. From each run's events, confirm exactly one `usage` event (one request) and record its
     `usage.input_tokens` (which already sums input, cache-creation and cache-read).
   - O2: run `claude -p "ok" --output-format stream-json --verbose` with the reviewer's lean flags from the doctor
     line, and record the `system` init event's `tools` list: no `Edit`, `Write` or `NotebookEdit`.
   → verify by the recorded numbers: worker < 20k, ask < 20k; the reviewer tools list as above
   Deps: 3, 4
   Traps: `doctor --probe` skips the model turn on a tested version, so only real runs exercise the new flags.
   Don't run on p510 or razer.

7. Delegation guard (spec amendment). `src/backends/types.ts` `RunSpec`: add `allow_delegate?: boolean` (Claude
   only, from config). `src/runs.ts`: extend the existing one-line spread to `...(backend === "claude" && { lean:
   roleSettings.claude?.lean, allow_delegate: roleSettings.allow_delegate })`, still one line.
   `src/backends/claude.ts` `leanParts(kind, lean?, allowDelegate = false)`: remove `Task` and `Agent` from any
   list when the run is review or ask or `allowDelegate` is false; when the list is omitted (`tools: false` on
   implement) and `allowDelegate` is false, add `--disallowedTools Task,Agent`; `start` passes
   `spec.allow_delegate`. `src/doctor.ts`: pass `config.roles[role]?.allow_delegate`. Tests in
   `test/claude.test.ts`: review and ask with `tools: ["Read","Task","Agent"]` give `--tools Read`; implement with
   that list gives `Read` without `allowDelegate` and `Read,Task,Agent` with it; implement `tools: false` gives
   `--disallowedTools Task,Agent` without `allowDelegate` and neither flag with it. `test/runs.test.ts`: the
   admission case also asserts `spec.allow_delegate`.
   → verify by `node --test test/claude.test.ts` then `npm run check`; record `7 red`
   Deps: 3
   Traps: keep the `src/runs.ts` edit on the existing line (downstream patch context). `--disallowedTools` takes
   one comma-separated argument here, so it cannot swallow a following flag.

8. `src/backends/claude.ts`: `WRITE_TOOLS` becomes `Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP`; update the
   implement expectations in `test/claude.test.ts` and `test/cli.test.ts` (doctor lean-worker and lean-manager).
   → verify by `npm run check`
   Deps: 7
   Traps: `READ_TOOLS` is unchanged.

9. Docs: `CHANGELOG.md` and `docs/security.md` name what workers lose as it is on Claude Code 2.1.346 (`Task`,
   `Skill`, `WebSearch` and the scheduling, messaging and worktree tools; `LSP` stays), state the delegation guard
   and how to opt `WebSearch` into an ask role; `docs/config.md` updates the defaults table and documents the
   guard and skill-by-path.
   → verify by `npm run check`
   Deps: 8
   Traps: docs describe behavior, not this task's history; no host names or home paths.

10. Live checks by the manager after `npm run build`, through `node dist/cli.js run` with a temporary
    `AGENT_MCP_CONFIG` overlay (never the home-manager file):
    - LSP: a `kind: implement` run in a linked worktree, prompt asking it to use the LSP tool to list the
      references of `leanParts` in `src/backends/claude.ts` and reply with the count; the events show an `LSP` tool
      call with a result and the run has no denied actions.
    - WebSearch: an overlay giving the explorer role `lean.tools` with `WebSearch`; a `kind: ask` run asking for one
      fact that needs the web, answered with its source; the events show a `WebSearch` call and no denied actions.
      If it is denied headless, add the allow rule to `settings(spec)` for runs whose list has `WebSearch` and
      record it under Deviations.
    - Language servers: list `typescript-language-server`, `tsserver`, `rust-analyzer`, `gopls` and `nixd`
      processes before and after a worker run that does not use `LSP`; record whether any started.
    → verify by the recorded events and process lists
    Deps: 8
    Traps: this is the owner's machine; don't run on p510 or razer.

## Post-merge

1. Release, then tell the nixos_config session that `nix flake update agent-mcp` plus a deploy is ready; it
   builds each host first, because `herdr-observation.patch` may need a refresh.

## Tests

- `npm run check`: lint, both type checks and all node tests pass.
- `node --test test/claude.test.ts`: the new lean cases pass.
- Step 6 live numbers as above.

## Rollback

Revert the PR. As a config-only workaround without a revert, a role can set `lean: { connectors: true,
exclude_dynamic: false, skill_budget: 0, tools: false, slash_commands: true }` to start workers as before; review
and ask runs keep the read-only list by design.

## Deviations

- O1 changed at the owner's decision after step 6: an ask run measured about 19.0k tokens per request, above the worker's 16.4k, because plan mode puts agent-mcp's 102 credential deny rules (about 2.2k tokens) and plan-mode text into the prompt; both are guards O6 keeps. O1 now asks for both under 20k; #107 tracks shrinking the deny rules. Intent O1 and this plan's Done-when row were changed and need re-approval.

## Evidence

- 1: `npm run check` → 492 tests, 492 pass, 0 fail (lint and both type checks clean)
- 2: `npm run check` → exit 0, 493 tests, 493 pass, 0 fail; new case "a Claude run gets its role's lean config, on resume too, and keeps its kind (#106)" passes
- O4: test/runs.test.ts
- 3: `npm run check` → exit 0, 497 tests, 497 pass, 0 fail; `node --test test/claude.test.ts` → 23 pass (Codex run face8200, applied and rerun by the manager)
- 3 red: `node --test test/claude.test.ts` with the new tests on the old src/backends/claude.ts → 1 fail: the file errors, `leanParts` is not exported
- O2: test/claude.test.ts
- O3: test/claude.test.ts
- O5: test/claude.test.ts
- O6: test/claude.test.ts
- 4: `npm run check` → exit 0, 498 tests, 498 pass, 0 fail; new case "doctor emits Claude lean checks per role even without a Claude binary" (agy run 2e12df9e, applied and rerun by the manager)
- O7: test/cli.test.ts
- 6: `node dist/cli.js doctor` → four lean lines: lean-manager and lean-worker `--exclude-dynamic-system-prompt-sections --tools Bash,Read,Edit,Write,Glob,Grep,ToolSearch`; lean-reviewer and lean-explorer add `--tools Bash,Read,Glob,Grep,ToolSearch --disable-slash-commands`; all with `env ENABLE_CLAUDEAI_MCP_SERVERS=false SLASH_COMMAND_TOOL_CHAR_BUDGET=1500`
- O1: `node dist/cli.js run --backend claude --kind implement --model haiku --prompt "Reply with the single word ok."` (run ebe66b4d, linked worktree, ends empty_diff as expected) → one usage event, 16,357 tokens per request (was 39,742 in #106)
- O1: `node dist/cli.js run --backend claude --kind ask --model haiku --prompt "Reply with the single word ok."` (runs 78c6537a and aef5944e) → one usage event each, 18,968 and 19,036 tokens: under 20k; above the worker because plan mode lists the credential deny rules (#107)
- O2: `claude -p ... --permission-mode plan --tools Bash,Read,Glob,Grep,ToolSearch --disable-slash-commands --output-format stream-json --verbose` → system init tools ["Bash","Glob","Grep","Read","ToolSearch"]: no Edit, Write or NotebookEdit
- 4: `npm run check` after the review fixes (daf3f57) → exit 0, 498 tests, 498 pass, 0 fail
- 7: `npm run check` → exit 0, 499 tests, 499 pass, 0 fail (205b6db)
- 7 red: `node --test test/claude.test.ts` with the new guard test on the old leanParts → 23 pass, 1 fail: "Claude gets no subagent tool unless the role allows delegation; review and ask never (#106)"
- O8: test/claude.test.ts
- 8: `npm run check` → exit 0, 499 tests, 499 pass, 0 fail (255a3a5)
- 9: `npm run check` → exit 0, 499 tests, 499 pass, 0 fail (9c3554f)
- 10: `node dist/cli.js run --backend claude --kind implement --model haiku` with a prompt asking for the LSP references of leanParts (run 920c40b6, worktree outside the temp folder) → events: ToolSearch, then an LSP call with an ok result and no denied actions; the answer came from LSP findReferences (2 references in src/backends/claude.ts; it missed the other files Grep finds, so LSP complements Grep)
- 10: the same in a worktree under Claude Code's temp folder (run 08bdc6b7) → the LSP tool refused the file there; probe worktrees must live outside it
- 10: `AGENT_MCP_CONFIG=<overlay with explorer lean.tools + WebSearch> node dist/cli.js run --backend claude --kind ask --model haiku` (run fc606e6b) → succeeded; events: ToolSearch, then a WebSearch call with an ok result, no denial, answer with a cited source; no allow rule needed
- 10: `ps -eo pid,etimes,args` filtered for typescript-language-server, tsserver, rust-analyzer, gopls, nixd and younger than 300 s, after a worker run that did not use LSP (run 3178dde0, 16,949 tokens per request with LSP in the list) → none started
- O9: test/claude.test.ts; runs 920c40b6 and fc606e6b
- 9: `npm run check` after the review fixes (a396ea2) → exit 0, 499 tests, 499 pass, 0 fail
- 5: `npm run check` → exit 0, 493 tests, 493 pass, 0 fail (docs from agy run 517f7ca8, applied and checked by the manager)

## Review triage

- codex-plan r1: 6 findings
- codex-plan r1 F1 [blocker] a tools element like "Read,Edit" or the "default" selector passes the filter and widens a review run => fixed (decisions: one name per element, default refused; step 1 and 3 tests)
- codex-plan r1 F2 [blocker] a resume_session request is a fresh admission, so the planned test cannot prove the same list => fixed (decisions: resume contract; O4 proven through admission in step 2)
- codex-plan r1 F3 [blocker] step 1 cannot pass npm run check: loosening table and config reference tests => fixed (step 1 adds test/configure.test.ts rows and docs/config.md keys)
- codex-plan r1 F4 usage is cumulative, so O1 lacks a per-request measurement => fixed (step 6 requires exactly one usage event)
- codex-plan r1 F5 no admission test, and env precedence for skill_budget 0 is unspecified => fixed (step 2 runs.test.ts case; env precedence decision and step 3 test)
- codex-plan r1 F6 stale exact assertions, fixture model, missing Claude block, permission-mode wording, release note => fixed (step 1 fixture, step 3 assertion updates, decisions, step 5)
- agy-plan r1: 6 findings
- agy-plan r1 F1 [blocker] test/configure.test.ts missing from step 1 and files => fixed (same as codex-plan r1 F3)
- agy-plan r1 F2 [blocker] docs/config.md must name the new keys in step 1 => fixed (same as codex-plan r1 F3)
- agy-plan r1 F3 a review list emptied by filtering must not omit --tools => fixed (decisions: --tools "" always; step 3 test)
- agy-plan r1 F4 doctor lines after the version check vanish without a Claude binary => fixed (step 4 emits them outside the loop; test without a binary)
- agy-plan r1 F5 step 1 tier names the wrong schema test file => fixed (tier 1 names the right tests)
- agy-plan r1 F6 start is at line 105; existing exact assertions; fake backend captures env names only => fixed (step 3)
- agy-diff r1: 0 findings
- codex-diff r1: 2 findings
- codex-diff r1 F1 the step 4 doctor test probes the host's real Codex when checking --backend codex => fixed (daf3f57)
- codex-diff r1 F2 doctor hides that skill_budget 0 removes SLASH_COMMAND_TOOL_CHAR_BUDGET => fixed (daf3f57)
- codex-diff r2: 3 findings
- codex-diff r2 F1 docs say every tools false role gets --disallowedTools; only a non-delegating implement run does => fixed (a396ea2)
- codex-diff r2 F2 the security note covers only the subagent guard, not the worker tool changes, LSP or WebSearch opt-in => fixed (a396ea2)
- codex-diff r2 F3 the doctor test checks the LSP list for lean-worker only, not lean-manager => fixed (a396ea2)

