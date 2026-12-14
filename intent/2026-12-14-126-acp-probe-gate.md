---
status: approved
issue: 126
author: olafkfreund
---

# Intent: Refuse agy runs on a version whose ACP permission probe failed

## Problem

`agent-mcp doctor --probe --backend agy` runs an ACP permission probe. It starts a read-only `ask` and expects
agent-mcp to deny the shell command the probe asks for, then records the result per agy version as `agy-acp` in
`probes.json` (`src/doctor.ts:292`).

Admission never reads that record. The agy gate passes on the ACP handshake alone (`src/runs.ts:535`,
`adapter.handshake`), so a version whose probe failed is admitted exactly like one that passed. agy 1.5.30 fails
the probe (`not_denied`) and has been admitted since 2026-12-13. The details are in a private advisory,
GHSA-hv86-54q5-chw2.

`docs/security.md` promises that read-only agy runs get every shell command denied. That promise is only true for
a version that passes the probe, and agent-mcp doesn't check it.

## Proposed outcome

- **O1.** On the ACP transport, agy runs are refused when the probe recorded for the installed agy version failed.
  The refusal names the reason and says how to clear it (`agent-mcp doctor --probe --backend agy`).
- **O2.** The refusal holds whatever `allow_unverified` says, as tool rules do (#114).
- **O3.** An agy version that passes the probe is admitted exactly as today. Codex and Claude runs and agy's
  `print` transport are unchanged.
- **O4.** `doctor` reports a failed probe as a failure that blocks agy runs, not only as a failed check.
- **O5.** `docs/security.md` states that agy's read-only guarantee depends on a passed ACP probe for the installed
  version. The advisory is updated with the fix.

## Affected users and systems

- Everyone who starts agy through agent-mcp: its reviews, asks and implement runs.
- `src/runs.ts` (admission), `src/probes.ts`, `src/doctor.ts`, `docs/security.md`, `docs/tools.md` (the new refusal
  reason) and their tests.
- nixos_config#3704 holds agy at 1.5.29 meanwhile. With this fix that hold can be lifted safely.

## Constraints

- Nothing that works today may break: a passing agy version, Codex and Claude must behave exactly as now. A
  regression check must show it.
- No secrets or real credential files in tests.
- The repository is public: the issue and these files describe the gate, not how the agy protection is bypassed.

## Open questions

1. **Which run kinds?** Refuse only `ask` and `review`, or every agy ACP run? Recommended: every kind.
   - Read-only kinds depend on the denial the probe checks.
   - `implement` depends on the same permission answers for credential paths (`docs/security.md:328`).
2. **A version with no probe record** (new after an update, never probed): refuse, or allow as today?
   - Refusing is safe, but every agy update stops agy until someone probes. #124 automates that re-probe.
   - Allowing keeps today's behaviour, but an unprobed bad version slips through until probed.

   Recommended: refuse (the kinds from question 1) when the probe **failed**, and warn (`doctor`, run reply) when
   it is **missing**. Make the missing case a refusal once #124 re-probes automatically.
3. **Should this task also look for an agy setting that makes plan mode ask before every command?** Recommended:
   yes, as a time-boxed check, recorded in the spec. It would let a future agy pass the probe, but it does not
   replace the gate.
