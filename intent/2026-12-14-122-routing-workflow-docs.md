---
status: approved
issue: 122
author: olafkfreund
---

# Intent: Routing, per-tool MCP rules and the team workflow in the user docs

## Problem

The README, the feature tour (`docs/showcase.md`) and the getting-started guide (`docs/onboarding.md`) were written
before two features shipped:

- cheapest-first routing (#118): `route`, the ladder, floors, `runs label`, `runs next`, `runs pick` and
  `runs report --by route`;
- per-tool rules for a role's child MCP servers (#114).

The tour and the guide never mention either. The reference pages (`docs/tools.md`, `docs/config.md`) do, but a new
user does not start there.

Nothing in the docs shows how agent-mcp is used day to day in a plan-driven team:

- a manager hands plan steps to cheaper workers and reviews them with another provider;
- a step's tier sets where routing starts;
- each attempt is labelled, and the label teaches the next pick.

A new user cannot see what they need before this works: the CLIs and logins, the config with roles and a ladder,
the client registrations and the skills.

## Proposed outcome

- **O1.** The feature tour has a section on routing, a section on per-tool MCP rules, and a section on the team
  workflow. Each shows real commands and real output from this machine.
- **O2.** The getting-started guide has a routing step: add a ladder to the config, start a routed run, label it,
  and read `runs report --by route`.
- **O3.** The README lists routing and per-tool MCP rules under "What you get". Its requirements name everything a
  new user needs: the CLIs and their subscription logins, the config with roles, and the optional ladder.
- **O4.** No reference page contradicts the new text. A link check over the README and `docs/` finds no broken
  relative link.

## Affected users and systems

New users reading the README and `docs/`; managers who use routing. No code, no host and no deploy changes.

## Constraints

- Docs only: no change under `src/`, `test/` or `skills/`.
- Output shown in the docs comes from real runs. The docs contain no secrets, tokens, email addresses or private
  paths beyond the existing examples.
- The docs follow the repo's existing markdown style and lint.
- The workflow section describes the pattern generically: manager, worker, reviewer, plan step and tier. It does
  not require the owner's NixOS setup. It may name it as one example.

## Open questions

1. Should the team-workflow section live in the tour (`docs/showcase.md`) or in a new page (`docs/workflow.md`)
   linked from the README? Recommended: a new page, because the tour is per feature and the workflow spans several
   features.
2. Should the docs show the owner's real usage numbers (for example, runs and pass rates by backend over 30 days)
   as an illustration? Recommended: yes, with no repository names, as one `runs report` sample.
