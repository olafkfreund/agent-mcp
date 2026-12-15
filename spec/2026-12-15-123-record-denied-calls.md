---
status: approved
issue: 123
intent: intent/2026-12-15-123-record-denied-calls.md
---

# Spec: Record which call a run was denied

## Decisions on the intent's open questions

- Summary length: 200 characters, then `…`. The owner approved the intent with no other answer, so the suggestion
  stands.
- Redaction, applied before trimming:
  - any configured credential path (`policy.credential_paths` plus `extra_credential_paths`, the list the run already
    gets in `src/runs.ts:642`) becomes `[credential]`;
  - any path under `/run/agenix/` or `/run/secrets/` becomes `[secret]`;
  - token-shaped strings become `[redacted]`: known prefixes (`sk-`, `ghp_`, `gho_`, `github_pat_`, `xox?-`,
    `AKIA`), `Bearer <x>`, and any run of 32 or more base64 or hex characters.
  - The rest of `/run/` is not redacted: it holds sockets and PID files, which help explain a denial.
- Revision r2, after Codex's plan review (finding F1, approved by the owner on 2026-12-15): only bounded text is
  recorded.
  - A credential path is matched in every spelling the ACP guard knows (`~`, `$HOME`, `${HOME}`, quoted, absolute),
    and the whole reference, file name included, becomes `[credential]`.
  - The value after a secret-looking key or flag becomes `[redacted]`: keys or flags whose name contains `password`,
    `passwd`, `secret`, `token`, `apikey`, `api_key`, `api-key`, `auth` or `cookie`, written as `key=value`,
    `key: value`, `--flag value` or `--flag=value`; the header forms `Authorization: …` and `Cookie: …`; and a `-p`
    joined to its value (`-pHunter2`).
  - An input with no known field records only its top-level key names, as `{key1, key2}`, never their values.
  - A name is kept only when it matches the existing tool-name rule (`toolName`, `src/states.ts:33`: at most 64
    characters) and the input redaction leaves it unchanged. Anything else is recorded as `unknown`.
    `denied_actions` keeps its raw names, as today, and stays out of the record. agy's existing `denied <name>`
    warning is not changed: doctor's ACP probe matches it.
  - Residual risk, stated rather than promised away: a short secret passed as a bare positional argument (for
    example `login Hunter2`) is not recognised and can appear in a summary.
- Revision r3, after Codex's plan review r2 (approved by the owner on 2026-12-15):
  - A URL loses its `user:password@` part and its query string before anything else; `https://u:p@h/x?k=v` records
    `https://h/x`.
  - A credential or secret reference that starts inside quotes is hidden up to the closing quote, so a quoted path
    with a space is hidden whole. An unquoted one is hidden up to the next space.
  - Codex records an input only for a request whose thread (and turn, when the request names one) is this run's.
    Any other declined request is listed by name with no input.
  - A denial enters the run's list only after its event is written to `events.ndjson`. When the server dies
    mid-run, the orphaned run's result has no `denials`; the event log stays the record of what was denied.

## Design

One new record type, filled by each adapter, carried through to the event log and `run_result`.

1. **Shared helper, `src/denials.ts` (new).**
   - `type Denial = { name: string; input?: string }`.
   - `summarizeInput(input: unknown, credentialPaths: string[]): string | undefined`:
     - takes the first string field it knows, in this order: `command`, `CommandLine`, `cmd`, `file_path`, `path`,
       `AbsolutePath`, `url`;
     - a `command` that is an array is joined with spaces;
     - for an object with none of these, the top-level key names only, as `{key1, key2}`;
     - then redacts, collapses whitespace, and trims to 200 characters;
     - `undefined` when there is no input.
   - At most 20 denials are kept per run. A denial past 20 still counts toward `denied_actions` and the verdict, but
     is not listed.
2. **Event.** A new `RunEvent` variant, `{ type: "permission_denied"; name: string; input?: string }`, in
   `src/backends/types.ts`.
   - Each adapter emits it once per denial, so it lands in `events.ndjson` through the normal sink
     (`src/runs.ts:850`).
   - `run_status` lists it the way it lists `tool_denied`: name only, no input (`src/runs.ts:1424`). This keeps the
     status stream short and keeps inputs out of it.
   - The existing `tool_denied` event (#114, child_mcp_tools) and agy's `denied <name>` warning stay exactly as they
     are. Doctor's ACP probe matches that warning (`src/doctor.ts:101`).
3. **Outcome.**
   - `denied_actions: string[]` is unchanged and still drives the verdict (`src/policy.ts:697`).
4. **Adapters.**
   - **Claude** (`src/backends/claude.ts:288`): `permission_denials[]` also carries `tool_input`. Each entry becomes a
     denial from `tool_name` and `summarizeInput(tool_input)`, and emits the event.
   - **Codex** (`src/backends/codex.ts:365`): `answer()` gets the request `params`. When the method is in `declines`,
     the denial's name is the method. The input is summarized from:
     - `params.command` (and `cwd`) for command approvals;
     - the changed paths for `applyPatchApproval` (`fileChanges` keys). `item/fileChange/requestApproval` carries
       no paths in the protocol (codex-cli 0.177.4), so it records `reason`, else `grantRoot`;
     - for a permission request, the requested `permissions` (key names, through the helper) and the `reason`; for
       an elicitation, its `message`.
     - Codex starts threads with `approvalPolicy: "never"` (`src/backends/codex.ts:479`), so these requests are rare
       in practice; the adapter test proves the mapping.
   - **agy over ACP** (`src/backends/agy-acp.ts:310`): from `permCall.rawInput` through the same helper (the shell line
     is `CommandLine`; MCP calls give `ServerName/ToolName`). The input is attached only to a live request of this
     run's session (`src/backends/agy-acp.ts:299`); any other denied request is listed by name with no input.
   - **agy print transport** (`src/backends/agy.ts:181`): it reports only opaque `denied_actions` entries. Each one
     becomes a denial with no input, named by the entry when it is a plain tool name, else `unknown`.
5. **Run record and `run_result`.**
   - The run collects denials from the `permission_denied` events it writes (`src/runs.ts:850`), once the write
     succeeds, across the whole run, at most 20. A retry or a stop replaces the backend outcome
     (`src/runs.ts:898-905`) but not this list, so the
     result always matches the event log. `BackendOutcome` needs no `denials` field.
   - `ResultFields` (`src/run-schemas.ts:107`) gains `denials`, written when the list is not empty, so they are in
     `meta.json` and in `run_result`.
   - The shared result schema (`src/server.ts:57-79`) gains
     `denials: z.array(z.strictObject({ name: text, input: maybe })).optional()`. It covers `run_result` and the
     results embedded in `run_start`, terminal `run_status` and batch replies.
   - A run with no denial writes no `denials` key, so its record is byte-for-byte as today.
6. **Docs.** One line in `docs/tools.md`, next to `changed_files` and `tool_calls`, that names `denials` and says
   inputs are trimmed and redacted.

## Alternatives rejected

- **Store the full tool input.** Inputs can be whole files, patches or secrets. Rejected by the intent's constraint.
- **Reuse `tool_denied`.** That event means a child_mcp_tools rule refused an MCP tool (#114), and `run_status` and
  readers rely on that. A second meaning would make it ambiguous.
- **Turn `denied_actions` into objects.** It drives the verdict and doctor, and it is a public outcome field.
  Changing its shape breaks existing callers. A new field adds nothing to break.
- **Put the input into `run_status` events too.** The status stream is polled often and is shown in the UI. The
  event log and `run_result` are enough to diagnose a run.

## Risks

- Codex's approval `params` are not in the vendored protocol types. Their shape is taken from
  `codex app-server generate-ts` for 0.177.4 and from the repository fixture `test/fixtures/codex/approvals.ndjson`.
  A field the helper does not know records key names only.
- Claude may omit `tool_input` on some versions. The denial then has no `input`, which is still better than today.
- Redaction is pattern-based. A short secret passed as a bare positional argument can pass through (see the r2
  decision). The input reaches only the owner's run directory (mode 0600) and the MCP client.
- On every host: none of this changes what is allowed or denied. Only what is recorded changes.

## Verification

- O1: unit tests per adapter (`test/claude.test.ts`, `test/codex.test.ts`, `test/agy-acp.test.ts`): a scripted denial
  writes one `permission_denied` event with the name and the expected summary.
- O2: `test/runs.test.ts`: a fake backend emitting 21 denials gives 21 events and the first 20, in order, in
  `run_result.denials` and `meta.json`, with the verdict unchanged. A denial followed by a retry, and one followed by
  a stop, still appear. A denial whose event write fails is not listed.
  The server output schema accepts it (`test/server.test.ts`).
- O3: the three adapter tests above, plus `test/agy.test.ts` for the print transport (name only).
- O4: `test/denials.test.ts` (new): a configured credential path in each spelling, a `/run/agenix/` path, a `ghp_`
  token, a 40-character hex string, `--password x`, `token=x`, `-pHunter2`, `Authorization: x`, an unknown object
  `{"password":"x"}`, a URL with `user:password@` and a query, a quoted secret path with a space, names that are
  token- or secret-shaped, and a 1,000-character command. Each sentinel value is absent from the summary and the
  name; an end-to-end test through a fake backend checks every sentinel is absent from the event, `meta.json` and
  `run_result`. A Codex request from another thread carries a sentinel that must not appear, and the long command
  gives 200 characters plus `…`.
- O5: `test/runs.test.ts`: a run without a denial has no `denials` key in `meta.json` or `run_result`. Doctor's ACP
  probe tests (`test/agy-acp.test.ts`, `test/probes.test.ts`) still pass unchanged. A live check after the build: a
  Claude `ask` that asks for a shell command shows the denial in `run_result`, and an ordinary ask shows none. Codex
  and agy are proven by their adapter tests; a live run of theirs that reaches no approval request is recorded as
  inconclusive, not as a pass.
