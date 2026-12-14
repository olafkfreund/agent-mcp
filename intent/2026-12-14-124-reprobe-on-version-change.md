---
status: approved
issue: 124
author: olafkfreund
---

# Intent: re-probe a backend by itself after its CLI version changes

## Problem

agent-mcp trusts a backend CLI per version. `agent-mcp doctor --probe` records the result for the installed
version: the model probe, the guard probe and, for agy, the ACP probe. When the CLI changes (a nixpkgs bump, the
nightly auto-update, a hold or its lift), the new version has no record until someone runs the probe by hand. Until
then:

- `implement` runs on that backend are refused (`backend_unverified`), and tool-rule runs are refused
  (`tool_rules_unverified`);
- agy runs carry an `acp_unprobed` warning and no guard result;
- nothing tells the owner. The first sign is a failed run in someone's session.

This happened twice on 2026-12-14:

- After the agy 1.5.29 hold and again after its lift, `agy-guard-probe` and `doctor --probe` had to be run by hand
  on p620 and razer.
- nixos_config's auto-probe (`agy-guard-probe-auto`, #3440) covers agy only, and it skips any version it has tried
  before. It did nothing for 1.5.29 after the downgrade, and nothing for 1.5.30 after the lift.
- Claude Code 2.1.347 was probed only because the deploying session remembered to.

## Proposed outcome

- **O1.** After a CLI version changes on a host, the probe for that backend and version runs without anyone asking,
  within minutes of the deploy or update. This covers Claude Code, Codex and agy, a version seen before (a
  downgrade or a lift), and the guard probe as well as agent-mcp's own.
- **O2.** A probe that cannot run, or that fails, reaches the owner the same day, naming the host, backend and
  version, and the command that fixes it. It is reported once, not on every timer tick.
- **O3.** A session sees it at once when the installed version of a backend has no probe result. It is not first
  learned from a refused run.
- **O4.** The automatic probe costs at most one model turn per backend per version change. It never runs on a host
  or backend the owner turned off.
- **O5.** Nothing that works today breaks: runs, `doctor` output and exit codes for callers that use them today,
  and the hosts' builds.

## Affected users and systems

- agent-mcp: `doctor`, probe records, and session notices (`agents_list` or the status line).
- nixos_config: the unit that calls it after a deploy or update, which replaces or extends
  `agy-guard-probe-auto`. p620 and razer; p510 only with the owner's OK.
- Every session that hands work to Codex, Claude or agy.

## Constraints

- Subscription logins only, no API keys (#1831). No decrypted secret in logs or issues.
- A probe spends a model turn, so it never runs in a loop.
- p510 builds and deploys need the owner's OK.
- The agent user stays off (owner decision 2026-12-14). The unit runs as the owner.

## Open questions

1. **Where the trigger lives.**
   - agent-mcp gets a `doctor --probe-if-changed` mode (probe only backends whose installed version has no
     record), and nixos_config calls it from one owner unit after activation and on a daily timer.
   - Or nixos_config keeps its own per-CLI scripts.

   Recommended: the agent-mcp mode, so every host and future backend gets it from one place.
2. **How the owner is told.** Options: an issue per host, backend and version (as `agy-guard-probe` files today),
   a bus post, or both. Recommended: both, with the issue closed automatically when a later probe passes.
3. **The session notice.** Options: a line in `agents_list` (every MCP client sees it), the Claude Code status
   line, or both. Recommended: `agents_list` first, because Codex and agy sessions see it too.
