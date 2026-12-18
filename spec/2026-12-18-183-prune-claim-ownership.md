---
status: draft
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
`rename` within one folder, as today). The `<uuid>` now names an owner record:

```text
<stateDir>/prune-owners/<uuid>/owner.json   { pid, start_time, created_at }   (written once)
<stateDir>/prune-owners/<uuid>/committed    empty; its presence means "delete" (created with flag wx)
```

- **Creation is atomic.** `mkdir prune-owners/.new-<uuid>`, write `owner.json` (`wx`, mode 0600), then
  `rename` the folder to `prune-owners/<uuid>`. No claim with that uuid exists until the rename is done, so
  a claim whose uuid has no owner folder comes from an older version. `start_time` comes from
  `processIdentity(process.pid)` (`src/policy.ts:24`). Where that is undefined (not Linux), the record holds
  `start_time: null`, and `ownerGone` then never proves death: claims are kept, never deleted by another
  pass.
- **Commit.** `writeFile(committed, "", { flag: "wx" })`. The owner writes it only after its checks pass:
  - a confirmed prune (`pruneConfirmed`) has one uuid for the whole token, as today, and commits once,
    after every item passed its recheck. That is the all-or-nothing point;
  - an automatic prune uses a new uuid for each item, so one commit covers exactly one checked claim.
- **Release.** Once every claim of a uuid is deleted or put back, the owner removes `prune-owners/<uuid>`
  (`rm -r`). A claim the owner could not remove or put back keeps its owner record, so a later pass can
  still resolve it.

### Recovery: the claim sweep

`sweepClaims()` replaces the leftover rule at `src/runs.ts:2013-2015`. The automatic prune runs it first. It
looks in `runs/`, `batches/`, `config-previews/` and `cleanup-previews/`, at names that match the claim
pattern only. For each claim, by its uuid:

| Owner record | Owner | Committed | Action |
|---|---|---|---|
| absent | — | — | older version: report, keep |
| unreadable or malformed | — | — | report, keep |
| present | alive (`ownerGone` false) | any | skip, say nothing |
| present | dead (`ownerGone` true) | yes | delete the claim (folder `rm -r`, file `unlink`), then the active-index step below |
| present | dead | no | put back (below); if refused, report and keep |

After the claims, any `prune-owners/<uuid>` or `.new-<uuid>` folder whose owner is dead and that no claim
names any more is removed. One with a live owner, or with an unreadable record, is kept.
Two sweeps at once are safe:
- a dead owner never changes its committed state again;
- `rm`, `unlink` and the put-back each give `ENOENT` when the other sweep finished first, and that counts as
  done.

### Put-back (`src/cleanup.ts`)

- **`putBackFile(claim, path)`.** `link(claim, path)`, which never replaces. On `EEXIST` it compares
  `lstat` of both names: the same `dev`/`ino` means an earlier put-back crashed between `link` and `unlink`,
  so it only unlinks the claim. Anything else is reported as taken. Then `unlink(claim)`. This closes the
  two-names leak, because the sweep re-runs the put-back for a dead, uncommitted owner.
- **`putBackDir(claim, path)`.** `lstat(path)`: on anything but `ENOENT`, the path is reported as taken and
  the claim is kept. On `ENOENT`, `rename(claim, path)`. A comment names the accepted window: an empty folder
  created between the `lstat` and the `rename` is replaced, because Node `fs` has no `RENAME_NOREPLACE`. An
  `ENOTEMPTY` or `ENOTDIR` from the rename keeps the claim.
- `pruneRuns`' bare `rename(claimed, dir)` (`src/runs.ts:2036`) is replaced by `putBackDir`.

### Automatic file prune (`pruneFiles`, O5)

For each `<id>.json` regular file that `readdir` lists:
1. create an owner record;
2. rename the file to `.pruning-<id>-<uuid>.json`;
3. read the claim with `pruneFileBytes` (`O_NOFOLLOW`, regular files only) and parse it;
4. run the store's own `expired` rule on the claim's content;
5. on pass: commit, `unlink`, release. On fail: `putBackFile`, release.

The first `readJson` by path goes. The file is read only once it is claimed. A dry run reads without
claiming, through `pruneFileBytes`.

### Batches with a hidden member (O6)

`batchExpired` takes the claimed folders it can see: for each member, if `runs/<member>` is missing and a
`runs/.pruning-<member>-*` folder exists that this pass does not hold, the batch is not expired. A claim
this pass holds keeps today's rule, which reads its `meta.json` (`src/runs.ts:1941-1945`). Being cautious
costs at most one day: a batch whose member is gone for good, but is still under another pass's claim, goes
at the next prune.

### Active index (O7)

Neither delete path calls `clearActive` by id any more (`src/runs.ts:1880`, `2041`). It calls
`sweepActiveOne(id)` instead, the per-name body of `sweepActive` (`src/runs.ts:2104-2114`) moved into a
method. That clears `active/<id>` only when `runs/<id>` is missing, or holds a final run of that id. A live
replacement keeps its marker. `markActive` already refuses an existing marker (`wx`, `src/run-store.ts:21`),
so the existing sweep's rule stays sound.

### Reporting

- The automatic prune writes one stderr line per kept claim:
  `agent-mcp: prune left <path> in place (<reason>)`.
- `runs prune` (preview) lists the same claims under a new "left in place" heading, after the items. The
  sweep is read-only there. A dry run never deletes or puts back.
- `runs prune --confirm` adds the paths of the claims it keeps to its existing `left` list.
- The token format and the other output lines do not change (intent constraint).

### Test hooks

`pruneConfirmed` already takes `hooks.afterClaim`. `prune` gets `hooks: { afterClaim?, afterCommit? }` the
same way, so tests can pause or throw at each point. A "killed" pruner is simulated by a pass that throws
after its claim or its commit, with its owner record rewritten to a dead identity (a pid with a start time
that doesn't match), which is what `ownerGone` sees after a real kill.

## Alternatives rejected

- **A lock file per state directory.** A crash leaves it held, which the intent forbids. Breaking stale
  locks needs the same owner proof anyway.
- **Owner data in the claim name** (`.pruning-<id>-<pid>-<start>-<uuid>`). It can't carry the committed
  state without a second rename, and a rename that adds the commit can race a sweep that reads the old name.
- **One owner file rewritten in place** (temp file plus rename) for its state. That adds temp-file leftovers
  and a read-modify-write. The `committed` marker made with `wx` is one atomic step.
- **Rechecking eligibility in the sweep instead of an owner record.** Codex's review showed a recheck can't
  tell the planned item from an eligible replacement that was renamed in. The binding is gone once the
  #178 token has been used.
- **Signal probe (`kill(pid, 0)` → `ESRCH`) as proof of death.** PID reuse leaves dead claims stranded, and
  the repo already has `ownerGone` with start time.
- **`renameat2(RENAME_NOREPLACE)` through a native addon or a `mv --no-clobber` child process.** That's a new
  dependency or a process per item. The approved decision accepts the empty-folder window.

## Risks

- **Behaviour change on every host.** After the upgrade, `.pruning-*` folders from older versions are no
  longer deleted. They stay and are reported. There may be some on p620, razer or p510, and the owner then
  removes them by hand. I haven't checked any host.
- **A store on a non-Linux host.** `ownerGone` never proves death there, so a crashed pass's claims stay
  until removed by hand. Today's hosts are all Linux.
- **The server's daily prune gets more file operations:** about five more per batch or preview file. That's
  small at today's store sizes.
- **`prune-owners/` is a new folder in the state directory.** `agent-mcp doctor` and the state-dir
  permission checks must accept it. No list of known state folders was found in `src/doctor.ts`; the plan
  confirms that.
- **The nixos_config herdr patch touches `src/runs.ts`.** A bump after this merge may need the patch's hunks
  redone (see memory: nixos herdr patch).

## Verification

- O1: tests in `test/runs.test.ts`:
  - a confirmed prune paused in `afterClaim` while an automatic prune runs: the claim is still there and
    the run is not deleted;
  - the same with the pause in a new `afterCommit` hook;
  - the same for a batch file, with an automatic prune paused while a second automatic prune runs.
- O2: tests:
  - a confirmed prune whose second item fails its recheck: no item is deleted, and every claim is put back;
  - a dead uncommitted owner: the sweep puts its claim back;
  - a dead committed owner: the sweep deletes its claim.
- O3: tests of the sweep, with these owner records:
  - absent;
  - malformed JSON;
  - `start_time: null`;
  - a live pid with a different start time (proven dead);
  - the current process (alive).

  Only the proven-dead cases are acted on, and the rest are reported.
- O4: tests:
  - `putBackDir` with an empty folder at the path: the claim is kept and reported, and the folder is
    untouched;
  - with a non-empty folder at the path: the same;
  - `putBackFile` with a file at the path: the same;
  - `putBackFile` after a simulated crash, where both names are hard links to one inode: the claim is
    unlinked and the file stays.
- O5: tests:
  - an automatic prune where a batch file is replaced with a non-expired one after `readdir` and before the
    claim: the replacement is kept;
  - the same with a symlink in its place: the symlink is put back, not followed;
  - the same for a config preview and a cleanup preview.
- O6: test: a batch with one member under another live pass's claim, and `runs/<member>` missing. The
  automatic prune keeps the batch.
- O7: test: a run is pruned while a run with the same id that is not final sits at the path. Its
  `active/<id>` stays.
- O8: the tests above, plus:
  - a replacement placed before the claim and, in a separate case, after it, for both passes;
  - two sweeps at once (`Promise.all`) over the same dead owners: every claim is resolved once and nothing
    else is touched.
- All: `npm run check` (lint, both typechecks, `node --test`) passes. A test fails on `main` for each of O1, O4 (empty folder), O5,
  O6 and O7 before the fix, and that is recorded as the plan's heavy-step `red:` evidence.
