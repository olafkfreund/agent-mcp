---
status: draft
issue: 123
intent: intent/2026-12-15-123-record-denied-calls.md
---

# Spec: Record which call a run was denied

Revision r4 (2026-12-15). It replaces the redacted-summary design of r1 to r3. Three Codex plan reviews found a new
leak in each round, and a design review by Fable, Codex and agy agreed that free-text redaction cannot be made safe.
Intent r2 follows from that: no input text is recorded.

## Design

Each denial is recorded as a few values. Every value comes from a fixed list, or is one token that passes a whole-value
rule, or is a tool name the run already logs today. Nothing is redacted, because no text is kept.

1. **The record.** `Denial = { name, kind, where?, program?, path?, reason? }`:

   | Field | Values | Rule |
   |---|---|---|
   | `name` | a tool name | the name this run already logged for the call, else `unknown` |
   | `kind` | `command`, `path`, `url`, `mcp`, `patch`, `permissions`, `elicitation`, `other` | fixed list |
   | `where` | `workspace`, `credential`, `secret`, `home`, `tmp`, `other` | fixed list |
   | `program` | one command name | a command's first word (basename if it has `/`), if `^[a-z][a-z0-9_.+-]{0,23}$` |
   | `path` | a workspace-relative path | only when `where` is `workspace`, and it matches `^[\w./@+-]{1,200}$` |
   | `reason` | `credential_path`, `server_not_allowed`, `tool_rule`, `read_only`, `no_option` | fixed list; agy ACP only |

   - A first word that is an environment assignment (`FOO=x git …`) fails the `program` rule and is left out. The
     word after it is not tried.
   - An omitted field means unknown. Every field but `name` and `kind` is optional.
   - `reason` is given only where agent-mcp itself made the decision, which is agy over ACP.
2. **`where`** is computed from a whole path value, never by scanning text:
   - `~`, `$HOME` and `${HOME}` at the start expand to the home directory. The result is resolved against the run's
     `cwd` (`path.resolve`).
   - The order of the checks: `credential` when the path equals, or is under, a configured credential path (the list
     the run gets at `src/runs.ts:642`); `secret` when it is under `/run/agenix/` or `/run/secrets/`; `workspace`
     when it is under `cwd`; `home` when it is under the home directory; `tmp` when it is under `/tmp` or
     `os.tmpdir()`; else `other`.
   - "Under" means equal to the prefix, or starting with the prefix plus `/`.
   - For a command, `where` is `credential` when the existing `namesCredential` check matches
     (`src/backends/agy-acp.ts:48`); otherwise it is left out. The function is exported as is.
3. **Per backend.**
   - **Claude** (`src/backends/claude.ts:288`):
     - `name` is the name logged for the call: `tools.get(tool_use_id)`, from the map filled at line 255. A denial
       without a matching `tool_use_id` is named `unknown`. `tool_name` is never copied.
     - `kind` comes from the keys of `tool_input`: `command` → `command`; `file_path`, `path` or `notebook_path` →
       `path`; `url` → `url`; a logged name starting `mcp__` → `mcp`; else `other`.
     - For a command: `program`, and `where: "credential"` when it names one. For a path: `where`, and `path` when it
       is in the workspace. For a URL: nothing more.
     - The `permission_denials` entry type (line 62) gains `tool_use_id` and `tool_input`.
   - **Codex** (`src/backends/codex.ts:365`):
     - `name` is the declined method: one of the six keys of `declines` (line 319).
     - `kind` is fixed per method: `command` for the two command approvals, `patch` for `applyPatchApproval`, `path`
       for `item/fileChange/requestApproval`, `permissions` and `elicitation` for the other two.
     - `params` is not read, so `reason`, `message`, `cwd`, `grantRoot` and `fileChanges` never reach the record, and
       no thread or turn check is needed.
   - **agy over ACP** (`src/backends/agy-acp.ts:309`):
     - `name` is `decided.name`, the name in the existing `denied <name>` warning.
     - `kind`: `run_command` → `command`, `call_mcp_tool` → `mcp`, else `other`.
     - `reason`: `answerPermission` returns one with each refusal. A refused MCP server → `server_not_allowed`; a
       tool refused by `child_mcp_tools` → `tool_rule`; a shell command in an `implement` that names a credential →
       `credential_path`; any other tool in `review` or `ask` → `read_only`; a request that offered no reject option
       and was cancelled → `no_option`.
     - For a live request of this run's session only (line 299): `program` from `CommandLine`, and
       `where: "credential"` when it names one. Other requests give name, kind and reason.
   - **agy print** (`src/backends/agy.ts:181`): each opaque entry is `{ name: "unknown", kind: "other" }`.
4. **Event.** A new `RunEvent` variant, `{ type: "permission_denied" } & Denial`, one per denial, written to
   `events.ndjson` through the normal sink. `run_status.events` shows its name only, like `tool_denied`
   (`src/runs.ts:1424`).
5. **Collection.**
   - The run collects denials from the `permission_denied` events it writes, once the append to `events.ndjson`
     succeeds (`src/runs.ts:862`). It keeps the first 20, in order, across the whole run.
   - A retry or a stop replaces the backend outcome (`src/runs.ts:898-905`) but not this list.
   - A denial whose append fails is not listed. If the server dies mid-run, the orphaned run's result has no
     `denials`, and the event log stays the record.
6. **Result.** `ResultFields.denials` (`src/run-schemas.ts:107`), written only when the list is not empty, so it is in
   `meta.json` and `run_result`. The shared result schema (`src/server.ts:57-79`) gains a strict array of at most 20
   strict objects, with `kind`, `where` and `reason` as enums. It covers `run_result` and the results embedded in
   `run_start`, terminal `run_status` and batch replies.
7. **Unchanged.**
   - `denied_actions` and the verdict (`src/policy.ts:697`).
   - Every existing event: `tool_call`, `tool_result`, `tool_denied` (#114), and agy's `denied <name>` warning, which
     doctor's ACP probe matches (`src/doctor.ts:101`).
   - A run with no denial writes no `denials` key.
8. **Docs.**
   - `docs/tools.md`: the `denials` field and its values.
   - `docs/security.md:370`: "no event names a path" becomes "no event names a path outside the workspace".
   - The CHANGELOG.

## Alternatives rejected

- **A redacted summary of the input (r1 to r3).** Each review round found a new leak: JSON fallbacks, URL userinfo,
  quoted and structured paths, prose fields, and names. The approach cannot prove O4.
- **Name and kind only.** Closed, but it says nothing about where a call pointed or which program it ran. `where`,
  `program` and `path` add that, at a stated, small residual.
- **Filter the tool names already in today's events** (Codex's and agy's proposal). That changes existing records and
  tests, which the intent rules out. It goes to a separate issue.
- **A call id that points at the backend's transcript** (Fable's proposal). Nobody has checked that each backend keeps
  a transcript where the id can be looked up, so it is left out.
- **The command head plus a subcommand from a fixed list** (agy's proposal). More code for little more help.
  `program` is enough to tell what kind of command it was.

## Risks

- `program`: a short lowercase secret typed as a command's first word would be recorded.
- `path`: a sensitive file name inside the workspace is recorded, as `changed_files` already records it.
- `where` is computed from the path as written. A symlink gives a wrong class, not a leak.
- Claude's live `permission_denials` may lack `tool_use_id` on some versions. The denial is then named `unknown`,
  with its kind still given. The live check in the plan shows which.
- Codex denials say only which approval was declined. They are rare: Codex threads start with
  `approvalPolicy: "never"` (`src/backends/codex.ts:479`).
- Tool names already logged unfiltered today stay as they are. That is out of scope (intent r2).

## Verification

- O1: adapter tests:
  - Claude (`test/claude.test.ts:301`): the existing script gives `{ name: "Bash", kind: "command", program: "x" }`.
  - Codex (`test/codex.test.ts:302`): each of the six methods gives its name and kind. The three missing methods are
    spliced into the test's local transcript before completion, as line 304 already does.
  - agy ACP (`test/agy-acp.test.ts:94`): the denials give their names, kinds, reasons, and `program` for the
    commands.
  - agy print (`test/agy.test.ts:180`): both entries give `{ name: "unknown", kind: "other" }`.
- O2: `test/runs.test.ts`:
  - 21 denials give 21 events, and the first 20, in order, in `meta.json` and `run_result`. The verdict is
    unchanged.
  - A denial followed by a retry, and one followed by a stop, still appear.
  - A denial whose append fails is not listed.
  - The `run_start`, terminal `run_status` and batch schemas accept `denials` (`test/server.test.ts`).
- O3: the four adapter tests above.
- O4: `test/denials.test.ts` (new):
  - every sentinel from review rounds 1 to 3 is fed in as a command string, an argv array, a `file_path`, a `url`, an
    unknown object and a tool name;
  - each output value is checked to be in its enum or to pass its rule, and `JSON.stringify(output)` must not contain
    the sentinel;
  - the same sentinels go through a fake backend and must be absent from `events.ndjson`, `meta.json` and
    `run_result`;
  - the cases include `/run/secrets/team SENT` as a path and as an argv element, `https://u:SENT@h/x?k=SENT`,
    `{"password":"SENT"}`, `FOO=SENT git`, a Claude denial with an unknown `tool_use_id` and the name `ghp_SENT`, and
    a credential path inside the workspace.
- O5:
  - `test/runs.test.ts`: a run without a denial has no `denials` key.
  - `test/agy-acp.test.ts:120` and `:160` pass unmodified.
  - The doctor probe tests (`test/agy-acp.test.ts`, `test/probes.test.ts`) and `npm run check` pass.
  - The live check after the build: a Claude `ask` that tries a shell command shows the denial in `run_result`; an
    ordinary ask shows none. A model that refuses in text, with no tool call, is inconclusive, not a pass.
