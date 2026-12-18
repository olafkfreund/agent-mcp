---
status: draft
issue: 183
author: olafkfreund
---

# Intent: prune claims carry an owner, so no pass deletes another pass's unchecked claim

## Problem

Runs are removed in two places. Both claim an item before they delete it, by renaming it to
`.pruning-<id>-<uuid>`, and then check it again:

- the automatic prune, `RunManager.pruneRuns` and `pruneFiles` (`src/runs.ts:2002-2048`, `1978-2000`). The
  server runs it at start and then daily (`src/server.ts:945-952`). `agent-mcp runs prune` previews this
  same set of items;
- the confirmed prune, `RunManager.pruneConfirmed` (`src/runs.ts:1825-1891`), which `runs prune --confirm`
  runs (#178).

A claim name says nothing about who made it or whether it was checked. That causes these defects:

1. `pruneRuns` deletes every `.pruning-*` folder it sees as "left over from a crash" (`src/runs.ts:2013-2015`).
   A second server, or a confirmed prune running at the same moment, can delete a claim that its owner has
   just made but not yet checked. That claim can be a different run that was renamed into the path after
   the preview: the check would have refused it, but the delete comes first.
2. When the check refuses a claim, putting it back can lose data. `putBackDir` (`src/cleanup.ts:102`) uses
   `rename`, which replaces an empty folder that has appeared at the path. `putBackFile` (`link` then
   `unlink`) leaves both names behind if the process dies between the two calls. Nothing ever cleans up
   such a pair.
3. `pruneFiles` unlinks batch and preview files by path, with no claim and no second check. A file replaced
   between the read and the unlink is deleted unchecked.
4. File claims that a crashed confirmed prune leaves in `batches/` and `cleanup-previews/` are never
   removed. Folder claims are removed without proof that their owner is dead.

Codex's round 2 plan review of #178 found this (F1, F5). The code dates from before #178, which only added
the second caller.

## Proposed outcome

- **O1.** No prune pass, automatic or confirmed, in this or another process, deletes a claim whose owner is
  still alive. Proven by a test that pauses one pruner after its claim while a second pass runs, for a run
  folder and for a batch file.
- **O2.** A claim is deleted only after a check passed on it: the check of the pass that owns it, or the
  check a later pass runs again once the owner is proven dead. A claim whose owner died before its check
  is checked again. If it is not the item that was planned, it is put back or left in place and reported,
  never deleted.
- **O3.** An owner counts as dead only when signalling its process gives `ESRCH`. A missing, malformed or
  unreadable owner record is not proof: such a claim is left in place and reported.
- **O4.** Putting a claim back never replaces or removes anything at the original path, even an empty folder
  or file. If the path is taken, the claim stays where it is and is reported. A crash part way through a
  put-back never leaves two names that both look like live items.
- **O5.** The automatic prune also claims each batch and preview file and checks the claim before it
  unlinks it, as `pruneRuns` already does for folders.
- **O6.** Tests cover a paused pruner and a killed pruner, each with an eligible replacement item at the
  original path. In each case nothing unchecked is deleted and nothing is overwritten.

## Affected users and systems

- `src/runs.ts` (`pruneConfirmed`, `pruneRuns`, `pruneFiles`) and `src/cleanup.ts` (`putBackDir`,
  `putBackFile`).
- `src/worktrees.ts` uses `putBackFile` for the claims of dropped worktree records (lines 516, 611, 620), so
  a safer put-back changes that path as well.
- Every host that runs the agent-mcp server: p620, razer and p510 (p510 needs the owner's OK to deploy). Two
  servers on one host share one state directory, so the race is real wherever more than one MCP client is
  open.
- Leftover claims from older versions (`.pruning-<id>-<uuid>` with no owner record) are already on disk.

## Constraints

- Must not delete anything the current code keeps. When in doubt, keep and report.
- No new dependency. Node's `fs` only. No lock server and no lock file that a crash can leave held for good.
- Leftover claims from older versions have no owner. They must not be deleted automatically, because nothing
  proves their owner is dead. Reporting them is enough.
- The `runs prune` / `--confirm` output and token format from #178 stay as they are, apart from any new
  "left in place" lines.
- Concurrency change: heavy tier. Intent, spec and plan, each approved. A diff review by a provider other
  than the implementer.

## Open questions

1. Should a pass that finds a dead owner's checked claim finish deleting it (my proposal), or only report it
   for `runs prune` to handle? Finishing it keeps the store from growing, and the check already passed.
2. Leftover pre-#183 claims that have no owner record: report them in `runs prune` output only (my
   proposal), or also offer a way to delete them, for example through the #178 token flow?
3. Should the worktree record claims in `src/worktrees.ts` move to the same owner format now, or only pick
   up the safer `putBackFile`, with the rest left to #182, which changes that code anyway? My proposal: the
   safer put-back only.
