---
status: approved
issue: 65
author: olafkfreund
---

# Intent: Check whether a run would be admitted, without starting it

## Problem

A caller finds out that `run_start` refuses a run only by sending one,
complete with a prompt. Admission (`prepareRun`, `src/runs.ts:643`) runs
many checks before anything starts:

- the `cwd` and protected paths, and the project policy (`.agent-mcp.json`);
- a backend given or defaulted, enabled, and its binary found (#77);
- the timeout against policy, and the delegation depth;
- `review_by` and `worktree` only for `implement`;
- the version gate (`backend_unverified`, with `gate` details);
- the workspace for `implement`: a linked worktree, not `main`, a clean
  index, not locked by another run;
- the guards for the backend and kind;
- since #64, an `output_schema` that compiles.

Today a refusal costs a round trip with the real prompt, and when the run
*is* admitted it has already started. A skill, or the owner about to hand
off a plan step, can't ask "would this work, and with which backend, model
and limits?" first. Skills work around it by sending the run and handling
whichever refusal comes back.

The second code review on 2026-12-05 ranked this 2 of 10 by value over
effort.

## Proposed outcome

- `run_start` accepts a dry run: the same request, without needing a
  prompt. It runs the admission checks and returns either
  - "would be admitted", with the resolved backend, role, model, effort,
    timeout and caps it would use, or
  - the first blocking reason, as the same fixed code a real refusal gives
    (including `gate` and `project_policy` details where they apply).
- The CLI has the same check (the issue suggests `agent-mcp run check`).
- A dry run starts no agent and spends no model turn. It writes no run
  directory, creates no worktree, and takes or leaves no lock.
- Runs without the dry-run flag behave exactly as today.

## Affected users and systems

- agent-mcp: `src/runs.ts` (admission), `src/server.ts` (the `run_start`
  input and reply), `src/cli.ts`, tests, `docs/tools.md`, `CHANGELOG.md`.
- The `handoff`, `second-opinion` and `agent-mcp-delegate` skills, which
  could check before dispatch. Changing them is out of scope here.
- Deploy to p620, razer and p510 as usual (p510 agent-mcp bumps are
  approved).

## Constraints

- One admission path. The dry run must reuse `prepareRun`'s checks, not
  copy them, so the two can't drift.
- No side effects: no run directory, no active marker, no worktree, no
  worktree lock held after it returns, no refusal record, nothing queued.
- Reasons stay fixed codes. Nothing echoes caller input (the no-echo rule).
- A "would be admitted" answer is advice at that moment, not a
  reservation. Another run can take the worktree lock or a concurrency slot
  right after.
- No new dependency.

## Open questions

1. **Version check cost.** For `implement`, admission always asks the
   binary for its version (a process spawn, no model turn). Should a dry run
   do the same, or use the cached version like the read-only kinds?
   Proposed: the same as a real run, so the answer matches.
2. **Concurrency.** A run over `max_concurrent_runs` (or a per-backend or
   per-role cap) is queued, not refused. Should a dry run say "would queue"?
   Proposed: report it as information, not as a refusal.
3. **Worktree `new`.** A real run creates a worktree during admission.
   Proposed: the dry run checks the source checkout and the worktree root,
   but creates nothing.
4. **Batches.** Proposed: `run_batch` gets no dry run for now; a caller can
   check each member.
5. **CLI shape.** `agent-mcp run check …`, or `agent-mcp run --dry-run …`?
   Proposed: `--dry-run` on the existing `run` command, which takes the
   same flags.
