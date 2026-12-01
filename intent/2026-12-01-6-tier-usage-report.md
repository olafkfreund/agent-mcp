---
status: approved
issue: 6
author: olafkfreund
---

# Intent: Report agent-mcp usage by model tier

## Problem

Agent-mcp stores token usage and run verdicts, but callers choosing models
by tier cannot identify those tiers or connect escalation retries to the
original attempt. They cannot tell whether routing saves work once retries
are counted.

## Proposed outcome

Callers can label a run with its tier and identify the preceding run when
it is an escalation. Run inspection shows both values. A report over a
chosen time window groups runs by backend, model and tier and shows run
counts, observed token usage, the run-verdict pass rate and the escalation
rate. Missing token counts and unlabelled runs remain distinguishable.

## Affected users and systems

Agent-mcp callers, persisted run records, run inspection, and the tiered
handoff workflow planned in olafkfreund/nixos_config#3328.

## Constraints

Labels are optional metadata. They leave model selection, permissions and
verdicts under the existing policy. Older records stay readable and report
as unlabelled. Reporting uses existing run metadata and excludes prompt text,
model replies and account data. Tests use fake backends and private paths.

## Open questions

None for intent approval. The spec will define time boundaries and report
denominators so two callers can reproduce the same counts.
