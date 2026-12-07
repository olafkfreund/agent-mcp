---
status: approved
issue: 77
author: olafkfreund
---

# Intent: Never admit a run without a bound backend binary

## Problem

Since #59, each run is bound to the backend file that was found and checked
when it was admitted, so the version that was checked is the program that
runs. One path breaks that rule:

- At admission, `src/runs.ts` (the version gate, around line 720) calls
  `adapter.binary()` and swallows the error when no file is found. The
  run's `path` is then undefined, the version lookup is skipped, and the
  gate state is not `verified`.
- With `allow_unverified` set for that backend, an `ask` or `review` still
  passes the gate and is admitted with `spec.binary` undefined.
- When it starts, each adapter falls back to `spec.binary ?? binary()`
  (`src/backends/claude.ts:135`, `codex.ts:536` and `:628`, `agy.ts:77`,
  `:93` and `:144`). If the file or symlink has reappeared by then, perhaps
  as a different program, the run uses whatever is there now. Nobody checked
  that program, and the #59 identity check (`src/runs.ts:916`) only runs
  when `spec.binary` is set.

This is how it happens: a backend mid-upgrade (its file briefly missing),
or a deleted or repointed absolute path. `implement` is not affected,
because `allow_unverified` never applies to it. Found by the Codex diff
review of #63 PR B; older than that PR.

## Proposed outcome

- A run whose backend binary can't be found at admission is refused with a
  fixed reason, even when `allow_unverified` is set. No run record or
  worktree is left behind, like any refusal before the workspace check.
- Every admitted run has `spec.binary` set, so it runs exactly the file
  that was checked.
- Fixing the path after the refusal doesn't affect that refused request; a
  new request is admitted as usual.
- `allow_unverified` keeps its meaning: it lets an unknown or untested
  *version* run. It never allows a run with *no* file.

## Affected users and systems

- agent-mcp: `src/runs.ts` admission; the adapters' fallback only if it
  becomes dead code; tests; `docs/tools.md` (refusal reasons) and
  `CHANGELOG.md`.
- Callers that relied on `allow_unverified` to get past a missing binary:
  that run would have failed at spawn anyway, unless the file reappeared.
- Deploy to p620, razer and p510 as usual (p510 bumps of agent-mcp are
  approved). That deploy is also the live self-heal check left over from
  #63.

## Constraints

- The refusal's text is fixed and never echoes the configured path or
  caller input.
- The other refusal reasons and the gate's `installed_version`,
  `tested_version` and `state` fields must not change.
- No new config option.
- Subscription logins only; this changes no auth path.

## Open questions

1. **Which reason?** Reuse `backend_unavailable`, which callers already
   handle and which is also used for a disabled backend, or add a new
   `binary_not_found` that says what to fix? I lean towards the new
   reason, because `agent-mcp doctor` and the handoff skill can then point
   at the path.
2. **The chained reviewer (`review_by`).** Does a chained review bind its
   own binary at admission, or look it up when the review starts? If it
   looks it up later, should this fix cover it too, or should that be a
   separate issue? The spec will answer what the code does.
3. **The adapters' `spec.binary ?? binary()` fallback.** Remove it once
   every run has `spec.binary`, or keep it for the internal callers (the
   doctor, the probe) that pass no spec binary?
