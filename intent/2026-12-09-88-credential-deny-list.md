---
status: approved
issue: 88
author: olafkfreund
---

# Intent: Deny children access to credential files by default

## Problem

`policy.protected_paths` (`src/config.ts`) defaults to empty, and it
only limits the directory a run may start in (`src/policy.ts`). Nothing
stops a child from reading credential files outside the workspace, for
example:

- shell and cloud logins: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`,
  `~/.git-credentials`, `~/.kube/config`, gcloud application-default
  credentials, `.env` files;
- other agents' logins: `~/.codex/auth.json`, `~/.claude.json`,
  `~/.gemini`.

A child steered by prompt injection in a file it read could read one of
these and repeat it in its answer, which then reaches the caller and the
run log.

## Proposed outcome

- agent-mcp ships a built-in list of credential paths that children are
  denied, on every backend that can enforce it.
- The owner can add paths in user config (for example `/run/agenix`).
  A project file may add paths but never remove any.
- Where a backend can't enforce the list, `doctor` and `agents_list`
  say so, and the docs say which backends enforce it.
- A run whose child tried a denied path reports it through
  `denied_actions`, as today.

## Affected users and systems

- agent-mcp: `src/config.ts` (a new setting), `src/backends/claude.ts`
  (deny rules in the generated `--settings`), `src/backends/agy.ts`
  (deny rules in `--settings`, already used for MCP; or the ACP
  permission answers from #87), `src/backends/codex.ts` (to be
  checked), `src/doctor.ts`, `docs/security.md`, `docs/config.md`,
  `CHANGELOG.md`, tests.
- Every run on every backend.
- Deployed through nixos_config. p510 needs the owner's OK.

## Constraints

- No home paths, host names or user names in the public defaults or
  docs. Paths are written relative to `~`.
- The list must not deny the files a backend needs to run its own login.
  The backend process reads those; the model's tools must not.
- No change to the existing `protected_paths` meaning.

## Open questions

1. **Codex.** Can the Codex app-server deny reads of specific paths? If
   not: accept a documented gap, or refuse runs when the list is
   non-empty?
2. **The list.** Start from hmoc-steward-acp's anchors (about 40 globs),
   or from a short list we can test on each backend?
3. **Order with #87.** Land this before or after agy moves to ACP?
