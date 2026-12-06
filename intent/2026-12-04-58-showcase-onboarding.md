---
status: approved
issue: 58
author: olafkfreund
---

# Intent: Feature showcase, onboarding how-to and README refresh

## Problem

agent-mcp grew a lot in one week:

- review chains (#35) and council review (#36);
- the plugin, status line and session notices (#37);
- defaults and concurrency caps (#38a) and per-project policy (#38b);
- `runs --follow` (#39) and notifications (#40);
- self-heal after upgrades (#28).

The reference docs (`docs/tools.md`, `docs/config.md`,
`docs/security.md`) were updated with each PR. But nothing tells a new user
what agent-mcp is good for, or how to go from install to a first useful
delegated review. The README's "What you get" still says nine tools, and it
doesn't mention reviews, batches, notifications, defaults or project
policy. A reader has to piece the features together from a 465-line tool
reference and the changelog.

## Proposed outcome

- **A feature showcase** (`docs/showcase.md`): a short tour, one section per
  capability. Each section says what problem it solves, gives one diagram
  or example call, and shows what you see back. Mermaid diagrams render on
  GitHub.
- **An onboarding how-to** (`docs/onboarding.md`): from zero to daily use in
  ordered steps:
  1. install and log in;
  2. `doctor`;
  3. a first `ask`;
  4. a review by another provider;
  5. an `implement` run in a worktree with a chained review;
  6. a council review;
  7. defaults, so `backend` can be left out;
  8. notifications;
  9. a project's `.agent-mcp.json`.

  Each step has a copyable command or tool call and the expected output.
- **"From real use" boxes** in the how-to: situations met while building
  and running agent-mcp, each with its symptom, cause and fix. Examples:
  - a backend auto-updated and was refused as unverified (`doctor --probe`);
  - a stale server after an upgrade (reconnect or self-heal);
  - a single research run that read 587k tokens, and how to scope one;
  - a review that found real bugs before merge;
  - a project file with a typo (`project check`);
  - Codex not restarting an exited server.
- **The README** says what agent-mcp is in one screen, lists the current
  features accurately, and links the showcase and the how-to first.
- The reference docs are checked against the code for anything shipped
  that they still miss.

## Affected users and systems

- New users of agent-mcp, and the owner returning after a break.
- Files: `README.md`, `docs/showcase.md` (new), `docs/onboarding.md` (new),
  and small fixes in `docs/*.md` and `CHANGELOG.md`.
- No code, no deploy.

## Constraints

- **Private details stay out.** The repository is public. No host names,
  user names, email addresses, home paths, account ids or session links.
  The examples use neutral paths such as `~/src/app`.
- **Real, but true.** Every "from real use" example must be something that
  actually happened in this project's history (issues, PRs, plan reviews),
  with the numbers as recorded. No invented incidents or outputs. Sample
  output is copied from real runs, trimmed, never fabricated.
- **No claims beyond the code.** Each feature described must exist on
  `main`. Client behaviour (which clients restart a server) is stated only
  as tested, with the version tested.
- **Subscription logins only.** The how-to never shows an API key.
- **Plain language.** Short sentences, and terms defined at first use.

## Open questions

1. **Showcase format:** Markdown in the repository only (renders on
   GitHub, stays versioned with the code), or also a published web page
   (an Artifact) built from the same content for sharing? Suggested:
   Markdown in the repository; a page later if you want one.
2. **Length:** the showcase at about 300 lines and the how-to at about 400.
   Suggested: yes; the reference docs keep the detail.
3. **Real-use examples:** may the how-to name the providers' model names
   (`gpt-6.2-astra`, `opus`) as they appeared, or keep them generic
   ("the Codex reviewer")? Suggested: name them, with the date, because
   model names age.

## Decisions

Approved by the owner on 2026-12-04 as suggested:

1. Markdown in the repository; a web page later if wanted.
2. About 300 lines for the showcase and 400 for the how-to; the reference
   docs keep the detail.
3. Model names are given as they appeared, with the date.
