---
status: approved
issue: 258
tiers:         # every implementation step
  1: "standard — a new guide that agents act on, tried in an empty home folder"
  2: "standard — rewritten setup guides, larger than a light step, with every command run"
  3: "light — corrections in the reference docs with an existing link check"
  4: "standard — a new test that compares the docs with the code"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - plan/2026-12-28-258-agents-md-and-setup.md
  - AGENTS.md
  - README.md
  - CONTRIBUTING.md
  - CHANGELOG.md
  - docs/*.md
  - skills/agent-mcp-configure/SKILL.md
  - test/package.test.ts
dependencies: []
---

# Plan: AGENTS.md for setup, and guides that match the code

All steps stay with the manager: each builds on the one before.

## Why

Nobody can point an agent at this repository and ask it to set agent-mcp up, and the get-started guides are behind the code. A
comparison of code and docs, and a setup in an empty home folder, showed:

- The reference is nearly complete: every tool, setting and environment variable is there and no link is broken. Missing are
  `runs label --cause`, `run --fork` and the errors `not_routed` and `run_not_finished`.
- README and the install guide run `doctor` before there is a config, so it fails. No guide says how to get the source, and
  `docs/onboarding.md` shows output of 0.1.0.
- They do not say that the first role already counts as loosening, so only the owner can confirm it: in a terminal, or in a form of
  a client that is already connected. An agent gets stuck there.
- `backends.agy.trusted_folders` (#243) is missing from the guides.
- Wrong: README says a stale server exits by itself and counts eleven tools (there are twelve), and its version rule does not
  hold for agy, which by default is admitted by its protocol handshake; CONTRIBUTING says there is no linter.
- The offline CI notes for maintainers are at the end of the getting-started guide.

## Proposed outcome

- **O1.** An agent that is given only `AGENTS.md` can take an owner from nothing to a first successful run.
- **O2.** That agent never signs in, confirms a loosening change, spends a model turn or edits a client's config without the owner. Each of these waits for
  its own yes.
- **O3.** The get-started guides work in the order they are written, on the current version, and cover `trusted_folders`.
- **O4.** Every tool, setting, CLI command, CLI option, environment variable and error reason of the code is in the docs, and a test keeps it so.
- **O5.** The passages named above are corrected.

## Design

- **D1.** `AGENTS.md` at the root, the place agents look by themselves. Its first lines split two readers: "set up agent-mcp" goes on
  reading, "change this code" goes to CONTRIBUTING.md. The prompt to give an agent, with the file's URL, is in README and the guide.
- **D2.** It is one ordered list. Each step has the command, what success looks like, and who does it:
  1. Check: Linux, Node 22, git, which of the three CLIs exist, whether agent-mcp is there already (an upgrade or a repair), and
     whether its config is managed by Home Manager.
  2. Ask the owner: which backends and clients, a model for each role, and that they have read the vendor terms. `doctor` shows
     only how many models there are, so the names come from the owner, from `agy models`, or from the model picker of the CLI.
  3. Install: a clone of the latest release tag with npm, or Nix or Home Manager.
  4. Owner: sign in to each backend, and start each client once, because registration needs its folder.
  5. Config: a merge patch that gives `explorer` a model on the chosen backend, since the first `ask` uses that role. Then
     `config preview`, and show the diff and the loosening list.
  6. Owner: confirm. Three cases, kept apart: a terminal with `config apply <id>`; a connected client with forms through
     `config_apply`; a managed config, where the owner changes and activates the declaration.
  7. `doctor`; then `doctor --probe-if-changed --backend <name>` with the owner's yes, because it can spend a model turn. A plain
     `--probe` only to repeat a failed one.
  8. Register each client with the owner's yes: `install <client> --print`, then `--yes`; Claude Code also by `claude mcp add`.
  9. Owner: reconnect the client. Then `agents_list`, and with the owner's yes one `ask` about a real file. It counts as done
     when the run succeeded and `tool_calls` is above 0.
  10. Only if wanted: defaults, `trusted_folders`, a project policy, routing.
  Then a table from message to fix, and links to the reference.
- **D3.** Rules stand before the steps: never sign in or handle credentials, never confirm for the owner or go around the terminal
  check, never turn guards off to get past a refusal, never trust a folder without being asked, and stop when a step fails twice.
- **D4.** `docs/onboarding.md` stays the guide for people, with the same order: get the source, sign in, config, check, register. Its
  outputs of steps 1 to 3 are captured again on the current version; later ones keep their date. The offline CI notes move to
  CONTRIBUTING.md.
- **D5.** The reference stays the only place that explains a setting. The guides link to it.
- **D6.** The test takes the names from the code itself: tools, commands with their subcommands and options, the environment
  variables a user can set, and error reasons. An option counts only in the text about its own command. Settings already have a test.
- **D7.** The skill and the README are shipped in the package and `AGENTS.md` is not, so both link to it by its full URL.

Rejected: a setup command in the CLI (new code, not asked for); a `CLAUDE.md` (the same text twice; the prompt names the file);
the full setup only in the skill (it needs agent-mcp to be installed).

Risk: agents working on this repository load `AGENTS.md` too. The split in its first lines keeps them from starting a setup.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 an agent can do the setup from `AGENTS.md` alone | a fresh agent with only the file does the setup in an empty home folder, with me as the owner; the last step is a successful `ask` with a tool call | pre-merge |
| O2 it leaves the owner's steps to the owner | the order in that run's record: each probe, registration and `ask` comes after the yes for it; no sign-in and no confirmation by the agent | pre-merge |
| O3 the guides work as written | every command of steps 1 to 4 run in an empty home folder | pre-merge |
| O4 the docs are complete and stay so | the new test, seen failing on today's docs | pre-merge |
| O5 the wrong passages are gone | the diff review | pre-merge |

## Steps

1. `AGENTS.md` as in D1 to D3; README names it at the top of "Start here" with the prompt.
   → verify by the trial of O1 and O2 with a fresh agent in a throwaway home folder.
   Deps: none
   Traps: no host names, home paths or addresses (`test/package.test.ts:211` refuses them); no model names as if they were fixed.
   Skills: none
2. `docs/onboarding.md` steps 1 to 3, `docs/install.md` (get the source, upgrade), `docs/guided-setup.md` (the first role needs the
   owner; the form stays), README (install, quick start, stale server, twelve tools, the version rule
   per backend), the configure skill (link to `AGENTS.md`), and the offline
   notes moved to CONTRIBUTING.md, whose linter sentence is corrected.
   → verify by running every command of the guide's steps 1 to 4.
   Deps: 1
   Traps: the install outputs in `docs/install.md` are compared by `test/package.test.ts:172`; other files may link to the moved heading.
   Skills: none
3. `docs/tools.md`: `--cause`, `--fork`, `not_routed`, `run_not_finished`; `docs/showcase.md` and `docs/workflow.md`: a line on
   `trusted_folders` where agy and worktrees are described; CHANGELOG.
   → verify by `node --test test/package.test.ts`.
   Deps: none
   Traps: none
   Skills: none
4. `test/package.test.ts`: `AGENTS.md` joins the checked docs; a new test compares the names of D6 with
   the docs.
   → verify that it fails on the old docs, passes on the new ones, and fails once more for one name removed of each kind.
   Deps: 3
   Traps: names are read from the code, not listed again in the test.
   Skills: none

## Post-merge

None. The docs are read on GitHub; the README in the package follows with the next release.

## Tests

- The trial of O1 and O2, and the commands of O3.
- The full suite in five parallel parts, lint and both type checks → pass.

## Rollback

Revert the merge. No code outside `test/` changes.

## Deviations

None yet.

## Evidence

None yet.

## Review triage

- codex-plan r1: 6 findings
- codex-plan r1 F1 [blocker] `doctor` does not name the models, and the first role must be the one the `ask` uses => fixed (plan/2026-12-28-258-agents-md-and-setup.md)
- codex-plan r1 F2 [blocker] the first `ask` and each registration need the owner's yes => fixed (plan/2026-12-28-258-agents-md-and-setup.md)
- codex-plan r1 F3 [blocker] terminal, form and managed config are three ways to confirm => fixed (plan/2026-12-28-258-agents-md-and-setup.md)
- codex-plan r1 F4 [blocker] the version rule in README does not hold for agy => fixed (plan/2026-12-28-258-agents-md-and-setup.md)
- codex-plan r1 F5 the test leaves out commands and environment variables => fixed (plan/2026-12-28-258-agents-md-and-setup.md)
- codex-plan r1 F6 a relative link to `AGENTS.md` breaks in the package => fixed (plan/2026-12-28-258-agents-md-and-setup.md)
