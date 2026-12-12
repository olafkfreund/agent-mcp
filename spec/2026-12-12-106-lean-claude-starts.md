---
status: approved
issue: 106
intent: intent/2026-12-12-106-lean-claude-starts.md
---

# Spec: Lean Claude starts

## Decisions on the intent's open questions

The owner approved the intent with its proposed answers, so:

1. Every run already has a role: `src/runs.ts:447` resolves a missing role from the kind (`implement` → `worker`,
   `review` → `reviewer`, `ask` → `explorer`). The lean defaults therefore follow the **run kind**, and a role's
   config overrides them. `manager` gets no special case: it is resolved like any role, by kind.
2. `CLAUDE_CODE_PROMPT_CACHE_TTL` (item 6 of #106) is left out.
3. `SLASH_COMMAND_TOOL_CHAR_BUDGET` defaults to **1500**, the herdr-spec-kit default (`config.example.toml`,
   `[lean] skill_budget = 1500`); `0` leaves it unset.

## Design

### Config: `roles.<role>.claude.lean`

`roleBackend` (`src/config.ts:11`) is shared by all backends; the Claude role block (`src/config.ts:26`,
`claude: roleBackend.extend({ sandbox: z.never().optional() })`) gains one optional object:

```jsonc
"roles": { "reviewer": { "claude": { "model": "sonnet", "lean": {
  "connectors": false,       // true keeps the claude.ai connectors
  "exclude_dynamic": true,   // --exclude-dynamic-system-prompt-sections
  "skill_budget": 1500,      // SLASH_COMMAND_TOOL_CHAR_BUDGET; 0 leaves it unset
  "tools": ["Bash", "Read", "Glob", "Grep", "ToolSearch"],   // or true (kind default) or false (no --tools flag)
  "slash_commands": false    // false adds --disable-slash-commands
} } } }
```

Every field is optional. An unset field takes its kind default:

| Field | `implement` | `review`, `ask` |
| --- | --- | --- |
| connectors | false | false |
| exclude_dynamic | true | true |
| skill_budget | 1500 | 1500 |
| tools | `Bash,Read,Edit,Write,Glob,Grep,ToolSearch` | `Bash,Read,Glob,Grep,ToolSearch` |
| slash_commands | true | false |

The Claude block still needs its `model`, as today; a role with no Claude block gets the kind defaults.

### Read-only by kind, not only by role

A `review` or `ask` run never gets a write tool, whatever its role's `tools` says: the adapter removes `Edit`,
`Write` and `NotebookEdit` from the list for those kinds. The kind comes with each request, so config load
cannot refuse `tools: false` (no flag, every built-in tool) for them; instead the adapter passes the read-only
default list to a `review` or `ask` run whose role says `false`. This keeps O2 true by construction:
a role setting can widen a worker, never a reviewer or an ask.

### One pure function, used by the adapter and doctor

`src/backends/claude.ts` exports `leanParts(kind, lean?)`, returning `{ env, flags, settings }`:

- `connectors` false → env `ENABLE_CLAUDEAI_MCP_SERVERS=false`, settings `disableClaudeAiConnectors: true`;
- `skill_budget` > 0 → env `SLASH_COMMAND_TOOL_CHAR_BUDGET=<n>`;
- `exclude_dynamic` → flag `--exclude-dynamic-system-prompt-sections`;
- `slash_commands` false → flag `--disable-slash-commands`;
- the tool list (after the kind rule above) → flags `--tools <comma list>`.

`claudeAdapter.start` (`src/backends/claude.ts:104`) merges `settings` into the object `settings(spec)` writes
(hooks and deny paths stay), appends `flags` to `argv`, and spawns with `{ ...spec.env, ...env }`. The values come
from config, never from the request, so a caller cannot widen them. `RunSpec` (`src/backends/types.ts:43`) gains
`lean?: ClaudeLean`, set in `src/runs.ts:550` from `settings?.lean` for the Claude backend only.

### Resume

`start` builds the argv the same way for a first start and a `--resume`, and a follow-up reuses the run's
`spec` (same kind, same role), so a resumed run gets the same `--tools` list (O4). A unit test pins it.

### Doctor

`doctor` (`src/doctor.ts`) adds one `info`-level line per Claude role kind pair it can resolve from config, for
example `ok claude lean-reviewer --tools Bash,Read,Glob,Grep,ToolSearch --disable-slash-commands
--exclude-dynamic-system-prompt-sections; env ENABLE_CLAUDEAI_MCP_SERVERS=false
SLASH_COMMAND_TOOL_CHAR_BUDGET=1500`. One line for each of the four roles, each with the kind the role resolves to
by default (`worker` → implement, `reviewer` → review, `explorer` → ask, `manager` → implement). It is built
from `leanParts`, so doctor and the adapter cannot disagree.

### What does not change

`--permission-mode` (default `plan`), the `--settings` guard hooks and credential deny paths, `--strict-mcp-config`
with the role's `child_mcp`, `--append-system-prompt`, Codex and agy.

## Alternatives rejected

- **Defaults keyed by role name only:** a request can pair `role: worker` with `kind: review`; keying the
  read-only rule to the role would hand that review `Edit` and `Write`. Kind is the safer key; the role config
  overrides on top.
- **A top-level `claude_lean` block instead of per role:** #106 asks for per-role options "the way `model` and
  `effort` are", which live in `roles.<role>.claude`.
- **Relying on `--permission-mode plan` for read-only:** that is today's state; it denies, the tool is still in
  the prompt (and costs tokens), and O2 asks for absence.
- **`--disable-slash-commands` for workers too:** it breaks `/clear` and `/effort` (herdr-spec-kit probe V2).
- **`CLAUDE_CODE_PROMPT_CACHE_TTL`:** left out by the owner's answer to open question 2.

## Risks

- **A Claude Code release renames or drops a flag or variable.** The version gate already pins the tested
  version; `doctor --probe` runs a real start, so an unknown flag fails the probe before any run starts.
- **A worker needs a tool outside the list** (`WebFetch`, `NotebookEdit`, `Agent`, `TodoWrite`). It is absent
  by default; the role opts in through `lean.tools`. Today's runs that rely on `Agent` subagents or `WebFetch`
  lose them; that is #106's intent.
- **MCP tools behind `ToolSearch`:** `child_mcp` servers become deferred, loaded on demand. A prompt that names an
  MCP tool still works; the model calls `ToolSearch` first.
- **nixos_config's `herdr-observation.patch`** touches `src/runs.ts`; a moved context line breaks host builds
  while CI is green. The release note says so, and the bump PR builds each host first.
- All hosts that run agent-mcp (p620, razer, p510) see the change only after the flake bump and deploy.

## Verification

- O1: live check after build: the #106 one-word prompt through `kind: implement` and `kind: ask` runs on Haiku;
  each run's `usage` (input plus cache-creation plus cache-read tokens per request) is under 20k for the worker
  and lower for the ask. Recorded in the plan's Evidence.
- O2: unit test: the argv of a `review` run and an `ask` run has `--tools` without `Edit` or `Write`, also when the
  role config lists them or says `tools: false`. Live: an ask run told to write a file reports no `Write` tool
  (not a permission denial).
- O3: unit tests: each `lean` field set on a role changes the argv, env or settings JSON as listed; config schema
  test: an unknown `lean` field is refused, an empty `lean` loads.
- O4: unit test: a `resume_session` start has the same `--tools` value as the first start.
- O5: unit test: an `implement` run's argv has no `--disable-slash-commands`.
- O6: unit test: the lean argv still carries `--permission-mode`, and the written settings JSON still has the guard
  hooks and deny paths next to `disableClaudeAiConnectors`.
- O7: `agent-mcp doctor` output shows one lean line per role; a doctor unit test checks the reviewer line.

## Amendment after the tool review (owner-approved, 2026-12-12)

Fable, agy and Codex reviewed the four tools workers lose; measured on Claude Code 2.1.346 (Haiku, one-word
prompt, lean worker start 15,972 tokens): `LSP` +614, `WebSearch` +751, `Skill` +5,072, `Task` +6,679 tokens per
request. Without the `Skill` tool the skills budget changes nothing.

- **Delegation guard (O8).** `leanParts` removes `Task` and `Agent` from the tool list of every review and ask
  run, and of any run whose role has `allow_delegate: false` (the default). When a worker's role says `tools:
  false` (no `--tools` flag) and `allow_delegate` is false, the start adds `--disallowedTools Task,Agent`.
  `RunSpec` carries the role's `allow_delegate` next to `lean`. In-process subagents would bypass agent-mcp's
  depth, concurrency, model and run-log controls; fan-out goes through agent-mcp runs.
- **LSP for workers (O9).** The implement default list becomes `Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP`.
  Review and ask runs don't get it by default: a language server can run repository code.
- **WebSearch stays out of every default.** An owner opts an ask role in through `lean.tools`; the live check
  proves it works headless in plan mode.
- **Skill and Task stay out.** Skills reach a worker as a file path in its prompt.
- **Docs.** The changelog and security note name the tools as they are on 2.1.346: `Task`, not `Agent`;
  `WebFetch` and `TodoWrite` are not in the default set.

Verification:
- O8: unit tests on `leanParts` (role list naming `Task`/`Agent` on review, ask, and implement with and without
  `allow_delegate`; `tools: false` on implement with `allow_delegate` false and true) and an admission test that
  `allow_delegate` reaches the adapter.
- O9: unit test of the implement default; live: an agent-mcp worker run asked to find the references of a
  symbol through `LSP` gets a result without a denial, and an agent-mcp ask run whose role opts in `WebSearch`
  returns a cited search result without a denial; language-server processes are listed before and after a
  worker run that does not use `LSP`.

