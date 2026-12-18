---
status: approved
issue: 183
author: olafkfreund
---

# Intent: prune claims carry an owner, so no pass deletes another pass's unchecked claim

## Problem

The run store is pruned in two places:

- the automatic prune, `RunManager.prune` (`src/runs.ts:1955-1975`), which the server runs at start and then
  daily (`src/server.ts:945-952`). `pruneRuns` (`2002-2048`) claims each run folder by renaming it to
  `.pruning-<id>-<uuid>` and checks it again before it deletes it. `pruneFiles` (`1978-2000`) unlinks batch,
  config-preview and cleanup-preview files by path, with no claim and no second check;
- the confirmed prune, `RunManager.pruneConfirmed` (`1825-1891`), which `runs prune --confirm` runs (#178). It
  claims every item on the token (`runs/`, `batches/`, `config-previews/`, `src/runs.ts:65`), checks each
  claim, and deletes only when all of them pass. If one fails it puts the earlier ones back.

A claim name says nothing about who made it or whether it was checked. That causes these defects:

1. `pruneRuns` deletes every `.pruning-*` folder it sees as "left over from a crash" (`src/runs.ts:2013-2015`).
   A second server, or a confirmed prune running at the same moment, loses its claim: one not yet checked,
   which may be a different run renamed into the path after the preview, or one already checked whose pass
   may still need to put it back. That breaks #178's all-or-nothing rule.
2. Putting a folder claim back can replace something. `putBackDir` (`src/cleanup.ts:102`) and the automatic
   prune's own `rename(claimed, dir)` (`src/runs.ts:2036`) both replace an empty folder that has appeared at
   the path. Node's `fs` has no rename that refuses to replace (`RENAME_NOREPLACE`), and folders cannot be
   hard linked. `putBackFile` (`link`, then `unlink`) leaves a hidden second name behind if the process dies
   between the two calls, and nothing ever removes it.
3. `pruneFiles` reads a file with `readJson`, which follows a symlink swapped in after `readdir`, and then
   unlinks whatever is at the path. A file replaced between the read and the unlink is deleted unchecked.
4. While one pass holds a run claim, `runs/<id>` is missing. `batchExpired` (`src/runs.ts:1935-1946`) treats a
   missing member as finished. The automatic prune passes it no map of claims (`1971`), so it can delete a
   batch whose member is an unfinished run that another pass has hidden for a moment.
5. Both delete paths remove `active/<id>` by id after deleting the claim (`src/runs.ts:1880`, `2041`).
   `clearActive` (`src/run-store.ts:27-30`) has no identity check, so a live replacement run at the path loses
   its active marker.
6. File claims that a crashed confirmed prune leaves in `batches/` and `config-previews/` are never removed:
   the hidden name fails the id filter (`src/runs.ts:1994`). Folder claims are removed with no proof that
   their owner is dead.

Codex's round 2 plan review of #178 found defects 1 and 2 (F1, F5). Codex and agy found the others while
reviewing this intent. All of this code dates from before #178, except the second caller.

## Proposed outcome

- **O1.** No prune pass, automatic or confirmed, in this process or another, deletes or moves a claim that
  belongs to another pass whose owner is alive, unless that pass has abandoned it. A pass abandons a claim
  only by an explicit record, when it ends with a claim it could not put back or delete, and so hands it to a
  later pass. Proven by tests that pause one pruner after it claims, and
  again after it checks, while a second pass runs, for a run folder and a batch file.
- **O2.** A claim is deleted only by its own pass once that pass has committed to delete, or by a later pass
  once the owner is proven dead and the claim was committed. For a confirmed prune, committed means every
  item on the token passed its check, not only this item. A claim whose owner died before committing is put
  back (O4) or left in place and reported, never deleted. An abandoned claim is treated the same way as one
  whose owner is dead.
- **O3.** An owner counts as dead only on positive proof: its recorded process, by pid and start time read
  from `/proc` (the existing `ownerGone`, `src/policy.ts:35-44`), no longer exists. A missing, malformed or
  unreadable owner record, or a live process that reused the pid with the same start time, is not proof:
  the claim is left in place and reported. This assumes one host and one PID namespace per state directory.
- **O4.** Putting a claim back never replaces a file or a folder that holds anything. A file goes back only to
  an empty path, and a crash part way through never leaves a second name that no pass removes. A folder goes
  back only when the path is absent; if the path is taken, the claim stays and is reported.
- **O5.** The automatic prune claims each batch, config-preview and cleanup-preview file without following
  symlinks, checks the claim by the rules of that store, and only then unlinks it.
- **O6.** A batch is not pruned while any of its member runs is hidden under a live pass's claim.
- **O7.** Pruning a run never removes the `active/<id>` marker of a different run now at that id.
- **O8.** Tests cover, for both passes:
  - a paused pruner and a killed pruner, killed both before and after the commit;
  - an eligible replacement placed at the path before the claim and, in a separate case, after it;
  - an empty folder created at the path before a put-back;
  - two recovery passes at once.

  In each case nothing unchecked is deleted and nothing at the path is replaced. Claims are left in place
  only where O3 or O4 says so.

## Affected users and systems

- `src/runs.ts` (`pruneConfirmed`, `prune`, `pruneRuns`, `pruneFiles`, `batchExpired`), `src/cleanup.ts`
  (`putBackDir`, `putBackFile`) and `src/run-store.ts` (`clearActive`).
- `src/worktrees.ts` uses `putBackFile` when a worktree removal or drop is rolled back (lines 516, 611, 620),
  so it picks up the safer put-back. Nothing sweeps claims in `worktrees/` today.
- Every host that runs the agent-mcp server: p620, razer and p510 (p510 needs the owner's OK to deploy). Two
  servers on one host share one state directory, so the race is real wherever more than one MCP client is
  open.
- Claims left by older versions (`.pruning-<id>-<uuid>` with no owner record) may already be on disk. I
  haven't checked any host.

## Constraints

- Must not delete anything the current code keeps. When in doubt, keep and report.
- No new dependency: Node built-ins only (`fs`, `/proc` through `fs`). No lock server, and no lock file that a
  crash can leave held for good.
- Claims from older versions have no owner record, so nothing proves their owner is dead. They are never
  deleted automatically.
- The `runs prune` / `--confirm` output and the token format from #178 stay as they are, apart from new "left
  in place" lines.
- Concurrency change: heavy tier. Intent, spec and plan, each approved. A diff review by a provider other
  than the implementer.

## Open questions

1. **The empty-folder window.** O4 renames a folder back only after it sees the path absent. Node `fs`
   cannot close the gap between that look and the rename: an empty folder created in that instant is
   replaced (an empty folder, never data). I propose accepting that and documenting it. The alternative
   never puts a folder back: a confirmed prune that fails one check would then leave every good run it
   claimed hidden, and report them. Which do you want?
2. **A dead owner's committed claims.** Should a later pass finish deleting them (my proposal; Codex and agy
   agree), or only report them? Finishing them keeps the store from growing, and their check already passed.
3. **Claims from older versions.** Report them in `runs prune` output only (my proposal; both reviewers
   agree), or also offer a way to delete them through the #178 token flow?
4. **Worktree claims.** Should `src/worktrees.ts` get only the safer put-back now (my proposal; both
   reviewers agree), with claim ownership left to #182, which rewrites that code?
