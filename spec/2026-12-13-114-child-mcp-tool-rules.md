---
status: approved
issue: 114
intent: intent/2026-12-13-114-child-mcp-tool-rules.md
---

# Spec: Per-tool rules for a role's child MCP servers

The intent is approved with its proposed answers: rules live in a separate per-role map; they apply under
`"inherit"` to the servers they name; one server can't have an allow list and a block list together.

## Design

### Config (`src/config.ts`)

The role schema (line 48) gets an optional map:

```json
"roles": {
  "reviewer": {
    "child_mcp": ["github", "llm-index"],
    "child_mcp_tools": {
      "github": { "allow": ["get_*", "list_*", "search_*"] },
      "llm-index": { "block": ["reindex"] }
    }
  }
}
```

- Each key is a server name (the existing `name` type). Each value is a strict object with exactly one key,
  `allow` or `block`, holding 1 to 64 patterns. An object with both keys, or neither, is a config error (open
  question 3).
- A pattern is 1 to 128 characters of `[A-Za-z0-9_.-]` and `*`. `*` matches any run of characters, including
  none, and the pattern must match the whole tool name: `get_*` matches `get_issue`, not `forget_it`; `*` alone
  matches every tool. No other syntax: no `?`, classes or regexes.
- A rule for a server that a list `child_mcp` doesn't name is a config error, so a rule can never add a server
  (O4). Under `child_mcp: "inherit"`, any server may have a rule (open question 2).
- Without the key, nothing changes (O3).

One shared matcher, `toolAllowed(rules, server, tool)` in `src/policy.ts`, decides every case where agent-mcp
sees the call itself. A server without a rule allows every tool, as today.

`RunSpec` (`src/backends/types.ts:66`) gets `child_mcp_tools?: Record<string, { allow: string[] } | { block:
string[] }>`, set in `src/runs.ts` next to `child_mcp` (line 555). Servers that `childMcp()` removes, such as
agent-mcp without `allow_delegate`, keep no rule.

### Enforcement per backend (O2)

Each backend uses the strongest mechanism it has. A backend that can't enforce a role's rules refuses the run
with `tool_rules_unenforced`, before anything starts (intent constraint).

| Backend | Mechanism | A blocked tool |
| --- | --- | --- |
| Claude | A `PreToolUse` hook in the per-run settings | is refused at call time; the tool result is an error naming the rule |
| Codex | `-c mcp_servers.<name>.enabled_tools` / `disabled_tools` with exact names | is never registered; the model can't call it |
| agy, ACP transport (default) | `answerPermission` checks `ToolName` as well as `ServerName` | the permission request is rejected |
| agy, print transport | none that covers allow lists | the run is refused: `tool_rules_unenforced` |

**Claude** (`src/backends/claude.ts:124`). `settings()` adds a hook, `matcher: "mcp__.*"`, that runs
`agent-mcp tool-gate <runDir>/tool-rules.json` with `onFailure: "block"` and a 5-second timeout. `tool-gate` is
a hidden CLI command:
- it reads the hook's JSON from stdin;
- it splits `tool_name` into server and tool, using the server names in the rules file, longest first, because a
  name can hold `__`;
- it exits 2 with `blocked by child_mcp_tools: <server>/<tool>` on stderr when `toolAllowed` says no;
- otherwise it exits 0, as it does for a server without a rule.

The rules file is written next to `mcp.json` in the run directory. The hook is used for block lists too, so one
matcher decides everything on Claude. Claude's own deny globs can't express an allow list.

**Codex** (`src/backends/codex.ts:607`, `mcpOverrides`). For each server with a rule:
- If every pattern is an exact name, it pushes `-c mcp_servers.<name>.enabled_tools=[…]` (allow) or
  `disabled_tools=[…]` (block). No discovery is needed.
- If a pattern holds `*`, agent-mcp lists the server's tools first. It runs a short `codex app-server` with the
  run's login and overrides, sends `initialize`, then `mcpServerStatus/list` with `serverName` and
  `detail: "toolsAndAuthOnly"`, and reads the keys of `tools`. It expands the patterns against those names and
  pushes the exact lists.
- The list is taken fresh for every run, like agy's `mcp list` (`src/backends/agy.ts:95`), so a tool added since
  the last run is covered.
- A `toolsError`, a missing server or a failed call refuses the run (`tool_rules_unenforced`). An allow list
  that matches no tool gives `enabled_tools=[]`: the server stays, with no tools.

Codex hides a blocked tool rather than refusing the call. A call to it fails as an unknown tool. The run's meta
records the expanded lists (below), so the events show what was hidden. This is a stronger reading of O2's
"refused".

`mcpServerStatus/list` is in Codex 0.177.3 (the generated protocol has it). The step that adds it pins the method
and response fields in `src/backends/codex-protocol/` and adds a test against a fake app-server.

**agy ACP** (`src/backends/agy-acp.ts:57`). `answerPermission` gets the rules. The call is allowed only when the
server check passes and `toolAllowed(rules, ServerName, ToolName)` is true. A missing or non-string `ToolName` is
refused when the server has a rule. agy's print fixtures show `call_mcp_tool` carrying `ToolName` next to
`ServerName` (`test/fixtures/agy/mcp-allowed.ndjson:4`). O6 confirms that the ACP `rawInput` carries it too. If
it doesn't, the step refuses agy runs with rules instead (`tool_rules_unenforced`), and the plan records the
deviation.

**agy print** (`src/backends/agy.ts:86`). `denyRules` refuses a run whose role has any rule. Print mode is not the
default, and its rule syntax can't express an allow list.

### Events and meta (O2, O5)

- The run's `meta.json` gets `child_mcp_tools`: the role's rules and, on Codex, the expanded exact lists.
- A refused call shows as today's tool result with `ok: false`: on Claude the hook's message, on agy ACP the
  denied permission, already counted in `denied_actions`.
- `run --dry-run` and the `run_start` dry run return `child_mcp` and `child_mcp_tools` as the run would get
  them. Codex patterns are not expanded in a dry run: it doesn't start servers.
- `agent-mcp doctor` prints one `ok` line per role with rules, for example
  `roles.reviewer: github allow get_*, list_*, search_*; llm-index block reindex`. It also prints a `warn` line
  when the agy transport is `print` and a role has rules, because those runs will be refused.

### Loosening (O4, `src/configure.ts:69`)

`safeChange` treats these changes under `roles.<role>.child_mcp_tools` as safe:
- adding a server's rule where there was none;
- removing patterns from an `allow` list, as long as one is left;
- adding patterns to a `block` list.

Everything else counts as loosening: removing a rule or the whole map, emptying an allow list, removing a block
pattern, switching between allow and block, or editing a pattern. Patterns are compared as strings, so trading
`get_*` for `get_issue` reads as loosening. That is conservative, and correct, because the change is shown for
approval. `child_mcp_tools` is added to the list at line 76 of fields that path-length-4 model handling skips.

### Docs

- `docs/config.md`: the key, the pattern rules, `"inherit"`, and a table of how each backend enforces.
- `docs/security.md`: the Codex hide-not-refuse behaviour and the agy print refusal.
- `CHANGELOG.md`, under Unreleased.

The published MCP tool schemas don't change, so agy's size budget is untouched (intent constraint).

## Alternatives rejected

- **Object entries inside `child_mcp`.** These would change the type that `childMcp()`, three adapters and the
  loosening rules read, and break existing tooling that expects names.
- **Claude deny globs only.** They cover block lists but can't express an allow list.
- **Exact names only on Codex.** That avoids the discovery start, but O1 promises patterns. Discovery runs only
  when a Codex rule has a `*`, so roles with exact names pay nothing.
- **Enforcing by watching events and cancelling the run.** The tool would already have run.
- **An MCP proxy in front of child servers, as gw does.** It is a much larger change, and it was rejected in the
  gw review.
- **Allow and block together, with block winning.** It is easy to misread; one list per server is enough.

## Risks

- **Claude hook start cost.** Each MCP call starts a short node process, about 100 to 200 ms. Only roles with
  rules get the hook, and only for MCP tools (`matcher`).
- **Codex discovery.** It starts the server once more per run, and only when a pattern has `*`. A slow server
  delays the run, and the same start timeout applies. A server whose tools change between discovery and run is
  still covered for allow lists. A new tool that a block pattern should match is missed until the next run;
  this is noted in the docs.
- **Codex protocol drift.** The method or its fields may change in a later Codex version. The version gate and the
  pinned types catch it, and a failed discovery refuses the run.
- **agy `ToolName` in ACP.** This is unverified until O6. The fallback is to refuse, never to run unprotected.
- **Hosts.** Nothing changes on p620 or razer until the owner adds rules: no role there has `child_mcp`
  servers today.

## Verification

- O1: `test/config.test.ts`:
  - the example above loads;
  - these are refused: both lists, neither list, an empty list, a bad pattern character, and a rule for a server
    missing from a list `child_mcp`;
  - a rule loads under `"inherit"`;
  - `toolAllowed` is tested on exact names, `*`, a prefix, a middle `*` and whole-name matching.
- O2: unit tests per backend:
  - Claude: `settings()` has the hook only when rules exist, and `tool-gate` exits 2 or 0 on fixture stdin,
    including a server name with `__`.
  - Codex: the exact lists come out as `-c` overrides; a fake app-server expands `*` and refuses on `toolsError`.
  - agy ACP: `answerPermission` allows and refuses by `ToolName`, and refuses a missing `ToolName`.
  - agy print: a run with rules is refused with `tool_rules_unenforced`.
- O3: the existing adapter tests pass unchanged, and a role without the key produces no hook, no `-c` tool
  overrides and the same ACP answers.
- O4: `test/configure.test.ts` covers each safe change and each loosening listed above, and the config error for a
  rule naming a server outside `child_mcp`.
- O5: a dry-run test checks the fields; a doctor test checks the role line and the print-transport warning.
- O6 (live, p620 only): one temporary role overlay (`AGENT_MCP_CONFIG`) per backend, with `child_mcp: ["llm-index"]`
  and `child_mcp_tools: { "llm-index": { "allow": ["status"] } }`. An ask run calls `status`, which works, and
  then `search`, which is refused (Claude, agy ACP) or absent (Codex). The run ids, events and meta go in the
  plan's Evidence. The agy run also settles whether ACP `rawInput` carries `ToolName`.
