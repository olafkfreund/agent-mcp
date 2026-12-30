---
status: approved
issue: 264
intent: intent/2026-12-30-264-harmless-refused-read.md
---

# Spec: a harmless refused read no longer fails a finished Claude run

Line numbers are those of `main` at 9481e41.

## What the test run showed

One Haiku run of Claude Code 2.1.358 with three refused reads, 2026-12-30. The stream agent-mcp reads carries, on the
`user` event with the refused result, a field `tool_result_meta`:

| Refused by | `refused_by` | `permission_decision.source` |
|---|---|---|
| a hook that answers "deny" | `hook` | `hook` |
| a hook that exits with code 2 | `hook` | `hook` |
| a deny rule, as used for credential paths | `rule` | `config` |

Claude Code writes this field, not the hook, so a hook's text cannot fake it. All three calls also appear in
`permission_denials`, which has no such field. They are matched by the call's id.

## Design

- **D1. Remember who refused.** In `src/backends/claude.ts`, the loop over `user` events keeps the ids of calls whose
  `tool_result_meta` entry says `refused_by: "hook"` and `permission_decision.source: "hook"`. Anything missing or of
  another type is not remembered.
- **D2. Leave out only what is harmless.** For each entry of `permission_denials` (line 513), the call is not added to
  `denied_actions` when all of these hold:
  1. the run is an `implement` run;
  2. the call's id was remembered in D1;
  3. the call this run logged under that id is the built-in `Read`;
  4. it names a path, and that path is not classified as `credential` or `secret`.

  In every other case it is added, as today. When in doubt, the run fails.
- **D3. The refusal stays visible.** The `permission_denied` event is still written for every entry, so it stays in the
  log and in the result's `denials`. A succeeded run can now have `denials`.
- **D4. The verdict itself does not change.** `verdict()` in `src/policy.ts` stays as it is. A run let through by D2 still
  has to pass its other checks: an answer, the same branch and HEAD, nothing staged, and changed content.
- **D5. Documentation.** `docs/security.md` (section 8) and `docs/tools.md` (`denials?`) name the exception.

Why only `implement`: its result can be checked by its diff and tests. A review that could not read a file may have
missed something, and nothing would show it.

Why only `Read`: of the 56 failed runs that recorded their refusals, 46 had only refused reads, and a hook accounts for
all of them. The other 10 had another tool refused as well.

## Alternatives rejected

- **Recognise the refusal by its text** (`PreToolUse:Read hook error`). A hook in the checkout can write any text.
- **Change `verdict()`.** All three backends share it, and it does not know who refused a call.
- **Leave out every call a hook refused.** agent-mcp's own MCP guard is a hook (#114), and the owner's guards for shell
  commands are too.
- **Switch context-mode's read hook off in child runs.** Rejected by the owner with the intent.

## Risks

- **A hook that protects a file agent-mcp doesn't know as a credential path.** Its refusal of a `Read` no longer fails an
  `implement` run. The file was still not read, and the refusal is still listed. Owners who want such a run to fail add
  the path to agent-mcp's credential paths.
- **A link in the workspace that points at a credential file** is classified by its own name, as today. The read was
  refused, so nothing leaks, but the run may pass.
- **The field is not documented by Claude Code** and can change. Without it, runs fail as they do today. Versions before
  2.1.358 were not tested.

## Verification

- O1: a test with the captured event shape: an `implement` run with one `Read` refused by a hook has empty
  `denied_actions`. On p620 after the update: one small real run with a large file ends `succeeded`.
- O2: a test for each case that must still fail: a deny rule, a credential path and a secret path refused by a hook, a
  missing or malformed field, a `Bash`, `Edit`, `Grep` and MCP call refused by a hook, an unknown id, and a `review` and
  an `ask` run. One harmless and one other refusal together still fail.
- O3: the same tests check that every refusal is logged, and one checks that a succeeded result lists it in `denials`.
- O4: the existing tests for Codex, agy, `verdict()` and `doctor` pass unchanged.
