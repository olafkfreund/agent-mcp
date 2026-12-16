---
status: approved
issue: 150
author: olafkfreund
---

# Intent: relocated CODEX_HOME and the login probe

## Problem

1. The default credential deny path is `~/.codex/auth.json` (`src/config.ts:105`), expanded against `HOME`.
   Codex keeps its login under the effective `CODEX_HOME`, which agent-mcp passes to the child
   (`src/policy.ts:477`); if it is moved, the real login file is not protected.
2. `doctor` starts Codex with `forced_login_method=chatgpt` (`src/backends/codex.ts:45`) before it checks the
   login (`src/doctor.ts:228`). Codex documents that a login that doesn't match a forced method is logged out.

## Proposed outcome

- **O1.** The default Codex credential path follows the effective `CODEX_HOME`.
- **O2.** doctor reads the login state without a forced method first, and reports a non-ChatGPT login instead
  of starting Codex with the force.
- **O3.** On today's hosts (no `CODEX_HOME`, ChatGPT login) nothing changes; `npm run check`.

## Affected users and systems

Config defaults, Codex adapter, doctor. p620 and razer at the next bump.

## Constraints

Subscription login only (#1831); never an API key.

## Open questions

None.
