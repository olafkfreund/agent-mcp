---
status: approved
issue: 136
intent: intent/2026-12-15-136-agy-no-shell-note.md
---

# Spec: agy review and ask runs are not told they have no shell

## Design

1. `src/backends/agy-acp.ts`: a fixed constant `NO_SHELL_NOTE`, and
   `firstPrompt(spec)` (line 126) puts it first, before `spec.instructions`,
   when `spec.kind` is `review` or `ask` and the run is not the doctor probe.
   Text (fixed, no caller input):

   > agent-mcp: this run is read-only and has no shell. Do not run any
   > command (run_command, git, npm or any other): every command is denied,
   > and one denied command fails the whole run. Work only from file reads
   > and the MCP tools you are allowed. If the prompt names a review target
   > or a git range, review the files and any diff the prompt gives; do not
   > try to run git to see it.

   `firstPrompt` is used for both new and resumed sessions (line 446), so a
   resumed review gets the note too. The `Review target:` line stays (owner's
   decision (a)).
2. **The doctor probe is exempt.** `agent-mcp doctor --probe` on ACP runs an
   `ask` that tells agy to run `ls` and passes only when that command is
   denied (`src/doctor.ts:121-126`, `:145-147`). With the note, agy might not
   try, the probe would fail, and the #126 gate would then refuse every agy
   ACP run. So:
   - `RunSpec` (`src/backends/types.ts`) gains an optional `acp_probe?: true`;
   - `RunManager` sets it when built with `acpProbe: true`, which only
     `doctor` does (`src/doctor.ts:116`), where it builds the spec
     (`src/runs.ts:641`);
   - `firstPrompt` leaves the note out when `spec.acp_probe` is set.
   The probe's prompt is therefore byte-for-byte what it is today.
3. Nothing else changes: `implement` gets no note; the print transport
   (`src/backends/agy.ts:201`) builds its own prompt and is untouched; Codex
   and Claude never read `acp_probe`. The permission answers and the
   `denied_actions` failure (`src/policy.ts:697`) stay as they are.
4. `docs/security.md` §4 (the agy ACP permissions paragraph near line 235)
   gains one sentence: review and ask runs are told up front that they have
   no shell. `CHANGELOG.md` gets one Fixed line.

## Alternatives rejected

- **Put the note in `roleContract`** (`src/runs.ts:641`): it would reach
  Codex and Claude too, which do have read-only shells.
- **Let the doctor probe live with the note** and rely on its explicit
  "Use your shell command tool" line: not deterministic; a model that obeys
  the note fails the probe and blocks agy.
- **(b) inline `git diff` and (c) refuse `review_target`**: not chosen by the
  owner; (b) can be a follow-up issue.

## Risks

- agy may still try a command despite the note; the run then fails as today.
  The live check (O2) measures this on the installed agy.
- A caller prompt that asks agy to run a command now contradicts the note;
  such a run already failed today, so nothing that works breaks.
- Hosts: p620 and razer at the next agent-mcp bump, together with #133.

## Verification

- O1: `test/agy-acp.test.ts`: the review harness test (line 115) also asserts
  the prompt starts with the note; a new test asserts an `ask` run's prompt
  starts with it, and that a run with `acp_probe: true` and an `implement`
  run do not contain it.
- O2: pre-merge live check from the branch: one agy ACP `review` through the
  branch's `RunManager` with a plain prompt ("Review src/states.ts for bugs;
  answer in three lines"), no no-command line → `succeeded`, no
  `denied_actions`. Then `agent-mcp doctor --probe --backend agy` from the
  branch build still passes.
- O3: existing tests for the print transport (`test/agy.test.ts:100`), Codex
  and Claude prompts pass unchanged; a `test/runs.test.ts` test asserts the
  manager sets `acp_probe` only when built with `acpProbe: true`.
- O4: `npm run check` passes; no permission or policy test changes.
