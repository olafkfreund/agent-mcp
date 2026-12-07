---
status: approved
issue: 77
intent: intent/2026-12-07-77-admission-binary.md
---

# Spec: Never admit a run without a bound backend binary

## Design

One check in admission, `RunManager.prepare` in `src/runs.ts` (the version
gate, lines 716-738 on `origin/main` 4c32b8b):

```ts
let path: string | undefined;
try {
  path = adapter.binary();
} catch {}
if (path === undefined) throw new PolicyError("binary_not_found", "backend binary not found");
```

It goes straight after the lookup, before the version lookup and the gate.
The `binaryIdentity` line and the `lookup` expression then no longer need
their `path === undefined` branches; they are simplified, with the comment
"No binary found: nothing was checked …" removed.

**Answers to the intent's open questions:**

1. **Reason: a new `binary_not_found`.** `backend_unavailable` keeps its
   meaning (unknown or disabled backend). The new reason tells the owner to
   fix `backends.<id>.binary` or `PATH`. The text is fixed and names no path.
2. **The chained reviewer is covered by the same line.** `followReview`
   (`src/runs.ts:1049-1095`) admits the review through the same `prepare()`.
   A reviewer whose binary is missing is refused there; the `implement` run
   then ends with its own verdict and `review: {state: "failed", reason:
   "binary_not_found"}`, through the existing `"reason" in prepared` branch.
   Batch members (`run_batch`) also go through `prepare()`, so they are
   covered too.
3. **Keep the adapters' `spec.binary ?? binary()` fallback.** Every run now
   carries `spec.binary`, so for runs the fallback is never used. The doctor
   passes an adapter bound to one path (`src/doctor.ts:84`) and other
   internal callers pass no spec binary. Making `RunSpec.binary` required
   would touch every test fixture for no behaviour change.

**One behaviour change beyond the intent.** Without `allow_unverified`, a
missing binary is refused today as `backend_unverified`, with `gate:
{state: "unverified", tested_version}`. With this check it becomes
`binary_not_found`, with no `gate`. That is more accurate:
`backend_unverified` sends the owner to `doctor --probe`, which can't help
when there is no file. The intent's constraint ("the other refusal reasons
must not change") holds for every case where a binary exists.

**Correction to the intent.** It said a refusal leaves no run record. A
refusal keeps its small metadata-only record (`refused: true`, no events,
`src/runs.ts:811-826`), like every other refusal. Nothing else is created:
the check runs before the worktree is created (`request.worktree`) and
before the workspace lock.

**Docs.**
- `docs/tools.md`: add `binary_not_found` to "Refused before starting",
  with one line under Refusals: the configured binary was not found when
  the run was admitted; `allow_unverified` does not cover it.
- `CHANGELOG.md`: one entry under Unreleased.

## Alternatives rejected

- **Reuse `backend_unavailable`.** Callers already handle it, but it means
  unknown or disabled, and the fix there is different.
- **Refuse only when `allow_unverified` is set.** It closes the hole too,
  but leaves a missing file reported as an unverified version.
- **Resolve the binary again in each adapter and refuse there.** By then
  the run is admitted and queued; it would still run an unchecked program
  if the file came back.
- **Make `RunSpec.binary` required and remove the fallback.** It needs a
  wide fixture change for no behaviour change (open question 3).

## Risks

- **A caller that matches on `backend_unverified` for a missing binary**
  sees a new reason. `src/commands.ts:144` (the CLI's hint) checks only for
  `backend_unverified`, so a missing binary now gets no probe hint, which
  is correct. The handoff skill lists refusal reasons to fix; it gets the
  new name when this ships (outside this repo, a follow-up in nixos_config
  if needed).
- **A transient miss during a backend upgrade** is refused instead of
  admitted. The caller retries, as for any refusal. That is the point of
  the fix.
- **Hosts:** p620, razer and p510, deployed as usual. The deploy also runs
  the live self-heal check left from #63.

## Verification

- **New test in `test/runs.test.ts`:** an adapter whose `binary()` throws,
  with `allow_unverified: true`. `ask` and `review` are refused with
  `{state: "failed", reason: "binary_not_found", refused: true}` and no
  `gate`. The adapter's `start` is never called. After `binary()` resolves
  again, a new request is admitted and runs. It fails on `origin/main`
  (both runs are admitted there).
- **New test:** the same missing binary without `allow_unverified` is
  refused as `binary_not_found` (on `origin/main` it is
  `backend_unverified`).
- **New test:** an `implement` with `review_by` whose reviewer binary is
  missing ends `succeeded`, with `review.state: "failed"` and
  `review.reason: "binary_not_found"`.
- **Existing tests unchanged:** the gate test at `test/runs.test.ts:186`
  and the refused-record test keep passing.
- `npm run check` passes.
- **After the deploy:** a live `agent-mcp run --backend <x> --kind ask` with
  `backends.<x>.binary` set to a missing absolute path, in a throwaway
  `XDG_CONFIG_HOME`, is refused with `binary_not_found`.
