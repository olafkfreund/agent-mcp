---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
spec: spec/2026-12-25-deep-dive-worktrees.md
tiers:
  1: "heavy — data loss and recovery: every confirm moves records"
  2: "standard — preview-only refusals with regression tests"
  3: "heavy — decides what a removal deletes"
  4: "heavy — the record's format, a hash of each copied secret file, and the base for what steps 5 and 6 remove"
  5: "heavy — a new deletion on the clean path"
  6: "heavy — removes with force after leaving files out of the comparison"
  7: "heavy — rewrites the process check and the patch writer that the forced removal relies on"
  8: "standard — new preview lines, never a token item"
  9: "heavy — makes more worktrees removable"
  10: "standard — a new output format for an existing preview"
  11: "heavy — every run's snapshot and verdict, and copies of possibly secret files"
  12: "light — one condition with an existing check"
  13: "light — changelog entries"
reviewers:
  - codex   # the diff; the code deletes files
files:
  - intent/2026-12-25-deep-dive-worktrees.md
  - spec/2026-12-25-deep-dive-worktrees.md
  - plan/2026-12-25-deep-dive-worktrees.md
  - src/worktrees.ts
  - src/worktree-patches.ts
  - src/process-scan.ts
  - src/commands.ts
  - src/policy.ts        # snapshot() and one new helper
  - src/runs.ts          # Run, execute() and finish()
  - src/diff.ts
  - test/worktrees.test.ts
  - test/worktree-patches.test.ts
  - test/process-scan.test.ts
  - test/cli.test.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - test/diff.test.ts
  - docs/tools.md
  - docs/security.md
  - docs/config.md
  - docs/onboarding.md
  - CHANGELOG.md
dependencies: []
---

# Plan: created worktrees are cleaned up safely, visibly and without side effects

Line numbers are at 5b0a273. `W` is `src/worktrees.ts`, `P` is `src/worktree-patches.ts`. An item in brackets, such as
`[worktrees:0]`, is the review item a step covers.

## Decisions carried from the spec

- **Every doubt keeps the worktree.** No check is removed. The clean path never uses `--force`, and cleanup never uses `git branch -D`.
- **Journal:** every confirm with a removal or a drop writes one. Its format changes only by an optional `placed` (step 6).
- **`Placed`** is `{ path, link? , sha256? }` with exactly one of `link` (the target) and `sha256` (a copy). `path` must pass
  `safeRelative()` (`src/config.ts:165`), as every configured entry does. An entry is *untouched* when its parent is a real
  folder of the worktree and it still has that target or hash; any error means it is not.
- **Records without `placed`** use today's config lists, only for the wording of the preview. They never make a link removable.
- **Changed copies** go with a clean worktree as today (#190), but are now named; `--include-dirty` keeps them.
- **Independent clones** in ignored folders are still removed with the folder (#190). Docs only.
- **`/proc` scans** are shared in the preview only. The confirm scans per worktree, right before each move and removal.
- **Merged elsewhere** counts only when `base_ref` is missing or no longer resolves. Squash merges stay undetected (#34 spec).
- **Worktrees without a record** are listed as `kept` and never become token items.
- **Snapshot objects** go to `<runDir>/objects`, one folder for both snapshots, deleted in `finish()`. A repository whose
  path holds a control character keeps today's behaviour.
- **JSON preview:** the extra keys are added only when `cleanWorktrees()` is asked for them, so the text preview and its
  compatibility test (`test/worktrees.test.ts:965-987`) stay byte-equal.
- **Old specs** are not edited; the spec lists the six rules it replaces (decision 7).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 An interrupted cleanup is listed and restored | tests of step 1: kill at `afterJournal`, `afterClaim` and `afterCheck`; no journal folder after a normal confirm | pre-merge |
| O2 A worktree holding another one is kept | tests of step 3: nested before the preview, and added after it; the unsaved file is still there | pre-merge |
| O3 A problem keeps only its own worktree and is explained | tests of step 2: ENOTDIR record beside a good one, git lock, submodule, git's message | pre-merge |
| O4 Placed, unchanged files never keep a worktree | tests of steps 4, 5 and 6: untouched and changed links and copies, old records, recovery | pre-merge |
| O5 The dirty preview is bounded | tests of step 7: git never writes a patch to a file; one scan for two dirty worktrees | pre-merge |
| O6 Unrecorded worktrees are listed, never offered | tests of step 8 | pre-merge |
| O7 Merged elsewhere counts when the base is gone | tests of step 9, with the kept cases | pre-merge |
| O8 The preview is available as JSON | CLI test of step 10 | pre-merge |
| O9 A run adds no object to the repository | tests of step 11 in `test/policy.test.ts` and `test/runs.test.ts` | pre-merge |
| O10 A base review names untracked files | test of step 12 | pre-merge |

## Steps

Write the named test first and see it fail. All tests run with throwaway repositories and state directories. Run only the
step's check command, not the whole suite; the machine is shared. While working on a step, `--test-name-pattern` narrows a
run; the step's check is the whole file.

Steps 1 to 10 edit the same functions in `src/worktrees.ts` and the same test file: one implementer does them in this
order. `Deps: none` there means only that the step needs no earlier step's code. Steps 11 and 12 touch other files; they
share `src/diff.ts`, so do them one after the other.

1. `W:987-998`, `W:1048-1077`, `W:1226-1227`, `W:475-489`, `src/commands.ts:604,624-628`: a journal for every confirm
   [worktrees:0].
   - Change `if (dirty.length)` at `W:1048` to `if (removals.length || drops.length)`. The `for (const item of dirty)` capture
     loop stays as it is. Line 1076 passes `(dirty[0] ?? removals[0] ?? drops[0]).run_id`.
   - At `W:988`, keep the marker check for dirty items only, and run the "state directory inside a worktree" loop for all
     removals. In `cleanWorktrees()`, resolve `patchesDir(stateDir)` for every preview. Keep the batch rule for dirty
     worktrees; a clean worktree that itself holds the folder is `kept (state directory inside a worktree)`.
   - At the end (`W:1227`), under today's condition (`created`, no claim left, no lock left): with dirty items publish `done`
     as today. Without them, `unlink` `journal.json` and `rmdir` the folder; ignore an error, because recovery finishes such
     a journal. With a claim or a lock left, the journal stays open, as today.
   - In `commands.ts`, an error thrown by `cleanConfirmed()` prints `cleanup stopped part-way; run "agent-mcp worktree clean"
     again to recover`, exit 1. Errors before it keep today's text.
   - Test first (`test/worktrees.test.ts`, next to `:1241`): three clean worktrees, a child killed at `afterJournal`,
     `afterClaim` and `afterCheck`; the preview gives one `recover` item and three `would recover` lines; the confirm restores
     all three records, the worktrees exist, and the next preview offers them again. Also: a batch with only a drop; a normal
     confirm leaves no `confirm-*` folder; an ignored state directory inside a clean worktree is kept by the preview and refused by the confirm.
   → verify by `node --test test/worktrees.test.ts`
   Deps: none
   Traps: an empty token must create nothing. `openJournals()` ignores a folder without `journal.json`, so unlink that file
   first. Never use a recursive delete there. The refusal at `W:983` already removes a journal that claimed nothing.
   `resolvedParent()` creates nothing, and the preview must not either (`test/worktrees.test.ts:501`,
   `test/cli.test.ts:1576`). The empty `worktree-patches/` folder stays after a confirm.
   Docs: `docs/tools.md:754` (any unfinished cleanup, not only `--include-dirty`), `docs/security.md:179`.
2. `W:577-641` (`previewOne`), `W:1197-1204`, `P:67-78`: refusals the preview can see [worktrees:7, worktrees:5].
   - Wrap `exists(path)` and `dropEligible()` (`W:582-589`): any error gives `kept (path unreadable)`.
   - New function `gitRefuses(path, gitDir, commonDir)`: `locked` when `<gitDir>/locked` exists; `submodules` when
     `<gitDir>/modules` exists, or the index has a `160000` entry whose folder holds a `.git` (git's own two tests). For the
     second, export a function from `P`, next to `hiddenIndexEdits()` and built like it: `run()` with `ls-files -s -z`, read
     as bytes. Call `gitRefuses()` after `removalReason()` on the clean path (`W:625`) and on the dirty path before
     `previewDirty()`, there for `locked` only.
   - The catch at `W:1200` adds the first line of the error's `stderr` (set by `execFile`) after
     `git worktree remove failed: `, passed through `terminalSafe()` (`W:540`) and cut at 200 characters. Without a line,
     the reason is today's text.
   - Test first: a record whose path lies below a regular file, beside a removable worktree; `git worktree lock`; a populated
     submodule; a lock taken in `afterCheck` gives a failure that contains `locked`.
   → verify by `node --test test/worktrees.test.ts`
   Deps: none
   Traps: worktrees kept for another reason must keep that reason (`O1_EXPECTED`, `test/worktrees.test.ts:965`), so call the
   new function last. Git's line can hold a lock reason, which the child chooses, and `printable()`
   (`src/commands.ts:617`) leaves newlines and some format characters: hence the first line and `terminalSafe()`. Do not
   print it elsewhere. A local submodule in a test needs `-c protocol.file.allow=always`. Do not list the index with
   `probe()`: it reads at most 1 MiB (the `execFile` default), which the index of a repository with about 12,000 files
   exceeds, and every clean worktree there would become `kept (git error)`. `run()` in `P` reads 64 MiB.
   Docs: `docs/tools.md:720`, the list of what is kept.
3. `W:410-433` (`recheck`), `W:624-626`: keep a worktree that holds another one [worktrees:1].
   - New function `holdsWorktree(path, commonDir)`: `probe(commonDir, ["worktree", "list", "--porcelain", "-z"])`; true when a
     `worktree <p>` line has an existing `p` for which `inside(path, p)` or `inside(path, realpath(p))` holds.
   - `previewOne` (clean path) returns `kept("nested repository")`. `recheck()` returns the same in its branch without
     `compareContent`.
   - Test first: `.claude/` ignored, `git worktree add .claude/worktrees/sub` with `unsaved.txt`; the preview keeps the outer
     worktree. Second test: add it in the `afterCheck` hook; the confirm reports the failure, restores the record, and the file is there.
   → verify by `node --test test/worktrees.test.ts`
   Deps: none
   Traps: an error from git must keep the worktree, never count as "none". The dirty path already refuses any `.git` below the
   root (`P:88`), and after a move the registered paths no longer match, so do not add the check there.
   Docs: `docs/tools.md:720`; `docs/security.md:195-199`, including that an independent clone, or a worktree of another
   repository, in an ignored folder is not detected and goes with it.
4. `W:15-25`, `W:240-256`, `W:332-345`, `W:546-575`, `W:626`, `P:42`: the record says what was placed [worktrees:10, first half].
   - `P`: export `Placed` and `untouched(tree, placed): Promise<string[]>`; export `digest()`.
   - `createWorktree()`: write the record with `placed: []`; after the copies and links, build the list (`readlink` for a link,
     else `digest`) and write the record again when it is not empty. `Created.placed` stays `string[]` (used at `src/runs.ts:930`).
   - `parseRecordBytes()`: `placed` is optional; if present, an array whose entries have a `path` that passes
     `safeRelative()` (`src/config.ts:165`: relative, no `..`, not git's folder) and has no NUL, and exactly one of an
     absolute `link` without NUL and a 64-digit `sha256`. Otherwise the record is invalid.
   - `ignoredWhy()` gets `untouched(...)` when the record has `placed`, else the config lists.
   - Test first: a copy placed, then `copy: []` in the config: no `ignored` note. The child edits the copy: `1 ignored: .env`. A
     record without `placed` behaves as before. An entry with `../x` makes the record invalid and the worktree stays.
   → verify by `node --test test/worktrees.test.ts`
   Deps: none
   Traps: update the exact record at `test/worktrees.test.ts:61`. The `#190` tests (`:990-1035`) write `.env` by hand into a
   worktree where nothing was placed: let their helper delete `placed` from the record before its first preview, so they
   cover old records. The second write must happen inside the `try`, so that a failure rolls back. A token binds the
   record's bytes; nothing else may rewrite a record. Read the link and the hash from the worktree, after the loops.
   Docs: `docs/security.md:171,184-186` (the record holds a hash of each copy; a changed copy is named), `docs/onboarding.md:496-500`.
5. `W:404-433`, `W:607`, `W:1027`, `W:1191-1204`: a placed link that git does not ignore [worktrees:2].
   - Replace `isWorktreeClean(path)` by `placedLinks(path, placed?)`: returns `undefined` for a dirty worktree, else the links to
     unlink. Without recorded links it runs today's command. With them it runs `status --porcelain -z --untracked-files=all`
     and accepts only lines equal to `?? <entry>` for an untouched link.
   - `recheck()` takes `placed` with the record. In the clean removal loop, after `recheck()` passes, ask `placedLinks()`
     again, `unlink` each, then run `git worktree remove`. If git refuses, put each link back with `symlink` and restore the claim; a link
     that cannot be put back is named in the failure.
   - Test first: `.gitignore` with `linked/`, `symlink: ["linked", "web/linked"]`: previewed as `would remove`, removed, and the
     source folder still has its files. Kept as `uncommitted changes`: the link points elsewhere; it was replaced by a file; one more
     untracked file exists; the record has no `placed`. A `git worktree lock` in `afterCheck`: the link is back.
   → verify by `node --test test/worktrees.test.ts`
   Deps: 4
   Traps: never unlink something `git status` did not list in that same call. Do not name the test's folder `node_modules`: a user's global excludes file can hide it
   (it does on this machine), and the test would pass for the wrong reason. Never follow the link when deleting.
   `--untracked-files=all` lists every file of an untracked folder, and `probe()` reads at most 1 MiB: an output above that
   (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) means a dirty worktree, never `git error`, or `--include-dirty` could no longer
   reach such a worktree. Test it: a recorded link and an untracked folder with enough files to pass 1 MiB of names
   (about 4,500 names of 240 characters) is `kept (uncommitted changes)`.
   Docs: `docs/config.md:478-481`: a pattern with a trailing slash does not match a link; write it without the slash, or the
   child can commit the link. `docs/tools.md:720`.
6. `P:80-93` (`refusals`), `P:146-188` (`inventory`, `compare`), `W:410-433`, `W:518-537`, `W:643-655`, `W:706`, `W:950`,
   `W:1064-1071`, `W:1111`: `--include-dirty` with placed files [worktrees:3].
   - `refusals()` and `compare()` get an optional last parameter `placed: Placed[] = []`. `refusals()` drops the names of
     untouched entries from the ignored listing and refuses when any name is left. `compare()` removes the untouched entries
     that the ignored listing names from both inventories before the size and content check.
   - Pass the record's `placed` at every call. Add optional `placed` to `journalRemoval`, write it into the journal, and pass it in `recoveryAction()`.
   - Test first: `copy: [".env"]`, `symlink: ["node_modules"]` (both ignored) and one untracked file: `would remove (dirty)`, the
     confirm removes it and the patches hold only the untracked file. An edited `.env`: `kept (ignored files)`. `.env` edited
     in `afterMove`: moved back, the edit is there. A kill at `afterRemoving`, then recovery with and without an edited copy.
   → verify by `node --test test/worktrees.test.ts test/worktree-patches.test.ts`
   Deps: 4, 5 (both change `recheck()`)
   Traps: compare names as raw bytes, like the rest of `P`. A link that is *not* ignored is in the patch and must stay in both
   inventories. A placed link replaced by a folder lists other names and must refuse. Old journals have no `placed`: recovery then behaves as today.
   Recovery also compares folders (`P:148-153`): a folder that exists only to hold a placed entry fails that comparison,
   and the worktree is moved back. Leave it so.
   Docs: `docs/tools.md:740-745`, `docs/security.md:195-197`.
7. `P:13-21`, `P:128-143`, `src/process-scan.ts:64-167`, `W:462-491`, `W:517-524`: a cheaper dirty preview
   [worktrees:4, performance:8; of worktrees:6 only the scan of several paths, used by the preview].
   - `run()` gets a limit for `maxBuffer`; when one is given, `error.code === "ENOBUFS"` throws `too large to save`. `save()` runs the diff through the pipe with
     the cap as the limit, then writes the buffer.
   - Add `scanTrees(paths, opts)`, returning a `Map<string, ScanTreeResult>` from one walk; `scanTree()` calls it with one path.
     A path that cannot be resolved is `cannot check processes` alone. An error in the walk applies to every path not yet
     found in use. Stop early only when every path is decided.
   - `cleanWorktrees()` hands `previewDirty()` a function that scans all listed paths on its first call and reuses the answer.
     It takes the scan as an optional parameter, `scan = scanTrees`, so that a test can count the calls.
   - Test first (`test/worktree-patches.test.ts`): let the fixture's `git` wrapper (`:19`) append a line to a log when its
     standard output is a regular file (`[ -f /dev/stdout ]`). With a cap of 1,000 bytes and a larger random file,
     `capture()` throws `too large to save` and the log is empty; today it has two lines. A patch of exactly the cap passes.
   - Test first (`test/process-scan.test.ts`): `scanTrees()` with three paths (free, in use, missing) gives three different
     answers, and the same with a fake `procRoot` that has an unreadable process entry.
   - Test first (`test/worktrees.test.ts`): two dirty worktrees, `includeDirty` and a counting `scan`: one call that names
     both paths, and both are `would remove (dirty)`.
   → verify by `node --test test/worktree-patches.test.ts test/process-scan.test.ts test/worktrees.test.ts`
   Deps: 6 (same functions)
   Traps: `recheck()` (`W:419`) and `checkDirty()` (`W:952`) keep one scan per worktree. The other callers of `run()` keep
   `work can't be saved exactly`. Do not promise speed for one huge file: git compresses it before it writes. The existing
   test of the cap (`test/worktree-patches.test.ts:157`) passes before and after, because the temporary file is deleted
   today too: only the wrapper's log shows the change. The fourteen `scanTree` tests must pass unchanged.
   Docs: `docs/tools.md:740-745`: the preview scans once, the confirm before each removal.
8. New function in `W`, called at the end of `cleanWorktrees()` (`W:490`): worktrees without a record
   [gap-crash-recovery-e2e:2].
   - `unrecorded(stateDir, config, entries)`: read `<id>.json` and `.pruning-<id>-<uuid>.json` in the records folder with
     `readRecordFile()`. Walk `<root>/<repo>/agent/<name>`: real folders only, no name that starts with a dot, and `.git` must be a regular file.
   - Skip a path that a valid record names, that is in `entries`, or whose claim has a `confirm-<uuid>` folder. A claim without that folder gives
     `cleanup was interrupted; if none is running, move <claim> back to <id>.json and preview again`. Anything else gives
     `no record; check it and remove it by hand`.
   - Test first: change `test/worktrees.test.ts:298-324` so that the manual worktree and the one with a broken record are listed
     as `kept (no record…)`, make no item, and still exist after a confirm. Add the stranded claim, and the claim with a journal (`:1123` must pass unchanged).
   → verify by `node --test test/worktrees.test.ts test/cli.test.ts`
   Deps: 1
   Traps: a missing root is normal (no line, no folder created: `test/cli.test.ts:1576`). Any other read error gives one
   `kept (path unreadable)` line for that folder. A run being created right now can appear here, so the text must ask to check first.
   Run ids contain hyphens: in a claim's name the UUID is the last 36 characters before `.json`, as at
   `src/prune-claims.ts:73`. The root is `config.worktrees.root ?? worktreeRoot()`: every test sets `worktrees.root`, so
   that none lists the real folder.
   Docs: `docs/tools.md:716-722`, `docs/security.md:169-173`.
9. `W:435-449` (`removalReason`): merged into another branch [worktrees:9, first check].
   - Only when `commits > 0` and `base_ref` is missing or does not resolve: run `for-each-ref --format=%(refname) --contains
     <head> refs/heads refs/remotes` with `probe()`. Merged when a name is left after dropping `refs/heads/agent/…` and every
     `refs/remotes/…` name that contains `/agent/`.
   - Test first: base given as a commit, then `git branch feature <tip>`: `would remove`; base branch merged into `main` and deleted:
     `would remove`. Kept as `unmerged commits`: only `refs/remotes/origin/agent/…` contains it; only another `agent/` branch contains it; `base_ref`
     still resolves and does not contain it, while `feature` does. A branch without commits is still `recent`.
   → verify by `node --test test/worktrees.test.ts`
   Deps: none
   Traps: this widens what can be removed, so keep every condition. `git branch -d` stays without force: a branch git does not
   see as merged remains (`removed (branch kept)`). The confirm calls the same function under the lock (`W:1028`); do not cache the answer.
   A listing of refs above 1 MiB makes `probe()` fail: the worktree is then `kept (git error)`, which is the safe side; leave it.
   Docs: `docs/tools.md:716-718`.
10. `src/commands.ts:25-30,575-597`, `W:258-262`, `W:484-489`: `worktree clean --json` [worktrees:10, second half].
    - `CleanEntry` gets optional `run_id`, `branch` and `created_at`. `cleanWorktrees()` sets them in the loop over the
      records only when called with `detail: true`, which only `--json` does.
    - `--json` prints `{"entries":[…],"token":<id or null>}` on one line, with characters of the classes `Cc` and `Cf`, U+2028 and U+2029
      written as `\uXXXX` per UTF-16 unit. With `--confirm`: usage error. The text output does not change.
    - Test first (`test/cli.test.ts`, next to `:1624`): the folder of `worktrees.root` has U+202E and U+E0001 in its name, and
      an ignored file has an escape character in its name. The raw output holds none of the three, the parsed entry has the
      real path, the branch and the time, and `--confirm` with its token removes the worktree. Nothing to remove: `"token":null`.
    → verify by `node --test test/cli.test.ts test/worktrees.test.ts`
    Deps: 8
    Traps: without `detail` the entries must stay as they are: the strict comparisons at `test/worktrees.test.ts:812,832,986,1675`
    pass unchanged. The `why` of an entry is escaped before it reaches JSON (`W:574`, `W:736`), so only a path can prove the
    JSON escaping. `terminalSafe()` writes `\u{…}` above U+FFFF, which is not JSON; do not use it on the JSON text. Never
    print the token's items: save the token with `saveCleanupToken()` and print its id. The CLI help lists commands only
    (`src/cli.ts:14`).
    Docs: `docs/tools.md:716`.
11. `src/policy.ts:474-512` (`snapshot`), `src/diff.ts:121-126` (`changedFiles`), `src/runs.ts:200,1220-1221,1382-1410`:
    snapshots outside the repository's object store [performance:0].
    - New function in `policy.ts`, `scratchObjects(cwd, dir)`: `undefined` outside a git work tree; else create `dir` (0700) and
      return `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES`, the latter `JSON.stringify` of
      `git rev-parse --path-format=absolute --git-path objects`, as at `P:123-124`. When that path holds a character below
      U+0020, return `undefined` and create nothing: `JSON.stringify` writes it as `\u00XX`, which git does not read, and
      every run in such a repository would fail.
    - `snapshot(cwd, exclude, objects?)` passes it to both `write-tree` calls and to `add`, which also gets
      `-c core.looseCompression=0`. `changedFiles()` gets an optional environment. `finish()` passes it there and to `captureDiff()`.
    - `Run` gets `treeEnv`. `execute()` sets it before the baseline, inside the same promise chain, so that a failure is still
      `preflight_failed`. `finish()` sets it when it is missing (a run cancelled in the queue), and removes `<runDir>/objects` right after the diff,
      with `force` and every error ignored.
    - Test first: `test/policy.test.ts`: the listing of `.git/objects` is unchanged after two snapshots with an untracked file,
      in a linked worktree whose path has a space and a quote. `test/runs.test.ts`: an `ask` run and an `implement` run with a new untracked
      file add no object; the `implement` result lists the file, its `diff.patch` has the content, and the run folder has no `objects`.
    → verify by `node --test test/policy.test.ts test/diff.test.ts test/runs.test.ts`
    Deps: none
    Traps: both snapshots must share one folder, or the second writes everything again. A diff without the environment fails
    with `bad object` and would show as `changed_files_unavailable`. `snapshot()` without the parameter must work as today (tests call it).
    A failed removal of the folder must never reject `finish()`: the run would lose its final record. The check that a copy
    is git-ignored (`W:139-140`) stays, since an unignored copy would still reach the run's diff; say that in its comment.
    The stop tests hold git at `write-tree`, `--show-current` and `-M` (`test/runs.test.ts:6075-6130`): do not add a git call that matches these. The lifecycle
    package also edits `finish()` and `execute()`: keep the change to the named lines.
    Docs: `docs/security.md:54-56,130-132,159-162`: where the temporary objects are, that they can hold untracked files, and when they are deleted.
12. `src/diff.ts:63`: untracked names for `base:` [worktrees:8].
    - Change the condition to `!target.startsWith("commit:")`. The arithmetic at `:65-71` stays.
    - Test first: `test/diff.test.ts:45` gets an untracked file whose name is listed and whose content is not; `:90` expects
      `sub-new` for `base:` too and never for `commit:`.
    → verify by `node --test test/diff.test.ts`
    Deps: none
    Traps: names stay limited to the workspace folder (`-- .`).
    Docs: `docs/tools.md:127`: for agy, untracked files are named, without content, for `uncommitted` and `base:`.
13. `CHANGELOG.md`, under `## Unreleased`: one entry per outcome O1 to O10, in the file's style (`Fixed:`, `Changed:`,
    `Added:`), each with what the owner sees.
    → verify by `git diff --numstat CHANGELOG.md`: lines added, none removed; each of O1 to O10 has an entry
    Deps: 1 to 12
    Traps: the other packages add entries at the same place; add lines only, so that the merge is a plain both-added conflict.

Not planned, with the reason:

- `worktrees:9`, second check (`merge-tree`): it is the tree comparison that the approved #34 spec rejected, and it writes an
  object into the repository.
- `worktrees:6`, one scan for a whole confirm, and parallel previews: the first weakens the check before each removal; the
  second is not worth its risk for a command that is run by hand.
- `worktrees:1`, finding independent clones: needs a walk through every ignored folder, which #190 decided against.
- `gap-crash-recovery-e2e:2`, a record before `git worktree add`: it needs a second record shape without a marker.

## Tests

Per step, only the named files. Before the merge, the manager runs `npm run check` once: lint, both type checks, all tests, 0 failures.

## Rollback

Revert the merge. Older versions ignore `placed` in records and journals, and read the new journals. One written by a
clean-only confirm is recovered by them as well. A leftover `objects` folder goes with its run.

## Deviations

- Step 3: `holdsWorktree()` also resolves the outer path, so a root that became a symlink does not hide a nested worktree, and a registered name that is not UTF-8 counts as existing.
- Step 1: recovery puts back the record of a claimed `drop` instead of deleting the claim, which the approved #182 spec had chosen. Drop-only confirms made that path common, and a worktree that was back by then (a disk mounted again) lost its record. The next preview offers the drop again if it still applies.
- Step 3: only an error from git, or an outer worktree that cannot be resolved, keeps every worktree of the repository. Another registered worktree that cannot be read is placed by its nearest readable folder: it keeps the worktree it lies in, not the others.
- Step 7: `run()` now ignores git's standard error for every call. Node counts it towards `maxBuffer`, so a line-ending warning would have refused a patch of exactly the cap; nothing read it.
- Step 8: the test of an invalid `placed` list now expects the `no record` line, since such a record names nothing. Only worktree names that start with a dot are skipped; a repository folder may start with one, as `createWorktree()` allows it.
- Step 8: paths are compared as real paths, so a root that became a symlink does not list a recorded worktree twice, and an unreadable worktree that has a record gets no second line.
- Step 9: the listing also prints `%(symref)`, so `origin/HEAD` does not count when it points at an `agent/` branch, and only git's exit code 1 means that the base is gone; any other failure is `kept (git error)`.
- Step 10: the `worktree clean` usage line in `src/cli.ts` and in the synopsis of `docs/tools.md` also names `--json`; `src/cli.ts` was not in `files`.
- Step 12: `docs/tools.md` limits the sentence to agy over ACP: the print transport gets the target's name and no diff.
- Step 13: the step does not edit `CHANGELOG.md`; it hands the ten entries to the manager, who adds them for all packages at the merge. The check ran on a scratch copy.

## Evidence

- 1 red: `node --test --test-name-pattern='clean-only|drop-only|holds the state directory' test/worktrees.test.ts` (before step 1) → fail 6: `afterJournal` never fired, after a kill at `afterClaim` the preview offered two `remove` items and no `recover`, after `afterCheck` it was empty
- 1 red: `node --test --test-name-pattern='fails part-way' test/cli.test.ts` (with the old `src/commands.ts`) → fail 1: `could not read the worktree records`
- 1: `node --test test/worktrees.test.ts` → pass 113, fail 0
- 1: `node --test test/cli.test.ts` → pass 68, fail 0; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 2 red: `node --test --test-name-pattern='cleanup preview: |shows git' test/worktrees.test.ts` (before step 2) → fail 4: ENOTDIR from `lstat` for the unreadable path, no `locked` or `submodules` reason in the preview, and `git worktree remove failed` without git's line
- 2: `node --test test/worktrees.test.ts` → pass 117, fail 0; `test/cli.test.ts` → pass 68; `test/worktree-patches.test.ts` → pass 13; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 3 red: `node --test --test-name-pattern='holding another one|root became a symlink|added inside after' test/worktrees.test.ts` (before step 3) → fail 3: the preview offered the outer worktree (`would remove`, `1 ignored: .claude/`), and the confirm removed it with the nested one
- 3: `node --test test/worktrees.test.ts` → pass 120, fail 0; `test/cli.test.ts` → pass 68; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 4 red: `node --test --test-name-pattern='placed|is recorded' test/worktrees.test.ts` (before step 4) → fail 3: the record had no `placed`, and records with an invalid list were still previewed as `would remove (3 ignored: .env, build/, node_modules)`
- 4: `node --test test/worktrees.test.ts` → pass 123, fail 0; `test/worktree-patches.test.ts` → pass 14; `test/cli.test.ts` → pass 68; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 5 red: `node --test --test-name-pattern='placed link|listing too long' test/worktrees.test.ts` (before step 5) → fail 3: the untouched links were `kept (uncommitted changes)` and the preview gave no item; the 1 MiB test passed, and fails with `git error` when the buffer rule is taken out
- 5: `node --test test/worktrees.test.ts` → pass 128, fail 0; `test/cli.test.ts` → pass 68; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 6 red: `node --test --test-name-pattern='include-dirty (leaves|keeps|saves)|edited after the move|recovery of a dirty|placed: only' test/worktrees.test.ts test/worktree-patches.test.ts` (before step 6) → fail 7: the untouched copy and link gave `kept (ignored files)`, so no item, no move and no kill at `afterRemoving`; the test of a link that git does not ignore passed before and after
- 6: `node --test test/worktrees.test.ts` → pass 135, fail 0; `test/worktree-patches.test.ts` → pass 15; `test/cli.test.ts` → pass 68; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 7 red: `node --test --test-name-pattern='stops a patch at the cap' test/worktree-patches.test.ts` (before step 7) → fail 1: the log had two lines, git wrote both patches to a file; `--test-name-pattern='once for all' test/worktrees.test.ts` (with `scanTrees()`, before `cleanWorktrees()` used `scan`) → fail 1: no call; `test/process-scan.test.ts` → fail 1: no export `scanTrees`
- 7: `node --test test/worktree-patches.test.ts` → pass 16, fail 0; `test/process-scan.test.ts` → pass 15, fail 0; `test/worktrees.test.ts` → pass 136, fail 0; `test/cli.test.ts` → pass 68; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 8: `node --test test/worktrees.test.ts test/cli.test.ts` → pass 204, fail 0 (before the change, `--test-name-pattern='lists unrecorded'` failed: the manual worktree had no line); `npm run lint` and both `tsc --noEmit` checks → exit 0
- 9 red: `node --test --test-name-pattern='without its base|another branch does not count' test/worktrees.test.ts` (before step 9) → fail 1: `kept (unmerged commits)` instead of `would remove` with the commits in `feature`; the test of the kept cases passed before and after, and fails when any one of its conditions is taken out
- 9: `node --test test/worktrees.test.ts` → pass 138, fail 0; `test/cli.test.ts` → pass 68 (a first run under load hit the 30 s limit of the herdr probe test, which then passed alone and in the full file); `npm run lint` and both `tsc --noEmit` checks → exit 0
- 10: `node --test test/cli.test.ts test/worktrees.test.ts` → pass 207, fail 0 (before the change, `--test-name-pattern='worktree clean --json'` failed: `--json` printed nothing); `npm run lint` and both `tsc --noEmit` checks → exit 0
- 11 red: `node --test --test-name-pattern='adds no object|cancelled while it waits' test/runs.test.ts` (before step 11) → fail 2: new loose objects in the repository after the `ask` run and after the runs cancelled in the queue; `test/policy.test.ts` → no export `scratchObjects`. The test of a folder that cannot be removed fails when the `catch` is taken out
- 11: `node --test test/policy.test.ts test/diff.test.ts test/runs.test.ts` → pass 357, fail 0; `test/worktrees.test.ts` → pass 138, fail 0; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 12: `node --test test/diff.test.ts` → pass 10, fail 0; `npm run lint` and both `tsc --noEmit` checks → exit 0
- 13 red: `git diff --numstat -- CHANGELOG.md` before the edit → empty output; none of O1 to O10 has an entry in `## Unreleased`
- 13: `git diff --no-index --numstat CHANGELOG.md <scratch copy with the entries>` → 22 added, 0 removed; ten entries, one per outcome O1 to O10 in that order, each read against the code and docs of its step; `npm run lint` and both `tsc --noEmit` checks → exit 0. `CHANGELOG.md` itself is unchanged: the manager adds the entries and repeats the check there
- Review fixes, red: `node --test --test-name-pattern='killed drop|drop-only|row 5|unreadable worktree elsewhere|failed worktree listing|listed once|root became a symlink' test/worktrees.test.ts` (new tests, source before the fixes) → fail 6, pass 1. The one that passed covers a failed `git worktree list`; it fails when that error is swallowed, and the unreadable-worktree test fails when the path error is
- Review fixes: `node --test test/worktrees.test.ts` → pass 142, fail 0; `test/cli.test.ts` → pass 69, fail 0; `npm run lint` and both `tsc --noEmit` checks → exit 0

## Review triage

- codex-plan r1: not obtained (quota_exhausted; weekly quota used up until 2026-12-27 16:23)
- claude-diff r1: 8 findings
- claude-diff r1 F1 Step 3: one unreadable sibling worktree stops cleanup of every clean worktree in the repository. `holdsWorktree()` calls `realpath()` on every registered worktree and rethrows any error except ENOENT/ENOTDIR. If any worktree of the repository, including the us => fixed (review fixes commit)
- claude-diff r1 F2 Step 3: no test covers the rule that an error keeps the worktree in `holdsWorktree()`. The plan names it as the trap of this step ("an error from git must keep the worktree, never count as 'none'"). It is the branch that prevents deleting a nested worktree wit => fixed (review fixes commit)
- claude-diff r1 F3 Step 1: recovery of an interrupted drop deletes the record without checking the drop rule again. `recoveryAction()` returns `discard` for every claimed `drop` item. The normal confirm checks `dropEligible()` before the claim and again after it. Drop-only confi => fixed (review fixes commit)
- claude-diff r1 F4 Step 8's `unrecorded()` compares paths as plain strings: walked paths start at `realpath(root)`, while records keep the path as it resolved at creation. If the worktree root, or a parent of it, is later moved and replaced by a symlink, every recorded worktree  => fixed (review fixes commit)
- claude-diff r1 F5 In `unrecorded()`, a read error on `<path>/.git` pushes a `path unreadable` line at once, before the known paths are looked at. A worktree that has a record but cannot be read is therefore listed twice, with two different reasons. The plan says to skip a path  => fixed (review fixes commit)
- claude-diff r1 F6 The new sentence says that for agy, untracked files are named for `uncommitted` and `base:`. That is true only on the ACP transport. A review on agy's print transport gets the target name and no diff, so no untracked names. => fixed (review fixes commit)
- claude-diff r1 F7 The O1 entry says one `--confirm` "puts back the record of each that is still there". That is false for a dirty worktree whose cleanup was interrupted after it was moved and verified. The worktree is still on disk, but the recovery confirm force-removes it and => fixed (review fixes commit)
- claude-diff r1 F8 The O3 entry says a worktree that cannot be "read or removed no longer stops the cleanup of the others". Only the unreadable path did that before. A worktree git refused to remove (locked, submodules) never stopped the others. What changed for it is that the p => fixed (review fixes commit)
- claude-diff r2: 0 findings
- codex-diff r1: not obtained (quota_exhausted until 2026-12-27 16:23)
