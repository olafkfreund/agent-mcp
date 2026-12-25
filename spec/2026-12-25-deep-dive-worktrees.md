---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-worktrees.md
---

# Spec: created worktrees are cleaned up safely, visibly and without side effects

Line numbers are at 5b0a273. `W` is `src/worktrees.ts`, `P` is `src/worktree-patches.ts`.

## Design

### A journal for every confirm (O1)

- The journal block (`W:1048-1077`) runs whenever the confirm holds a removal or a drop. Checking, capturing and comparing
  stay limited to dirty worktrees. The journal's format does not change, and recovery already handles `remove` (restore the
  record, or discard it once the worktree is gone) and `drop`.
- After a confirm without dirty worktrees that left no claim and no lock, `journal.json` is unlinked and the empty folder
  removed with `rmdir`. Nothing is deleted recursively. A confirm with patches keeps its folder and `done` marker as today.
- The rule "state directory inside a worktree" (`W:991-997`) applies to every removal. The preview applies it too: a clean
  worktree that holds the patches folder is kept. For dirty worktrees the rule still covers the whole batch.
- When a confirm stops with an error after records were moved, the command says so and asks for a new preview, instead of
  "could not read the worktree records" (`src/commands.ts:626`).

### What the preview keeps (O2, O3)

| Found | Reason shown | Where |
|---|---|---|
| the path cannot be read (any error but "does not exist") | `path unreadable` | preview |
| `<gitDir>/locked` exists | `locked` | preview, clean and dirty |
| `<gitDir>/modules` exists, or the index has a submodule entry whose folder holds a `.git` | `submodules` | preview, clean |
| `git worktree list` names an existing path inside the worktree | `nested repository` | preview, and `recheck()` right before a clean removal |

The lock and submodule rules are git's own, so they only turn a failing removal into a kept one. A removal that git still
refuses reports the first line of git's message after `git worktree remove failed`, escaped like the names of ignored files
and cut at 200 characters: it can hold a lock reason that the child wrote.

### What agent-mcp placed (O4)

The record gets an optional field, written once the copies and links exist:

```ts
type Placed = { path: string; link?: string; sha256?: string }; // exactly one of link (target) and sha256 (copy)
```

- The first write of the record holds `placed: []`, the second the real list. A crash in between therefore treats the files
  as foreign.
- A record with an invalid `placed` is ignored, like any other invalid record. Each path must pass the check that
  configured entries pass (`safeRelative()`, `src/config.ts:165`): relative, never above the worktree, never git's folder.
- An entry is **untouched** when its parent folder is a real folder of the worktree and it is still a link to the recorded
  target, or a regular file with the recorded hash. Any error means "not untouched".

| Case | Today | New |
|---|---|---|
| untouched link that git shows as untracked, nothing else changed | kept forever | clean: the link is unlinked right before `git worktree remove`, and put back if git refuses |
| untouched copy or link, ignored, with `--include-dirty` | kept (`ignored files`) | left out of the refusal and of both sides of the comparison |
| copy the child changed, ignored, clean path | removed, not mentioned | removed as today (#190), but named in the preview |
| copy the child changed, ignored, `--include-dirty` | kept | kept |
| record without `placed` | config lists | config lists, for the preview's wording only |

The journal of a dirty removal carries `placed`, because recovery repeats the comparison. An older version ignores the field,
finds `ignored files`, and moves the worktree back.

### Cheaper preview of dirty worktrees (O5)

- `capture()` reads each diff through a pipe limited to the cap and writes the file afterwards. Overflow gives `too large to
  save`; other failures keep `work can't be saved exactly`.
- `scanTrees(paths)` walks `/proc` once and answers per path; `scanTree(path)` becomes a call with one path. The preview
  scans at most once, when the first dirty worktree needs it. The confirm still scans per worktree, right before each move
  and removal. `cleanWorktrees()` takes the scan as an optional parameter, so that a test can count the calls.

### Worktrees without a record (O6)

After the recorded worktrees, the preview looks at `<root>/<repo>/agent/*`. A real folder with a `.git` file, whose name does
not start with a dot, is listed as `kept` when no valid record names it:

- a claim without a journal folder (left by an older version): the claim's path, and how to move it back;
- otherwise: `no record; check it and remove it by hand`.

A claim whose journal folder exists is not listed again, because the journal's own line covers it. No token item is ever made.

### Merged into another branch (O7)

When `base_ref` is missing or no longer resolves, and the branch has commits, the worktree counts as merged if
`git for-each-ref --contains <branch> refs/heads refs/remotes` names a ref outside `refs/heads/agent/` whose name has no
`/agent/` part under `refs/remotes/`. The confirm repeats the test under its lock. No commit can be lost: another branch holds
them, and `git branch -d` still keeps the branch unless git itself sees it as merged.

### JSON preview (O8)

`worktree clean --json` prints `{"entries":[…],"token":"<id>"|null}`. An entry has `path`, `outcome`, `why`, and for a recorded
worktree `run_id`, `branch` and `created_at`. `cleanWorktrees()` adds these three only when asked (`detail: true`), so the
text preview and what other callers get do not change. Control and format characters are written as `\uXXXX`, which a JSON
parser turns back. The token's items are not printed. With `--confirm` it is a usage error.

### Snapshots outside the repository (O9)

Both snapshots of a run use one object folder, `<run folder>/objects` (0700), through `GIT_OBJECT_DIRECTORY`, with the
repository's store as the alternate and `core.looseCompression=0`. The two diffs that read the trees (`changedFiles` and the
one in `finish()`) get the same environment. `finish()` deletes the folder after the diff; a failed delete never fails the
run. A server that dies leaves it in the run's folder, which `runs prune` removes. A repository whose path holds a control
character keeps today's behaviour, because git cannot read such a path from the environment variable.

### Review text (O10)

`reviewDiff()` lists the untracked names for `base:` as for `uncommitted`, within the same 200,000-character limit.

## Decisions

Made for the owner, always the most careful reasonable choice:

1. An independent clone in an ignored folder is still removed with it, as #190 decided. Finding one needs a walk through every
   ignored folder. The docs say so; the preview names the folder.
2. A changed copy is recognised by its hash, not by comparing with today's source, which may have changed for other reasons.
   The hash of a file such as `.env` is stored in the record (0600, in a 0700 folder).
3. Squash merges are still not detected: `spec/2026-12-03-34-worktree-lifecycle.md:209-210` rejected it.
4. The confirm's scans of `/proc` are not merged. One second per worktree buys the check right before each removal.
5. Worktrees without a record are shown, not recorded earlier: decision 2 of the #34 plan stands, since the marker in the
   record can exist only after `git worktree add`.
6. A cleanup now needs a little free space in the state directory for its journal. Without it, nothing is removed.
7. Old specs are not edited. This one replaces six of their rules:
   - `spec/2026-12-16-139-agy-review-diff.md:25-31`, on untracked names for `base:`;
   - decision A2 of `spec/2026-11-30-1-agent-mcp.md:428-432`, on where snapshot objects go;
   - `spec/2026-12-18-182-dirty-worktree-patches.md:18,45`, the refusal of ignored files, for untouched placed files;
   - the same spec, lines 48-49 ("streams stdout to files"), for the two patches, which now pass through a limited pipe (O5);
   - rule 3 of `spec/2026-12-03-34-worktree-lifecycle.md:158-160` ("Merged"), for a base that is missing or gone (O7);
   - O3 of `plan/2026-12-19-190-ignored-only-trees.md:37` ("what `--confirm` removes does not change"), for a worktree that
     holds another one (O2), and its use of today's config lists, for records that say what was placed (O4).
8. Two steps got a higher tier than their size suggests: the record of what was placed (a hash of each copied file, and the
   base for what O4 removes), and the cheaper preview (it rewrites the process check and the patch writer that a forced
   removal relies on).

## Alternatives rejected

- Refusing to create a worktree when a link is not ignored: `run_start` would fail for everyone with `node_modules/` in
  `.gitignore`.
- Hiding the link from git through `info/exclude`: that file belongs to the whole repository.
- `git worktree remove --force` for a worktree with only a placed link: it would also delete anything saved in the last moment.
- Scanning `/proc` once for a whole confirm: the check would be stale for the later worktrees.
- Refusing large untracked files by size before the diff: compressible files that can be saved today would be kept.
- Snapshot objects in `/tmp`: often in memory, and left behind by a crash.

## Risks

- **Unlinking a placed link** is a new deletion. It touches only a link whose target was just compared, and `unlink` cannot
  remove a folder. The short window between check and removal, already in the docs, applies.
- **O7** offers more worktrees. They are clean, previewed and confirmed one by one.
- **O4 with `--include-dirty`** offers worktrees that were always refused. Everything not in the patches is an untouched copy.
- **O9:** a repository with much untracked data is hashed and written again for each run, instead of once. The state
  directory needs room for it during the run; without room the run fails with `preflight_failed` before its backend starts.
- **O5** saves disk writes but little time for one huge file: git compresses it before the first byte (measured: 2.1 s
  instead of 2.5 s for 100 MiB).
- A cleanup interrupted after the removal but before `git branch -d` leaves the branch, as a dropped record does.

## Verification

Throwaway repositories only. Each test of a kept worktree also reads the file that would have been lost.

- O1: kill a clean-only confirm at three points; the next preview offers the recovery and the confirm restores every record.
  A normal confirm leaves no journal folder.
- O2: an uncommitted file in a nested worktree survives, when it exists at the preview and when it is added after it.
- O3: a bad record beside good ones; a git lock; a submodule; git's message in the failure.
- O4: each row of the table above, and a kill during a dirty removal with a placed copy.
- O5: git never writes a patch to a file (a `git` wrapper in the test logs a call whose output is a regular file; the
  temporary file is deleted today too, so its absence afterwards proves nothing); the process scan runs once for two
  dirty worktrees.
- O6: a worktree without a record, a stranded claim, and a claim with a journal.
- O7: base given as a commit and base deleted, each contained in another branch; only in another `agent/` branch or its own
  remote branch: kept.
- O8: the parsed JSON equals the text preview, and its token works; a path with format characters is escaped in the raw
  output.
- O9: `.git/objects` is the same before and after a run, and the result still lists the new file and has the diff.
- O10: `base:` names a new file without its content.
