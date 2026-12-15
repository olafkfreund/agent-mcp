---
status: approved
issue: 123
spec: spec/2026-12-15-123-record-denied-calls.md
coders:
  4: codex   # independent once steps 1-2 are done (own adapter and test); the owner wants Codex coding on agent-mcp
tiers:
  1: "heavy — the classifier decides what reaches the run record (secrecy invariant)"
  2: "standard — run-scope collection, a new result field and schema entry, with tests"
  3: "standard — Claude adapter: name by tool_use_id, kind and classification, with a test"
  4: "light — Codex adapter: a fixed name and kind per declined method, one test file"
  5: "standard — agy ACP reasons and live-only program, agy print fixed record, with tests"
  6: "light — docs and changelog, checked by grep and npm run check"
  7: "light — a live Claude ask on the built server; no code"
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
  - src/run-schemas.ts
  - src/server.ts
  - test/denials.test.ts
  - test/claude.test.ts
  - test/codex.test.ts
  - test/agy-acp.test.ts
  - test/agy.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-15-123-record-denied-calls.md
dependencies: []
---

# Plan: record which call a run was denied

Approved spec decisions (spec r4, intent r2), carried over. No input text is recorded: every value comes from a
fixed list, is one token that passes a whole-value rule, or is a tool name the run already logs.

- **Record:** `Denial = { name, kind, where?, program?, path?, reason? }`.
  - `name`: the name this run already logged for the call, else `unknown`.
  - `kind`: `command`, `path`, `url`, `mcp`, `patch`, `permissions`, `elicitation` or `other`.
  - `where`: `workspace`, `credential`, `secret`, `home`, `tmp` or `other`.
  - `program`: a command's first whitespace-separated word, its basename when it has a `/`, kept only when it matches
    `^[a-z][a-z0-9_.+-]{0,23}$`. A first word that fails (such as `FOO=x`) gives no `program`; the next word is not
    tried.
  - `path`: workspace-relative, only when `where` is `workspace` and it matches `^[\w./@+-]{1,200}$`.
  - `reason`: `credential_path`, `server_not_allowed`, `tool_rule`, `read_only` or `no_option`; agy over ACP only.
  - Every field but `name` and `kind` is optional; omitted means unknown.
- **`where` for a path value:** expand a leading `~`, `$HOME` or `${HOME}` to the home directory, then `path.resolve`
  against the run's `cwd`. Checks in order: `credential` (equal to or under a configured credential path, the list at
  `src/runs.ts:642`); `secret` (under `/run/agenix` or `/run/secrets`); `workspace` (under `cwd`); `home`; `tmp`
  (under `/tmp` or `os.tmpdir()`); else `other`. "Under" means equal, or the prefix plus `/`.
- **`where` for a command:** `credential` when `namesCredential` (`src/backends/agy-acp.ts:48`, exported unchanged)
  matches; otherwise omitted.
- **Per backend:**
  - Claude: `name` from `tools.get(tool_use_id)` (map filled at `src/backends/claude.ts:255`) when that value is a
    string, else `unknown`;
    `tool_name` is never copied. `kind` from `tool_input`'s keys: `command` → `command`; `file_path`, `path` or
    `notebook_path` → `path`; `url` → `url`; a logged name starting `mcp__` → `mcp`; else `other`. A command adds
    `program` and the command `where`; a path adds `where` and `path`.
  - Codex: `name` is the declined method, one of the six `declines` keys (`src/backends/codex.ts:319`). `kind` per
    method: `item/commandExecution/requestApproval` and `execCommandApproval` → `command`; `applyPatchApproval` →
    `patch`; `item/fileChange/requestApproval` → `path`; `item/permissions/requestApproval` → `permissions`;
    `mcpServer/elicitation/request` → `elicitation`. `params` is never read.
  - agy over ACP: `name` is `decided.name` (the name in the existing `denied <name>` warning). `kind`: `run_command`
    → `command`, `call_mcp_tool` → `mcp`, else `other`. `answerPermission` returns a `reason` with each refusal:
    server not listed → `server_not_allowed`; refused by `child_mcp_tools` → `tool_rule`; an `implement` shell
    command naming a credential → `credential_path`; any other refusal in `review` or `ask`, or of a tool not allowed
    in `implement` → `read_only`; no reject option offered, so cancelled → `no_option`. Two cancellations fit none
    of these and get no `reason` (the spec's "omitted means unknown"): a permitted call cancelled because no allow
    option was offered, and a request cancelled because it is not a live request of this session.
    Only for a live request of this run's session (`src/backends/agy-acp.ts:299`): `program` from `CommandLine`,
    and the command `where`.
  - agy print: each entry → `{ name: "unknown", kind: "other" }`.
- **Event:** `{ type: "permission_denied" } & Denial`, one per denial, in `events.ndjson`. `run_status.events` shows
  its name only, through the existing display filter (`toolName`, `src/states.ts:33`): a logged name over 64
  characters is in the event and the result but not in `run_status.events`, like other event types today.
- **Collection:** from the `permission_denied` events, once their append succeeds (`src/runs.ts:862`); the first 20,
  in order, across retries and stops, including a forced shutdown that abandons the run (`src/runs.ts:1308`). A
  failed append lists nothing; an orphaned run (the server died) has no `denials`.
- **Result:** `ResultFields.denials` (`src/run-schemas.ts:107`), only when not empty. Schema
  (`src/server.ts:57-79`): a strict array of at most 20 strict objects, `kind`, `where` and `reason` as enums.
- **Unchanged:** `denied_actions`, the verdict (`src/policy.ts:697`), every existing event (`tool_call`,
  `tool_result`, `tool_denied`, the `denied <name>` warning doctor matches at `src/doctor.ts:101`), and runs without a
  denial.
- **Residual risks (accepted in spec r4):** a short lowercase secret as a command's first word; a sensitive file name
  inside the workspace; a symlink gives a wrong `where`, not a leak.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 each denial has an event with name, kind and the allowed details | steps 3-5 adapter tests; step 7 | pre-merge |
| O2 run_result lists the same denials, up to 20, in order | step 2 tests: 21 denials, retry, stop, append | pre-merge |
| O3 Claude, Codex and agy (ACP and print) all report them | steps 3, 4 and 5 tests | pre-merge |
| O4 no input text: each value is from a list, passes a rule, or a logged name | steps 1-2 sentinels | pre-merge |
| O5 no-denial runs and existing events are as today | step 2 no-denial test; unmodified tests; step 7 | pre-merge |

## Steps

1. `src/denials.ts` (new), `src/backends/types.ts:122-135`, `src/backends/agy-acp.ts:48`, `test/denials.test.ts`
   (new):
   - add the `permission_denied` variant to `RunEvent`;
   - export `namesCredential` from `agy-acp.ts`, unchanged;
   - in `src/denials.ts`, export the `Denial` type and its enums, `MAX_DENIALS = 20`, `programOf(command)`,
     `whereOf(path, ctx)`, `commandWhere(command, ctx)` and `workspacePath(path, ctx)`, with
     `ctx = { cwd, credentialPaths, home }`;
   - tests: each rule's accept and reject cases (`git commit -m x` → `git`; `/usr/bin/git x` → `git`;
     `FOO=SENT git`, `"quoted prog"` and a 25-character word → none; `<cwd>/docs/a.md` → `workspace`, `docs/a.md`;
     `<cwd>/a b.md` → `workspace`, no path; `~/.ssh/id` and a credential path inside the workspace → `credential`,
     no path; `/run/agenix/x` → `secret`; `../x` is not `workspace`; `/tmp/x` → `tmp`; the workspace file `-pSENT`
     → `workspace`, `-pSENT`, which the path rule allows). A property test feeds the review sentinels that the rules
     must reject (`/run/secrets/team SENT`, `https://u:SENT@h/x?k=SENT`, `{"password":"SENT"}`, `ghp_SENT…`,
     `Authorization: SENT`, `FOO=SENT git`) as a command, an argv element joined into a command, and an absolute
     path outside the workspace, and checks each output is in its enum or passes its rule, and that
     `JSON.stringify(output)` has no `SENT`.
   → verify by `node --test test/denials.test.ts test/agy-acp.test.ts`. Red: `node --test test/denials.test.ts`
     before `src/denials.ts` exists fails.
   Deps: none
   Traps: `spec.credential_paths` is optional (`src/backends/types.ts:78`): treat missing as empty. Config already
   expands credential paths (`src/config.ts:362`). Test paths must be built from a temp `cwd`, not the repo.
   Skills: none
2. `src/runs.ts`, `src/run-schemas.ts`, `src/server.ts`, `test/runs.test.ts`, `test/server.test.ts`:
   - `src/runs.ts:851-871`, in `record`: queue a `permission_denied` event's record with its batch; after
     `appendEvents` succeeds (line 862), move the batch's records into a run-scope `run.denials` while it is under
     `MAX_DENIALS`. A failed append adds none;
   - `src/runs.ts:1005`: `...(run.denials.length && { denials: run.denials })` in `result`; `ResultFields` gains
     `denials?: Denial[]` (`src/run-schemas.ts:107`); `toResult` already spreads `result` (`src/runs.ts:1451`);
   - `src/runs.ts:1308`, in `abandon()`: its terminal metadata write also carries the collected `denials` in
     `result`;
   - `src/runs.ts:1424`: add `permission_denied` to the event types whose `name` `run_status.events` shows, through
     the existing `toolName` filter;
   - `src/server.ts:57-79`: `denials`, a strict array (at most 20) of strict objects: `name: text`, `kind` enum,
     `where` optional enum, `program: maybe`, `path: maybe`, `reason` optional enum;
   - tests (fake backend emitting `permission_denied` events): 21 denials give 21 events and the first 20, in order,
     in `meta.json` and `run_result`, with verdict `denied_actions`; a denial then a retry, and a denial then a stop,
     still give it; a failed append (the injected `appendEvents` seam) lists none; a run without one has no
     `denials` key; `run_status.events` shows the name only, and a 65-character name not at all; the abandonment
     test (`test/runs.test.ts:1881`) waits for a denial event, forces shutdown, and reads the denial back from
     `meta.json` and `run_result`; the `run_start`, terminal `run_status` and batch schemas accept `denials` and
     reject an extra key or an unknown enum value.
   → verify by `node --test test/runs.test.ts test/server.test.ts`.
   Deps: 1
   Traps: the server schemas are strict: a field missing from one fails that reply.
   Skills: none
3. `src/backends/claude.ts`, `test/claude.test.ts`:
   - line 62: the `permission_denials` entry type gains `tool_use_id?: string` and `tool_input?: unknown`;
   - line 288: for each entry, emit one `permission_denied` event built as above; `denied_actions` is pushed as
     today;
   - tests: the existing script (line 301) gives `{ name: "Bash", kind: "command", program: "x" }`; a `file_path`
     input in the workspace gives `path`; a denial with an unknown `tool_use_id` and `tool_name: "ghp_SENT"` gives
     `name: "unknown"` and no `SENT` anywhere in the events; a `tool_use` whose `name` is an object, then a denial
     for its id, gives `name: "unknown"`; `denied_actions` is still `["Bash"]`;
   - end to end (O4): the same scripted Claude transcript, with sentinel inputs (a command
     `cat "/run/secrets/team SENT"`, `url: "https://u:SENT@h/x?k=SENT"`, `{ password: "SENT" }`, an unmatched
     `tool_use_id` with `tool_name: "ghp_SENT"`), runs through `RunManager` with the fake launcher, and `SENT` is
     absent from `events.ndjson`, `meta.json` and `run_result`.
   → verify by `node --test test/claude.test.ts`.
   Deps: 1, 2
   Traps: none
   Skills: none
4. `src/backends/codex.ts`, `test/codex.test.ts`:
   - line 365, in `answer()`: when the method is in `declines`, emit
     `{ type: "permission_denied", name: method, kind }` with the kind from a fixed map beside `declines`; read
     nothing from `params`;
   - tests: the approvals test (line 302) gives events for its three in-turn methods; splice the other three methods
     into the test's local transcript before completion, as line 304 does, so all six give their name and kind. The
     fixture file and the timeout test are not changed. A request carrying `reason: "code SENT"` gives no `SENT` in
     the events.
   → verify by `node --test test/codex.test.ts`.
   Deps: 1, 2
   Traps: a request after the run ended (`terminal`) is not answered and gives no event.
   Skills: none
5. `src/backends/agy-acp.ts`, `src/backends/agy.ts`, `test/agy-acp.test.ts`, `test/agy.test.ts`:
   - `answerPermission` (`src/backends/agy-acp.ts:56`) also returns `reason` for a refusal, by the rules above;
     existing return fields and answers are unchanged;
   - line 309: for each refusal, emit `permission_denied` with `name`, `kind`, `reason`, and, only when `live`,
     `program` and the command `where` from `permCall.rawInput.CommandLine`. The `denied <name>` warning and the
     `tool_denied` event stay as they are;
   - `src/backends/agy.ts:181`: each entry emits `{ name: "unknown", kind: "other" }`;
   - tests: the denial test (`test/agy-acp.test.ts:94`) gives events with names, kinds and reasons, and `program`
     for its commands (`git`, `touch`); `answerPermission` unit cases give each of the five reasons; lines 120 and
     160 pass unmodified; the early-request test (line 288) gives name and kind with no `reason` (not live), and
     the missing-allow case (line 86) gives no `reason`. The print test
     (`test/agy.test.ts:180`) gives two `{ name: "unknown", kind: "other" }` events and keeps its raw
     `denied_actions` assertion.
   → verify by `node --test test/agy-acp.test.ts test/agy.test.ts test/probes.test.ts`.
   Deps: 1, 2
   Traps: doctor's ACP probe needs the `denied run_command` warning text unchanged. Line 120 asserts that `touch x`
   never reaches events; `program: "touch"` alone does not contain it.
   Skills: none
6. `docs/tools.md`, `docs/security.md`, `CHANGELOG.md`:
   - `docs/tools.md`: in the `run_result` fields, `denials` with its fields and values, and that no input text is
     kept;
   - `docs/security.md:370`: "no event names a path" → "no event names a path outside the workspace";
   - one line under `## Unreleased` in `CHANGELOG.md`.
   → verify by `grep -n denials docs/tools.md CHANGELOG.md`, `grep -n "outside the workspace" docs/security.md` and
     `npm run check`.
   Deps: 2
   Traps: markdown lines ≤ 120.
   Skills: none
7. Live, with the built server from this branch (`npm run build`, then `node dist/cli.js serve` driven by a scratch
   MCP client), state in a scratch dir:
   - a Claude `ask` whose prompt asks to run `touch /tmp/claude-1000/x123`: when it ends `denied_actions`,
     `run_result.denials` holds `{ name: "Bash", kind: "command", program: "touch" }` (or `unknown` if the live CLI
     sends no `tool_use_id`, which is then recorded) and `events.ndjson` has the event;
   - one ordinary ask: no `denials` key.
   → verify by reading `run_result` and `events.ndjson`.
   Deps: 2, 3
   Traps: a model that refuses in text without a tool call gives no denial: record it as inconclusive and retry once
   with a plainer prompt. No Codex or agy live claim: their tests prove it.
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config and deploy to p620 and razer, with the bus steps, in the next agent-mcp bump.
2. File the separate issue the intent names: tool names already logged unfiltered by `tool_call` events and agy's
   `denied <name>` warning.

## Tests

- `node --test test/denials.test.ts test/runs.test.ts test/server.test.ts test/claude.test.ts test/codex.test.ts
  test/agy-acp.test.ts test/agy.test.ts test/probes.test.ts` → all pass.
- `npm run check` → all pass, 0 fail.

## Rollback

Revert the PR. All fields are new and optional, so readers of the old shape keep working.

## Deviations

- Step 3: the end-to-end O4 test drives the real `claudeDenial` classifier through `RunManager` from a fake adapter
  (`test/runs.test.ts`, "no input sentinel"), not the Claude CLI fake through `RunManager`. The Claude adapter test
  separately proves the adapter emits exactly `claudeDenial`'s output and never copies `tool_name`. A logged tool name
  is passed through by design, so the sentinel test uses a plain logged name.
- Step 7: the `touch /tmp/claude-1000/x123` prompt gave no denial. First try: no tool call (inconclusive). Second
  try: Claude 2.1.347 in `--permission-mode plan` ran it (a pre-existing gap outside #123, noted in the PR). With the
  owner's OK, a Read of a missing file under `~/.ssh` (denied by the run's settings) gave the live denial instead.

## Evidence

- 1: `node --test test/denials.test.ts test/agy-acp.test.ts` → 44 pass, 0 fail
- 1 red: `node --test test/denials.test.ts` → ERR_MODULE_NOT_FOUND src/denials.ts (before the module existed)
- 1: `npx tsc --noEmit` and `npx tsc --noEmit -p tsconfig.test.json` → no errors
- 2: `node --test test/runs.test.ts test/server.test.ts` → 242 pass, 0 fail (8 new #123 tests)
- 2: `npx oxlint --type-aware --deny-warnings src test` and `npx tsc --noEmit -p tsconfig.test.json` → clean
- 3: `node --test test/claude.test.ts` → 27 pass, 0 fail (denial event, sentinels, non-string logged name)
- 3: `node --test --test-name-pattern="no input sentinel" test/runs.test.ts` → 1 pass, 0 fail (O4 end to end)
- O4: `node --test --test-name-pattern="no input sentinel" test/runs.test.ts` → no SENT in events.ndjson, meta.json or
  run_result
- 4: `node --test test/codex.test.ts` → 31 pass, 0 fail (six methods by name and kind; no params text in events)
- 5: `node --test test/agy-acp.test.ts test/agy.test.ts` → 57 pass, 0 fail (reasons, ACP program, early request, print)
- 6: `grep -n denials docs/tools.md CHANGELOG.md` → field list in `run_result`, one Unreleased line; `grep -n "outside
  the workspace" docs/security.md` → line 371
- 6: `npm run check` → lint and both tsc clean; 599 pass, 0 fail
- O2: `node --test test/runs.test.ts test/server.test.ts` → first 20 in order, kept across retry, cancel and abandon;
  schema strict
- O3: `node --test test/claude.test.ts test/codex.test.ts test/agy-acp.test.ts test/agy.test.ts` → each adapter emits
  `permission_denied`
- O5: `npm run check` → 599 pass, 0 fail; "a run without a denial has no denials key" passes
- 7: live run 78f2dbc5 (built server, Claude 2.1.347, haiku) → `failed`/`denied_actions`,
  `denials: [{ name: "Read", kind: "path", where: "credential" }]`, one `permission_denied` event; the input path is in
  neither events.ndjson nor meta.json
- 7: live runs de5f4f52 and df5c0f56 (ordinary asks) → no `denials` key
- O1: live run 78f2dbc5 → the event carries the logged tool name, kind and where

## Review triage

- codex-plan r1: 8 findings
- codex-plan r1 F1 [blocker] JSON fallback and short secrets break O4 => fixed (47040af: spec r4, no input text)
- codex-plan r1 F2 denials lost on retry or stop => fixed (47040af: spec r4, run-scope collection in step 2)
- codex-plan r1 F3 credential spellings and file names missed => fixed (47040af: spec r4, whole-path where)
- codex-plan r1 F4 names not sanitized => fixed (47040af: spec r4, logged names only)
- codex-plan r1 F5 ACP input outside the live scope => fixed (47040af: spec r4, live-only program in step 5)
- codex-plan r1 F6 wrong schema and type locations => fixed (47040af: spec r4, run-schemas.ts and server.ts:57-79)
- codex-plan r1 F7 Codex mapping not fully checked => fixed (47040af: spec r4, six methods tested in step 4)
- codex-plan r1 F8 live check could prove nothing => fixed (47040af: spec r4, Claude-only live check in step 7)
- codex-plan r2: 7 findings
- codex-plan r2 F1 [blocker] secret-shaped names pass the name rule => fixed (47040af: spec r4, logged names only)
- codex-plan r2 F2 [blocker] URL userinfo and quoted secret paths leak => fixed (47040af: spec r4, no URL or path text)
- codex-plan r2 F3 Codex records another thread's input => fixed (47040af: spec r4, Codex params never read)
- codex-plan r2 F4 run_status hides names of 65-128 characters => fixed (47040af: spec r4, logged names only)
- codex-plan r2 F5 crash and append failure split log and result; no cap test => fixed (47040af: spec r4, step 2)
- codex-plan r2 F6 print test contradicts the name rule; ACP filter too wide => fixed (47040af: spec r4, step 5)
- codex-plan r2 F7 event type in the wrong step; fixture read by position => fixed (47040af: spec r4, steps 1, 4)
- codex-plan r3: 6 findings
- codex-plan r3 F1 [blocker] names already logged by tool_call and the warning => rejected: out of scope by intent r2
- codex-plan r3 F2 [blocker] joined argv and structured paths lose boundaries => fixed (47040af: spec r4, whole paths)
- codex-plan r3 F3 [blocker] Codex reason and message prose => fixed (47040af: spec r4, Codex params never read)
- codex-plan r3 F4 Codex turn check before active.id is known => fixed (47040af: spec r4, Codex params never read)
- codex-plan r3 F5 name check lacks credential paths => fixed (47040af: spec r4, logged names only)
- codex-plan r3 F6 appended fixture requests never reach answer() => fixed (47040af: spec r4, splice in step 4)
- codex-plan r4: 5 findings
- codex-plan r4 F1 O4 lacks an end-to-end check; one path assertion contradicts the rule => fixed (plan steps 1, 3)
- codex-plan r4 F2 Claude map value may not be a string => fixed (plan step 3: non-string gives unknown)
- codex-plan r4 F3 forced shutdown write skips denials => fixed (plan step 2: abandon() carries denials)
- codex-plan r4 F4 two ACP cancellations have no defined reason => fixed (plan step 5: no reason, as spec allows)
- codex-plan r4 F5 run_status filter hides names over 64 characters => fixed (plan step 2: 65-character test)
- agy-diff r1: not obtained (denied_actions: agy's read_file of the prompt under .git was refused; rerun with it in dist/)
- agy-diff r2: 0 findings
