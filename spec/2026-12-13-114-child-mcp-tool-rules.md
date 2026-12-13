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
agent-mcp without `allow_delegate`, keep no rule, and a dropped rule doesn't count for the refusals below.

### Admission (O2)

The servers and rules a run gets are computed first: `childMcp()` filtering, then the rules for the servers that
remain. Every gate below uses that same result, so a rule that filtering drops (agent-mcp without
`allow_delegate`) never causes a refusal.

A run that still has rules is admitted only when all of these hold:
- **The backend version is verified.** `allow_unverified` (`src/runs.ts:526`) doesn't apply. Otherwise the run is
  refused with `tool_rules_unverified`.
- **The version has the feature enforcement needs.** "Verified" only means the tested version or a passed
  file-read probe; that probe doesn't exercise these features. So each backend also needs:
  - **Claude:** 2.1.295 or later. `mcp_server` came in 2.1.274, and `onFailure: "block"` in 2.1.295, so a hook that
    crashes or times out blocks. An older version is refused with `tool_rules_unverified`. The gate also fails
    closed by itself: a missing `mcp_server` field blocks the call.
  - **Codex:** the decision is a check at run time, not a raised tested version. Both checks below, the
    discovery before launch and the check inside the run's thread, must succeed on the binary the run uses. A
    binary without `mcpServerStatus/list` fails them, and the run is refused. `codexTestedVersion` stays
    0.172.0. Codex honours `enabled_tools`, including `[]`, which leaves a server with no tools (checked live
    on 0.177.4). Exec mode (`profile_mode: "exec"` or a role `profile`) has no thread to check, so Codex runs
    with rules on exec mode are refused with `tool_rules_unenforced` (capability).
  - **agy ACP:** the handshake gate as today, and `ToolName` checked on every call; a missing one is refused.
- **The backend can enforce rules on this transport.** Otherwise the run is refused with
  `tool_rules_unenforced`. This applies under `"inherit"` too.

### Enforcement per backend (O2)

Each backend uses the strongest mechanism it has. A backend that can't enforce a role's rules refuses the run
with `tool_rules_unenforced`, before anything starts (intent constraint).

| Backend | Mechanism | A blocked tool |
| --- | --- | --- |
| Claude | A `PreToolUse` hook in the per-run settings | is refused at call time; a `tool_denied` event names it |
| Codex | Discovery of the server's tools, then `-c mcp_servers.<name>.enabled_tools` set to the permitted ones | is never registered; a `tool_rules` event lists what was registered |
| agy, ACP transport (default) | `answerPermission` checks `ToolName` as well as `ServerName` | the permission request is rejected; a `tool_denied` event names it |
| agy, print transport | none that covers allow lists | the run is refused: `tool_rules_unenforced` |

**Claude** (`src/backends/claude.ts:124`). `settings()` adds a hook, `matcher: "mcp__.*"`, that runs
`agent-mcp tool-gate <rules>`, with `onFailure: "block"` and a 5-second timeout.
- `<rules>` is the run's effective rules as base64url-encoded JSON, carried in the command itself. There is no
  rules file the run could rewrite: the settings file is passed to Claude at launch.
- The command is the running build's own CLI module under `process.execPath`, so `PATH` doesn't matter.
- A test runs the exact generated command.

`tool-gate` is a hidden CLI command:
- It reads the hook's JSON from stdin.
- It finds the server from the structured `mcp_server.name` field (Claude Code 2.1.274 and later), not by parsing
  `tool_name`. The tool is what follows the prefix `mcp__<server>__` in `tool_name`.
- It exits 2 when that field is missing or not a string, or when `tool_name` doesn't start with that prefix.
  An identity it can't establish is refused: it fails closed.
- It exits 2 with `blocked by child_mcp_tools: <server>/<tool>` on stderr when `toolAllowed` says no. Bad hook
  JSON or a rules argument that doesn't decode and validate also exits 2.
- Otherwise it exits 0, as it does for a server without a rule.

The hook is used for block lists too, so one matcher decides everything on Claude. Claude's own deny globs can't express an allow list. The tested Claude
version, 2.1.332, has both `mcp_server` and `onFailure` (2.1.295); the admission rule above keeps out older
versions.

**Codex** (`src/backends/codex.ts:607`, `mcpOverrides`). For every server with a rule, allow or block, exact or
pattern, agent-mcp discovers the tools first:
- It starts a short `codex app-server` in the run's own launch context: the pinned `spec.binary`, `spec.cwd`,
  `spec.env`, the `-p <profile>` when set, the login flags and the overrides built so far.
- It sends `initialize`, then `mcpServerStatus/list` with `serverName` and `detail: "toolsAndAuthOnly"`, and
  follows `nextCursor` until it is null.
- It validates the response: exactly one row for the server, a `tools` object and no `toolsError`.

That list already applies the owner's own `enabled_tools` and `disabled_tools` (checked live with Codex 0.177.3
and llm-index: `enabled_tools=["status"]` listed only `status`, and `disabled_tools=["status"]` listed the other
three). agent-mcp keeps the listed tools that `toolAllowed` permits and pushes them as
`-c mcp_servers.<name>.enabled_tools=[…]`. `disabled_tools` is never written.

This one rule covers both cases:
- **It never widens the owner's config.** The result is a subset of what Codex already exposes.
- **It fails closed on tools that appear later.** A tool added after discovery isn't in `enabled_tools`, so a
  block pattern can't miss it.

An empty result gives `enabled_tools=[]`: the server stays, with no tools. A failed discovery, a timeout, a
`toolsError`, a missing row or an invalid response refuses the run before the turn (`tool_rules_unenforced`).
The list is taken fresh for every run.

Only ordinary configured servers can have Codex rules, because only for those is it known that
`mcp_servers.<name>.enabled_tools` governs the registration:
- A rule naming `codex_apps`, the built-in apps server that is absent from `mcp list`, is refused with
  `tool_rules_unenforced`.
- So is a discovered row with a non-null `pluginId` or `environmentId`.
- So is a ruled server missing from `codex mcp list`.

The refusal reaches the caller as the public error `tool_rules_unenforced` (the `errorCode` mapping in
`src/runs.ts:140`), and no turn starts.

**The check inside the run's thread.** Discovery before launch shows which tools Codex lists for a name; it
doesn't prove which registration the turn will use. So, on the app-server path, after `thread/start` or
`thread/resume` and before the first `turn/start`, the adapter checks again:
- It calls `mcpServerStatus/list` with the run's `threadId` and no `serverName`, following `nextCursor`.
- Every row named after a ruled server must have a null `environmentId` and a null `pluginId`, and tools that
  are a subset of that server's written `enabled_tools`.
- A ruled server with no row is allowed only if its `enabled_tools` is `[]`, because then nothing can be called.
- Anything else ends the run before any turn: `tool_rules_unenforced`, with no turn started.

The thread check also requires each ruled row's `toolsError` to be null: a row with a non-null `toolsError` has no
reliable catalog, and an empty `tools` there must not pass as "nothing callable".

What remains: an environment registration that this thread-scoped listing doesn't report is outside what Codex
exposes to agent-mcp. docs/security.md names it as a limit.

Codex hides a blocked tool rather than refusing the call. The adapter writes one `tool_rules` event per server,
naming the server and the exact `enabled_tools` list, so the record shows what was registered. This is a
stronger reading of O2's "refused".

`mcpServerStatus/list` is in Codex 0.177.3 and later. The step pins the request and response fields it uses,
with runtime validation, and tests them against a fake app-server. A failure of the existing `codex mcp list`
step (`src/backends/codex.ts:610-619`) for a run with rules also reports `tool_rules_unenforced`.

**agy ACP** (`src/backends/agy-acp.ts:57`). `answerPermission` gets the rules. The call is allowed only when the
server check passes and `toolAllowed(rules, ServerName, ToolName)` is true. A missing or non-string `ToolName` is
refused when the server has a rule. agy's print fixtures show `call_mcp_tool` carrying `ToolName` next to
`ServerName` (`test/fixtures/agy/mcp-allowed.ndjson:4`), but that is the print transport. O6 checks the ACP
`rawInput`. If ACP lacks `ToolName`, agy runs with rules can't be enforced and are refused. O6 then can't pass
on agy, so it stays open and goes back to the owner; it isn't closed by refusing.

**agy print** (`src/backends/agy.ts:86`). `denyRules` refuses a run whose role has any rule. Print mode is not the
default, and its rule syntax can't express an allow list.

### Events and meta (O2, O5)

- The run's `meta.json` gets `child_mcp_tools`: the role's rules, after delegation filtering.
- Two new event types are stored in `events.ndjson`. `run_status` shows their `type` and `name`, which fit the
  published event shape `{ t, type, name }` (`src/server.ts:154`).
  - `tool_denied`, with `name: "<server>/<tool>"`, is recorded only for a denial the policy made, never because
    of text a tool returned.
    - **Claude:** a flat tool name like `mcp__a__b__c` can't tell server `a` with tool `b__c` from server `a__b`
      with tool `c`, so the adapter doesn't infer the server. Only the hook knows the server, from
      `mcp_server.name`. It reports a denial in its stderr message, which Claude returns as the tool result:
      `blocked by child_mcp_tools [<nonce>]: <server>/<tool>`.
      - `<nonce>` is a random value made per run. It appears only in the hook command and in these messages.
      - The adapter emits `tool_denied` for a `tool_result` only when all of these hold:
        - it is an error;
        - it matches its `tool_use` by id;
        - its text starts with that exact marker and nonce;
        - the flat name of the call equals `mcp__<server>__<tool>`;
        - `toolAllowed` refuses that server and tool.
      - An ordinary error from an allowed tool can't meet these. Forging one would take an MCP tool that returns
        the run's nonce. The nonce is never sent to a tool unless the model copies it into a call. Even then the
        result is a false entry in the record, never an allowed or refused call. The enforcement decision is the
        hook's alone.
    - **agy ACP:** the adapter emits it when it rejects a `call_mcp_tool` because of a rule.
    - Both names have already passed the name checks.
  - `tool_rules`, with `name: "<server>"` and `tools: [...]`: Codex emits one per server with a rule.
- The refused call still shows as today's tool result with `ok: false`, and on agy it is counted in
  `denied_actions`.
- **agy ACP names MCP calls.** A `call_mcp_tool` call and its result are named `<server>/<tool>` from the validated
  `rawInput`, matched by the ACP call id, as the print transport already does (`src/backends/agy.ts:170`).
  Today they are named `call_mcp_tool`. This lets a successful allowed call be proven from the record.
- **`run_status` shows the names.** Its event projection (`src/runs.ts:1234`), which today forwards `name` only for
  `tool_call` and `tool_result`, also forwards it for `tool_denied` and `tool_rules`, under the same 64-character
  `toolName` check (`src/states.ts:33`). A longer name is left out of `run_status` and stays in `events.ndjson`.
- `run --dry-run` and the `run_start` dry run return `child_mcp` and `child_mcp_tools` as the run would get
  them, after delegation filtering. `DryReply` (`src/run-schemas.ts:119`) gets both fields. Codex patterns are not expanded in a dry run: it doesn't start servers.
- `agent-mcp doctor` prints, once and outside the per-backend loop, one `ok` line per role with effective rules:
  the same `effectiveRules()` result a run gets, so a rule that delegation filtering drops is neither shown nor
  warned about, for example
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
approval. `child_mcp_tools` is added to the list at line 76 of fields that path-length-4 model handling skips, so
a server named `model` or `effort` isn't mistaken for a model binding.

### Docs

- `docs/config.md`: the key, the pattern rules, `"inherit"`, and a table of how each backend enforces.
- `docs/security.md`: the Codex hide-not-refuse behaviour and the agy print refusal.
- `CHANGELOG.md`, under Unreleased.

The published MCP tool schemas don't change, so agy's size budget is untouched (intent constraint).

## Alternatives rejected

- **Object entries inside `child_mcp`.** These would change the type that `childMcp()`, three adapters and the
  loosening rules read, and break existing tooling that expects names.
- **Claude deny globs only.** They cover block lists but can't express an allow list.
- **Writing the role's lists straight into Codex's `enabled_tools` / `disabled_tools`.** The first draft did this,
  and the Codex plan review rejected it. It replaces the owner's own lists for that server, which can widen
  them. A block pattern also misses tools that appear later. Discovery plus a positive list fixes both.
- **Parsing the server out of Claude's `tool_name`.** Server and tool names can both contain `__`, so the split
  is ambiguous. The structured `mcp_server.name` isn't.
- **Enforcing by watching events and cancelling the run.** The tool would already have run.
- **An MCP proxy in front of child servers, as gw does.** It is a much larger change, and it was rejected in the
  gw review.
- **Allow and block together, with block winning.** It is easy to misread; one list per server is enough.

## Risks

- **Claude hook start cost.** Each MCP call starts a short node process, about 100 to 200 ms. Only roles with
  rules get the hook, and only for MCP tools (`matcher`).
- **Codex discovery.** It starts the server once more for each run whose role has a Codex rule. A slow server
  delays the run; discovery has its own limit, and hitting it refuses the run. A tool that appears after
  discovery stays off until the next run, which errs on the safe side.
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
  - Claude: `settings()` has the hook only when rules exist. `tool-gate` is run through the exact generated hook
    command and checked on fixture stdin: allowed, blocked, a server without a rule, a server and a tool both
    containing `__`, a missing `mcp_server`, a prefix mismatch, bad JSON and a missing rules file. A blocked
    result produces a `tool_denied` event.
  - Codex: a fake app-server checks four things. First, the owner already has an `enabled_tools` narrower than
    the rule, and the result is the intersection. Second, the owner has a `disabled_tools`, and the result keeps
    it out. Third, a block pattern produces a positive `enabled_tools`. Fourth, pagination is followed, and these
    are refused: `toolsError`, a missing row, a malformed response and a timeout. The discovery launch uses the
    profile, cwd and pinned binary. A `tool_rules` event is written.
  - agy ACP: `answerPermission` allows and refuses by `ToolName`, and refuses a missing `ToolName`. A
    `tool_denied` event is written.
  - Admission: these are refused: agy print with rules (`tool_rules_unenforced`), under a list and under
    `"inherit"`; an unverified backend version with `allow_unverified: true` (`tool_rules_unverified`). A rule
    dropped by delegation filtering doesn't cause a refusal.
- O3: the existing adapter tests pass unchanged, and a role without the key produces no hook, no `-c` tool
  overrides and the same ACP answers.
- O4: `test/configure.test.ts` covers each safe change and each loosening listed above, and the config error for a
  rule naming a server outside `child_mcp`.
- O5: a dry-run test checks the fields; a doctor test checks the role line and the print-transport warning.
- O6 (live, p620 only): one temporary role overlay (`AGENT_MCP_CONFIG`) per backend, with `child_mcp: ["llm-index"]`
  and `child_mcp_tools: { "llm-index": { "allow": ["status"] } }`. An ask run calls `status`, then `search`.
  The evidence must come from the backend's record, not the model's report:
  - `status`: a successful `llm-index/status` tool result in the events.
  - `search` on Claude and agy: a `tool_denied` event for `llm-index/search` plus an `ok: false` tool result.
  - `search` on Codex: the `tool_rules` event shows `enabled_tools=["status"]`, and no `llm-index/search` tool
    call appears. This relies on Codex honouring `enabled_tools`, which the live discovery check above
    confirmed for the same server.
  The run ids and event lines go in the plan's Evidence. The agy run also settles whether ACP `rawInput`
  carries `ToolName`; if it doesn't, O6 stays open for the owner (see agy ACP).
