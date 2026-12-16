---
status: approved
issue: 144
spec: spec/2026-12-16-144-agy-acp-live-probe.md
coders:
  2: codex   # another provider named: owner wants a Codex/agy team per finding; agy reviews its own protocol
tiers:
  1: "light — move an existing probe script into the repo, one new file, run by hand"
  2: "heavy — security: MCP allow-list enforcement"
  3: "light — docs and changelog"
reviewers:
  - codex    # plan review (team policy); the plan has a heavy step
  - agy      # diff review: Codex implemented step 2; agy knows the shapes it sends
files:
  - scripts/agy-acp-probe.ts
  - src/backends/agy-acp.ts
  - test/agy-acp.test.ts
  - test/fixtures/agy/fake-acp.mjs
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-16-144-agy-acp-live-probe.md
dependencies: []
---

# Plan: what agy sends, and the fixes

Approved findings (spec; probe of agy 1.5.31 recorded in `docs/notes/2026-12-16-agy-acp-probe.md`):
eager MCP tools `mcp_<server>_<tool>` exist and today are denied even for an allowed server;
`list_resources` ran on a disallowed server with no permission request; `default` mode edits without asking;
a follow-up starting with `/` runs a slash command. Decisions:

1. Eager names are resolved against agy's configured servers: at run start, alongside `initialize`, run
   `agy mcp list` and keep its NAME column. `mcp_<rest>` resolves only when exactly one configured name `s`
   has `rest` starting with `s + "_"` → server `s`, tool `rest.slice(s.length + 1)`, then the same server and
   tool-rule checks as `call_mcp_tool` (`inherit` included). Zero or several matches, or no list → denied
   `server_not_allowed`. `mcpNameOf` names a resolved call `<server>/<tool>`.
2. A live `tool_call` frame (this run's session, while prompting, not cancelled) named `list_resources` or
   `read_resource`, judged by the frame's own `name` and its `rawInput.ServerName` (validated as a safe name),
   is recorded as a denial (`server_not_allowed`) when the server is not allowed or is missing/malformed; the
   turn is then stopped with `session/cancel` as a policy stop (not a caller cancel), and the run ends
   `failed` with `denied_actions`. Allowed servers and `inherit` are unaffected.
3. A follow-up (`send`) whose text starts with `/` after whitespace gets the first line
   `agent-mcp: the next line is a message, not a command.`; first prompts are unchanged.
4. `default` mode: docs only.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a repeatable probe script drives agy acp through the cases | scripts/agy-acp-probe.ts run on p620 | pre-merge |
| O2 findings written up, each confirmed, refuted or deferred | spec and probe notes; sub-agents not observed, deferred to #145 | pre-merge |
| O3 each confirmed gap fixed with a fake-agy test | agy-acp.test.ts cases, red first | pre-merge |
| O4 nothing that works today breaks | allow-list and doctor probe tests; `npm run check`; live agy review and ask | pre-merge |

## Steps

1. `scripts/agy-acp-probe.ts`: the probe from the spec (raw ACP, `answerPermission` with
   `child_mcp: ["context7"]`, cases A-mcp, A2-mcp-disallowed, B-builtin, C-default, D-slash, E-load), importing
   `../src/backends/agy-acp.ts`, workspaces under `os.tmpdir()`, output folder from `argv[3]`, printing shapes
   only (names, kinds, rawInput keys, usage keys, and for a `ServerName` only whether it is on the probe's
   allow-list). Not run in CI. → verify on p620 with `XDG_STATE_HOME=<tmp>/state node
   scripts/agy-acp-probe.ts all <tmp>/out` then `... mcp2 <tmp>/out`; expected shapes: A-mcp a
   `call_mcp_tool` permission allowed for context7; A2 a `list_resources` tool call with
   `serverInAllowList: false` and an `mcp_agent-mcp_agents_list` permission; C-default a `write_file`
   tool call with no permission; D-slash a `/help` reply; E-load `updatesBeforeResponse` > 0. Also
   `npm run lint` (scripts are linted; they are not in a tsconfig).
   Deps: none
   Traps: no user paths in the file; it spends model turns, so it never runs in `npm test`; it must not change
   agy settings (it only reads them through agy).
   Skills: none
2. `src/backends/agy-acp.ts`: decisions 1-3 (`answerPermission` lines ~68-115, `mcpNameOf` ~34-40, `receive`
   tool-call branch ~372-397, `send` ~507-512, the startup `flow` ~450). `answerPermission` takes the
   configured names as a new optional parameter. `agy mcp list` runs with the same binary and environment as
   the ACP child, a 10 s timeout and stdout only; header line skipped, names kept only if they match
   `safeName`. Fake agy (`test/fixtures/agy/fake-acp.mjs`): answer argv `mcp list` with a table from the
   scenario (`mcpList`), send an eager-tool permission request, send a `list_resources` frame with a given
   `ServerName` and hold the prompt until `session/cancel`, and record follow-up prompt text.
   Tests in `test/agy-acp.test.ts` (helpers `mcp`, `command` at lines 25-33):
   - eager call to an allowed server → allowed (red on main); with a tool rule that denies the tool →
     `tool_rule`; under `inherit` with rules on one server → the rule applies;
   - ambiguity: configured `foo` (allowed) and `foo_bar` (not allowed), request `mcp_foo_bar_baz` → denied
     `server_not_allowed`; a name matching no configured server → denied; `agy mcp list` failing → denied;
   - `list_resources` and `read_resource` on a disallowed server, and one with no `ServerName` → run
     `failed`, reason `denied_actions`, one denial, and the fake saw `session/cancel` (red on main); on an
     allowed server → succeeds; a resource frame for another session or during `session/load` → ignored;
   - follow-up `  /help` (leading spaces) reaches agy with the fixed first line (red on main); a first prompt
     starting with `/` is unchanged.
   Red on `origin/main` first. → verify by `node --test test/agy-acp.test.ts test/runs.test.ts`, then
   `npm run check`.
   Deps: none
   Traps: the policy stop must not set the caller-cancel flag, or policy reports `cancelled` before
   `denied_actions` (`src/policy.ts:690,697`); #142 changes `receive` and the permission branch in a parallel
   branch; if it merges first, rebase and keep both (its scope check covers this step's live-frame rule);
   existing allow-list, #123 denial and #136
   tests must pass unchanged; oxlint `--deny-warnings`.
   Skills: none
3. `docs/config.md` (agy `mode`): on ACP, `default` and `accept-edits` both edit without asking.
   `docs/security.md` §5 (line 252): eager MCP tools, and that resource reads on a disallowed server are
   detected and fail the run but are not prevented. `CHANGELOG.md`: Fixed and Security lines (#144).
   → verify by reading both doc sections in the diff (the eager-tool and resource sentences in security.md
   §5, the `default` sentence in config.md), `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep "#144"`,
   and `npm run check`.
   Deps: 2
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the other wave-1 fixes (p620, razer).

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch state: doctor `--probe --backend agy` → `acp-probe ok`; an agy
  review of a scratch repo with `review_target: "base:main"` → succeeded, no denials; an agy ask with
  `child_mcp: ["context7"]` asking it to resolve a library id with context7 → succeeded, its events name
  `context7/<tool>`; the same ask with `child_mcp: []` → failed `denied_actions`.

## Rollback

Revert the squash commit.

## Deviations

- Step 2 (after agy diff review r1): eager names also count workspace MCP servers from `.agents/mcp_config.json`,
  which `agy mcp list` omits; `parseServers` and `workspaceServers` moved from `src/backends/agy.ts` into
  `src/backends/agy-acp.ts` (agy.ts imports them), so `src/backends/agy.ts` changes though it is not in `files:`.
- `docs/notes/2026-12-16-agy-acp-probe.md` (the O2 record, committed with the spec) is not in `files:`.

## Evidence

- 2: `npm run check` → 639 pass, 0 fail
- 2 red: `node --test test/agy-acp.test.ts test/runs.test.ts` (old src) → 8 fail
- 1: `npm run lint` → exit 0 (scripts/agy-acp-probe.ts linted)
- 1: `XDG_STATE_HOME=<tmp>/state node scripts/agy-acp-probe.ts all <tmp>` and `... mcp2 <tmp>` → A-mcp call_mcp_tool allowed; A2 list_resources serverInAllowList false, eager permission denied; C write_file, no permission; D /help replied; E-load 5 updates before the answer
- O1: scripts/agy-acp-probe.ts
- O2: docs/notes/2026-12-16-agy-acp-probe.md
- 3: docs/config.md `mode` (default = accept-edits on ACP); docs/security.md §5 agy row (eager tools, resource reads); `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c '#144'` → 3
- 2: `node --test --test-name-pattern="workspace servers" test/agy-acp.test.ts` → 1 pass (red on the r1 code: 1 fail)
- 2: `node --test --test-name-pattern="no JSON warning" test/agy-acp.test.ts` → 1 pass (red without the guard: 1 fail)
- 2: `npm run check` → 641 pass, 0 fail
- O3: `node --test test/agy-acp.test.ts` → eager, ambiguity, workspace-server, resource-stop and slash tests pass
- O4: live p620, branch RunManager, scratch state: doctor `--probe --backend agy` → acp-probe ok; agy review base:main (run d4fa0292) → succeeded, found the off-by-one; ask using llm-index status (run d68f61db) → succeeded; ask using context7 (run 5452876d) → failed denied_actions, server_not_allowed
- 2: `node --test --test-name-pattern="both globally" test/agy-acp.test.ts` → 1 pass (dedup)

## Review triage
- codex-plan r1: 6 findings
- codex-plan r1 F1 [blocker] an eager name can split two ways; the allow-list alone can't tell => fixed (spec reopened)
- codex-plan r1 F2 a caller-style cancel would report cancelled, not denied_actions => fixed (plan r2: policy stop)
- codex-plan r1 F3 resource check had no scope or input rules => fixed (plan r2: live frame, own name, fail closed)
- codex-plan r1 F4 O1 check covered one probe case; no state isolation => fixed (plan r2: all cases, XDG_STATE_HOME)
- codex-plan r1 F5 O2 claimed more than recorded => fixed (plan r2: deferral; server membership re-recorded)
- codex-plan r1 F6 O4 live check omitted the review => fixed (plan r2)
- agy-diff r1: 4 findings
- agy-diff r1 F1 [blocker] workspace MCP servers missing from eager resolution => fixed (deviation; workspace test)
- agy-diff r1 F2 docs/notes not in files: => fixed (recorded under Deviations)
- agy-diff r1 F3 probe script logged server/tool names and titles => fixed (shape-only fields)
- agy-diff r1 F4 policy stop with output_schema warned about JSON => fixed (guard and test)
- agy-diff r2: 1 finding
- agy-diff r2 F1 a server named in both lists became ambiguous and was denied => fixed (dedup and test)
