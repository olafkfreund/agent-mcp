---
status: approved
issue: 136
author: olafkfreund
---

# Intent: agy review and ask runs are not told they have no shell

## Problem

On the ACP transport (agy's default), agent-mcp answers every `run_command`
permission request in a `review` or `ask` run with a denial
(`src/backends/agy-acp.ts` `answerPermission`, `docs/security.md` §4). Any
denial then fails the run with `denied_actions` (`src/policy.ts:697`).

agy does not know this before it starts. Its first prompt (`firstPrompt`,
`src/backends/agy-acp.ts:126`) holds the caller's instructions, the review
target, the output schema and the prompt, and nothing about the shell. Asked to
review a diff, agy reaches for `git diff` or `git log`, the call is denied, and
the whole run is lost. Today the caller must add "do not run any command; use
only file reads" by hand to get a result: #119's agy diff review failed on r1
for this reason and succeeded on r2 with that line.

A `review_target` makes it worse: `Review target: uncommitted` (or
`base:<ref>`, `commit:<sha>`) names something agy can only see by running git,
which it may not do.

## Proposed outcome

- **O1.** An agy ACP `review` or `ask` run's first prompt tells agy that it
  cannot run shell commands, that a command fails the whole run, and that it
  must work from file reads (and the MCP tools it is allowed) only.
- **O2.** A plain agy ACP review prompt, with no hand-written no-command line,
  completes without `denied_actions` on a live run.
- **O3.** `implement` runs, the print transport, and the Codex and Claude
  backends send the same prompts as today.
- **O4.** The rule that a denied call fails a read-only run stays as it is,
  and `npm run check` passes.

## Affected users and systems

- `src/backends/agy-acp.ts` (`firstPrompt`), its tests, and
  `docs/security.md` or the backend docs where the agy ACP permission rules are
  described.
- Callers who ask agy for reviews: the `second-opinion` skill's agy diff
  reviews, and `run_batch` consensus reviews that include agy.
- p620 and razer, at the next agent-mcp bump (deployed together with #133).

## Constraints

- Nothing that works today may break: prompts for other kinds, transports and
  backends are byte-for-byte unchanged.
- No loosening of the permission rules: agy still gets no shell in `review`
  and `ask`.
- The note is fixed text from agent-mcp, not caller input.

## Open questions

- A `review_target` on agy ACP names a git range agy cannot read without a
  shell. Choose one:
  - (a) keep the target line, and the note tells agy to review the files
    named in the prompt (the caller must still paste the diff);
  - (b) agent-mcp runs `git diff` for the target itself and puts the diff in
    the first prompt, with a size cap;
  - (c) refuse `review_target` on agy ACP with a clear reason.
  Recommended: (a) for this issue, as the smallest change; (b) is a larger
  feature and can be a follow-up issue if wanted.
- Decided by the owner at approval: (a).
