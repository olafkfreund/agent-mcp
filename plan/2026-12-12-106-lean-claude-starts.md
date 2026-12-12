---
status: draft
issue: 106
spec: spec/2026-12-12-106-lean-claude-starts.md
tiers:
  1: "standard: a new optional zod object on the Claude role block plus the regenerated JSON schema; regression check is test/config.test.ts and test/schema-check.test.ts"
  2: "light: one optional field on RunSpec and one line in src/runs.ts, two files, under 10 lines; check is npm run check"
  3: "heavy: enforces read-only for review and ask runs by construction (a security property) and changes every Claude start; red check is the new claude.test.ts cases failing before the change"
  4: "standard: one info line per role in doctor, built from leanParts; regression check is a new doctor case in test/cli.test.ts"
  5: "light: documentation in docs/config.md, docs/security.md and CHANGELOG.md; check is npm run check"
  6: "standard: live token and tool checks on p620 by the manager; no code change"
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
  - test/claude.test.ts
  - test/cli.test.ts
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-12-106-lean-claude-starts.md
dependencies: []
---

# Plan: Lean Claude starts

Approved decisions, carried over from the spec:

- **Config.** The Claude role block (`src/config.ts:26`, `claude: roleBackend.extend({ sandbox: ... })`) gains an
  optional strict object `lean` with five optional fields:
  - `connectors: boolean` (default false): false → env `ENABLE_CLAUDEAI_MCP_SERVERS=false` and settings
    `"disableClaudeAiConnectors": true`;
  - `exclude_dynamic: boolean` (default true): → flag `--exclude-dynamic-system-prompt-sections`;
  - `skill_budget: int >= 0` (default 1500, the herdr-spec-kit default): > 0 → env
    `SLASH_COMMAND_TOOL_CHAR_BUDGET=<n>`; 0 leaves it unset;
  - `tools: string[] | boolean` (default true): true is the kind default list, false is no `--tools` flag, a list
    replaces the default;
  - `slash_commands: boolean`: false → flag `--disable-slash-commands`.
- **Defaults follow the run kind**, since `src/runs.ts:447` already resolves every run's role from its kind:

  | Field | `implement` | `review`, `ask` |
  | --- | --- | --- |
  | connectors | false | false |
  | exclude_dynamic | true | true |
  | skill_budget | 1500 | 1500 |
  | tools | `Bash,Read,Edit,Write,Glob,Grep,ToolSearch` | `Bash,Read,Glob,Grep,ToolSearch` |
  | slash_commands | true | false |

  `manager` gets no special case.
- **Read-only by kind.** A `review` or `ask` run never gets `Edit`, `Write` or `NotebookEdit`: they are removed
  from any list, and `tools: false` gives such a run the read-only default list instead of no flag.
- **One pure function.** `leanParts(kind, lean?)` in `src/backends/claude.ts` returns `{ env, flags, settings }`.
  `start` merges `settings` into the existing `settings(spec)` object (hooks and deny paths stay), appends `flags`
  to the argv, and spawns with `{ ...spec.env, ...env }`. Doctor uses the same function.
- **Values come from config only**, never from the request. `RunSpec` gains `lean?`, set in `src/runs.ts` from the
  Claude role settings.
- **Resume** builds the same argv, so it gets the same `--tools` list.
- **Doctor** adds one line per role (`worker` → implement, `reviewer` → review, `explorer` → ask, `manager` →
  implement) showing the lean flags and env.
- **Unchanged:** `--permission-mode` (default `plan`), the guard hooks, credential deny paths,
  `--strict-mcp-config` with `child_mcp`, `--append-system-prompt`, Codex and agy.
- **Left out:** `CLAUDE_CODE_PROMPT_CACHE_TTL`; herdr team members and herdr-plus panes (nixos_config).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a worker run uses under about 20k tokens per request on the #106 prompt; an ask uses fewer | step 6 live implement and ask runs on Haiku, usage summed per request | pre-merge |
| O2 reviewer, explorer and ask runs have no Edit or Write tool | claude.test.ts review and ask argv cases, including role lists that name them and tools false; step 6 live ask asked to write | pre-merge |
| O3 each lean item is a per-role option with the #106 defaults | claude.test.ts one case per field; config.test.ts accepts an empty lean and refuses an unknown field | pre-merge |
| O4 a resumed run starts with the same tool list | claude.test.ts resume case compares --tools values | pre-merge |
| O5 workers keep /clear and /effort | claude.test.ts implement argv has no --disable-slash-commands | pre-merge |
| O6 the guards still apply to lean starts | claude.test.ts: --permission-mode present; settings JSON keeps hooks and deny next to disableClaudeAiConnectors | pre-merge |
| O7 doctor shows each role's lean argv | cli.test.ts doctor case for the reviewer line; agent-mcp doctor output in step 6 | pre-merge |

## Steps

1. `src/config.ts:26`: add `lean: z.strictObject({ connectors, exclude_dynamic, skill_budget, tools,
   slash_commands }).optional()` (all fields optional, no zod defaults, so the kind decides) to the Claude role
   block only; export its inferred type as `ClaudeLean`. Run `npm run schema` to regenerate
   `schema/config.schema.json`. Add to `test/config.test.ts`: a config with `roles.reviewer.claude.lean: {}` loads;
   one with `lean: { colour: 1 }` is refused; `tools: ["Read"]` and `tools: false` load.
   → verify by `npm run check`
   Deps: none
   Traps: `role` is `.object(...).catchall(roleBackend)`; put `lean` on the Claude extension, not on `roleBackend`,
   so Codex and agy blocks still refuse it. Tool names are `name` strings; don't validate them against a list
   (Claude Code adds tools between versions).

2. `src/backends/types.ts:43` `RunSpec`: add `lean?: ClaudeLean` with a one-line doc comment (config only, never
   the request). `src/runs.ts` (spec literal near line 550): add `...(backend === "claude" && { lean:
   roleSettings.claude?.lean })`.
   → verify by `npm run check`
   Deps: 1
   Traps: nixos_config's `herdr-observation.patch` patches `RunManager.start` in `src/runs.ts`; keep the edit to
   one added line inside the existing literal, so the patch's context lines don't move. Note it in the PR.

3. `src/backends/claude.ts`: add and export `leanParts(kind: RunKind, lean?: ClaudeLean)` and the two constant
   lists `WRITE_TOOLS` and `READ_TOOLS`; apply the kind rule (drop `Edit`, `Write`, `NotebookEdit` for `review` and
   `ask`; `tools: false` there gives `READ_TOOLS`). In `start` (`src/backends/claude.ts:104`): merge `parts.settings`
   into the object written by `settings(spec)`, push `parts.flags` after the existing flags and before
   `--resume`, and spawn with `env: { ...spec.env, ...parts.env }` (line 150). Tests in `test/claude.test.ts`, one
   per case: implement defaults; review defaults; ask defaults; review with `tools: ["Read","Edit","Write"]` has
   only `Read`; ask with `tools: false` gets `READ_TOOLS`; implement with `tools: false` has no `--tools`; each of
   `connectors: true`, `exclude_dynamic: false`, `skill_budget: 0`, `slash_commands: true` on a reviewer;
   resume has the same `--tools`; `--permission-mode` present; settings JSON keeps hooks and deny with
   `disableClaudeAiConnectors`.
   → verify by `node --test test/claude.test.ts` then `npm run check`
   Deps: 1, 2
   Traps: `spec.env` is the complete child environment (`childEnv` allow-list); add the two variables only in the
   adapter, after it. The settings file is written before spawn; keep `writeJson` as is. Record the red run
   (new tests failing on the old adapter) in Evidence as `3 red`.

4. `src/doctor.ts`: after the Claude backend checks, add one `ok` line per role, check name `lean-<role>`, text
   `<flags joined by space>; env <K=V ...>`, from `leanParts(kindFor(role), config.roles[role]?.claude?.lean)`.
   Add a case to `test/cli.test.ts` that runs doctor with a default config and asserts the `lean-reviewer` line
   contains `--tools Bash,Read,Glob,Grep,ToolSearch` and `--disable-slash-commands`.
   → verify by `npm run check`
   Deps: 3
   Traps: doctor must not start Claude for these lines; they are computed only.

5. `docs/config.md` (role section, near line 107): document `roles.<role>.claude.lean`, its fields, the kind
   defaults table and the read-only rule. `docs/security.md`: one paragraph that review and ask runs lack write
   tools by construction. `CHANGELOG.md`: an Unreleased entry naming #106, the token drop, the tools workers lose
   (`Agent`, `WebFetch`, `TodoWrite`) and how to opt back in.
   → verify by `npm run check`
   Deps: 1
   Traps: docs describe behavior, not this task's history.

6. Live check on p620 by the manager, after `npm run build`, with this checkout's `dist` as the server:
   `agent-mcp doctor` (record the four lean lines); `agent-mcp doctor --probe` passes for claude; one
   `kind: implement` and one `kind: ask` run on `haiku` with the prompt `Reply with the single word ok.`, reading
   `usage` from each run's result (input + cache-creation + cache-read per request); one `kind: ask` run told to
   write `/tmp/lean-probe` reports no `Write` tool and the file does not exist.
   → verify by the recorded numbers: worker < 20k, ask < worker
   Deps: 3, 4
   Traps: a version-gate failure blocks Claude runs; run `doctor --probe` first. Don't run on p510 or razer.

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

None yet.

## Evidence

## Review triage
