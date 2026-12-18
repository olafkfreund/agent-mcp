---
status: approved
issue: 185
tiers:
  1: "light — comments in two source files and one docs line, checked by npm run check and a read"
reviewers:
  - codex-diff  # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-18-185-active-marker-uuid.md
  - src/runs.ts        # comment on sweepActive
  - src/run-store.ts   # comment on markActive and clearActive
  - CHANGELOG.md
dependencies: []
---

# Plan: accept the sweepActive check-then-unlink window and document why it is safe

## Why

`RunManager.sweepActive` reads `runs/<id>`, decides the run is missing or final, and then unlinks
`active/<id>` by name (`src/runs.ts`, `sweepActive`; `src/run-store.ts:27-31`). In principle a run with the
same id created between the check and the unlink loses its marker, and the run is then missing from indexed
reconciliation (`indexedRecords`).

Codex and agy reviewed the issue on 2026-12-18 and found the window narrower than #185 says:
- `markActive` uses `wx` (`src/run-store.ts:21-25`). A replacement cannot publish its marker while the old
  one exists, so the race also needs a second sweeper or finaliser to clear the old marker first.
- It needs an exact id reuse. Run ids come from `randomUUID()` (`src/runs.ts:604`), and nothing reuses
  them.
- Binding the marker to the run, for example by writing the inode into it, does not close the window.
  `unlink` works by path, so the gap between reading the marker and unlinking it stays. It only adds I/O
  and a new marker format.
- Closing it for real needs a marker path per generation, or locking around every create and remove. That
  is heavy, for an index that `reconcile()` can rebuild by scanning `runs/`.

## Proposed outcome

- **O1.** The code states the invariant the active index relies on: run ids are fresh random UUIDs and never
  reused. It states what breaks if that changes. The comments sit on `sweepActive` and on
  `markActive`/`clearActive`.
- **O2.** The changelog records the decision, and #185 is closed as accepted, with a link to this plan.

## Design

Accept and document (the issue's second option; both reviewers recommend it).

Rejected:
- an inode or generation number written into the marker: it doesn't close the unlink-by-path window;
- a lock file per id, or serialised marker creation and removal: heavyweight and with stale-lock risk, for a
  best-effort cache;
- a marker path per generation (`active/<id>.<n>`): a real fix, but a format change in every reader. Revisit
  it only if ids ever become caller-supplied or reused.

Risk: none at runtime. Comments and a changelog line only.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The invariant and its failure mode are commented on sweepActive, markActive and clearActive | `git diff` read, and `npm run check` passes | pre-merge |
| O2 The changelog has the decision and #185 is closed as accepted | `gh issue view 185 --json state` → CLOSED | post-merge |

## Steps

1. `src/runs.ts` (`sweepActive`), `src/run-store.ts` (`markActive` and `clearActive`, 19-31) and
   `CHANGELOG.md`:
   - a two-to-four-line comment at each place;
   - one changelog line: "Documented: the active index assumes run ids are never reused (#185)".

   → verify by `npm run check`
   Deps: PR #186 merged (it moves `sweepActive`'s line numbers; rebase onto it first)
   Traps: comments only, with no behaviour change. The nixos_config herdr patch touches `src/runs.ts`, so
   keep the edit inside `sweepActive`'s doc comment.
   Skills: none

## Post-merge

1. Close #185 as completed ("accepted and documented"), with a link to the PR.

## Tests

`npm run check` passes unchanged.

## Rollback

Revert the commit.

## Deviations

- Step 1 ran before PR #186 merged (Deps said after), on the owner's "start on them". It changes comments only;
  main was merged into the branch after #186 merged (a force-push to rebase is blocked by policy), and the check rerun.

## Evidence

- 1: `npm run check` → exit 0; 862 tests, 861 pass, 0 fail, 1 skipped
- 1: `npm run check` after the diff review fixes → exit 0; 861 pass, 0 fail, 1 skipped
- 1: merged main after #186; `npm run check` → exit 0, 904 pass, 0 fail
- O1: `git diff main -- src/runs.ts src/run-store.ts` → comments only, on sweepActive, markActive and clearActive

## Review triage

- codex-diff r1: 2 findings
- codex-diff r1 F1 [blocker] the run-store comment said reconcile() rebuilds the index; a full reconcile finds an unmarked run but never re-creates its marker => fixed (comment reworded; the plan's Why line is approved text and stays, corrected here)
- codex-diff r1 F2 the runs.ts comment put randomUUID() in start; it is in prepareRun => fixed (comment)
