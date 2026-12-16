---
status: draft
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

1. `answerPermission` (and `mcpNameOf`, for event names) treat `mcp_<server>_<tool>` as `call_mcp_tool` for
   that server and tool: the server is the longest allowed server name with `mcp_<name>_` as a prefix; tool
   rules apply as for the lazy form; no match → `server_not_allowed`. With `child_mcp: "inherit"`: the tool
   rules' server names are matched the same way; no match → allowed if the name has the safe-name shape.
2. A `tool_call` update named `list_resources` or `read_resource` whose `rawInput.ServerName` is not allowed
   is recorded as a denial (`server_not_allowed`) and the turn is cancelled; the run ends `failed` with
   `denied_actions`. Allowed servers are unaffected.
3. A follow-up (`send`) whose text starts with `/` after whitespace gets the first line
   `agent-mcp: the next line is a message, not a command.`; first prompts are unchanged.
4. `default` mode: docs only.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a repeatable probe script drives agy acp through the cases | scripts/agy-acp-probe.ts run on p620 | pre-merge |
| O2 findings written up, each confirmed or refuted | spec and docs/notes/2026-12-16-agy-acp-probe.md | pre-merge |
| O3 each confirmed gap fixed with a fake-agy test | agy-acp.test.ts cases, red first | pre-merge |
| O4 nothing that works today breaks | allow-list and doctor probe tests; `npm run check`; live agy review | pre-merge |

## Steps

1. `scripts/agy-acp-probe.ts`: the probe from the spec (raw ACP, `answerPermission` with
   `child_mcp: ["context7"]`, cases A-mcp, A2-mcp-disallowed, B-builtin, C-default, D-slash, E-load), importing
   `../src/backends/agy-acp.ts`, workspaces under `os.tmpdir()`, output folder from `argv[3]`, printing shapes
   only (names, kinds, rawInput keys, usage keys). Not run in CI. → verify by
   `node scripts/agy-acp-probe.ts mcp2 <tmp>` on p620 showing the eager-tool permission line, and
   `npm run check` (lint and types cover `scripts/`).
   Deps: none
   Traps: no user paths in the file; it spends model turns, so it never runs in `npm test`.
   Skills: none
2. `src/backends/agy-acp.ts`: decisions 1-3 (`answerPermission` lines ~68-115, `mcpNameOf` ~34-40, `receive`
   tool-call branch ~372-397, `send` ~507-512). Fake agy: scenario support for an eager tool permission
   request, a `list_resources` tool call with a `ServerName`, and recording the follow-up prompt text.
   Tests in `test/agy-acp.test.ts` (helpers `mcp`, `command` at lines 25-33):
   - eager call to an allowed server → allowed; with a tool rule that denies the tool → `tool_rule`;
   - eager call to a disallowed server → `server_not_allowed`; server names with `-` and `_` resolve by
     longest match (`agent-mcp` vs `agent`);
   - `list_resources` on a disallowed server → run `failed`, `denied_actions`, one denial; on an allowed
     server → succeeds;
   - follow-up `/help` reaches agy with the fixed first line; a first prompt starting with `/` is unchanged.
   Red on `origin/main` first. → verify by `node --test test/agy-acp.test.ts test/runs.test.ts`, then
   `npm run check`.
   Deps: none
   Traps: #142 changes `receive` and the permission branch in a parallel branch; if it merges first, rebase
   and keep both (scope check before this step's resource check); existing allow-list, #123 denial and #136
   tests must pass unchanged; oxlint `--deny-warnings`.
   Skills: none
3. `docs/config.md` (agy `mode`): on ACP, `default` and `accept-edits` both edit without asking.
   `docs/security.md` §5 (line 252): eager MCP tools, and that resource reads on a disallowed server are
   detected and fail the run but are not prevented. `CHANGELOG.md`: Fixed and Security lines (#144).
   → verify by `grep -n "#144" docs/*.md CHANGELOG.md` and `npm run check`.
   Deps: 2
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the other wave-1 fixes (p620, razer).

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch state: an agy ask with `child_mcp: ["context7"]` that uses context7 →
  succeeds; doctor `--probe --backend agy` → `acp-probe ok`.

## Rollback

Revert the squash commit.

## Deviations

None yet.

## Evidence

## Review triage
