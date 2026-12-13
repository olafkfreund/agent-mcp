---
status: draft
issue: 114
spec: spec/2026-12-13-114-child-mcp-tool-rules.md
coders:
  3: codex   # independent once 1-2 are done (own files, own tests); the owner wants Codex coding on agent-mcp
  5: agy     # independent once 1-2 are done (agy adapter only); the owner wants agy coding on agent-mcp
tiers:
  1: "heavy — the config shape, the shared matcher and which changes count as loosening"
  2: "heavy — admission: which runs are refused and what reaches every adapter"
  3: "heavy — enforcement on Claude: a PreToolUse hook that blocks tool calls"
  4: "heavy — enforcement on Codex: tool discovery over the app-server protocol, fail-closed"
  5: "heavy — enforcement on agy: permission answers and the print-transport refusal"
  6: "standard — doctor line and docs, with tests"
  7: "standard — live checks on three backends, no code"
reviewers:
  - codex (plan)   # default plan reviewer
  - codex (diff)   # steps 1, 2, 4 and 6 are implemented by Claude, step 5 by agy
  - agy (diff)     # step 3 is implemented by Codex; the owner wants agy reviewing on agent-mcp
files:
  - src/config.ts
  - src/configure.ts
  - schema/config.schema.json
  - src/policy.ts
  - src/runs.ts
  - src/run-schemas.ts
  - src/cli.ts
  - src/tool-gate.ts
  - src/doctor.ts
  - src/backends/types.ts
  - src/backends/claude.ts
  - src/backends/codex.ts
  - src/backends/agy.ts
  - src/backends/agy-acp.ts
  - test/config.test.ts
  - test/configure.test.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
  - test/claude.test.ts
  - test/codex.test.ts
  - test/agy.test.ts
  - test/agy-acp.test.ts
  - test/fixtures/**
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-13-114-child-mcp-tool-rules.md
dependencies: []
---

# Plan: Per-tool rules for a role's child MCP servers

## Decisions (from the approved spec)

- Config: `roles.<role>.child_mcp_tools`, optional, a map from server name (the existing `name` type) to a
  strict object with exactly one key, `allow` or `block`, holding 1 to 64 patterns. Both keys, neither, or an
  empty list is a config error.
- Pattern: 1 to 128 characters of `[A-Za-z0-9_.-]` and `*`. `*` matches any run of characters, including none,
  and the pattern must match the whole name (`get_*` matches `get_issue`, not `forget_it`). Nothing else.
- A rule for a server not named by a list `child_mcp` is a config error. Under `child_mcp: "inherit"`, any server
  may have a rule. Without the key, nothing changes.
- `toolAllowed(rules, server, tool)` in src/policy.ts is the one matcher: a server without a rule allows every
  tool. Allow: some pattern matches. Block: no pattern matches.
- `RunSpec.child_mcp_tools?` is set next to `child_mcp`. Servers that `childMcp()` removes keep no rule.
- Refusal before start: a role with rules on a backend whose `capabilities(spec).mcp_allowlist` is
  `"unenforced"` for that spec fails admission with `tool_rules_unenforced`, under `"inherit"` too. agy's
  `capabilities(spec)` reports `"unenforced"` when its transport is `print` and the spec has rules. No published
  schema changes, so agy's size budget is untouched.
- Claude: when rules exist, the per-run settings get a `PreToolUse` hook, `matcher: "mcp__.*"`, `timeout: 5`,
  `onFailure: "block"`, running `agent-mcp tool-gate <runDir>/tool-rules.json`. The command is the running
  build's own entry, `shellQuote(process.execPath) shellQuote(<cli module path>)`, so PATH doesn't matter.
  `tool-gate` is a hidden CLI command:
  - it reads the hook JSON on stdin and splits `tool_name` (`mcp__<server>__<tool>`) by the rule file's server
    names, longest first;
  - it exits 2 with `blocked by child_mcp_tools: <server>/<tool>` on stderr when `toolAllowed` says no, and
    0 otherwise;
  - bad stdin or an unreadable rules file exits 2, so it fails closed.
  The hook covers block lists too. The rules file is written next to `mcp.json`.
- Codex: in `mcpOverrides`, for each server with a rule:
  - exact names only: `-c mcp_servers.<name>.enabled_tools=[…]` (allow) or `disabled_tools=[…]` (block), as
    TOML string arrays;
  - with a `*`: discovery first, through the existing `inspect()` helper (src/backends/codex.ts:640) on the
    run's env and overrides. It sends `mcpServerStatus/list` with `{ serverName, detail: "toolsAndAuthOnly" }`
    and takes the keys of `tools`, then expands the patterns to exact lists.
  Discovery is fresh for every run. A `toolsError`, a missing server, a failed call or a timeout throws
  `tool_rules_unenforced: Codex tool discovery failed` and the run fails before the turn. An allow list that
  matches nothing gives `enabled_tools=[]`.
- agy ACP: `answerPermission` gets the rules. A `call_mcp_tool` call is allowed only when the server check passes
  and `toolAllowed(rules, ServerName, ToolName)` is true. A non-string `ToolName` is refused when the server has
  a rule.
- agy print: refused at admission, as above.
- Meta: `meta.json` gets `child_mcp_tools`, the role's rules. On Codex the adapter adds the expanded lists through
  the existing event sink, as one `note` event naming each server's exact list.
- Dry run (CLI `run --dry-run` and `run_start` dry run) returns `child_mcp` and `child_mcp_tools`. Codex patterns
  are not expanded there.
- Doctor: one `ok` line per role with rules, for example
  `roles.reviewer: github allow get_*, list_*; llm-index block reindex`. It adds a `warn` line when the agy
  transport is `print` and any role has rules.
- Loosening, under `roles.<role>.child_mcp_tools`: these are safe:
  - adding a server's rule where none was;
  - an `allow` list that is a non-empty subset of the old one;
  - a `block` list that is a superset of the old one.
  Every other change is loosening: removal, switching between allow and block, or an edited pattern. Patterns
  compare as strings.
- Docs: docs/config.md covers the key, patterns, `"inherit"` and the per-backend table. docs/security.md covers
  Codex hiding tools and the agy print refusal. CHANGELOG.md gets an Unreleased entry.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 per-server allow or block lists with exact names and * patterns | test/config.test.ts shape tests; test/policy.test.ts toolAllowed table | pre-merge |
| O2 each backend refuses a tool the rules leave out and the events show it | test/claude.test.ts and test/cli.test.ts tool-gate; test/codex.test.ts overrides and fake discovery; test/agy-acp.test.ts answers; test/runs.test.ts agy print refusal | pre-merge |
| O3 no rules gives today's servers and tools | existing adapter tests unchanged; no-rules cases in the same files | pre-merge |
| O4 rules only narrow and widening is loosening | test/configure.test.ts rows; config error for a server outside child_mcp | pre-merge |
| O5 dry run and doctor show the effective rules | test/runs.test.ts dry-run fields; test/cli.test.ts doctor line and warning | pre-merge |
| O6 live: an allowed tool works and a blocked one is refused on each backend | step 7 run ids, events and meta on p620 | pre-merge |

## Steps

1. Config shape, the matcher and loosening:
   - src/config.ts, role schema (line 48-62): add `child_mcp_tools` as decided. Add a role-level
     `superRefine` that rejects rule keys missing from a list `child_mcp`.
   - src/policy.ts: export `toolAllowed`, plus `type ToolRules`.
   - src/configure.ts (lines 69-77): the safe-change rules above, at path lengths 3, 4 and 5, and add
     `child_mcp_tools` to the field list at line 76.
   - `npm run schema`.
   - Tests:
     - test/config.test.ts: the example loads; refused are both lists, neither list, an empty list, a pattern
       with `?` or `/`, a 129-character pattern, and a rule for a server not in `child_mcp`; accepted is a rule
       under `"inherit"`.
     - test/policy.test.ts: a `toolAllowed` table with exact names, `*`, a prefix, a middle `*`, whole-name
       matching, a server without a rule, and block versus allow.
     - test/configure.test.ts: one row for each safe change and each loosening.
   → red: the new tests fail first; verify by `npm run check`.
   Deps: none. Traps: config is strict; never edit `~/.config/agent-mcp/config.json`. The `name` regex is the
   one at src/config.ts:6.
2. Admission and wiring:
   - src/backends/types.ts:66: add `child_mcp_tools?`.
   - src/runs.ts:555-561: set it from the role, then drop keys for servers that `childMcp()` removed. After
     `childMcp()`, when rules exist and `adapter.capabilities(spec).mcp_allowlist === "unenforced"`, throw
     `PolicyError("tool_rules_unenforced", …)`. Do this before the `"inherit"` return path too: move the check
     into `childMcp()` (src/policy.ts:500), which gets the rules.
   - Add `child_mcp_tools` to the dry-run result (line 566) and to `Meta` (src/run-schemas.ts) and its
     initializer.
   - src/backends/agy.ts:272: `capabilities(spec)` returns `mcp_allowlist: "unenforced"` when the transport is
     `print` and `spec?.child_mcp_tools` has keys.
   - Tests in test/runs.test.ts:
     - a dry run shows both fields;
     - meta has the rules;
     - an agy print run with rules is refused with `tool_rules_unenforced`, under a list and under `"inherit"`;
     - with no rules, the spec and meta are byte-identical to today.
   → red first; verify by `npm run check`, then run `git apply --check` (read-only) on
   `~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch`.
   Deps: 1. Traps:
   - that patch has hunks in src/runs.ts (the `Meta` initializer) and src/run-schemas.ts. If it no longer
     applies, report it in the PR and don't reshape the code.
   - `childMcp()`'s other callers: grep them.
3. Claude:
   - src/tool-gate.ts: `export async function toolGate(rulesPath, stdin): Promise<{ code: 0 | 2; message?:
     string }>`.
   - src/cli.ts: a `tool-gate` case that imports it directly, not through commands.ts. Leave it out of USAGE.
   - src/backends/claude.ts `settings(spec)` (line 124): when `spec.child_mcp_tools` has keys, write
     `tool-rules.json` to `spec.runDir` in `start` (beside `mcp.json`, line 145). Add a second `PreToolUse`
     entry, `{ matcher: "mcp__.*", hooks: [{ type: "command", command, timeout: 5, onFailure: "block" }] }`,
     next to the existing Bash guard entry. `command` is
     `shellQuote(process.execPath) + " " + shellQuote(fileURLToPath(new URL("../cli" + extname(new
     URL(import.meta.url).pathname), import.meta.url))) + " tool-gate " + shellQuote(path)`, so it works from
     both `src/*.ts` and `dist/*.js` (`rewriteRelativeImportExtensions`).
   - Tests:
     - test/claude.test.ts: the hook is present with rules and absent without; the Bash guard entry is
       unchanged; the rules file is written.
     - test/cli.test.ts: run `node src/cli.ts tool-gate <file>` with fixture stdin:
       - an allowed tool exits 0;
       - a blocked tool exits 2 with the message;
       - a server without a rule exits 0;
       - a server name holding `__` splits right;
       - bad JSON exits 2;
       - a missing rules file exits 2.
   → red first; verify by `node --test test/claude.test.ts test/cli.test.ts`, then `npm run check`.
   Deps: 1, 2. Traps:
   - the herdr patch has a hunk in src/cli.ts; check it again with `git apply --check`.
   - Hooks merge as an array under `PreToolUse`; keep the guard hooks first.
   - Never print rule contents beyond server and tool names.
4. Codex:
   - src/backends/codex.ts `mcpOverrides` (line 607): after the server loop, handle each server with a rule as
     decided. Discovery goes through `inspect()` (line 640), given the overrides built so far and a 15-second
     limit; add a timeout parameter to `inspect`, with today's 5 seconds as the default.
   - Add the `mcpServerStatus/list` params and response types that are used to
     `src/backends/codex-protocol/0.172/v2/` (generated by `codex app-server generate-ts` 0.177.3; copy only
     the fields used).
   - Emit one `note` event with the expanded lists.
   - Tests in test/codex.test.ts:
     - exact lists become the right `-c` strings, with TOML quoting of a name holding `.`;
     - a fake app-server (the existing fake pattern) answers `mcpServerStatus/list`: `get_*` expands to the
       fake's matching names; `toolsError` throws `tool_rules_unenforced`; a missing server throws too; an
       allow list matching nothing gives `enabled_tools=[]`;
     - no rules gives the same overrides as today.
   → red first; verify by `node --test test/codex.test.ts`, then `npm run check`.
   Deps: 1, 2. Traps:
   - exec mode (`profile_mode: "exec"`) uses the same `mcpOverrides`, and discovery still uses the app-server.
   - Server names here match `^[a-zA-Z0-9_-]+$` (line 616).
5. agy:
   - src/backends/agy-acp.ts `answerPermission` (line 49): add a `rules` parameter, passed from line 268 as
     `spec.child_mcp_tools`. Apply the decided `ToolName` check.
   - Tests in test/agy-acp.test.ts: an allowed tool is allowed; a blocked tool is rejected; a missing
     `ToolName` is rejected when the server has a rule and allowed when it has none; `"inherit"` with a rule is
     still checked; `denied_actions` counts the refusal.
   - test/agy.test.ts: `capabilities(spec)` is `"unenforced"` on print with rules and `"enforced"` on ACP.
   → red first; verify by `node --test test/agy-acp.test.ts test/agy.test.ts`, then `npm run check`.
   Deps: 1, 2. Traps: `safeName` (agy-acp.ts) still guards the server name; don't widen it.
6. Doctor and docs:
   - src/doctor.ts: the role lines and the print warning, beside the `skills` check (line 255). Test in
     test/cli.test.ts.
   - docs/config.md, docs/security.md, CHANGELOG.md as decided.
   → verify by `npm run check`.
   Deps: 1-5. Traps:
   - the docs test rejects machine names (p510, p620) and `/home/` paths;
   - the config reference test needs every schema key named in docs/config.md.
7. Live (manager), on p620 after `npm run build`:
   - An `AGENT_MCP_CONFIG` overlay of the installed config sets, for the `explorer` role,
     `child_mcp: ["llm-index"]` and `child_mcp_tools: { "llm-index": { "allow": ["status"] } }`. No user config
     file is edited.
   - For each backend (claude, codex, agy on ACP), run `node dist/cli.js run --kind ask --role explorer
     --backend <b>` with a prompt that calls llm-index `status`, then `search` with query "x", and reports both
     results.
   - Expected: `status` works; `search` is refused (Claude: hook message; agy: denied permission) or absent
     (Codex: not registered; the note event lists `enabled_tools`).
   - Record the run ids, the events and the meta in Evidence.
   - The agy run settles whether ACP `rawInput` carries `ToolName`. If it doesn't, step 5 changes to refuse agy
     runs with rules, recorded as a Deviation in the same commit.
   Deps: 1-6. Traps: never p510 or razer; restore any agy config change byte for byte.

## Post-merge

1. Tell the nixos_config session the merged commit. Nothing on the hosts uses the key, so the bump changes
   nothing until the owner adds rules; check `herdr-observation.patch` still applies.

## Tests

`npm run check` → exit 0, all tests pass (507 on main, plus the new ones). Live checks in step 7.

## Rollback

Revert the merge commit. A config that sets `child_mcp_tools` then fails to load on the old build (strict
schema), so remove the key first.

## Deviations

None yet.

## Evidence

## Review triage
