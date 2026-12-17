---
status: draft
issue: 159
author: olafkfreund
---

# Intent: report agy settings changes on stopped runs and from leftover processes

## Problem

Since #149, the agy adapter fingerprints agy's settings (under the run's HOME) before and after every agy run
and fails the run with `agy_settings_changed` if they differ (`src/backends/agy.ts:226-233`). Two cases slip
through:

- **A cancelled or timed-out run.** `RunManager` stops the run and replaces the adapter's outcome with an empty
  `cancelled` / `timed_out` one (`src/runs.ts:993-996`, `finish()` at `src/runs.ts:1073`). The adapter's
  after-fingerprint result is thrown away, so a change agy made before the stop is not reported.
- **A process agy leaves behind.** The adapter takes its after-fingerprint when the transport's `done`
  settles, but `RunManager` stops the rest of the process group only later. A write by a leftover process in
  that gap is not seen.

In both cases the next agy run's before-fingerprint already includes the change, so it is never reported.
A run that quietly changed agy's settings is the thing #149 exists to catch.

## Proposed outcome

- **O1.** A cancelled agy run whose agy changed a watched settings path before the stop reports it: the event
  log has an `agy_settings_changed: <label>` warning and the result carries `agy_settings_changed`.
- **O2.** The same holds for a timed-out agy run.
- **O3.** A change written by a process of the run's process group after the agy transport finished, but before
  agent-mcp stopped the group, is reported on that run.
- **O4.** The after-fingerprint is taken only once agent-mcp has stopped the run's process group, so nothing in
  that group can still write after it.
- **O5.** agy runs that change nothing, and every non-agy run, are unchanged; `npm run check` passes.
- **O6.** Live on p620 after the deploy: a cancelled agy run against a scratch HOME whose settings it changed
  reports `agy_settings_changed`.

## Affected users and systems

- `src/backends/agy.ts` (where the fingerprint is taken today), `src/runs.ts` (`RunManager` stop and finish
  paths), the agy ACP transport (`src/backends/agy-acp.ts`, which holds the fingerprint code).
- p620 and razer after the next deploy; anyone running agy through agent-mcp.

## Constraints

- Security tier: heavy (intent, spec, plan).
- The live check uses a scratch HOME. Never read or print the contents of the real `~/.gemini` files.
- No new dependency. Codex and Claude runs must not pay for an agy-only check.
- A process that leaves the process group on purpose (`setsid`, a daemon) is out of reach of a group stop;
  this task does not try to follow it.

## Open questions

1. What state should a stopped run with a settings change end in?
   - **a (recommended):** keep `cancelled` / `timed_out` (that is what happened) and add `agy_settings_changed`
     as the run's error and verdict reason, so a caller sees both.
   - b: turn it into `failed` / `agy_settings_changed`, like a normal run with a change.
2. Accept the out-of-group gap above (a process that escaped the group), as #149 accepted its gaps?
