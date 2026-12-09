---
status: approved
issue: 89
author: olafkfreund
---

# Intent: Name sign-in and quota failures in run results

## Problem

When a backend is signed out or out of quota, the run ends
`backend_failed` with `error: backend_error`, the same as any other
backend failure (`errorCode` in `src/runs.ts`). The cause is only in the
event log, which callers don't read and which may name the account.

Callers need to act on the cause. The team policy says "if Codex fails
or is out of quota, report it and give the ask to Claude", and the fix
for a signed-out backend is for the owner to log in again. Today neither
case can be told apart from a real failure without reading the event
log.

## Proposed outcome

- A run that failed because the backend is signed out has
  `error: auth_required`. One that failed on quota or a usage limit has
  `error: quota_exhausted`.
- Neither is retried, even if a `transient_errors` pattern also matches.
- The result carries a fixed hint naming the action, for example the
  login command for that backend. It never contains backend text or
  account names.
- `agent-mcp doctor` reports a signed-out backend as its own check
  status.
- Tests use recorded real error shapes from each backend.

## Affected users and systems

- agent-mcp: `src/runs.ts` (`errorCode`), the three adapters in
  `src/backends/`, `src/doctor.ts`, `docs/tools.md`, `CHANGELOG.md`,
  tests.
- Callers that branch on `error`: the `second-opinion`, `handoff` and
  `agent-mcp-delegate` skills.
- Deployed through nixos_config. p510 needs the owner's OK.

## Constraints

- Fixed codes only. Error text never echoes the backend's words.
- Unknown errors stay `backend_error`. A wrong `auth_required` would
  send the owner to log in for nothing, so the matching must be narrow.
- Recorded error samples in tests must not contain account names or
  tokens.

## Open questions

1. **Real error shapes.** We need one sample per backend for each case.
   Signed-out samples are easy to collect (log out on a test account, or
   point the backend at an empty config directory). Quota samples may
   have to come from past event logs: is that acceptable?
2. **Quota on a retry.** Should `quota_exhausted` also stop a `run_batch`
   from starting more runs on the same backend?
