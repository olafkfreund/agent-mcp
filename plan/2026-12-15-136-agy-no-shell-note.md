---
status: approved
issue: 136
spec: spec/2026-12-15-136-agy-no-shell-note.md
coders:
  1: codex   # another provider named: the owner wants Codex coding on agent-mcp
tiers:
  1: "standard — new prompt logic and a probe flag across three source files, with red and green tests"
  2: "light — one docs sentence and one changelog line, checked by grep and npm run check"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer); step 1 is standard
  - agy-diff    # agent-team diff review: Codex implements, so agy reviews; the owner wants agy reviewing
files:
  - src/backends/agy-acp.ts
  - src/backends/types.ts
  - src/runs.ts
  - test/agy-acp.test.ts
  - test/runs.test.ts
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-15-136-agy-no-shell-note.md
dependencies: []
---

# Plan: agy review and ask runs are not told they have no shell

Approved decisions (spec, approved in `5ee1a6f`):

- `src/backends/agy-acp.ts` gets a fixed constant `NO_SHELL_NOTE` (no caller input). `firstPrompt(spec)`
  (line 126) puts it first, before `spec.instructions`, when `spec.kind` is `review` or `ask` and
  `spec.acp_probe` is not set. Text, verbatim:
  `agent-mcp: this run is read-only and has no shell. Do not run any command (run_command, git, npm or any
  other): every command is denied, and one denied command fails the whole run. Work only from file reads and
  the MCP tools you are allowed. If the prompt names a review target or a git range, review the files and any
  diff the prompt gives; do not try to run git to see it.`
- `firstPrompt` serves new and resumed sessions (line 446), so a resumed review gets the note too. The
  `Review target:` line stays (owner's decision (a)).
- The doctor probe is exempt: `RunSpec` (`src/backends/types.ts:47`) gains `acp_probe?: true`; `RunManager`
  sets it in the spec it builds (`src/runs.ts:641`) only when constructed with `acpProbe: true` (field at
  line 206), which only `src/doctor.ts:116` does. The probe's prompt stays byte-for-byte as today, so it
  still asks agy to run `ls` and passes only on the denial (#126 gate unchanged).
- Unchanged: `implement` (no note); the print transport (`src/backends/agy.ts:201`); Codex and Claude (never
  read `acp_probe`); the permission answers; the `denied_actions` failure (`src/policy.ts:697`).
- Docs: one sentence in `docs/security.md` §4 (the ACP paragraph at lines 235-240); one Fixed line in
  `CHANGELOG.md`.
- Rejected: the note in `roleContract` (reaches Codex and Claude, which have read-only shells); letting the
  probe see the note (not deterministic, could block every agy run); (b) inlining `git diff` and (c) refusing
  `review_target` (not chosen; (b) may be a follow-up).
- Accepted risk: agy may still try a command; the run then fails as today. The live check measures it.
- Live check detail (planning decision): both live checks use one absolute scratch `XDG_STATE_HOME`, so no
  record replaces the deployed server's probe record (a failed record would refuse every deployed agy run).
  The doctor probe runs first and records its result there; the O2 review then runs through the branch's
  `RunManager` on that same state folder, so it passes the #126 gate and gets the manager's role instructions
  and verdict, as the spec requires.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 agy ACP review/ask prompts start with the note | `node --test test/agy-acp.test.ts` | pre-merge |
| O2 a plain live agy review succeeds | branch `RunManager` run; scratch `doctor --probe` row `ok` | pre-merge |
| O3 implement, print, Codex and Claude prompts unchanged | `npm run check` (all prompt tests) | pre-merge |
| O4 the denial rule is unchanged and `npm run check` passes | `npm run check` | pre-merge |

## Steps

1. `src/backends/agy-acp.ts:125-130`, `src/backends/types.ts:47-70`, `src/runs.ts:641`, `test/agy-acp.test.ts`,
   `test/runs.test.ts`:
   - `types.ts`: add `acp_probe?: true;` to `RunSpec` with a one-line comment: set only for doctor's ACP probe
     run (#136);
   - `runs.ts:641`: add `...(this.acpProbe && { acp_probe: true as const })` to the spec object;
   - `agy-acp.ts`: add a module-private `NO_SHELL_NOTE` constant above `firstPrompt` with the text above; in
     `firstPrompt`, put `(spec.kind === "review" || spec.kind === "ask") && !spec.acp_probe && NO_SHELL_NOTE`
     as the first array entry; update its doc comment (the print transport no longer matches it exactly);
   - tests in `test/agy-acp.test.ts`:
     - the tests hold the approved note text as their own string literal (do not import the constant), so a
       wording change fails them;
     - the review test (line 94): also assert the prompt text starts with that literal followed by `\n\n`
       (the `Review target:` assertion at line 115 stays);
     - a new test "agy acp tells review and ask runs they have no shell, but not implement or the probe (#136)":
       using `harness` (instructions `"Be brief."`), an `ask` run's `session/prompt` text equals the literal
       + `"\n\nBe brief.\n\nTest prompt"`; an `implement` run's and an `ask` run with `acp_probe: true`
       equal `"Be brief.\n\nTest prompt"` exactly (today's prompt);
   - test in `test/runs.test.ts`, next to the #126 probe test (around line 4030): a manager built without
     `acpProbe` starts its adapter with a spec that has no `acp_probe`; one built with `acpProbe: true` with
     `acp_probe: true` (capture the spec in a wrapped `start`, as line 160 does);
   - red first: before the source edits, the review and ask assertions fail; the implement, probe and
     manager-flag-absent assertions already pass (the `acp_probe: true` manager case fails to type-check
     until `types.ts` changes, so write it after that edit).
   → verify by `node --test test/agy-acp.test.ts test/runs.test.ts test/agy.test.ts`, then `npm run check`
   Deps: none
   Traps: the managed lint is `oxlint --type-aware --deny-warnings`; do not change `answerPermission`,
   `src/policy.ts` or `src/backends/agy.ts`; the existing doctor probe test (line 292) must pass unchanged
   Skills: none

2. `docs/security.md:235-240`, `CHANGELOG.md`:
   - after "...pass the diff in the prompt." add: "A `review` or `ask` run's first prompt also tells agy it
     has no shell and to work from file reads, except doctor's probe run, which must still try a command
     (#136)."
   - `CHANGELOG.md` Unreleased, first line: "- Fixed: agy review and ask prompts on ACP now tell agy up
     front that shell commands are denied and to work from file reads (#136)."
   → verify by `grep -n "#136" docs/security.md CHANGELOG.md` and `npm run check`
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config together with #133 and deploy to p620 and razer (procedure as for #119):
   `systemctl --failed` and `systemctl --user --failed` empty on both.
2. On the deployed server, `agent-mcp doctor --probe-if-changed --backend agy` (records only if the version
   has no result) and one plain agy review through the MCP server succeeds.

## Tests

- `node --test test/agy-acp.test.ts test/runs.test.ts test/agy.test.ts` → all pass.
- `npm run check` → 0 fail.
- Live (manager, pre-merge), both with the same absolute scratch `XDG_STATE_HOME`:
  1. `XDG_STATE_HOME=<scratch>/state node src/cli.ts doctor --probe --backend agy` from this worktree → the
     `agy` / `acp-probe` row reports `ok` (not `warn` or `fail`; the exit code alone is not enough).
  2. A scratchpad driver builds this worktree's `RunManager` (default config, `agy` enabled, `stateDir` the
     scratch state) and starts `{ backend: "agy", kind: "review", role: "reviewer", prompt: "Review
     src/states.ts for bugs; answer in three lines." }` on a scratch copy of the repo, waits for the terminal
     state → `succeeded`, and its `run_result` has no denials and no `denied_actions` reason.

## Rollback

Revert the squash commit; redeploy the previous agent-mcp pin. No data or state format changes.

## Deviations

None yet.

## Evidence

- 1: `node --test test/agy-acp.test.ts test/runs.test.ts test/agy.test.ts` → 248 pass, 0 fail
- 1: `npm run check` → 614 pass, 0 fail
- 1 red: `node --test --test-name-pattern="#136|agy acp review" test/agy-acp.test.ts` (old agy-acp.ts) → 3 fail (review, ask)
- 2: `grep -n "#136" docs/security.md CHANGELOG.md` → CHANGELOG.md:6, docs/security.md:242
- 2: `npm run check` → 614 pass, 0 fail
- O1: `node --test test/agy-acp.test.ts` → review and ask prompts start with the note
- O2: `XDG_STATE_HOME=<scratch>/state node src/cli.ts doctor --probe --backend agy` → `ok agy acp-probe` (agy 1.5.30)
- O2: branch `RunManager` plain agy review (run f01b128a, scratch state) → succeeded, denials []
- O3: `npm run check` → 614 pass; implement and probe prompts equal today's text
- O4: `npm run check` → 614 pass, 0 fail; `src/policy.ts` and `answerPermission` unchanged in the diff

## Review triage
- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] O2 drove the adapter, not the spec's RunManager => fixed (2ea6d41)
- codex-plan r1 F2 red tests imported the new constant; use a literal => fixed (2ea6d41)
- codex-plan r1 F3 O3 named the wrong command; exact prompt equality => fixed (2ea6d41)
- codex-plan r1 F4 changelog overpromised => fixed (2ea6d41)
- agy-diff r1: 1 finding
- agy-diff r1 F1 O2 and O4 had no Evidence lines while the live checks ran => fixed (this commit)
