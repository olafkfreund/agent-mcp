---
status: approved
issue: 183
intent: intent/2026-12-18-183-prune-claim-ownership.md
---

# Spec: prune claims carry an owner, so no pass deletes another pass's unchecked claim

## Design

### Approved decisions carried from the intent

- A folder is put back only after the path has been seen absent. The empty-folder window this leaves is
  accepted and documented in the code (open question 1).
- A later pass finishes deleting a dead owner's committed claims (open question 2).
- Claims from older versions (no owner record) are reported, never deleted (open question 3).
- `src/worktrees.ts` gets only the safer `putBackFile`. Claim ownership there is left to #182 (open
  question 4).

### Owner records

Every claim keeps its present name, `.pruning-<id>-<uuid>[.json]`, in the folder of the item it claims (one
`rename` within one folder, as today). The `<uuid>` names an owner record:

```text
<stateDir>/prune-owners/<uuid>/owner.json   { pid, start_time, created_at }   written once
<stateDir>/prune-owners/<uuid>/committed    empty, flag wx: "delete my claims"
<stateDir>/prune-owners/<uuid>/abandoned    empty, flag wx: "I am done; a sweep may resolve what is left"
```

- **Publish.** `mkdir prune-owners/.new-<uuid>`, write `owner.json` (`wx`, mode 0600), then `rename` the
  folder to `prune-owners/<uuid>`. Claims are made only after the rename, so no claim can name a `.new-`
  folder. If the rename fails, the pass makes no claims.
- **Commit.** `writeFile(committed, "", { flag: "wx" })`, written only after the checks pass:
  - `pruneConfirmed` has one uuid for the whole token, as today. It commits once, after every item has
    passed its recheck, at the all-or-nothing point (`src/runs.ts:1876`);
  - the automatic prune uses a new uuid for each item, so one commit covers exactly one checked claim.
- **Release.** When a pass has deleted or put back every claim it holds, it renames `prune-owners/<uuid>`
  to `prune-owners/.gone-<uuid>` and runs `rm -r` on it. Any `.gone-` folder can be removed by anyone at any
  time, so a crash during the `rm` leaves nothing to resolve.
- **Abandon.** A pass that ends with claims it could not resolve writes `abandoned`, keeps its record and
  reports the claims. Examples: the path was taken at put-back, or the delete failed. From then on a sweep
  treats it as dead, even while the server process lives on (Codex, spec review).
- Every read of `owner.json`, `committed` and `abandoned` uses `lstat` and `O_NOFOLLOW`. A symlink, a
  non-regular file or any error other than `ENOENT` counts as unreadable.

### Owner state

A new `ownerState(owner)` in `src/policy.ts`, built on the same `/proc` read as `ownerGone`, returns one of:

- `alive`: the recorded pid has the recorded start time and is not a zombie;
- `gone`: the start time is valid and the process is missing, has a different start time, or is a zombie;
- `unknown`: `start_time` is null or malformed, the host is not Linux, or `/proc` could not be read.

`ownerGone` stays as it is for its present callers.

### Recovery: the claim sweep

`sweepClaims()` replaces the leftover rule at `src/runs.ts:2013-2015`. The automatic prune runs it first. It
looks in `runs/`, `batches/`, `config-previews/` and `cleanup-previews/`, at any entry whose name matches
the claim pattern, whatever its type (a claimed symlink is a claim too). For each claim:

| Owner record | Owner state | Marker | Action |
|---|---|---|---|
| absent | — | — | `lstat` the claim again. `ENOENT` means another pass finished it: say nothing. Otherwise it is from an older version: report and keep. |
| unreadable or malformed | — | — | report, keep |
| present | `alive`, not abandoned | — | skip, say nothing |
| present | `unknown`, not abandoned | — | report, keep |
| present | `gone`, or abandoned | committed | delete the claim (folder `rm -r`, file `unlink`) |
| present | `gone`, or abandoned | not committed, `runs/` or `batches/` | put back (below). If the path is taken, report and keep. |
| present | `gone`, or abandoned | not committed, `config-previews/` or `cleanup-previews/` | unlink the claim only if the path holds the same inode, otherwise report and keep (see single-use stores) |

`ENOENT` on the claim at any step counts as done, and nothing is reported.

**Single-use stores.** A config preview is removed once it is applied (`src/configure.ts:328`). A cleanup
token is consumed by unlinking it (`src/cleanup.ts:67`). Suppose a crashed put-back has already linked the
file back, and the file was then consumed. Putting the claim back a second time would bring a used token
back to life (Codex, spec review). So a dead or abandoning pass's uncommitted claims in these two stores
are never put back and never deleted. If the original path holds the same inode, an earlier put-back
crashed between `link` and `unlink`, and the claim's name is unlinked; the file itself stays. Otherwise the
claim is left in place and reported, as intent O2 requires (owner decision, 2026-12-18, after the plan
review). Only the automatic prune claims these files, and only once they look expired (below), so a kept
claim is an expired preview or token. A live pass still puts its own claim back.

**Garbage collection of owner records.** For each `prune-owners/<uuid>` whose owner is `gone` or abandoned:
first establish that, then read all four stores again. Only if every read succeeds and none names `<uuid>`
is the record removed, by renaming it to `.gone-` and then `rm -r`. A store that cannot be read, or a passed
deadline, keeps the record. A dead owner never makes another claim, so a scan that starts after its death is
complete. Leftovers:
- `.gone-*` folders are removed at once;
- `.new-*` folders older than one hour are removed at once. If their creator is alive, its publish `rename`
  fails and it makes no claims.

**Two sweeps at once.** A `gone` owner never changes state again. `rm`, `unlink` and the put-back each treat
`ENOENT` as done, so two sweeps reach the same result.

### Put-back (`src/cleanup.ts`)

- **`putBackFile(claim, path)`.** `link(claim, path)`, which never replaces. On `EEXIST` it `lstat`s both
  names:
  - the same `dev` and `ino`: an earlier put-back crashed between `link` and `unlink`, so it only unlinks
    the claim;
  - the claim gives `ENOENT`: another pass finished it, so it counts as done;
  - anything else: the path is taken, and the claim is kept and reported.

  Then it runs `unlink(claim)`.
- **`putBackDir(claim, path)`.** It `lstat`s `path`:
  - `ENOENT`: it runs `rename(claim, path)`. A comment names the accepted window: an empty folder created
    between the `lstat` and the `rename` is replaced, because Node `fs` has no `RENAME_NOREPLACE`;
  - the path exists: it `lstat`s the claim. `ENOENT` counts as done (another sweep put it back). Otherwise
    the path is taken, and the claim is kept and reported. A rename that fails with `ENOTEMPTY` or `ENOTDIR`
    is handled the same way.
- `pruneRuns`' bare `rename(claimed, dir)` (`src/runs.ts:2036`) is replaced by `putBackDir`.

### Automatic file prune (`pruneFiles`, O5)

For each name `readdir` lists that ends in `.json` and has a valid id:
1. Pre-check without a claim: read the file with `pruneFileBytes` (`O_NOFOLLOW`, regular files only) and
   apply the store's `expired` rule. A file that is not expired is never claimed. Live readers therefore
   never see a valid batch, preview or token disappear (agy and Codex, spec review).
2. Publish an owner record, rename the file to `.pruning-<id>-<uuid>.json`.
3. Read the claim again with `pruneFileBytes`, and apply the `expired` rule to the content the claim holds.
4. On pass: commit, `unlink`, release. On fail: `putBackFile`, release. If the put-back is refused,
   abandon.

`readJson` by path (`src/runs.ts:1995`) goes. A dry run does step 1 only.

### Batches with a hidden member (O6)

`batchExpired` checks each member that has a `run_id`:
1. Read `this.meta(member)`. An unfinished run makes the batch not expired, as today.
2. Then read `runs/` once for the batch. A `.pruning-<member>-*` entry this pass does not hold makes the
   batch not expired, even when a final run sits at `runs/<member>`.
3. If `runs/<member>` was missing in step 1 but is listed now, a claim was put back in between. Read its
   meta again and apply step 1.

A claim this pass holds keeps today's rule, which reads the claim's `meta.json` (`src/runs.ts:1941-1945`).
Being cautious costs at most one day: the batch goes at the next prune.

### Active index (O7)

Neither delete path removes `active/<id>` any more (`src/runs.ts:1880`, `2041`). Nothing done by id can be
bound to the run that was deleted. A pruner that saw the run missing can pause while a replacement run
creates its folder and marker (`src/runs.ts:828-833`), then remove the new marker (Codex, spec review). The
marker of a deleted run is harmless: `indexedRecords` skips a missing run (`src/runs.ts:1773-1774`). The
existing `sweepActive` removes it at the next reconcile, as its comment already says ("interrupted
prunes", `src/runs.ts:2101`). `sweepActive` has the same check-then-unlink window. That window predates this
change and stays out of its scope; the plan files an issue for it.

### Reporting

- The automatic prune writes one stderr line per kept claim:
  `agent-mcp: prune left <path> in place (<reason>)`.
- `runs prune` (preview) runs the sweep read-only and lists the claims it would keep under a new "left in
  place" heading, after the items. A dry run never deletes, puts back or removes a record.
- `runs prune --confirm` adds the claims it abandons to its existing `left` list.
- The token format and the other output lines do not change (intent constraint).

### Test hooks

- `pruneConfirmed` and `prune` both take `hooks: { afterClaim?, afterCheck?, afterCommit? }`.
- `sweepClaims` takes `hooks: { afterObserve? }`, which runs after it reads a claim's owner state and before
  it acts.
- A hook that awaits a promise pauses the pass. Tests use this to run a second pass or sweep at that exact
  point.
- A killed pruner is not simulated by throwing, which takes the rollback path (`src/runs.ts:1857-1871`).
  Tests write the on-disk state a kill leaves instead: claims, an owner record with a `gone` identity (a
  pid whose start time does not match), and `committed` present or absent, including a token whose deletes
  were only partly done.
- O5's main-fails case uses the clock the manager already takes (`now`, `src/runs.ts:319`). The `expired`
  rule for previews asks for the time between the read and the unlink. A test clock swaps the file at that
  call.

## Alternatives rejected

- **A lock file per state directory.** A crash leaves it held, which the intent forbids. Breaking stale
  locks needs the same owner proof anyway.
- **Owner data in the claim name** (`.pruning-<id>-<pid>-<start>-<uuid>`). It cannot carry the committed
  state without a second rename, and a rename that adds the commit can race a sweep that reads the old name.
- **One owner file rewritten in place** (temp file plus rename) for its state. That adds temp-file leftovers
  and a read-modify-write. A `wx` marker is one atomic step.
- **Rechecking eligibility in the sweep instead of an owner record.** A recheck cannot tell the planned item
  from an eligible replacement that was renamed in. The binding is gone once the #178 token has been used
  (Codex, intent review).
- **Signal probe (`kill(pid, 0)` → `ESRCH`) as proof of death.** PID reuse leaves dead claims stranded. The
  repo already reads the start time from `/proc`.
- **Clearing the active marker with an identity check.** The marker is an empty file with no identity to
  check against. Leaving it to `sweepActive` is enough (see O7).
- **Claiming every file and filtering afterwards.** That hides valid batches, previews and tokens from live
  readers.
- **`renameat2(RENAME_NOREPLACE)` through a native addon or a `mv --no-clobber` child.** That adds a new
  dependency or a process per item. The approved decision accepts the empty-folder window.

## Risks

- **Older claims stay.** After the upgrade, `.pruning-*` folders from older versions are no longer deleted,
  only reported. There may be some on p620, razer or p510, and the owner removes them by hand. Not yet
  checked on any host.
- **Non-Linux hosts.** `ownerState` is `unknown` there, so a crashed pass's claims stay until they are
  removed by hand or the pass abandons them. All of today's hosts run Linux.
- **More work per prune.** The daily prune does about six more file operations for each expired batch or
  preview file. Files that are not expired cost what they cost today.
- **A new state folder.** `prune-owners/` is new in the state directory. No list of known state folders
  was found in `src/doctor.ts`, and the plan confirms that.
- **Marker cleanup timing.** An active marker of a pruned run now waits for the next reconcile (at server
  start). It is harmless meanwhile (see O7).
- **The nixos_config herdr patch touches `src/runs.ts`.** A bump after this merge may need its hunks redone.

## Verification

Each heavy test below fails on `main` first and passes after the change. The failing run is recorded as the
plan's `red:` evidence.

- **O1.** In `test/runs.test.ts`, a second pass runs while the first is paused:
  - a confirmed prune paused in `afterClaim`, then in `afterCheck`, then in `afterCommit`, while an
    automatic prune runs. The claim survives, and the confirmed prune then finishes as it would alone;
  - an automatic prune of a batch file paused in `afterClaim`, while a second automatic prune runs.
  - The `main` failure is the leftover rule deleting the paused confirmed claim.
- **O2.**
  - A confirmed prune whose second item fails its recheck deletes nothing and puts every claim back.
  - Seeded kill states, for both passes:
    - uncommitted: the sweep puts the claim back (`runs/`, `batches/`) or deletes it (single-use stores);
    - committed, including a token whose deletes were only partly done: the sweep deletes the rest.
  - An abandoned claim of the live test process is resolved by the next sweep once its path is free.
- **O3.** Sweep tests with these owner records:
  - absent, where the claim still exists (reported), and where another pass removed the claim during
    `afterObserve` (silent);
  - malformed JSON, and an unreadable `owner.json` (mode 0000, and a symlink);
  - `start_time: null`;
  - a pid with a different start time (`gone`, so acted on);
  - the test's own process (`alive`, so silent).

  Only the `gone` and abandoned cases are acted on. The unknown and unreadable cases are reported.
- **O4.**
  - `putBackDir` with an empty folder at the path, and with a non-empty one, through both callers
    (`pruneConfirmed` rollback and the automatic recheck): the claim is kept and reported, and the folder is
    untouched.
  - `putBackFile` with a file at the path: the same.
  - Seeded crash states: both names as hard links to one inode gives one name left; a consumed cleanup
    token with its claim still present stays consumed.
  - On `main`, the empty-folder case fails through the bare rename.
- **O5.**
  - A batch file replaced with a non-expired one between the read and the unlink. On `main` the test clock
    makes the swap; after the change it is a hook. The replacement is kept, and on `main` it is deleted.
  - A symlink at the path whose target is an expired preview: the symlink is never claimed or followed, and
    the target is untouched.
  - The same for a config preview and a cleanup preview.
  - An unexpired cleanup token is never renamed during a prune: `useCleanupToken` succeeds while a prune
    runs.
- **O6.** A batch with one member under another live pass's claim:
  - with `runs/<member>` missing;
  - with a final run at `runs/<member>`;
  - with the claim put back between steps 1 and 2.

  The automatic prune keeps the batch in all three cases.
- **O7.** A pruner is paused right after it deletes a claim. A run with the same id then creates its
  folder and active marker. The marker survives. On `main` the by-id `clearActive` removes it.
- **O8.** The tests above, plus:
  - a replacement placed before the claim and, in a separate case, after it, for both passes;
  - two sweeps interleaved through `afterObserve` over the same dead owners: every claim is resolved once,
    nothing else is touched, and nothing is reported in error.
- **All.** `npm run check` (lint, both typechecks, `node --test`) passes.
