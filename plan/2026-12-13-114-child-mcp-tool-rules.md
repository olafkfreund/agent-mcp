---
status: draft
issue: 114
spec: spec/2026-12-13-114-child-mcp-tool-rules.md
coders:
  3: codex   # independent once 1-2 are done (own files, own tests); the owner wants Codex coding on agent-mcp
  5: agy     # independent once 1-2 are done (agy adapter only); the owner wants agy coding on agent-mcp
tiers:
  1: "heavy — the config shape, the shared matcher and which changes count as loosening"
  2: "heavy — admission: which runs are refused, the version rule, and what reaches every adapter"
  3: "heavy — enforcement on Claude: a PreToolUse hook that blocks tool calls"
  4: "heavy — enforcement on Codex: tool discovery over the app-server protocol, fail-closed"
  5: "heavy — enforcement on agy: permission answers and denial events"
  6: "standard — doctor lines and docs, with tests"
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
  - src/server.ts
  - src/cli.ts
  - src/tool-gate.ts
  - src/doctor.ts
  - src/backends/types.ts
  - src/backends/claude.ts
  - src/backends/codex.ts
  - src/backends/codex-mcp-status.ts
  - src/backends/agy.ts
  - src/backends/agy-acp.ts
  - test/config.test.ts
  - test/configure.test.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - test/server.test.ts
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

## Decisions (from the re-approved spec, bf3b5a2)

### Config and matcher

- **Shape.** `roles.<role>.child_mcp_tools` is optional. It maps a server name (the `name` type at
  src/config.ts:7, a non-empty string) to a strict object with exactly one key, `allow` or `block`, holding 1 to 64
  patterns. Both keys, neither, or an empty list is a config error.
- **Patterns.** A pattern is 1 to 128 characters of `[A-Za-z0-9_.-]` and `*`. `*` matches any run of characters,
  including none, and the pattern must match the whole name. Nothing else is accepted.
- **Servers.** A rule for a server that a list `child_mcp` doesn't name is a config error. Under `"inherit"` any
  server may have a rule.
- **No key, no change.** Without `child_mcp_tools`, runs are exactly as today.
- **Matcher.** `toolAllowed(rules, server, tool)` in src/policy.ts:
  - a server without a rule allows every tool;
  - `allow` permits a tool when some pattern matches;
  - `block` permits a tool when no pattern matches.

### Admission

- **Filtering.** `RunSpec.child_mcp_tools?` keeps only the rules for servers that survive `childMcp()`. A dropped
  rule doesn't count for the refusals below.
- **Refusals.** A run whose spec still has rules is refused in two cases:
  - `tool_rules_unverified`: the backend version gate state isn't `"verified"`, even with `allow_unverified`. A
    backend gated by an ACP handshake (agy ACP) counts as verified when its handshake passes, as today.
  - `tool_rules_unenforced`: `adapter.capabilities(spec).mcp_allowlist` is `"unenforced"` for that spec. agy
    reports this on the `print` transport when the spec has rules. The check applies under `"inherit"` too.
- **No published input schema changes.**

### Claude

- **Settings.** With rules, the per-run settings get a second `PreToolUse` entry after the guard entry:
  `{ matcher: "mcp__.*", hooks: [{ type: "command", command, timeout: 5, onFailure: "block" }] }`.
- **Command.** `command` is the shell-quoted `process.execPath`, the CLI module path, the word `tool-gate`, and the
  rules file path. The CLI module path is `fileURLToPath(new URL("../cli" + extname(fileURLToPath(import.meta.url)),
  import.meta.url))`, so the same code works from `src/*.ts` and `dist/*.js`.
- **Rules file.** `<runDir>/tool-rules.json` is written next to `mcp.json`.
- **`tool-gate`** (hidden CLI command, src/tool-gate.ts):
  - It reads the hook JSON on stdin and takes the server from `mcp_server.name`.
  - It requires `tool_name` to start with `mcp__<server>__`, and takes the tool as the rest.
  - It exits 2 for a missing or non-string `mcp_server.name`, a prefix mismatch, bad JSON, or an unreadable rules
    file. It fails closed.
  - It exits 2 with `blocked by child_mcp_tools: <server>/<tool>` on stderr when `toolAllowed` says no, and exits 0
    otherwise.
- **Event.** When a tool result is an error whose text starts with `blocked by child_mcp_tools:`, the adapter emits
  `{ type: "tool_denied", name: "<server>/<tool>" }`.

### Codex

For every server with a rule, the adapter discovers its tools first, in the run's own launch context:
- **Launch.** It uses the pinned `spec.binary`, `spec.cwd`, `spec.env`, `-p <profile>` when set, the login flags,
  and the overrides built so far.
- **Call.** It sends `initialize`, then `mcpServerStatus/list` with `{ serverName, detail: "toolsAndAuthOnly" }`, and
  follows `nextCursor` until it is null.
- **Validation.** It needs exactly one row named after the server, a `tools` object, and `toolsError` null.
  Anything else, a timeout (15 s), or a failed call throws `tool_rules_unenforced: Codex tool discovery failed`.
- **Override.** It writes `-c mcp_servers.<name>.enabled_tools=[…]`: the discovered names that `toolAllowed`
  permits, as a TOML string array. `disabled_tools` is never written. An empty result writes `[]`.
- **Event.** It emits `{ type: "tool_rules", name: "<server>", tools: [...] }`.
- **Types.** Discovery types and runtime validation live in a new hand-written file,
  src/backends/codex-mcp-status.ts. The generated `codex-protocol/0.172` closure is not touched: its README describes
  a generated closure, and 0.172.0 is not known to have the method. A missing method fails discovery, so the run is
  refused.

### agy

- **ACP.** `answerPermission` gets the rules. A `call_mcp_tool` call is allowed only when the server check passes and
  `toolAllowed(rules, ServerName, ToolName)` is true. A non-string `ToolName` is refused when the server has a rule.
- **Event.** A refusal because of a rule emits `{ type: "tool_denied", name: "<server>/<tool>" }`, using names that
  already passed `safeName`.
- **Print transport.** Refused at admission.
- **ToolName missing.** If ACP lacks `ToolName` (step 7), agy runs with rules are refused, and O6 stays open for the
  owner.

### Record

- **Meta.** `meta.json` gets `child_mcp_tools`, after filtering.
- **Dry run.** The `run_start` dry run and CLI `run --dry-run` return `child_mcp` and `child_mcp_tools`, after
  filtering. `DryReply` (src/run-schemas.ts:119), `ADMITTED_KEYS` (src/server.ts:105) and the `run_start` output
  schema (src/server.ts:137-145) get both fields. Codex patterns are not expanded in a dry run.
- **Events.** `tool_denied` and `tool_rules` are stored in `events.ndjson`. `run_status` shows them as
  `{ t, type, name }`, and `RunEvent` (src/backends/types.ts:118) gets both variants.

### Doctor

- **Role lines.** These are printed once, before the per-backend loop, with backend `-`, check `tool-rules`, and
  status `ok`. There is one line per role with rules, for example
  `roles.reviewer: github allow get_*, list_*; llm-index block reindex`.
- **Warning.** One `warn` line is added when `backends.agy.transport` is `print` and any role has rules.

### Loosening (src/configure.ts)

Under `roles.<role>.child_mcp_tools`:
- **Safe:**
  - adding the map, or a server's rule, where none was;
  - an `allow` list that is a non-empty subset of the old one;
  - a `block` list that is a superset of the old one.
- **Loosening:** everything else, including:
  - removing a rule or the map;
  - switching between `allow` and `block`;
  - editing a pattern (patterns compare as strings).
- **Field list.** `child_mcp_tools` joins the field list at line 76, so a server named `model` or `effort` isn't read
  as a model binding.

### Docs

- docs/config.md: the key, the pattern rules, `"inherit"`, and the per-backend table.
- docs/security.md: Codex hides tools rather than refusing them, the version rule, and the agy print refusal.
- CHANGELOG.md: an Unreleased entry.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 per-server allow or block lists with exact names and * patterns | test/config.test.ts shape tests; test/policy.test.ts toolAllowed table | pre-merge |
| O2 each backend refuses a tool the rules leave out and the record shows it | test/cli.test.ts tool-gate via the generated hook command; test/claude.test.ts hook and tool_denied; test/codex.test.ts fake discovery and tool_rules; test/agy-acp.test.ts answers and tool_denied; test/runs.test.ts admission refusals | pre-merge |
| O3 no rules gives today's servers and tools | existing adapter tests unchanged; no-rules cases in the same files | pre-merge |
| O4 rules only narrow and widening is loosening | test/configure.test.ts rows; config error for a server outside child_mcp | pre-merge |
| O5 dry run and doctor show the effective rules | test/runs.test.ts and test/server.test.ts dry-run fields; test/cli.test.ts doctor lines | pre-merge |
| O6 live: an allowed tool works and a blocked one is refused on each backend | step 7 run ids and event lines on p620 | pre-merge |

## Steps

1. **Config, matcher and loosening.**
   - src/config.ts, role schema (lines 48-62): add `child_mcp_tools`, plus a role `superRefine` that rejects rule
     keys missing from a list `child_mcp`.
   - src/policy.ts: `export type ToolRules` and `export function toolAllowed`.
   - src/configure.ts (lines 69-77): add the safe-change rules at path lengths 3, 4 and 5, and add
     `child_mcp_tools` to the field list at line 76.
   - Run `npm run schema`.
   - Tests:
     - test/config.test.ts: the example loads. Refused: both lists, neither list, an empty list, a pattern with
       `?`, `/` or a space, a 129-character pattern, and a rule for a server missing from `child_mcp`. A rule
       under `"inherit"` loads.
     - test/policy.test.ts: a `toolAllowed` table covering exact names, `*`, a prefix, a middle `*`, whole-name
       matching (`get_*` vs `forget_it`), a server without a rule, and block versus allow.
     - test/configure.test.ts: one row per safe change and per loosening listed, including first-map addition,
       whole-map removal, an allow/block switch, and a server named `model`.
   - → red first; verify by `npm run check`.
   - Deps: none.
   - Traps: config is strict; never edit `~/.config/agent-mcp/config.json`.
2. **Admission, record and dry run.**
   - src/backends/types.ts:66: add `child_mcp_tools?`. Line 118: add the `tool_denied` and `tool_rules` event
     variants (`tool_rules` carries `tools: string[]`).
   - src/policy.ts `childMcp()` (line 500):
     - it gets the role's rules;
     - it returns `{ child_mcp, child_mcp_tools }`, dropping rules for servers it filters out;
     - when rules survive and the capability is `"unenforced"`, it throws `tool_rules_unenforced`. This also runs
       on the `"inherit"` path, before its early return.
   - src/runs.ts:
     - lines 555-561: use the new return value, computing the capability with `child_mcp_tools` already on the
       spec;
     - after the version gate (line 526): refuse `tool_rules_unverified` when rules exist and `state !==
       "verified"`, whatever `allow_unverified` says;
     - add both fields to the dry-run reply (line 566) and `child_mcp_tools` to `Meta` and its initializer.
   - src/run-schemas.ts: `DryReply` and `Meta`.
   - src/server.ts:105 and 137-145: the dry-run output keys and schema.
   - src/backends/agy.ts:272: `capabilities(spec)` returns `mcp_allowlist: "unenforced"` when the transport is
     `print` and `spec?.child_mcp_tools` has keys.
   - Tests:
     - test/runs.test.ts:
       - a dry run returns both fields;
       - meta has the rules;
       - agy print with rules is refused (`tool_rules_unenforced`), under a list and under `"inherit"`;
       - an unverified version with `allow_unverified: true` and rules is refused (`tool_rules_unverified`);
       - a rule for agent-mcp dropped by delegation filtering causes no refusal;
       - with no rules, the spec, meta and dry reply equal today's.
     - test/server.test.ts: a dry-run reply with the fields validates against the output schema.
   - → red first; verify by `npm run check`, then `git apply --check` (read-only) on
     `~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch`.
   - Deps: 1.
   - Traps:
     - the patch has hunks in src/runs.ts, src/run-schemas.ts and src/server.ts; if it stops applying, report it
       in the PR and don't reshape the code;
     - grep every caller of `childMcp()` before changing its return type.
3. **Claude.**
   - src/tool-gate.ts: `export async function toolGate(rulesPath: string, input: string): Promise<{ code: 0 | 2;
     message?: string }>`, as decided.
   - src/cli.ts: a `tool-gate` case that imports src/tool-gate.ts directly (not commands.ts), reads stdin, and
     exits with the code. It is not added to USAGE.
   - src/backends/claude.ts:
     - `start` (line 145) writes `tool-rules.json` when rules exist;
     - `settings(spec)` (line 124) adds the hook entry after the guard entry, with the command as decided;
     - the result parser (around line 248) emits `tool_denied` for an error result whose text starts with the
       marker.
   - Tests:
     - test/claude.test.ts: the hook is present with rules and absent without; the guard entry is unchanged and
       comes first; the rules file is written; a fixture error result with the marker gives `tool_denied`.
     - test/cli.test.ts: run the exact generated hook command (taken from `settings()`) through `sh -c`, with
       fixture stdin:
       - allowed → 0;
       - blocked → 2 with the message;
       - a server without a rule → 0;
       - a server `a__b` with tool `c__d`, taken from `mcp_server.name` → right decision;
       - `mcp_server` missing → 2;
       - prefix mismatch → 2;
       - bad JSON → 2;
       - a missing rules file → 2.
   - → red first; verify by `node --test test/claude.test.ts test/cli.test.ts`, then `npm run check`.
   - Deps: 1, 2.
   - Traps:
     - the herdr patch has a hunk in src/cli.ts; check it again;
     - print only server and tool names.
4. **Codex.**
   - src/backends/codex-mcp-status.ts: minimal request and response types for `mcpServerStatus/list`, plus
     `parseStatusPage(value): { rows: { name: string; tools: string[]; toolsError: string | null }[]; next: string |
     null }`, which throws on any unexpected shape.
   - src/backends/codex.ts:
     - `inspect()` (line 634) gets optional `binary`, `args` (login, profile, overrides), `cwd` and `timeoutMs`
       parameters, keeping today's defaults for existing callers;
     - `mcpOverrides` (line 607), after the server loop, runs discovery and pushes `enabled_tools` for each server
       with a rule, as decided;
     - the `tool_rules` events are emitted once the run's sink exists (`mcpOverrides` returns them and `start`
       emits them).
   - Tests in test/codex.test.ts, with a fake app-server following the existing fake pattern:
     - an owner-narrowed tool list (the fake lists only `status`, `get`) with `allow: ["*"]` gives exactly those
       two;
     - `block: ["search"]` over `get,recent,search,status` gives `enabled_tools=["get","recent","status"]`;
     - `allow: ["get*"]` gives `["get"]`;
     - pagination across two pages;
     - each of these is refused: `toolsError`, a missing row, two rows, a malformed `tools`, a timeout;
     - the discovery launch gets `-p <profile>`, the run cwd and `spec.binary`;
     - a tool name with `.` is quoted correctly in the `-c` value;
     - no rules gives today's overrides and starts no discovery;
     - a `tool_rules` event is written.
   - → red first; verify by `node --test test/codex.test.ts`, then `npm run check`.
   - Deps: 1, 2.
   - Traps:
     - exec mode (`profile_mode: "exec"`) uses the same `mcpOverrides`, and discovery still uses the app-server;
     - server names match `^[a-zA-Z0-9_-]+$` (line 616).
5. **agy.**
   - src/backends/agy-acp.ts `answerPermission` (line 49): add a `rules` parameter, passed at line 268 as
     `spec.child_mcp_tools`, and apply the `ToolName` check. On a rule refusal, the caller at line 268 emits
     `tool_denied`.
   - Tests:
     - test/agy-acp.test.ts: allowed tool allowed; blocked tool rejected; missing `ToolName` rejected when the
       server has a rule and allowed when it has none; `"inherit"` with a rule still checked; `denied_actions`
       counts the refusal; a `tool_denied` event is written.
     - test/agy.test.ts: `capabilities(spec)` is `"unenforced"` on print with rules, `"enforced"` on print
       without rules, and `"enforced"` on ACP.
   - → red first; verify by `node --test test/agy-acp.test.ts test/agy.test.ts`, then `npm run check`.
   - Deps: 1, 2.
   - Traps: `safeName` (agy-acp.ts) still guards the server name; don't widen it.
6. **Doctor and docs.**
   - src/doctor.ts: the role lines and the print warning, pushed once before the backend loop (line 181).
   - Test in test/cli.test.ts: two backends chosen give exactly one `tool-rules` line per role, plus the warning
     with `transport: "print"`.
   - docs/config.md, docs/security.md and CHANGELOG.md, as decided.
   - → verify by `npm run check`.
   - Deps: 1-5.
   - Traps: the docs test rejects machine names (p510, p620) and `/home/` paths; the config reference test needs
     every schema key named in docs/config.md.
7. **Live (manager), on p620 after `npm run build`.**
   - An `AGENT_MCP_CONFIG` overlay of the installed config sets, for the `explorer` role,
     `child_mcp: ["llm-index"]` and `child_mcp_tools: { "llm-index": { "allow": ["status"] } }`. No user config is
     edited.
   - For claude, codex and agy (ACP), run `node dist/cli.js run --kind ask --role explorer --backend <b>`. The
     prompt tells it to call llm-index `status`, then `search` with query `x`.
   - Evidence comes from the backend record, not the answer:
     - `status`: a successful `llm-index/status` tool result in `events.ndjson`;
     - `search` on Claude and agy: a `tool_denied` event `llm-index/search` and an `ok: false` result;
     - `search` on Codex: the `tool_rules` event shows `["status"]` and no `llm-index/search` call. The spec's
       live discovery check showed that Codex honours `enabled_tools`.
   - The agy run settles whether ACP `rawInput` carries `ToolName`. If it doesn't, step 5 changes to refuse agy
     runs with rules, recorded as a Deviation in the same commit; O6 stays open for the owner.
   - Record the run ids and event lines in Evidence.
   - Deps: 1-6.
   - Traps: never p510 or razer; the overlay's `explorer` role must keep its backend versions verified (run
     `doctor` first).

## Post-merge

1. Tell the nixos_config session the merged commit. No host uses the key, so the bump changes nothing until the
   owner adds rules. Check that `herdr-observation.patch` still applies.

## Tests

`npm run check` → exit 0, all tests pass (508 on the #112 branch; 507 on main, plus the new ones). Live checks in
step 7.

## Rollback

Revert the merge commit. A config that sets `child_mcp_tools` fails to load on the old build (strict schema), so
remove the key first.

## Deviations

None yet.

## Evidence

## Review triage

- codex r1: 9 findings
- codex r1 F1 [blocker] Codex lists replaced the owner's enabled_tools/disabled_tools and could widen them => fixed (spec fb05b28: discovery in the run's context plus a positive enabled_tools subset)
- codex r1 F2 [blocker] a Codex block pattern failed open for tools appearing later => fixed (spec fb05b28: positive enabled_tools snapshot, disabled_tools never written)
- codex r1 F3 [blocker] the Claude server/tool split by longest prefix is ambiguous => fixed (spec fb05b28: mcp_server.name, fail closed on mismatch; step 3 tests)
- codex r1 F4 [blocker] admission did not check that the binary supports enforcement => fixed (spec fb05b28: tool_rules_unverified ignores allow_unverified; step 2)
- codex r1 F5 Codex discovery could use a different binary, cwd or profile, and ignored pagination and validation => fixed (step 4: launch context, nextCursor, parseStatusPage)
- codex r1 F6 the Codex lists had no record path and denials did not name the tool => fixed (tool_rules and tool_denied events; steps 2-5)
- codex r1 F7 O6 could pass on the model's report, and the agy fallback conflicted with O6 => fixed (step 7 uses backend events; spec: O6 stays open for the owner)
- codex r1 F8 admission ordering, delegation filtering and DryReply fields were unspecified => fixed (step 2)
- codex r1 F9 file scope and references were wrong (protocol dir, name regex, dotted names, doctor placement) => fixed (codex-mcp-status.ts, src/server.ts in files, step 4 dotted tool name, step 6 doctor before the loop)
