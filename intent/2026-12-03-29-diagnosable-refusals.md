---
status: approved
issue: 29
author: olafkfreund
---

# Intent: Stale servers and unexplained refusals

Covers #29 and step 1 of #28. Roadmap: the 2026-12-03 research (issues
#28–#44).

## Problem

When agent-mcp refuses a run, the calling agent cannot tell why. A server
that has gone stale after an upgrade gives no sign of it.

Seen on 2026-12-03 on p620:

1. **Stale servers are everywhere.** 17 `agent-mcp` server processes were
   running; 15 were pre-release `0.0.0` builds from 1–2 December, kept
   alive by long-lived Claude Code, Codex and agy sessions.
   - Each keeps its old binary, its old config and its old backend paths
     until the client reconnects. `src/server.ts:539-541` reads the version
     and config once; `src/binary.ts:21-23` pins backend paths for the life
     of the process.
   - Nothing tells the caller or the person. The Factory session failed this
     way, and so did an agy `ask` from this session (pid 129583, a 1
     December build), which answered `backend_unavailable`. The same request
     through the current CLI succeeded.
2. **Refusals carry no evidence.**
   - A refused run returns `state: failed` with a bare reason code, without
     `isError` (`src/server.ts:273-275, 294-295`).
   - It leaves no run record (`src/runs.ts:389`), so after the fact there is
     nothing to inspect.
   - For a version-gate refusal, the caller is not told which version is
     installed, which version was tested, or what to run.
3. **`doctor --probe` cannot clear the version gate when a guard probe
   fails.** `src/doctor.ts:189-191` skips the model probe whenever any check
   for the backend failed, including `guard-probe`. On p620, agy
   auto-updated to 1.5.22 and its guard probe fails. So the gate for 1.5.22
   can never be verified, even for `review` and `ask`, which do not use
   guards (`src/policy.ts:361`). On hosts without `allow_unverified`, that
   blocks read-only agy runs.

## Proposed outcome

- **A server that has gone stale says so.** When the installed `agent-mcp`
  on `PATH` no longer matches the running server, `agents_list` and every
  refusal report it, with the step to fix it: reconnect the client. The
  server picks up config file changes without a restart.
- **A backend whose binary was garbage-collected** is re-resolved instead of
  failing with "binary not found".
- **Every refusal is a tool error** (`isError`) with a fixed reason code.
  - Version-gate refusals add the installed version, the tested version and
    the command that clears the gate.
  - A small record is kept, so `agent-mcp runs` shows refused runs too.
- **`doctor --probe` can verify a new backend version** even when that
  backend's guard probe fails. The guard failure is still reported and still
  blocks `implement`.

## Affected users and systems

- Every client session that keeps `agent-mcp serve` open: Claude Code, Codex
  and agy, on p620, razer and p510.
- Callers that parse run results (the `handoff` and `second-opinion` skills,
  and the agent-mcp skills). `isError` and new fields are additive.
- `docs/tools.md`, `docs/config.md` and `docs/security.md`.

## Constraints

- **No automatic exit or restart of a running server.** That is step 2 of
  #28, which first needs proof that clients respawn an exited stdio server.
- **Error messages never echo caller input, config contents, environment
  values or account data.** The no-echo design at `src/server.ts:91` stays.
- **Guards still block `implement` exactly as today.** Only the doctor's
  probe ordering changes.
- **Records of refused runs hold no prompt text**, only the request's
  metadata and the reason.
- Subscription logins only. No API keys.

## Open questions

- **Config hot-reload:** reload on the next call after the file's mtime
  changes (simple), or watch the file? The first is proposed.
- **Retention of refused-run records:** keep them under the same rule as
  other runs (no pruning until #33), or apart? Same rule proposed.
