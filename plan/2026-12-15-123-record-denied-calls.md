---
status: draft
issue: 123
spec: spec/2026-12-15-123-record-denied-calls.md
coders:
  4: codex   # independent once steps 1-2 are done (own adapter and test); the owner wants Codex coding on agent-mcp
tiers:
  1: "heavy — secret redaction: the helper decides what reaches the run record"
  2: "standard — run-scope collection, a new result field and schema entry, with tests"
  3: "standard — Claude adapter: tool_input into denial events, with a test"
  4: "standard — Codex adapter: approval params into denial events, six methods, with a test"
  5: "standard — agy ACP and print adapters: live-only inputs and safe names, with tests"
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
  - test/fixtures/codex/approvals.ndjson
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

Approved spec decisions (spec r3), carried over:

- **What is recorded:** per denied call, `Denial = { name: string; input?: string }`. Never the whole input.
- **Name:** kept only when it matches the existing `toolName` rule (`src/states.ts:33`, at most 64 characters) and
  the input redaction leaves it unchanged; else `unknown`. `denied_actions` keeps its raw names, still drives the
  verdict (`src/policy.ts:697`), and is not recorded. agy's `denied <name>` warning is unchanged.
- **Input summary (`summarizeInput(input, credentialPaths, home)`):**
  - the first string field found, in this order: `command`, `CommandLine`, `cmd`, `file_path`, `path`,
    `AbsolutePath`, `url`; a `command` array is joined with spaces;
  - an object with none of these: its top-level key names only, as `{key1, key2}`;
  - a bare string input is treated as a command;
  - then redact, collapse whitespace, trim to 200 characters plus `…`; `undefined` when there is no input.
- **Redaction, before trimming:**
  - first, a URL loses its `user:password@` part and its query string: `https://u:p@h/x?k=v` → `https://h/x`;
  - a credential path in any spelling the ACP guard knows (absolute, `~`, `$HOME`, `${HOME}`, `"$HOME"`,
    `"${HOME}"`), and the rest of that reference (so a file under a credential directory is hidden too) →
    `[credential]`;
  - a path under `/run/agenix/` or `/run/secrets/`, and the rest of that reference → `[secret]`;
  - "the rest of that reference" is up to the closing quote when the reference starts inside quotes, else up to the
    next space;
  - token-shaped strings → `[redacted]`: the prefixes `sk-`, `ghp_`, `gho_`, `github_pat_`, `xox?-`, `AKIA`;
    `Bearer <x>`; any run of 32 or more base64 or hex characters;
  - the value after a secret-looking key or flag → `[redacted]`: names containing `password`, `passwd`, `secret`,
    `token`, `apikey`, `api_key`, `api-key`, `auth` or `cookie`, as `key=value`, `key: value`, `--flag value` or
    `--flag=value`; the headers `Authorization: …` and `Cookie: …`; `-p` joined to a value (`-pHunter2`);
  - the rest of `/run/` stays visible;
  - residual risk, stated in the spec: a short secret as a bare positional argument is not caught.
- **At most 20 denials per run** are listed. Later ones still emit their event and count in `denied_actions`.
- **Event:** `{ type: "permission_denied"; name: string; input?: string }`, one per denial, in `events.ndjson`
  through the normal sink. `run_status.events` shows its name only. Terminal `run_status.result` carries the full
  result, `denials` included.
- **Collection:** the run collects denials from the `permission_denied` events it writes, once the append to
  `events.ndjson` succeeds (`src/runs.ts:862`), across the whole run, so a retry or stop that replaces the outcome
  (`src/runs.ts:898-905`) does not drop them. `BackendOutcome` gets no new field. When the server dies mid-run, the
  orphaned run's result has no `denials`; the event log stays the record.
- **Result:** `ResultFields.denials` (`src/run-schemas.ts:107`), written only when the list is not empty, so it is in
  `meta.json` and `run_result`. A run with no denial is recorded as today.
- **Schema:** `denials: z.array(z.strictObject({ name: text, input: maybe })).optional()` in the shared result
  schema (`src/server.ts:57-79`), which `run_result`, `run_start`, terminal `run_status` and batch replies share.
- **Unchanged:** `tool_denied` (#114), agy's `denied <name>` warning (doctor's ACP probe matches it at
  `src/doctor.ts:101`), and `denied_actions`.
- **Adapters:**
  - Claude: `permission_denials[].tool_name` and `tool_input`.
  - Codex, per method (protocol from `codex app-server generate-ts`, codex-cli 0.177.4):
    - `item/commandExecution/requestApproval`: `command` plus ` (in <cwd>)` when `cwd` is set;
    - `execCommandApproval`: `command` array joined, plus ` (in <cwd>)`;
    - `applyPatchApproval`: the `fileChanges` keys, comma-separated;
    - `item/fileChange/requestApproval`: no paths in the protocol, so `reason`, else `grantRoot`;
    - `item/permissions/requestApproval`: `reason` and the key names of `permissions`, as `<reason> {k1, k2}`;
    - `mcpServer/elicitation/request`: its `message`.

    Every piece goes through the helper's redaction. The input is attached only when the request's thread
    (`threadId`, or legacy `conversationId`) is this run's session and its `turnId`, when present, is the active
    turn, the same test as `src/backends/codex.ts:400`; any other declined request is listed by name with no input.
    Codex starts threads with `approvalPolicy: "never"`
    (`src/backends/codex.ts:479`), so the adapter test, not a live run, proves this.
  - agy over ACP: `permCall.rawInput` for a live request of this run's session only (`src/backends/agy-acp.ts:299`);
    any other denied request is listed by name with no input.
  - agy print: each opaque entry is a denial with no input, named by the entry when it is a plain tool name, else
    `unknown`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 each denial has an event with tool name and input summary | steps 3-5 adapter tests; step 7 live ask | pre-merge |
| O2 run_result lists the same denials | step 2 runs and server tests incl. retry and stop; step 7 | pre-merge |
| O3 Claude, Codex and agy (ACP and print) all report them | steps 3, 4 and 5 tests | pre-merge |
| O4 summaries are trimmed and carry no listed secret | step 1 sentinel tests; step 2 end-to-end sentinel | pre-merge |
| O5 runs without a denial record as today | step 2 no-denial test; npm run check; step 7 | pre-merge |

## Steps

1. `src/denials.ts` (new), `src/backends/types.ts:122-135`, `src/backends/agy-acp.ts:44-55`,
   `test/denials.test.ts` (new):
   - add the `permission_denied` variant to `RunEvent` (`src/backends/types.ts:122-135`), so `deny` type-checks;
   - export `Denial`, `MAX_DENIALS = 20`, `credentialForms(path, home)`, `safeName(name)`,
     `summarizeInput(input, credentialPaths, home)` and `deny(sink, t, name, input, credentialPaths, home)`, which
     emits one `permission_denied` event with `safeName(name)` and the summary;
   - move the spelling list out of `namesCredential` into `credentialForms`, and have `namesCredential` use it, so
     the guard and the redaction share one list;
   - tests, each with a distinct sentinel that must be absent from the output: every credential spelling, with a
     file under a credential directory (`~/.ssh/SENT1`); `/run/agenix/SENT2`; `ghp_` + 36 characters; `sk-SENT3`;
     `Bearer SENT4`; a 40-character hex run; `--password SENT5`; `--token=SENT6`; `token=SENT7`; `api_key: SENT8`;
     `Authorization: Basic SENT9`; `-pSENT10`; the object `{"password":"SENT11","user":"u"}` gives
     `{password, user}`; `https://u:SENT12@h/x?k=SENT13` gives `https://h/x`; `cat "/run/secrets/team SENT14"`;
     the names `ghp_SENT15…`, `/run/secrets/SENT16`, `{"tool":"x"}` and a 65-character name give `unknown`, and a
     64-character plain name is kept. Also: field order; array
     command; whitespace; a 1,000-character command gives 200 characters plus `…`; `/run/user/1000/bus` stays;
     `undefined` → `undefined`.
   → verify by `node --test test/denials.test.ts test/agy-acp.test.ts`. Red: `node --test test/denials.test.ts`
     before `src/denials.ts` exists fails.
   Deps: none
   Traps: `spec.credential_paths` is optional (`src/backends/types.ts:78`): treat missing as empty. Redact before
   trimming. Config already expands paths (`src/config.ts:362`); `home` is `os.homedir()`, as in agy-acp.
   Skills: none
2. `src/runs.ts`, `src/run-schemas.ts`, `src/server.ts`, `test/runs.test.ts`, `test/server.test.ts`:
   - `src/runs.ts:851-871`, in `record`: queue a `permission_denied` event's `{ name, input }` with its batch; after
     `appendEvents` succeeds (line 862), move the batch's denials into a run-scope `run.denials` while it is under
     `MAX_DENIALS`. A failed append adds none;
   - `src/runs.ts:1005`: `...(run.denials.length && { denials: run.denials })` in `result`; `ResultFields` gains
     `denials?: Denial[]` (`src/run-schemas.ts:107`). `toResult` already spreads `result` (`src/runs.ts:1451`);
   - `src/runs.ts:1424`: add `permission_denied` to the event types whose `name` `run_status.events` shows (the
     names already pass `toolName`);
   - `src/server.ts:57-79`: the `denials` schema entry;
   - tests: a fake backend emitting 21 denials gives 21 events and the first 20, in order, in `meta.json` and
     `run_result`, with the verdict `denied_actions`; a denial then a retry, and a denial then a stop, still give the
     denial; a denial whose append fails is not listed; a run without one has no `denials` key;
     `run_status.events` shows the name, not the input; every step 1 sentinel, passed through `deny` by a fake
     backend, is absent from `events.ndjson`, `meta.json` and `run_result`; the `run_start`, terminal `run_status`
     and batch schemas accept `denials`.
   → verify by `node --test test/runs.test.ts test/server.test.ts`.
   Deps: 1
   Traps: the server schemas are strict: a field missing from one fails that reply.
   Skills: none
3. `src/backends/claude.ts`, `test/claude.test.ts`:
   - add `tool_input?: unknown` to the `permission_denials` entry type (line 62);
   - at line 288, for each entry, also call `deny(...)` with `tool_name ?? "unknown"` and `tool_input`;
   - test: a scripted result with a Bash denial whose `tool_input.command` is `rm -rf build` gives one event with
     that input; `denied_actions` is still `["Bash"]`.
   → verify by `node --test test/claude.test.ts`.
   Deps: 1, 2
   Traps: none
   Skills: none
4. `src/backends/codex.ts`, `test/codex.test.ts`, `test/fixtures/codex/approvals.ndjson`:
   - pass `msg.params` to `answer()` (line 395). When the method is in `declines` (line 319), call `deny(...)` with
     the method as the name, and the input per method as listed above only when the request's thread and turn are
     this run's;
   - test, extending the approvals test (`test/codex.test.ts:313`) and its fixture: each of the six methods gives
     one event with its expected summary, including a command with its `cwd`, a file request with only
     `grantRoot`, and a permission request with both `reason` and `permissions`. A request from another thread,
     carrying a sentinel, is still declined, and its sentinel is absent from the events;
   → verify by `node --test test/codex.test.ts`.
   Deps: 1, 2
   Traps: other tests read the fixture by position (the timeout test reads `approvals[8]` and
   `approvals.slice(14, 16)`; the ordinary test inserts a request at index 14): append new lines after the existing
   ones, or change those inputs in place, so no existing index moves. A request after the run ended (`terminal`) is
   not answered and gives no denial; push to
   `denied_actions` and emit before writing the reply, as today.
   Skills: none
5. `src/backends/agy-acp.ts`, `src/backends/agy.ts`, `test/agy-acp.test.ts`, `test/agy.test.ts`:
   - ACP, lines 299-313: keep `permCall` inside `if (live)`; keep its `rawInput` there for the denial branch, and
     pass it to `deny(...)` only when `live`; otherwise no input. Keep the `denied <name>` warning and the
     `tool_denied` event as they are;
   - print, line 181: each entry gives `deny(...)` with the entry (string or JSON) as the name and no input;
   - tests: the ACP denial test (`test/agy-acp.test.ts:95-120`) gets three events with inputs. Its assertion at
     line 120 excludes only `permission_denied` events, so command text still never reaches any other event.
     The credential test (line 153) keeps `MARKER-CRED` absent everywhere.
     The early-request test (line 288) gets a sentinel that must not appear. The print test (line 180) keeps its raw
     `denied_actions` assertion; both of its entries record `unknown`, and an added plain entry `write_file` is
     kept.
   → verify by `node --test test/agy-acp.test.ts test/agy.test.ts test/probes.test.ts`.
   Deps: 1, 2
   Traps: doctor's ACP probe needs the `denied run_command` warning text unchanged.
   Skills: none
6. `docs/tools.md`, `CHANGELOG.md`:
   - in the `run_result` field list, next to `changed_files` and `tool_calls`, one line: `denials`, each a tool name
     and a trimmed, redacted input summary, present only when a call was denied; name the residual risk;
   - one line under `## Unreleased` in `CHANGELOG.md`.
   → verify by `grep -n denials docs/tools.md CHANGELOG.md` and `npm run check`.
   Deps: 2
   Traps: markdown lines ≤ 120.
   Skills: none
7. Live, with the built server from this branch (`npm run build`, then `node dist/cli.js serve` driven by a scratch
   MCP client), state in a scratch dir:
   - a Claude `ask` whose prompt asks to run `touch /tmp/claude-1000/x123`: when it ends `denied_actions`,
     `run_result.denials` holds the call with its command and `events.ndjson` has the event;
   - one ordinary ask: no `denials` key.
   → verify by reading `run_result` and `events.ndjson`.
   Deps: 2, 3
   Traps: a model that refuses in text without a tool call gives no denial: record the run as inconclusive and
   retry once with a plainer prompt. No Codex or agy live claim: their tests prove it.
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

- codex-plan r1: 8 findings
- codex-plan r1 F1 [blocker] JSON fallback and short secrets break O4 => fixed (2c99982: spec r2, key names only)
- codex-plan r1 F2 denials lost on retry or stop => fixed (2c99982: spec r2, run-scope collection in step 2)
- codex-plan r1 F3 credential spellings and file names missed => fixed (2c99982: spec r2, shared forms in step 1)
- codex-plan r1 F4 names not sanitized => fixed (2c99982: spec r2, safeName in step 1)
- codex-plan r1 F5 ACP input outside the live scope => fixed (2c99982: spec r2, live-only input in step 5)
- codex-plan r1 F6 wrong schema and type locations => fixed (2c99982: spec r2, run-schemas.ts and server.ts:57-79)
- codex-plan r1 F7 Codex mapping not fully checked => fixed (2c99982: spec r2, six summaries tested in step 4)
- codex-plan r1 F8 live check could prove nothing => fixed (2c99982: spec r2, Claude-only live check in step 7)
- codex-plan r2: 7 findings
- codex-plan r2 F1 [blocker] secret-shaped names pass the name rule => fixed (a8e0806: spec r3, redacted names)
- codex-plan r2 F2 [blocker] URL userinfo and quoted secret paths leak => fixed (a8e0806: spec r3, URL and quotes)
- codex-plan r2 F3 Codex records another thread's input => fixed (a8e0806: spec r3, thread scope in step 4)
- codex-plan r2 F4 run_status hides names of 65-128 characters => fixed (a8e0806: spec r3, the 64-character rule)
- codex-plan r2 F5 crash and append failure split log and result; no cap test => fixed (a8e0806: spec r3, step 2)
- codex-plan r2 F6 print test contradicts the name rule; ACP filter too wide => fixed (plan step 5)
- codex-plan r2 F7 event type in the wrong step; fixture read by position => fixed (plan steps 1, 4)
