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

## Design

One new record type, filled by each adapter, carried through to the event log and `run_result`.

1. **Shared helper, `src/denials.ts` (new).**
   - `type Denial = { name: string; input?: string }`.
   - `summarizeInput(input: unknown, credentialPaths: string[]): string | undefined`:
     - takes the first string field it knows, in this order: `command`, `CommandLine`, `cmd`, `file_path`, `path`,
       `AbsolutePath`, `url`;
     - a `command` that is an array is joined with spaces;
     - for anything else, uses `JSON.stringify(input)`;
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
   - `BackendOutcome` gains `denials?: Denial[]`.
   - `denied_actions: string[]` is unchanged and still drives the verdict (`src/policy.ts:697`).
4. **Adapters.**
   - **Claude** (`src/backends/claude.ts:288`): `permission_denials[]` also carries `tool_input`. Each entry becomes a
     denial from `tool_name` and `summarizeInput(tool_input)`, and emits the event.
   - **Codex** (`src/backends/codex.ts:365`): `answer()` gets the request `params`. When the method is in `declines`,
     the denial's name is the method. The input is summarized from:
     - `params.command` (and `cwd`) for command approvals;
     - the changed paths for file-change and apply-patch approvals (`params.changes` / `fileChanges` keys);
     - for permission and elicitation requests, the requested permission or message.
   - **agy over ACP** (`src/backends/agy-acp.ts:310`): from `permCall.rawInput` through the same helper (the shell line
     is `CommandLine`; MCP calls give `ServerName/ToolName`).
   - **agy print transport** (`src/backends/agy.ts:181`): it reports only opaque `denied_actions` entries. Each one
     becomes a denial with the entry as its name and no input, after the same redaction.
5. **Run record and `run_result`.**
   - `src/runs.ts:1005`: `ResultFields` gains `denials` when the outcome has any, so they are in `meta.json` and in
     `run_result`.
   - `src/server.ts:133`: the output schema gains
     `denials: z.array(z.strictObject({ name: text, input: maybe })).optional()`.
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

- Codex's approval `params` are not in the vendored protocol types, so their shape is taken from live requests. A
  field the helper does not know falls back to redacted JSON, trimmed to 200 characters. That still says more than
  today, and leaks nothing beyond the redaction rules. The plan's tests use a captured request as a fixture.
- Claude may omit `tool_input` on some versions. The denial then has no `input`, which is still better than today.
- Redaction is pattern-based. A secret that is short and has no known prefix could pass through. The 200-character
  trim limits that, and the input reaches only the owner's run directory (mode 0600) and the MCP client.
- On every host: none of this changes what is allowed or denied. Only what is recorded changes.

## Verification

- O1: unit tests per adapter (`test/claude.test.ts`, `test/codex.test.ts`, `test/agy-acp.test.ts`): a scripted denial
  writes one `permission_denied` event with the name and the expected summary.
- O2: `test/runs.test.ts`: a fake backend returning two denials gives `run_result.denials` with both. `meta.json`
  holds the same. The server output schema accepts it (`test/server.test.ts`).
- O3: the three adapter tests above, plus `test/agy.test.ts` for the print transport (name only).
- O4: `test/denials.test.ts` (new): a configured credential path, a `/run/agenix/` path, a `ghp_` token, a 40-character
  hex string and a 1,000-character command give `[credential]`, `[secret]`, `[redacted]`, `[redacted]` and a
  200-character `…` summary.
- O5: `test/runs.test.ts`: a run without a denial has no `denials` key in `meta.json` or `run_result`. Doctor's ACP
  probe tests in `test/probes.test.ts` still pass unchanged. A live check after the build: an `ask` on each backend that
  asks for a shell command shows the denial in `run_result` where the backend denies it, and an ordinary ask shows
  none.
