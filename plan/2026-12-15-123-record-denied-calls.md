---
status: draft
issue: 123
spec: spec/2026-12-15-123-record-denied-calls.md
coders:
  4: codex   # independent once step 1 is done (own adapter and test file); the owner wants Codex coding on agent-mcp
tiers:
  1: "heavy — secret redaction: the helper decides what reaches the run record"
  2: "standard — a new result field, schema entry and event projection, with tests"
  3: "standard — Claude adapter: read tool_input into denials, with a test"
  4: "standard — Codex adapter: read approval params into denials, with a test"
  5: "standard — agy ACP and print adapters: denials from rawInput and opaque entries, with tests"
  6: "light — docs and changelog, checked by grep and the link check"
  7: "light — live asks on the built server; no code"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer)
  - agy-diff    # agent-team diff review: Claude and Codex implement, so agy reviews; the owner wants agy reviewing
files:
  - src/denials.ts
  - src/backends/types.ts
  - src/backends/claude.ts
  - src/backends/codex.ts
  - src/backends/agy-acp.ts
  - src/backends/agy.ts
  - src/runs.ts
  - src/server.ts
  - test/denials.test.ts
  - test/claude.test.ts
  - test/codex.test.ts
  - test/agy-acp.test.ts
  - test/agy.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - docs/tools.md
  - CHANGELOG.md
  - plan/2026-12-15-123-record-denied-calls.md
dependencies: []
---

# Plan: record which call a run was denied

Approved spec decisions, carried over:

- **What is recorded:** for each denied call, a `Denial = { name: string; input?: string }`. `input` is a summary of
  the tool's input, never the whole input.
- **Summary (`summarizeInput(input, credentialPaths)` in `src/denials.ts`):**
  - The first string field found, in this order: `command`, `CommandLine`, `cmd`, `file_path`, `path`,
    `AbsolutePath`, `url`. A `command` array is joined with spaces. Otherwise `JSON.stringify(input)`.
  - Then redact, collapse whitespace, and trim to 200 characters plus `…`. `undefined` when there is no input.
- **Redaction, before trimming:**
  - each configured credential path (`policy.credential_paths` plus `extra_credential_paths`, as the run gets them at
    `src/runs.ts:642`) → `[credential]`;
  - any path under `/run/agenix/` or `/run/secrets/` → `[secret]`;
  - token-shaped strings → `[redacted]`: the prefixes `sk-`, `ghp_`, `gho_`, `github_pat_`, `xox?-` and `AKIA`;
    `Bearer <x>`; any run of 32 or more base64 or hex characters;
  - the rest of `/run/` stays visible.
- **At most 20 denials per run.** Later ones still count in `denied_actions` and the verdict, but are not listed.
- **Event:** a new `RunEvent` variant, `{ type: "permission_denied"; name: string; input?: string }`, one per
  denial, written to `events.ndjson` by the normal sink. `run_status` shows its name only, like `tool_denied`.
- **Outcome:** `BackendOutcome.denials?: Denial[]`. `denied_actions` is unchanged and still drives the verdict
  (`src/policy.ts:697`).
- **Result:** `run_result.denials` and `meta.json` `result.denials`, only when there is at least one. A run with no
  denial is recorded exactly as today.
- **Unchanged:** `tool_denied` (#114), agy's `denied <name>` warning (doctor's ACP probe matches it at
  `src/doctor.ts:101`), and `denied_actions`.
- **Adapters:** Claude from `permission_denials[].tool_input`; Codex from the approval request's `params`; agy over
  ACP from `rawInput`; agy print from its opaque entries (name only, redacted).

Detail from the Codex protocol (0.177.4 `codex app-server generate-ts`), which the spec's risk section left open:

- `execCommandApproval`: `command: string[]`, `cwd`, `reason`. `applyPatchApproval`: `fileChanges` keyed by path,
  `reason`.
- `item/commandExecution/requestApproval`: `command?: string`, `cwd?`, `reason?`.
- `item/fileChange/requestApproval`: no paths, only `reason?` and `grantRoot?`. Its input is
  `reason ?? grantRoot`. The spec's "changed paths" holds for `applyPatchApproval` only.
- `item/permissions/requestApproval`: `cwd`, `reason`, `permissions`. Its input is `reason` or, failing that, the
  redacted `permissions` JSON.
- `mcpServer/elicitation/request`: the input is the request's `message`, when it is a string.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 each denial has an event with tool name and input summary | steps 3-5 adapter tests; step 7 live ask | pre-merge |
| O2 run_result lists the same denials | step 2 runs and server tests; step 7 live ask | pre-merge |
| O3 Claude, Codex and agy (ACP and print) all report them | steps 3, 4 and 5 tests | pre-merge |
| O4 summaries are trimmed and carry no secret | step 1 denials tests | pre-merge |
| O5 runs without a denial record as today | step 2 no-denial test; npm run check; step 7 ordinary ask | pre-merge |

## Steps

1. `src/denials.ts` (new), `src/backends/types.ts`, `test/denials.test.ts` (new):
   - export `Denial`, `MAX_DENIALS = 20`, `summarizeInput(input, credentialPaths)` and
     `addDenial(list, name, input, credentialPaths, sink, t)`. `addDenial` pushes while the list is under 20 and
     always emits the `permission_denied` event, so the adapters share one code path;
   - add the `permission_denied` variant to `RunEvent` and `denials?: Denial[]` to `BackendOutcome`;
   - tests: field order; array command; JSON fallback; whitespace; a 1,000-character command gives 200 characters
     plus `…`; a configured credential path → `[credential]`; `/run/agenix/x` → `[secret]`; `/run/user/1000/bus`
     stays; `ghp_` + 36 characters, `sk-…`, `Bearer abc`, a 40-character hex run → `[redacted]`; `undefined` input
     → `undefined`; the 21st `addDenial` emits but does not push.
   → verify by `node --test test/denials.test.ts`. Red: the same command before the file exists fails.
   Deps: none
   Traps: `spec.credential_paths` is optional (`src/backends/types.ts:78`): treat missing as empty. Redact before
   trimming, so a cut cannot leave half a token. The credential list may hold `~`-relative
   entries: compare against the expanded paths the run already holds.
   Skills: none
2. `src/runs.ts`, `src/server.ts`, `test/runs.test.ts`, `test/server.test.ts`:
   - `src/runs.ts:1005`: add `...(outcome.denials?.length && { denials: outcome.denials })` to `ResultFields` and its
     type;
   - `src/runs.ts:1424`: add `permission_denied` to the event types whose `name` `run_status` shows (name only);
   - `src/server.ts:133`: `denials: z.array(z.strictObject({ name: text, input: maybe })).optional()` in
     `runResult`; make `toResult` (`src/runs.ts:1020`) copy it;
   - tests: a fake backend with two denials gives both in `meta.json` and `run_result`; a run without one has no
     `denials` key in either; `run_status` shows a `permission_denied` event's name and not its input.
   → verify by `node --test test/runs.test.ts test/server.test.ts`.
   Deps: 1
   Traps: the server schema is strict: a field `toResult` emits but the schema lacks fails every `run_result`.
   Skills: none
3. `src/backends/claude.ts`, `test/claude.test.ts`:
   - add `tool_input?: unknown` to `permission_denials` entries (line 62);
   - at line 288, also call `addDenial(denials, tool_name ?? "unknown", tool_input, spec.credential_paths, sink, t)`;
     return `denials` in the outcome (line 339);
   - test: a scripted result with a Bash denial whose `tool_input.command` is `rm -rf build` gives one event and one
     denial with that input; `denied_actions` is still `["Bash"]`.
   → verify by `node --test test/claude.test.ts`.
   Deps: 1
   Traps: none
   Skills: none
4. `src/backends/codex.ts`, `test/codex.test.ts`:
   - pass `msg.params` to `answer()` (line 395); when the method is in `declines`, call `addDenial` with the method
     as the name and the input taken per method as listed above. Return `outcome.denials`;
   - test (extend the approvals test at `test/codex.test.ts:313`): each of the six methods gives one denial. An
     `execCommandApproval` with `command: ["git","push"]` gives `git push`. An `applyPatchApproval` gives its path
     list. A `item/fileChange/requestApproval` with only `reason` gives the reason.
   → verify by `node --test test/codex.test.ts`.
   Deps: 1
   Traps: a request after the run ended (`terminal`) is not answered and gives no denial; keep the order: push the
   denial and then write the reply, as today.
   Skills: none
5. `src/backends/agy-acp.ts`, `src/backends/agy.ts`, `test/agy-acp.test.ts`, `test/agy.test.ts`:
   - ACP, line 310: `addDenial(denials, name, permCall?.rawInput, …)`. For an MCP call, the input is
     `ServerName/ToolName`. Keep the `denied <name>` warning and the `tool_denied` event as they are;
   - print, line 181: each entry becomes a denial with the redacted entry as its name and no input;
   - tests: extend the ACP denial test (`test/agy-acp.test.ts:102`): three denials with inputs, the warnings
     unchanged. The credential test at line 153 shows `[credential]`, not the path. A print transport test gives a
     name-only denial.
   → verify by `node --test test/agy-acp.test.ts test/agy.test.ts test/probes.test.ts`.
   Deps: 1
   Traps: doctor's ACP probe needs the `denied run_command` warning text unchanged.
   Skills: none
6. `docs/tools.md`, `CHANGELOG.md`:
   - in the `run_result` field list, next to `changed_files` and `tool_calls`, one line: `denials`, each a tool name
     and a trimmed, redacted input summary, present only when a call was denied;
   - one CHANGELOG line under Unreleased.
   → verify by `grep -n denials docs/tools.md CHANGELOG.md` and `npm run check`.
   Deps: 2
   Traps: markdown line length ≤ 120.
   Skills: none
7. Live, with the built server from this branch (`npm run build`, then `node dist/cli.js serve` driven by a scratch
   MCP client), state in a scratch dir:
   - a Codex `ask` and a Claude `ask` whose prompt asks to run `touch /tmp/claude-1000/x123`: where the run ends
     `denied_actions`, `run_result.denials` holds the call with its command, and `events.ndjson` has the event;
   - one ordinary ask: no `denials` key.
   → verify by reading `run_result` and `events.ndjson`.
   Deps: 2, 3, 4
   Traps: a backend that refuses in text without a tool call gives no denial; record that as found, not as a
   failure. No agy run unless the owner asks for it.
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config and deploy to p620 and razer, with the bus steps, in the next agent-mcp bump.

## Tests

- `node --test test/denials.test.ts test/runs.test.ts test/server.test.ts test/claude.test.ts test/codex.test.ts
  test/agy-acp.test.ts test/agy.test.ts test/probes.test.ts` → all pass.
- `npm run check` → all pass, 0 fail.

## Rollback

Revert the PR. All fields are new and optional, so readers of the old shape keep working.

## Deviations

None yet.

## Evidence

## Review triage
