---
status: approved
issue: 107
author: olafkfreund
---

# Intent: Claude review and ask runs stop paying ~2.2k tokens per request for credential deny rules

## Problem

agent-mcp forces Claude's permission mode `plan` on every `review` and `ask` run. In that mode Claude Code puts the
run's deny rules into the prompt, so they are paid on every request.

`claudeAdapter`'s `settings(spec)` (`src/backends/claude.ts:137`) writes six deny rules per credential path:
`Read`, `Edit` and `Write`, each as `(//path)` and `(//path/**)`. The default list (`src/config.ts:104`) has 17
paths, so a run carries 102 rules. Skill folders (#110) add four more each.

Measured on 2026-12-12 (#106), one-word Haiku prompt, lean read-only flags, plan mode:

| Start | Tokens per request |
| --- | --- |
| no deny rules, with the role contract | 16,519 |
| the run's real settings (102 deny rules and the guard hook) | 18,743 |

A worker in `bypassPermissions` mode doesn't pay this.

## Proposed outcome

- **O1.** Every default credential path is still denied to Claude's `Read`, `Edit` and `Write` tools, for the path
  itself and anything under it: a test checks each tool against each default path, and a live Claude run is
  refused reading one.
- **O2.** A plan-mode Claude run's settings carry fewer deny rules than today (102 for the default list).
- **O3.** The live measurement above, repeated with the new settings, drops by most of the 2.2k tokens.

## Affected users and systems

- agent-mcp: `src/backends/claude.ts` (`settings`), its tests in `test/claude.test.ts`, possibly `docs/security.md`
  and the changelog.
- Every Claude `review` and `ask` run; Claude workers get the same rules.

## Constraints

- No loss of coverage. Claude's credential protection stays `partial` (Bash can still read the files, as today);
  this change must not widen that.
- Keep #88's absolute `//` form.
- The skill-folder rules (#110) keep their meaning: skill folders stay readable and unchangeable.
- No change to Codex or agy, and no change to the credential list itself.
- Any claim about how Claude matches a rule (does `Read(//p/**)` match `p` itself, does `Edit` cover `Write`) is
  proven on the installed Claude version, not taken from docs alone.

## Open questions

1. If Claude's matching only allows a smaller saving (for example dropping `Write` but keeping both path forms),
   is that enough, or should the spec look further (for example one rule per directory)? Proposed: take the
   largest saving that keeps O1, and report the measured number.
