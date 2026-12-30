---
status: approved
issue: 267
tiers:         # every implementation step
  1: "light — one short documentation section with an existing link check"
  2: "standard — captured output and pictures, larger than a light step"
  3: "standard — new tour sections, larger than a light step, with every command run"
  4: "light — corrections in two guides with an existing link check"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-30-267-usage-and-tour.md
  - AGENTS.md
  - README.md
  - CHANGELOG.md
  - docs/showcase.md
  - docs/onboarding.md
  - docs/images/*
dependencies: []
---

# Plan: how to use agent-mcp in AGENTS.md, and a feature tour for 0.4.3

All steps stay with the manager: they are small and share one session's captured output.

## Why

- `AGENTS.md` ends when setup works. An agent without the skills has to follow links to learn when to use `ask`, `review` or
  `implement`, how to wait for a run and how to check it.
- `docs/showcase.md` says its output comes from 0.1.0. It has nothing on `runs observe`, `runs why`, `runs cancel`, `runs wait`,
  `runs diff`, or on steering, forking and compacting a session.
- There is no picture of agent-mcp at work, only drawn illustrations, so there is nothing to show in an announcement.

## Proposed outcome

- **O1.** An agent that reads only `AGENTS.md` can choose a run kind, start a run, wait for it, and check its result.
- **O2.** The feature tour covers the features above, with output from 0.4.3 in the new and refreshed blocks.
- **O3.** The tour has three terminal pictures of real output, with no private data in them.
- **O4.** An announcement is posted in the nixarchy discussions, after the owner has approved its exact text.

## Design

- **AGENTS.md:** a section "Use it" of about 25 lines between "Setup" and "Optional settings": a table of the three kinds, the
  MCP flow (`agents_list`, `run_start`, `run_status` with `until: "terminal"`), the same on the command line, and what to
  check before relying on a result. The list at the top gets a line for agents that were asked to use it.
- **Owner decision, a change of rule 3:** it asks for a separate yes before every command that spends a model turn. For daily use
  the new section adds: when the owner asks for a delegation or review, that request is the yes for that run. Setup and runs that
  the agent starts on its own idea still need a separate yes. Without this approval, rule 3 stays as it is.
- **Tour:** extend section 6 (watching runs) with `why`, `cancel`, `wait`, `diff` and `observe`, and add one section on
  continuing a run: steer, follow-up, resume, fork, compact. Section numbers that others link to stay the same, so the new
  section goes last. Old output that is still right stays, and the note about its version says which blocks are new.
- **Pictures:** real output from a scratch repository, rendered as a terminal window with headless Chromium and saved as WebP
  in `docs/images/`. The owner's desktop is not captured. The pictures: `agents_list` or `doctor`, `runs --follow` with a
  chained review, and `runs why` on a refused or failed run.
- **Model turns:** approval of this plan is the yes for at most twelve small runs on the owner's subscriptions: the captures of
  steps 2 and 3, and the trial of step 1. More than that needs a new yes. The diff review is separate.
- **Continuation examples:** they come from a 0.4.3 server started for the capture, not from a session's older one. Codex in
  app-server mode is the backend, because it takes a steer in an active turn. The tour names the limits per backend.
- **Announcement:** category "Announcements" in `olafkfreund/nixarchy`. It covers 0.3.0 to 0.4.3, the "After updating" notes that
  matter most, how to install it on nixarchy with the Home Manager module, and says that agent-mcp is a separate project, not
  part of nixarchy. Pictures are linked from this repository at the merge commit.
- **Rejected:** repeating the skills in `AGENTS.md` (two copies drift apart); a new release (nothing but docs changes); a real
  screenshot of the desktop (it can show private windows).
- **Risks:** private data in captured output (paths, account names, quota). Each picture and block is checked by eye, and the
  store and state folder used for them are temporary.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the usage section is enough | a fresh read-only agent, given only AGENTS.md, answers three scenarios: a question, a review and a change. For each it names the right kind and call, what to do when `run_status` returns while the run is still active, and what to inspect before relying on the result | pre-merge |
| O2 the tour covers the features | `agent-mcp --version` recorded with the captures; each new command succeeds on 0.4.3: the steer is accepted in an active turn, the follow-up is answered, the fork returns a new `session_id`, the compacted session answers; and `npm run check` | pre-merge |
| O3 three pictures without private data | each picture opened and read, and a text search of the captured output | pre-merge |
| O4 the announcement is posted | the owner's yes to the final text, and the link to the discussion | post-merge |

## Steps

1. `AGENTS.md`: add "Use it" and the line at the top → verify by `npm run check` and the O1 trial
   Deps: none
   Traps: `npm run check` tests only the links of this file, so run each command it shows, or its `--dry-run` form
2. `docs/images/`: capture output in a scratch repository with a temporary state folder, render three WebP pictures → verify by
   opening each one and searching the captured text for the user name, host name, email and home path
   Deps: none
   Traps: CONTRIBUTING forbids account data, emails, host names and real prompts
3. `docs/showcase.md`: extend section 6, add the section on continuing a run, place the pictures, correct the version note →
   verify by running each command shown, and `npm run check`
   Deps: 2
   Traps: keep existing headings, because other pages link to them
4. Three small edits → verify by `npm run check` and by comparing each with the tour
   - `docs/onboarding.md` step 11: add `runs why` for a failed run and `runs wait` for scripts, with a link to the tour
   - `README.md` "What you get": one item for steer, follow-up, resume, fork and compact; `runs why`, `wait` and `diff` in the item
     on `runs --follow`
   - `CHANGELOG.md`: an "Unreleased" section above 0.4.3 that says documentation only
   Deps: 3
   Traps: none

## Post-merge

1. Show the owner the exact announcement text with its pictures. Post it only after a yes, then put the link on the issue.

## Tests

`npm run check` passes. No code changes, so no new test.

## Rollback

Revert the merge commit. A posted discussion can be edited or deleted by the owner.

## Deviations

- Step 2: the third picture shows `runs wait`, `runs why` and `runs diff` together, because `runs why` alone prints one line for
  these runs. The first picture is a filtered `doctor`, so that quota figures stay out.
- Model turns: 9 runs of the 12 approved. Two were spent on steers that my capture script sent before the turn had started.

## Evidence

- 1: `node --test test/package.test.ts` → 11 pass, 0 fail
- 1: AGENTS.md
- 2: `agent-mcp --version` → 0.4.3
- 2: `grep -ciE '<user, host, home path>' <captures>` → 0 in each
- 2: docs/images/terminal-doctor.webp
- 2: docs/images/terminal-follow.webp
- 2: docs/images/terminal-inspect.webp
- 3: docs/showcase.md
- 3: `run_send` steer and follow_up in an active turn, `run_start` with fork, and with fork and compact → all succeeded, new session ids
- 4: `lint, both type checks and node --test "test/**/*.test.ts"` → 1614 pass, 0 fail
- O1: a fresh Codex explorer with only AGENTS.md → right kind, call, wait, check and consent in all four scenarios
- O2: docs/showcase.md
- O3: all three pictures opened and read → no private data

## Review triage

- codex-plan r1: 6 findings
- codex-plan r1 F1 [blocker] approval treated as permission for model turns, against rule 3 => fixed (plan/2026-12-30-267-usage-and-tour.md)
- codex-plan r1 F2 [blocker] the O1 trial can pass while the guide leaves an agent stranded => fixed (plan/2026-12-30-267-usage-and-tour.md)
- codex-plan r1 F3 continuation examples need a supported backend and a success condition => fixed (plan/2026-12-30-267-usage-and-tour.md)
- codex-plan r1 F4 step 4 does not say what changes in each file => fixed (plan/2026-12-30-267-usage-and-tour.md)
- codex-plan r1 F5 the O4 evidence proves publication only => fixed (plan/2026-12-30-267-usage-and-tour.md)
- codex-plan r1 F6 wrong claims: what the documentation test covers, and that each step builds on the last => fixed (plan/2026-12-30-267-usage-and-tour.md)
- codex-diff r1: 6 findings
- codex-diff r1 F1 the checklist does not mention a failed chained review => fixed (AGENTS.md)
- codex-diff r1 F2 `runs diff` is cut at 1 MiB, so not always ready for git apply => fixed (docs/showcase.md)
- codex-diff r1 F3 the fork example uses a `~` path, which fails validation => fixed (docs/showcase.md)
- codex-diff r1 F4 a finished run answers `run_finished`, not `unsupported` => fixed (docs/showcase.md)
- codex-diff r1 F5 `tool_calls: 0` does not always mean that nothing was read => fixed (AGENTS.md)
- codex-diff r1 F6 agy fork and compact also depend on the CLI version => fixed (docs/showcase.md)
