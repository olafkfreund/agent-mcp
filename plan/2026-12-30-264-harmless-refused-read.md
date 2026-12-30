---
status: approved
issue: 264
spec: spec/2026-12-30-264-harmless-refused-read.md
# coders: none. One small change with its tests; the manager has the code at hand.
tiers:
  1: "heavy — decides which refusals still fail a run, next to the credential guard"
  2: "light — docs and changelog"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - intent/2026-12-30-264-harmless-refused-read.md
  - spec/2026-12-30-264-harmless-refused-read.md
  - plan/2026-12-30-264-harmless-refused-read.md
  - src/backends/claude.ts
  - test/claude.test.ts
  - test/runs.test.ts
  - docs/security.md
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: a harmless refused read no longer fails a finished Claude run

Line numbers are those of `main` at 9481e41.

**Decisions carried over from the spec**

- Claude Code reports who refused a call, in `tool_result_meta` on the `user` event that holds the refused result. A real
  run of 2.1.358 gave, for a hook, `{"id":"toolu_…","refused_by":"hook","permission_decision":{"decision":"reject",
  "source":"hook","reason_type":"hook"}}`, and for a deny rule `"refused_by":"rule"` with `"source":"config"`.
- A refused call stays out of `denied_actions` only when all of these hold: the run is an `implement` run; Claude Code says
  a hook refused the call (both fields); the call this run logged under that id is the built-in `Read`; it names a path,
  and the path is not classified as `credential` or `secret`. Otherwise it is added as today.
- Refinement, approved with this plan: the evidence must agree. The refused result itself is an error, the final denial
  also names `Read`, and a later entry for the same id that does not say `hook` takes the id out again.
- The text of a refusal is never used: a hook in the checkout can write any text.
- Every refusal is still logged as `permission_denied` and listed in the result's `denials`, within #123's limits: once its
  event is on disk, and at most 20.
- `verdict()` in `src/policy.ts` does not change, nor do Codex, agy and `doctor`.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A finished `implement` run whose only refusals are harmless reads is judged on its result | the #264 tests in `test/claude.test.ts`; a small real run on p620 with the new release | post-merge |
| O2 Every other or unclear refusal that fails a run today still does | the #264 table test in `test/claude.test.ts` | pre-merge |
| O3 Every refusal stays in the log, and in the result up to #123's limit of 20 | the #264 tests in `test/claude.test.ts` and `test/runs.test.ts` | pre-merge |
| O4 Codex, agy, `verdict()` and `doctor` judge as before | the full `npm run check`, with no existing test changed | pre-merge |

## Steps

1. `src/backends/claude.ts` and tests:
   - Tests first, and see the O1 test fail. In `test/claude.test.ts`, next to the #123 test (line 1001), with the captured
     event shape and made-up ids and paths:
     - O1: an `implement` run with one `Read` refused by a hook ends with empty `denied_actions` and one
       `permission_denied` event.
     - O2, a table in which every case keeps its entry in `denied_actions`: refused by a rule; only one of the two fields
       says `hook`; `tool_result_meta` missing, not a list, or with entries that are null or have a wrong type; a
       credential path; a path under `/run/secrets`; no path; `Grep`, `Edit`, `Bash` and an MCP tool refused by a hook; an
       id the run never logged; a `review` and an `ask` run; the same id reported by a hook and then by a rule; a final
       denial that names `Edit` for a logged `Read`; the field on a result that is not an error.
     - One harmless read and one refused `Bash` in the same run: only `Bash` is in `denied_actions`; both are logged.
   - In `test/runs.test.ts`, next to the #123 tests (line 5849): a run with a `permission_denied` event and empty
     `denied_actions` ends `succeeded` and lists the refusal in `denials`.
   - Add `tool_result_meta?: unknown` to `ClaudeEvent` (line 107) and a `Set` of ids beside `tools` (line 356). Fill it in
     the loop at line 479, only for a result with `is_error: true`. Check the shape of each entry; never throw on a wrong
     one.
   - In the loop at line 513, build the `claudeDenial()` value first, log it as today, and push to `denied` unless the rule
     above holds.
   → verify by `npm run check`
   Deps: none
   Traps: no real path, id or prompt in a fixture; a subagent's messages come through the same branch, and its calls are
   judged by the same rule.
   Skills: none
2. `docs/security.md:512`, `docs/tools.md:414` and `CHANGELOG.md`: name the exception, that a succeeded run can have
   `denials`, and that a path one of your own hooks protects belongs in `extra_credential_paths` if such a run should fail.
   → verify by `npm run check`
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Release 0.4.3 the usual way, update the input in nixos_config, and update p620 and razer without a reboot. The owner
   approves these separately.
2. On p620, in a scratch repository with a committed file over context-mode's read limit, start a small Claude `implement`
   run with `--worktree HEAD`: read the whole file, then add one line to another file, without staging it. context-mode's
   hooks are off in about half of the sessions (nixos_config #3975), so repeat until a refusal shows, at most four times.
3. Tick O1 and close the issue only when one and the same run ends `succeeded` and lists the refused `Read` in `denials`.
   After four runs without a refusal, O1 stays open.

## Tests

`npm run check` passes. No existing test is changed. With the change in `claude.ts` taken out, the O1 test fails.

## Rollback

Revert the commit and release again, or put nixos_config's input back to 0.4.2. No stored data changes its format.

## Deviations

None yet.

## Evidence

- 1 red: `node --test --test-name-pattern '#264' test/claude.test.ts` → 1 failed before the change: `denied_actions` held `Read`
- 1: 769191a
- 1: 88fc8f7
- 1: f8fd2b4
- 2: a6959c2
- O2: `node --test --test-name-pattern '#264' test/claude.test.ts test/runs.test.ts` → 33 passed, 0 failed
- O3: `node --test --test-name-pattern '#264' test/claude.test.ts test/runs.test.ts` → 33 passed, 0 failed

## Review triage

- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] an MCP refusal logged as tool_denied but missing from permission_denials does not fail a run => rejected: not changed by this plan, and not seen in Claude Code 2.1.358, which listed a call refused by a hook with exit code 2 in permission_denials; O2 now says "that fails a run today"
- codex-plan r1 F2 [blocker] contradictory evidence can qualify as a harmless Read => fixed (plan/2026-12-30-264-harmless-refused-read.md)
- codex-plan r1 F3 O3 promises more than #123's limit of 20 => fixed (plan/2026-12-30-264-harmless-refused-read.md)
- codex-plan r1 F4 the check after the merge can close O1 without proof => fixed (plan/2026-12-30-264-harmless-refused-read.md)
- codex-diff r1: 4 findings
- codex-diff r1 F1 [blocker] the path of the original Read is not compared with the final denial => fixed (88fc8f7)
- codex-diff r1 F2 results of one call that conflict across events can end as harmless => fixed (88fc8f7)
- codex-diff r1 F3 a decision that is not reject is accepted => fixed (88fc8f7)
- codex-diff r1 F4 host names in the artifacts => rejected: 170 intent, spec and plan files on main name them already; cleaning that up is a task of its own
- codex-diff r2: 4 findings
- codex-diff r2 F1 a Read without file_path can be harmless => fixed (f8fd2b4)
- codex-diff r2 F2 a reused call id clears the conflict => fixed (f8fd2b4)
- codex-diff r2 F3 the docs do not say that a symlink is judged by its own name => fixed (f8fd2b4)
- codex-diff r2 F4 host names in the artifacts => rejected: as r1 F4
