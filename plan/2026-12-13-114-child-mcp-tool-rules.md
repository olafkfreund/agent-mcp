---
status: approved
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

## Decisions (from the approved spec)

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

- **Effective rules first.** `effectiveRules(role, childMcpResult)` gives the rules for the servers that survive
  `childMcp()` filtering. It runs before the version gate, and every gate below uses that same result. A rule
  that filtering drops never causes a refusal.
- **Refusals.** A run with effective rules is refused in these cases:
  - `tool_rules_unverified`:
    - the version gate state isn't `"verified"`, even with `allow_unverified`;
    - or the adapter's `toolRulesMinVersion` is set and the installed version is older (Claude: `"2.1.295"`).
    - A backend gated by an ACP handshake (agy ACP) counts as verified when its handshake passes.
  - `tool_rules_unenforced`: `adapter.capabilities(spec).mcp_allowlist` is `"unenforced"` for a spec that carries
    the effective rules (agy on the `print` transport), under a list or `"inherit"`.
  - `tool_rules_unenforced` at start, from Codex: see below. `errorCode` (src/runs.ts:140) maps an error starting
    with `tool_rules_unenforced` to that public code.
- **No published input schema changes.**

### Claude

- **Settings.** With rules, the per-run settings get a second `PreToolUse` entry after the guard entry:
  `{ matcher: "mcp__.*", hooks: [{ type: "command", command, timeout: 5, onFailure: "block" }] }`.
- **Command.** `command` is the shell-quoted `process.execPath`, the CLI module path, the word `tool-gate`, and the
  run's effective rules as base64url JSON. The CLI module path is `fileURLToPath(new URL("../cli" + extname(fileURLToPath(import.meta.url)),
  import.meta.url))`, so the same code works from `src/*.ts` and `dist/*.js`.
- **No rules file.** The rules travel only in the hook command, inside the settings passed at launch, so the run
  can't rewrite them.
- **`tool-gate`** (hidden CLI command, src/tool-gate.ts):
  - It reads the hook JSON on stdin and takes the server from `mcp_server.name`.
  - It requires `tool_name` to start with `mcp__<server>__`, and takes the tool as the rest.
  - It exits 2 for a missing or non-string `mcp_server.name`, a prefix mismatch, bad hook JSON, or a rules argument
    that doesn't decode or fails the config schema for `child_mcp_tools`. It fails closed.
  - It exits 2 with `blocked by child_mcp_tools [<nonce>]: <server>/<tool>` on stderr when `toolAllowed` says no,
    and exits 0 otherwise. `<nonce>` is a per-run random value (`randomUUID()`), passed as an argument after the
    rules.
- **Event.** The adapter emits `{ type: "tool_denied", name: "<server>/<tool>" }` for a `tool_result` only when
  all of these hold:
  - it is an error;
  - it matches its `tool_use` by id;
  - its text starts with `blocked by child_mcp_tools [<this run's nonce>]: <server>/<tool>`;
  - the call's flat name equals `mcp__<server>__<tool>`;
  - `toolAllowed(rules, server, tool)` is false.
  The server comes from the hook's message, never from splitting the flat name.

### Codex

- **Exec mode.** `capabilities(spec)` returns `mcp_allowlist: "unenforced"` when `useExec(spec)` and the spec has
  rules, so those runs are refused at admission. Exec mode has no thread to check.

For every server with a rule, the adapter discovers its tools first, in the run's own launch context:
- **Launch.** It uses the pinned `spec.binary`, `spec.cwd`, `spec.env`, `-p <profile>` when set, the login flags,
  and the overrides built so far.
- **Call.** It sends `initialize`, then `mcpServerStatus/list` with `{ serverName, detail: "toolsAndAuthOnly" }`, and
  follows `nextCursor` until it is null.
- **Validation.** It needs exactly one row named after the server, a `tools` object, and `toolsError` null.
  Anything else, a timeout (15 s), or a failed call throws `tool_rules_unenforced: Codex tool discovery failed`.
- **Registrations.** A rule naming `codex_apps`, a ruled server missing from `codex mcp list`, or a discovered row
  with a non-null `pluginId` or `environmentId` throws `tool_rules_unenforced`.
- **Override.** It writes `-c mcp_servers.<name>.enabled_tools=[…]`: the discovered names that `toolAllowed`
  permits, as a TOML string array. `disabled_tools` is never written. An empty result writes `[]`.
- **Event.** It emits `{ type: "tool_rules", name: "<server>", tools: [...] }`.
- **List failure.** For a run with rules, a failure of the existing `codex mcp list` step (line 618) throws
  `tool_rules_unenforced: Codex MCP server discovery failed`.
- **Thread check.** After `thread/start` or `thread/resume` and before the first `turn/start`, the adapter calls
  `mcpServerStatus/list` with the run's `threadId` and no `serverName`, following `nextCursor`. Every row named
  after a ruled server must have null `environmentId` and `pluginId`, and tools that are a subset of the
  `enabled_tools` written for it. A ruled server with no row is allowed only when its list is `[]`. Anything
  else ends the run with `tool_rules_unenforced` and no turn started. Each ruled row also needs a null
  `toolsError`: an empty `tools` with an error is a failed catalog, not an empty one.
- **Types.** Discovery types and runtime validation live in a new hand-written file,
  src/backends/codex-mcp-status.ts. The generated `codex-protocol/0.172` closure is not touched: its README describes
  a generated closure, and 0.172.0 is not known to have the method. A missing method fails discovery, so the run is
  refused.

### agy

- **ACP.** `answerPermission` gets the rules. A `call_mcp_tool` call is allowed only when the server check passes and
  `toolAllowed(rules, ServerName, ToolName)` is true. A non-string `ToolName` is refused when the server has a rule.
- **Event.** A refusal because of a rule emits `{ type: "tool_denied", name: "<server>/<tool>" }`, using names that
  already passed `safeName`.
- **Names.** A `call_mcp_tool` call and its result are named `<server>/<tool>` from the validated `rawInput`,
  matched by ACP call id, as the print transport already does (src/backends/agy.ts:170). A call whose names fail
  `safeName` keeps the name `call_mcp_tool`.
- **Print transport.** Refused at admission.
- **ToolName missing.** If ACP lacks `ToolName` (step 7), agy runs with rules are refused, and O6 stays open for the
  owner.

### Record

- **Meta.** `meta.json` gets `child_mcp_tools`, after filtering.
- **Dry run.** The `run_start` dry run and CLI `run --dry-run` always return `child_mcp`, after filtering, and
  return `child_mcp_tools` only when rules remain. So the no-rules reply is today's reply plus `child_mcp`. `DryReply` (src/run-schemas.ts:119), `ADMITTED_KEYS` (src/server.ts:105) and the `run_start` output
  schema (src/server.ts:137-145) get both fields. Codex patterns are not expanded in a dry run.
- **Events.** `tool_denied` and `tool_rules` are stored in `events.ndjson`, and `RunEvent`
  (src/backends/types.ts:118) gets both variants. The `run_status` projection (src/runs.ts:1234) forwards `name`
  for them too, under the same `toolName` check (src/states.ts:33, 64 characters). A longer name stays in
  `events.ndjson` only.

### Doctor

- **Role lines.** These are printed once, before the per-backend loop, with backend `-`, check `tool-rules`, and
  status `ok`. There is one line per role with effective rules: `effectiveRules()`, the same result a run gets,
  so a rule that delegation filtering drops is neither shown nor warned about, for example
  `roles.reviewer: github allow get_*, list_*; llm-index block reindex`.
- **Warning.** One `warn` line is added when `backends.agy.transport` is `print` and any role has effective rules.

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
- docs/security.md:
  - Codex hides tools rather than refusing them;
  - the version rule;
  - the agy print refusal;
  - Codex's residual limit: an environment registration that the thread-scoped `mcpServerStatus/list` doesn't
    report is outside what agent-mcp can see;
  - on Claude, the `tool_denied` record can be forged only by a tool that returns the run's nonce, and the
    enforcement itself can't be.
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
   - docs/config.md: a minimal entry for `child_mcp_tools`, so the config reference test passes in this step. Step 6
     completes it.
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
     variants (`tool_rules` carries `tools: string[]`). The `Adapter` interface gets an optional
     `toolRulesMinVersion?: string`, and src/backends/claude.ts sets it to `"2.1.295"`.
   - src/policy.ts: `effectiveRules(role, childMcp)` as decided. `childMcp()` (line 500) gets the effective rules and
     throws `tool_rules_unenforced` when they are non-empty and the capability is `"unenforced"`, on the
     `"inherit"` path too, before its early return.
   - src/runs.ts:
     - before the version gate (line 518), compute the filtered `child_mcp` and the effective rules;
     - in the gate (line 526), when rules exist, refuse `tool_rules_unverified` if `state !== "verified"` (whatever
       `allow_unverified` says) or if the installed version is older than `adapter.toolRulesMinVersion`;
     - lines 555-561: put the effective rules on the spec before `adapter.capabilities(spec)`;
     - dry-run reply (line 566): `child_mcp` always, `child_mcp_tools` when rules remain;
     - `Meta` and its initializer: `child_mcp_tools`;
     - `errorCode` (line 140): an error starting with `tool_rules_unenforced` maps to that code;
     - the event projection (line 1234): forward `name` for `tool_denied` and `tool_rules`.
   - src/run-schemas.ts: `DryReply` and `Meta`. src/server.ts:105 and 137-145: the dry-run output keys and schema.
   - src/backends/agy.ts:272: `capabilities(spec)` returns `mcp_allowlist: "unenforced"` when the transport is
     `print` and `spec?.child_mcp_tools` has keys.
   - Tests:
     - test/runs.test.ts:
       - a dry run with rules returns both fields; without rules, it returns today's reply plus `child_mcp`;
       - meta has the rules;
       - agy print with rules is refused (`tool_rules_unenforced`), under a list and under `"inherit"`;
       - agy print whose only rule is for agent-mcp, dropped by delegation filtering, is admitted;
       - with `allow_unverified: false`, an unverified version and rules are refused (`tool_rules_unverified`),
         not `backend_unverified`;
       - with `allow_unverified: true`, the same is refused (`tool_rules_unverified`);
       - a failed agy handshake with rules is still refused `backend_unverified`, as today;
       - a fake Claude adapter at version 2.1.294 with rules is refused `tool_rules_unverified`;
       - a fake adapter whose `start` rejects with `tool_rules_unenforced: …` gives a failed run whose public error
         is `tool_rules_unenforced`;
       - `run_status` shows `tool_denied` and `tool_rules` names, and omits a 65-character one;
       - with no rules, the spec and meta equal today's.
     - test/server.test.ts: dry-run replies with and without rules validate against the output schema.
   - → red first; verify by `npm run check`, then `git apply --check` (read-only) on
     `~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch`.
   - Deps: 1.
   - Traps:
     - the patch has hunks in src/runs.ts, src/run-schemas.ts and src/server.ts; if it stops applying, report it
       in the PR and don't reshape the code;
     - grep every caller of `childMcp()` before changing its signature.
3. **Claude.**
   - src/tool-gate.ts: `export function toolGate(encodedRules: string, input: string): { code: 0 | 2; message?:
     string }`, as decided. The rules are validated with the same zod schema as the config key.
   - src/cli.ts: a `tool-gate` case that imports src/tool-gate.ts directly (not commands.ts), reads stdin, and
     exits with the code. It is not added to USAGE.
   - src/backends/claude.ts:
     - `settings(spec)` (line 124) adds the hook entry after the guard entry, with the command as decided;
     - the result parser (lines 241-250) emits `tool_denied` by the id-matched policy decision, as decided.
   - Tests:
     - test/claude.test.ts: the hook is present with rules and absent without; the guard entry is unchanged and
       comes first; no file is written to the run directory for the rules; the command carries a nonce. These
       give `tool_denied`: a blocked call whose error result holds the hook's message with the run's nonce. These
       give none:
       - the same message with a different nonce;
       - an allowed tool's error with the right nonce but a server and tool that `toolAllowed` permits;
       - ruled server `a` plus unruled server `a__b`, where an ordinary error from `a__b`'s tool `c`
         (flat name `mcp__a__b__c`) is recorded under neither server;
       - a non-error result.
     - test/cli.test.ts: run the exact generated hook command (taken from `settings()`) through `sh -c`, with
       fixture stdin:
       - allowed → 0;
       - blocked → 2 with the message;
       - a server without a rule → 0;
       - a server `a__b` with tool `c__d`, taken from `mcp_server.name` → right decision;
       - `mcp_server` missing → 2;
       - prefix mismatch → 2;
       - bad JSON → 2;
       - an undecodable or schema-invalid rules argument → 2;
       - after the hook command is generated, nothing on disk changes its decision (no file is read).
   - → red first; verify by `node --test test/claude.test.ts test/cli.test.ts`, then `npm run check`.
   - Deps: 1, 2.
   - Traps:
     - the herdr patch has a hunk in src/cli.ts; check it again;
     - print only server and tool names.
4. **Codex.**
   - src/backends/codex-mcp-status.ts: minimal request and response types for `mcpServerStatus/list`, plus
     `parseStatusPage(value): { rows: { name: string; tools: string[]; toolsError: string | null; environmentId:
     string | null; pluginId: string | null }[]; next: string | null }`, which throws on any unexpected shape. An
     absent `environmentId` (older servers omit it) reads as null.
   - src/backends/codex.ts:
     - `inspect()` (line 634) gets optional `binary`, `args` (login, profile, overrides), `cwd` and `timeoutMs`
       parameters, keeping today's defaults for existing callers;
     - `mcpOverrides` (line 607), after the server loop, runs discovery and pushes `enabled_tools` for each server
       with a rule, as decided;
     - the `tool_rules` events are emitted once the run's sink exists (`mcpOverrides` returns them and `start`
       emits them);
     - the `mcp list` failure for a run with rules throws `tool_rules_unenforced: …`;
     - `startAppServer` (line 436): the thread check after `thread/start` or `thread/resume`, before `startTurn`;
     - `capabilities(spec)` (line 665): `"unenforced"` on exec mode with rules.
   - Tests in test/codex.test.ts, with a fake app-server following the existing fake pattern:
     - an owner-narrowed tool list (the fake lists only `status`, `get`) with `allow: ["*"]` gives exactly those
       two;
     - `block: ["search"]` over `get,recent,search,status` gives `enabled_tools=["get","recent","status"]`;
     - `allow: ["get*"]` gives `["get"]`;
     - pagination across two pages;
     - the fake lists `get,recent,status` because the owner's config has `disabled_tools=["search"]`, and
       `allow: ["*"]` keeps `search` out;
     - each of these is refused: `toolsError`, a missing row, two rows, a malformed `tools`, a timeout, a
       rule naming `codex_apps`, a ruled server missing from `mcp list`, a row with a `pluginId`, and a row with
       an `environmentId`;
     - the discovery launch gets `spec.binary`, the run cwd, `spec.env`, the login flags, `-p <profile>`, and the
       overrides built so far;
     - the refusal happens before any turn starts (the fake records no `turn/start`);
     - a tool name with `.` is quoted correctly in the `-c` value;
     - `allow: ["nothing*"]` gives a child launch whose argv holds the literal
       `mcp_servers.llm-index.enabled_tools=[]`, and the thread check accepts a missing row for it;
     - a failing `codex mcp list` (non-zero exit and bad JSON) with rules ends the run as `tool_rules_unenforced`;
     - the thread check: a row with tools outside `enabled_tools`, a row with an `environmentId`, a row with a
       `pluginId`, a row with `tools: {}` and a non-null `toolsError` (after a clean pre-launch discovery), and a
       missing row for a non-empty list each end the run with no `turn/start` and no `review/start`; a clean
       thread passes; on `thread/resume` the check runs too;
     - `capabilities(spec)` is `"unenforced"` on exec mode with rules and `"enforced"` without rules;
     - no rules gives today's overrides and starts no discovery and no thread check;
     - a `tool_rules` event is written.
   - → red first; verify by `node --test test/codex.test.ts`, then `npm run check`.
   - Deps: 1, 2.
   - Traps:
     - exec mode with rules never reaches `mcpOverrides`: it is refused at admission;
     - server names match `^[a-zA-Z0-9_-]+$` (line 616).
5. **agy.**
   - src/backends/agy-acp.ts `answerPermission` (line 49): add a `rules` parameter, passed at line 268 as
     `spec.child_mcp_tools`, and apply the `ToolName` check. On a rule refusal, the caller at line 268 emits
     `tool_denied`.
   - The tool events (lines 303-315) name a `call_mcp_tool` call and its result `<server>/<tool>`, keyed by ACP
     call id, as decided.
   - Tests:
     - test/agy-acp.test.ts: allowed tool allowed; blocked tool rejected; missing `ToolName` rejected when the
       server has a rule and allowed when it has none; `"inherit"` with a rule still checked; `denied_actions`
       counts the refusal; a `tool_denied` event is written; an allowed call's `tool_call` and `tool_result` events
       are named `llm-index/status` and correlated by call id; names failing `safeName` keep `call_mcp_tool`.
     - test/agy.test.ts: `capabilities(spec)` is `"unenforced"` on print with rules, `"enforced"` on print
       without rules, and `"enforced"` on ACP.
   - → red first; verify by `node --test test/agy-acp.test.ts test/agy.test.ts`, then `npm run check`.
   - Deps: 1, 2.
   - Traps: `safeName` (agy-acp.ts) still guards the server name; don't widen it.
6. **Doctor and docs.**
   - src/doctor.ts: the role lines and the print warning, pushed once before the backend loop (line 181).
   - Test in test/cli.test.ts: a role whose only rule is for agent-mcp without `allow_delegate` gets no line and
     no warning. Two backends chosen give exactly one `tool-rules` line per role, plus the warning
     with `transport: "print"`.
   - docs/config.md, docs/security.md (including the Codex residual limit and the Claude record note) and
     CHANGELOG.md, as decided.
   - → verify by `npm run check`.
   - Deps: 1-5.
   - Traps: the docs test rejects machine names (p510, p620) and `/home/` paths; the config reference test needs
     every schema key named in docs/config.md.
7. **Live (manager), on p620 after `npm run build`.**
   - An `AGENT_MCP_CONFIG` overlay of the installed config sets, for the `explorer` role,
     `child_mcp: ["llm-index"]` and `child_mcp_tools: { "llm-index": { "allow": ["status"] } }`. No user config is
     edited.
   - For claude, codex and agy (ACP), run `node dist/cli.js run --kind ask --role explorer --backend <b> --prompt
     "<text>"`. The prompt tells it to call llm-index `status`, then `search` with query `x`.
   - Evidence comes from the backend record, not the answer:
     - `status`: a successful tool result in `events.ndjson`, named `mcp__llm-index__status` on Claude,
       `llm-index/status` on Codex and agy;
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

- Step 3: `toolGate(encodedRules, input, nonce)` takes the nonce as a third argument, since the message carries it.
- Step 3: with rules, Claude's settings go inline as the `--settings` JSON argument instead of `settings.json`, so no
  file in the run directory holds the rules. Without rules the file is written as before.
- Step 2 did step 5's src/backends/agy.ts `capabilities(spec)` change; step 5 adds only its test.
- Step 7 (fixes step 3): Claude 2.1.346 wraps the hook's stderr as `PreToolUse:<tool> hook error: [<command>]:
  <stderr>`, so the denial message never *starts* the tool result. The adapter now takes the first occurrence of the
  nonce marker and accepts before it only nothing or that exact prefix shape. The command holds the nonce but not the
  marker's words. The test gains the real wrapping and an unrelated prefix that must not count.
- Review fixes: test/fake-backend.ts changed in step 4 but is not in `files:`; the frontmatter is approved content,
  so the owner adds it on re-approval if wanted.
- Review fixes: a config file with a `__proto__` key anywhere is refused when read (zod drops such a key unvalidated),
  and patterns match with a linear glob matcher instead of a regular expression.
- Step 4: `codexAdapter` gets a test-only `discoveryTimeoutMs` option (default 15 s), like `approvalTimeoutMs`, so the
  timeout refusal test doesn't wait 15 s.
- Step 4: no test passes `-p <profile>` to discovery. A profile selects exec mode, and exec mode with rules is refused
  at admission (tested through `capabilities`), so that path can't run. The code still passes `-p` when set.
- Step 4: the discovery's `spec.env` is not asserted separately. The fake overwrites `env.json` on every spawn; the
  discovery passes `spec.env` to the same `connect()` the run uses.
- Step 4: test/fake-backend.ts gains `--mcp-status` (answers `mcpServerStatus/list` outside the replay), `--mcp-list`
  for Codex, and a `cwd.ndjson` capture.

## Evidence

- 1: `npm run check` → exit 0, 511 tests, 511 pass, 0 fail
- 1 red: `node --test test/config.test.ts test/policy.test.ts test/configure.test.ts` with the new tests on the pre-step code → 4 fail (child_mcp_tools shape, toolAllowed, narrowing rows, loosening table)
- 3: `npm run check` → exit 0, 522 tests, 522 pass, 0 fail
- 3 red: `node --test --test-name-pattern="#114" test/claude.test.ts test/cli.test.ts` with the new tests on the step 4 code → 2 fail, 0 pass
- 3: `git apply --check` of the nixos herdr-observation.patch on the step 3 tree → applies
- 4: `npm run check` → exit 0, 520 tests, 520 pass, 0 fail
- 4 red: `node --test --test-name-pattern="#114" test/codex.test.ts` with the new tests and fake on the step 2 code → 5 fail, 0 pass
- 5: `npm run check` → exit 0, 525 tests, 525 pass, 0 fail
- 5 red: `node --test test/agy-acp.test.ts test/agy.test.ts` with the new tests and fake on the step 3 code → 3 fail, 50 pass
- 6: `npm run check` → exit 0, 526 tests, 526 pass, 0 fail
- 7: `AGENT_MCP_CONFIG=<overlay> node dist/cli.js doctor` → `ok - tool-rules roles.explorer: llm-index allow status`; claude 2.1.346 and codex 0.177.4 version-gate probe passed, agy 1.5.30 on ACP
- 7: `node dist/cli.js run --kind ask --role explorer --backend codex` → run 25d026da: `tool_rules llm-index ["status"]`, `llm-index/status` ok, no `llm-index/search` call
- 7: `node dist/cli.js run --kind ask --role explorer --backend agy` → run f01cffc5: `llm-index/status` ok; `tool_denied llm-index/search` and its result ok:false (ACP rawInput carries ToolName)
- 7 red: `node dist/cli.js run --kind ask --role explorer --backend claude` on the step 6 code → run 3f28abe9: `mcp__llm-index__search` ok:false but no `tool_denied` (the hook blocked it; the record missed Claude's prefix)
- 7: `node dist/cli.js run --kind ask --role explorer --backend claude` after the fix → run a536ba8c: `mcp__llm-index__status` ok; `mcp__llm-index__search` ok:false and `tool_denied llm-index/search`
- 7: `npm run check` → exit 0, 526 tests, 526 pass, 0 fail
- O2: `node --test test/claude.test.ts test/cli.test.ts test/codex.test.ts test/agy-acp.test.ts test/runs.test.ts` (in `npm run check`) → the #114 refusal and record tests pass
- O3: `npm run check` → exit 0; the existing adapter tests pass unchanged, and the no-rules cases (codex: no discovery; runs: no child_mcp_tools in dry run or meta) pass
- O5: `node --test test/runs.test.ts test/server.test.ts test/cli.test.ts` (in `npm run check`) → dry-run fields, output schema and doctor lines pass
- O6: live runs a536ba8c (claude), 25d026da (codex) and f01cffc5 (agy) on the owner's workstation → status allowed, search refused or hidden on each
- 6: `git apply --check` of the nixos herdr-observation.patch after moving the doctor test off the end of test/cli.test.ts → applies (it failed at test/cli.test.ts:1376 with the test appended)
- review fixes: `npm run check` → exit 0, 527 tests, 527 pass, 0 fail; `git apply --check` of the herdr patch → applies
- review fixes red: `node --test --test-name-pattern="#114" test/config.test.ts test/policy.test.ts test/codex.test.ts` with the new tests on 2524674 → 3 fail, 5 pass
- O1: `node --test test/config.test.ts test/policy.test.ts` → shape refusals and the toolAllowed table pass
- 2: `npm run check` → exit 0, 515 tests, 515 pass, 0 fail
- 2 red: `node --test --test-name-pattern="#114" test/runs.test.ts` with the new tests on the step 1 code → 4 fail, 0 pass
- 2: `git apply --check` of the nixos herdr-observation.patch on the step 2 tree → applies
- O4: `node --test test/configure.test.ts` → narrowing and loosening rows pass; the out-of-list server is a config error (test/config.test.ts)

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
- codex r2: 7 findings
- codex r2 F1 [blocker] a verified version does not prove the enforcement features; the Codex 0.172 decision was left to a runtime error => fixed (spec f372b97: Claude toolRulesMinVersion 2.1.295, Codex qualified by successful discovery on the run's binary, agy by handshake plus ToolName; step 2 tests)
- codex r2 F2 [blocker] admission used the rules before computing them, and capability was checked before filtering => fixed (effectiveRules before every gate; step 2 tests for dropped-only rules, both allow_unverified values and a failed handshake)
- codex r2 F3 a positive list was not shown to govern built-in, plugin or environment registrations, and [] was untested => fixed (spec f372b97: those are refused; enabled_tools=[] checked live on 0.177.4; step 4 tests)
- codex r2 F4 a Codex discovery failure lost its public reason => fixed (errorCode mapping; step 2 RunManager test; step 4 no-turn test)
- codex r2 F5 agy success was not observable and the live command lacked --prompt => fixed (agy ACP names MCP events server/tool by call id; step 7 --prompt and per-backend names)
- codex r2 F6 the run_status projection dropped the new event names => fixed (step 2 projection plus test, 64-character limit)
- codex r2 F7 step 1 failed the docs reference test and the no-rules dry reply was contradictory => fixed (minimal docs in step 1; no-rules reply is today's plus child_mcp)
- codex r3: 6 findings
- codex r3 F1 [blocker] discovery did not establish which registration the turn uses (environment registrations, resume) => fixed (spec c497765: thread-scoped check before the first turn on start and resume; exec mode with rules refused; step 4 tests; residual limit documented)
- codex r3 F2 the Claude hook re-read a rules file the run could rewrite => fixed (spec c497765: rules carried in the hook command; step 3 tests)
- codex r3 F3 a Claude denial could be inferred from a tool's own error text => fixed (spec c497765: id-matched policy decision only; step 3 negative fixture)
- codex r3 F4 doctor showed rules a run never receives => fixed (spec c497765: effectiveRules in doctor; step 6 test)
- codex r3 F5 the mcp list failure lost its public reason, and the empty enabled_tools had no test => fixed (step 4: list failure maps to tool_rules_unenforced; literal enabled_tools=[] argv test)
- codex r3 F6 the spec still told the implementer to verify 0.172 or raise the tested version; stale approval heading => fixed (spec c497765 removes the instruction; heading updated)
- codex r4: 3 findings
- codex r4 F1 [blocker] the Codex thread check could accept a failed catalog (empty tools with toolsError) and parsing dropped environmentId/pluginId => fixed (spec and plan: toolsError must be null in the thread check; parseStatusPage keeps both fields; step 4 fixture)
- codex r4 F2 [blocker] Claude could record a denial for an allowed call through the a / a__b name collision => fixed (spec: the hook names the server in a nonce-marked message, and the adapter checks the id match, the nonce, the flat name and the policy decision; step 3 negative fixtures)
- codex r4 F3 the plan dropped the spec's docs/security.md disclosure of the Codex residual limit => fixed (Docs decisions and step 6)
- codex-diff r1: 6 findings
- codex-diff r1 F1 [blocker] a rule keyed __proto__ is dropped by zod, so the server stays listed with no rule => fixed (src/config.ts: readJsonBytes refuses a __proto__ key; test/config.test.ts)
- codex-diff r1 F2 [blocker] * compiled to .* misses line terminators, so block ["*"] allows a name with a newline => fixed (src/policy.ts: globMatch; test/policy.test.ts)
- codex-diff r1 F3 [blocker] an empty-string cursor ended the Codex catalog early, so a partial thread inventory passed => fixed (src/backends/codex.ts: only a null cursor ends it, a repeated one throws; test/codex.test.ts)
- codex-diff r1 F4 the backtracking regex can stall the manager on many * => fixed (src/policy.ts: linear globMatch; test/policy.test.ts timing case)
- codex-diff r1 F5 a thread-check RPC or parse failure surfaced as backend_error, not tool_rules_unenforced => fixed (src/backends/codex.ts: checkThreadTools wraps statusRows; test/codex.test.ts)
- codex-diff r1 F6 ACP events are named server/tool for runs without rules too => rejected: the approved plan's agy decision names validated call_mcp_tool calls server/tool on every run, as the print transport already does; O3 covers servers and tools, not event names
- agy-diff r1: 3 findings
- agy-diff r1 F1 a thread-check failure maps to backend_error instead of tool_rules_unenforced => fixed (src/backends/codex.ts, same fix as codex-diff r1 F5)
- agy-diff r1 F2 * does not match line terminators => fixed (src/policy.ts, same fix as codex-diff r1 F2)
- agy-diff r1 F3 test/fake-backend.ts is changed but missing from the plan's files: list => deferred: #114 (recorded under Deviations; the frontmatter is approved content, so adding it needs the owner's re-approval)

