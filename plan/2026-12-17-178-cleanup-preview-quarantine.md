---
status: draft
issue: 178
spec: spec/2026-12-17-178-cleanup-preview-quarantine.md
coders:
  2: codex  # independent once step 1 is done (passes its own runs tests); another provider named: the owner wants Codex as a coder
  3: agy    # independent once step 1 is done (passes its own worktree tests); another provider named: the owner wants agy as a coder
tiers:
  1: "heavy — secrets and data loss: the patches hold worktree contents and are the only copy of dirty work; the token must be single use"
  2: "heavy — concurrency and deletion: confirm and server prune share claim names and the .inflight rules"
  3: "heavy — data loss: removes dirty worktrees with --force after moving them aside"
  4: "standard — flags, output and usage errors in two files, with CLI tests"
  5: "light — documentation only (no code or config files), checked by the docs link test and a read"
reviewers:
  - codex-plan  # plan review (team policy: Codex reviews plans)
  - codex-diff  # diff review of steps 1, 3, 4 and 5 (Claude and agy implement them)
  - agy-diff    # diff review of steps 1, 2, 4 and 5 (Claude and Codex implement them); the owner wants agy as a reviewer
files:
  - plan/2026-12-17-178-cleanup-preview-quarantine.md
  - src/cleanup.ts
  - test/cleanup.test.ts
  - src/runs.ts
  - test/runs.test.ts
  - src/worktrees.ts
  - test/worktrees.test.ts
  - src/commands.ts
  - src/cli.ts
  - test/cli.test.ts
  - test/server.test.ts  # only if the prune timer test needs the new leftover rules
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - docs/onboarding.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: preview, confirm and quarantine for runs prune and worktree clean

Carries over every decision of the approved spec, revision 2 (`spec/2026-12-17-178-cleanup-preview-quarantine.md`).

## The token

- **Where it lives.** `src/cleanup.ts` stores `<state>/cleanup-previews/<uuid>.json`. The directory has
  mode 0700. The file has mode 0600, is written with `wx`, and is parsed with a strict Zod schema
  `{ kind: "runs-prune" | "worktree-clean", created_at, include_dirty?, items }`.
- **How long it is valid.** 10 minutes, with 60 s of clock skew. The token must be a UUID v4, and its
  directory must not be a symlink.
- **Single use.**
  - Open the file with `O_RDONLY | O_NOFOLLOW` and keep the descriptor.
  - `fstat` must show a regular file with the same inode that `lstat` gives for the path.
  - Unlink the path, and go on only if the unlink succeeded.
  - Read and parse the token from the descriptor.
  - A refused confirm has still used its token. A preview with nothing to remove writes no token.

## What a token is bound to

| Item | Bound to |
|---|---|
| run | id, `dev`, `ino`, and `finished_at` (or `created_at`) |
| batch, config preview | id, and the sha256 of its bytes |
| worktree to remove | `run_id`, path, `HEAD`, reason (`merged` or `abandoned`), `dirty`; for a dirty one, both patch sha256 |
| record to drop | `run_id`, path, and the sha256 of its bytes |

The run cutoff is computed again at confirm time from `policy.retain_days`. Only listed items are ever
removed.

## Claims

- **Names.** A claim is a rename in the item's own folder. A run folder becomes `.pruning-<id>-<uuid>`, and
  a batch, config preview or token file becomes `.pruning-<id>-<uuid>.json`.
- **A confirm's claims** use the token as `<uuid>`. The confirm first writes
  `<state>/cleanup-previews/<token>.inflight` = `{ pid, started_at, phase: "quarantine" }`, mode 0600,
  written to a temp file and then renamed. Once every claim is checked, it rewrites the file with
  `phase: "delete"`. It removes the file at the end, after the deletes or after a full rollback.
- **The server's claims** use `randomUUID()` and have no `.inflight` file.
- **Clearing leftovers.** For each leftover `.pruning-*` claim, look up its `.inflight` file:

  | `.inflight` | What happens |
  |---|---|
  | none | delete the claim, as today |
  | pid alive (`process.kill(pid, 0)`) | leave the claim |
  | pid dead, `phase: "quarantine"` | put the claim back |
  | pid dead, `phase: "delete"` | delete the claim |

  Remove the `.inflight` file once none of its claims is left. There is no age guard.
- **Putting back never overwrites.**
  - A file goes back with `link(claim, path)`, then `unlink(claim)`. On EEXIST, leave the claim and report
    its path.
  - A run folder goes back with `rename(claim, path)`. A non-empty folder at the path makes that fail, and
    it is reported the same way.
- **The server's `pruneFiles`** claims each expired file, reads the claim again and checks it. It unlinks the
  claim if the claim still passes, and otherwise puts it back with no replace.

## runs prune

- **Preview.** Plain `runs prune` and `runs prune --dry-run` print one line per item:
  - `would prune run <id> (finished <ISO>)`, `would prune batch <id>`, `would prune preview <id>`;
  - then the count line, `would prune <n> runs, <m> batches, <k> previews`;
  - then `token <uuid> (valid 10 minutes)` and `agent-mcp runs prune --confirm <uuid>`.
- **`--confirm <token>`** runs three phases:
  1. **check.** Any failure exits 1 with `<id>: <reason>; nothing was removed`.
  2. **quarantine.** On a failure, put back every claim, the failing one included. Exit 1 with
     `nothing was removed`, or with `<id>: left at <claim path>` for each claim that could not go back.
  3. **delete,** then `clearActive` for runs. A failed delete exits 1 with
     `pruned <n> of <total>; <id>: left at <claim path>`.
- **Usage error:** `--confirm` with `--dry-run`.

## worktree clean

- **Preview.** `worktree clean [--dry-run] [--include-dirty]` prints today's lines, then the token.
  - `--include-dirty` lifts only the `uncommitted changes` keep rule. A worktree that is otherwise merged or
    abandoned prints `would remove <path> (uncommitted changes saved as a patch, <size>)`.
  - A worktree with submodules is kept: `has submodules`.
- **Patches.** A dirty worktree gets two patches:
  - `staged.patch` from `git diff --cached --binary HEAD`;
  - `worktree.patch`: copy the index to a temp file, then `write-tree` on it (I), `add -A` on it,
    `write-tree` again (W), and `git diff --binary I W`.

  Every git command for a patch runs with `GIT_OPTIONAL_LOCKS=0`, `GIT_OBJECT_DIRECTORY=<tmp>/objects` and
  `GIT_ALTERNATE_OBJECT_DIRECTORIES=<repo objects>`. `<tmp>` is `<state>/worktree-patches/.tmp-<uuid>/`,
  removed at the end. Diff output goes through `gitToFile` (`spawn`, stdout streamed to a file, bytes
  as-is). Short text output uses `git()` (`src/policy.ts:241`). To restore:
  `git apply --index staged.patch`, then `git apply worktree.patch`. The preview makes both patches in
  `<tmp>`, hashes them, records their size and deletes them.
- **`--confirm <token>`** runs three phases:
  1. **check.**
     - Take each lock with `acquireLock` (`src/policy.ts:322`), in path order.
     - Run the identity check, and check `HEAD`, the reason and the records to drop.
     - On a failure, release only the locks this confirm took, and exit 1.
  2. **move aside.** For each worktree to remove:
     - `git worktree move -- <path> <dirname>/.agent-mcp-removing-<basename>-<token>`;
     - write both patches from the moved path to `<state>/worktree-patches/<run_id>-<UTC stamp>.staged.patch`
       and `.worktree.patch` (0600, `wx`, folder 0700), and compare their sha256 with the token's. A clean
       worktree is checked again with `git status --porcelain --untracked-files=all`;
     - on any failure, move every worktree back, delete this confirm's patches, release its locks and exit 1.
       A worktree whose old path is taken is reported with its hidden path.
  3. **remove.**
     - A clean worktree: `git worktree remove -- <hidden>`, then `git branch -d`.
     - A dirty one: `git worktree remove --force -- <hidden>`, and its branch is kept (never `-D`).
     - Then drop the listed records. A failure exits 1 with `removed <n> of <total>; <path>: <reason>`.
- **Usage error:** `--include-dirty` with `--confirm`.
- **agent-mcp never deletes a patch.**

**Breaking change:** plain `runs prune` and `worktree clean` only preview, and exit 0.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Without a token both commands delete nothing, list every item and print a token for that list | preview tests in test/cleanup.test.ts, test/runs.test.ts, test/worktrees.test.ts and test/cli.test.ts, with state, worktree, object store and index byte-equal before and after | pre-merge |
| O2 With the token exactly the listed items go; any change, gone item, newer run or expired token removes nothing and says why | token and refusal tests in test/cleanup.test.ts, test/runs.test.ts and test/worktrees.test.ts | pre-merge |
| O3 Runs, batches and previews are moved aside then deleted and moved back on failure; a worktree's work is saved as a patch and its branch kept first | rollback, .inflight and no-replace tests in test/runs.test.ts; patch and move-back tests in test/worktrees.test.ts | pre-merge |
| O4 A dirty worktree goes only with --include-dirty, after its patch is saved and printed, branch kept | include-dirty tests in test/worktrees.test.ts: exact restore of staged and working state | pre-merge |
| O5 Running runs and in-use worktrees are never removed | state-change tests in test/runs.test.ts and test/worktrees.test.ts | pre-merge |
| O6 docs and --help describe the flow, token lifetime and where quarantine and patches live | node --test test/package.test.ts, plus a read of the changed docs and agent-mcp --help | pre-merge |

## Steps

1. `src/cleanup.ts` (new), `test/cleanup.test.ts` (new). Exports:
   - `CLEANUP_TOKEN_MS = 600_000`;
   - `saveCleanupToken(stateDir, kind, items, includeDirty?)`, which returns the uuid;
   - `useCleanupToken(stateDir, uuid, kind)`, the single use described under The token, which returns the
     token or a reason (`token unknown, used or expired`, `token is for <kind>`);
   - `writeInflight(stateDir, token, phase)`, `readInflight`, `removeInflight`;
   - `putBackFile(claim, path)` and `putBackDir(claim, path)`, with no replace, which return
     `ok | { left: claim }`;
   - `gitToFile(cwd, args, env, file)`;
   - `makePatches(worktree, tmpRoot, outStaged, outWorktree)`, which returns
     `{ staged: { sha256, size }, worktree: { sha256, size } }`.

   Tests:
   - the token: save and use; reuse refused; two concurrent `useCleanupToken` calls, exactly one wins; a
     refused-kind confirm still uses the token; expired at 10 min + 1 ms; skew within 60 s accepted;
     malformed id; a symlinked file and a symlinked directory; file mode 0600 and directory mode 0700;
   - `.inflight` round trip with an atomic rewrite;
   - `putBackFile` onto an existing file keeps both and returns `left`; `putBackDir` onto a non-empty folder
     does the same;
   - `makePatches` on a worktree with:
     - a staged change reverted in the working file;
     - a staged change edited again;
     - an untracked file, a binary file and a non-UTF-8 file;
     - a 2 MiB untracked file;
     - an ignored file.

     `git apply --index staged` then `git apply worktree` in a new worktree of the branch must restore the
     exact `git status --porcelain`, the `git show :<f>` contents and the working contents. The repository's
     object files (a sorted listing hashed) and its index bytes must be equal before and after.

   → verify by `node --test test/cleanup.test.ts` and `npm run lint`
   Deps: none
   Traps:
   - No token-shaped string in fixtures (the gitleaks `secrets` job, #175).
   - Use `randomUUID` from `node:crypto`.
   - Run git with `gitEnv()` (`src/git-env.ts`) and the `GIT_SAFE` arguments that `git()` uses
     (`src/policy.ts:249`), so repository hooks and config don't run (see `test/worktrees.test.ts:341`).
   - `gitToFile` must not go through `exec`, which decodes and trims.

   Skills: none
2. `src/runs.ts` and `test/runs.test.ts`.

   Code:
   - Split `prune` (1769-1797) into `previewPrune()`, which returns the bound items and changes nothing,
     and `pruneConfirmed(token)`, with the check, quarantine and delete phases.
   - Change the leftover rule (1835-1838) to the `.inflight` table, for folders and `.json` files.
   - Make `pruneFiles` (1800-1822) claim, check again and delete, or put back.
   - Add expired `cleanup-previews` tokens (not `.inflight` files) to the expired-file pass.

   Tests, next to 1494-1650 and 2983-3100:
   - the preview removes nothing, with the state tree byte-equal;
   - the happy path removes exactly the listed runs, batches and previews, and not a run that became old
     after the preview;
   - refusals for a new inode, a larger `retain_days`, a removed run, a changed batch, and a run that is no
     longer final;
   - a check after the rename fails on the 3rd of 4 runs: all three claims are back at their paths with the
     same inode, and the message says `nothing was removed`;
   - a batch file put back over a replacement keeps the replacement, and the output reports the claim path;
   - an injected clock 2 h ahead, with a live-pid `.inflight`: the claim survives a server pass. With a dead
     pid, a `quarantine` claim goes back and a `delete` claim is removed;
   - the server's `pruneFiles`: a file replaced between the check and the claim is not deleted;
   - a failed delete (a read-only parent folder) exits with `pruned <n> of <total>` and the claim path;
   - the existing tests at 1536 (two pruners) and 1619 (leftover claim, now a server claim with no
     `.inflight`) still pass.

   → verify by `node --test test/runs.test.ts` and `npm run lint`
   Deps: 1
   Traps:
   - The herdr patch in nixos_config edits the import hunk at the top of `src/runs.ts`. Add new imports on
     their own line below the existing ones, and don't reorder or rewrap existing import lines.
   - Keep the lazy `import("./configure.ts")` inside `prune` (1775); it avoids an import cycle.
   - The dead-pid test spawns and reaps a child process to get a dead pid. Never guess one.

   Skills: none
3. `src/worktrees.ts` and `test/worktrees.test.ts`.

   Code:
   - `cleanWorktrees` (281-295) gains `includeDirty` and returns the entries plus the bound items: each
     `would remove` and each `would drop`.
   - Move `cleanOne`'s identity check (327-339) into a helper that both paths use.
   - Keep worktrees with submodules (`has submodules`).
   - Add `cleanConfirmed(token, stateDir, config)`, with the check, move-aside and remove phases.

   Tests, next to 211-400:
   - the preview removes nothing, with the worktree, its object store and its index byte-equal;
   - a dirty abandoned worktree is kept without `--include-dirty` and listed with it;
   - the confirm writes two 0600 patches that restore the exact state in a new worktree of the kept branch;
   - a clean merged worktree still loses its branch via `-d`;
   - refusals for a new commit, an edited file (patch sha differs), and a re-added path; each removes
     nothing;
   - a lock held from outside on the 2nd worktree: the confirm takes the 1st, refuses, releases its own
     lock, and leaves the outside lock file in place;
   - a write to the 2nd patch fails (a pre-existing file at its name): both worktrees are moved back, the
     1st patch is deleted, and nothing is removed;
   - a file written at the original path after the move is not in the removed tree;
   - a worktree with a submodule is kept;
   - a stale-record-only preview drops exactly that record, and a record changed before the confirm is
     refused;
   - the existing tests still pass.

   → verify by `node --test test/worktrees.test.ts` and `npm run lint`
   Deps: 1
   Traps:
   - Never `git branch -D`.
   - `--force` only on a worktree that the token lists as dirty and that has been moved aside.
   - The lock file is in the worktree's git dir: it moves with `git worktree move` (the admin dir keeps its
     name) and goes with the removal.
   - Keep the comment at 356 true for clean worktrees.

   Skills: none
4. `src/commands.ts` (380-393, 528-547), `src/cli.ts` (32, 36) and `test/cli.test.ts`.

   Code:
   - The flags `--confirm <token>` and `--include-dirty`.
   - The preview lines and the token lines.
   - Usage errors for `--confirm` with `--dry-run`, and for `--include-dirty` with `--confirm`.
   - The exit-1 messages from the spec.

   Tests:
   - Update `test/cli.test.ts:1308` (plain prune now previews), 1405, and 1672 (which expects `^pruned`
     from plain prune: preview first, then `--confirm`).
   - Add a preview-then-confirm end-to-end test for each command.
   - Add a confirm with a reused token.

   → verify by `node --test test/cli.test.ts` and `npm run check`
   Deps: 2, 3
   Traps: a preview with nothing to prune must not create the run store (`createStore: !dryRun` at 384
   stays false for a preview). It writes only the token file, and only when there is something to remove.
   Skills: none
5. Docs, with the breaking change first in `CHANGELOG.md`:
   - `docs/tools.md` (598-655);
   - `docs/config.md` (352-357, 424);
   - `docs/security.md` (174): tokens, `.inflight`, patches holding worktree contents at mode 0600, the
     temporary object folder, and the limits for ignored files and open files;
   - `docs/onboarding.md` (483-494);
   - `skills/agent-mcp-delegate/SKILL.md:52`.

   → verify by `node --test test/package.test.ts`, and a read of each changed section and of
   `node src/cli.ts --help` for the token's lifetime, the paths, the limits and the breaking change.
   Deps: 4
   Traps: heading anchors are checked (#175). Keep existing anchors, or update the links to them.
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config. Refresh the herdr patch if it no longer applies, build p620 and razer, and
   deploy. Then on p620 run `agent-mcp doctor`, and the previews of `agent-mcp runs prune` and
   `agent-mcp worktree clean`.

## Tests

- `npm run check`: lint, both type checks and every test pass.
- By hand: `XDG_STATE_HOME=<tmp> agent-mcp runs prune`, then `--confirm <token>`, then the same token again.
  Expected: the preview, then `pruned …`, then `token unknown, used or expired`.

## Rollback

Revert the merge commit and redeploy the previous nixos_config bump. Tokens, `.inflight` files and patches
already written are inert files in the state dir. Leftover `.agent-mcp-removing-*` worktrees can be removed
with `git worktree remove`.

## Deviations

None yet.

## Evidence

## Review triage
- codex-plan r1: 9 findings
- codex-plan r1 F1 [blocker] the patch loses changes that are staged but reverted in the working tree (read-tree HEAD + add -A ignores the real index); dirty submodules are not covered => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F2 [blocker] the lock does not stop an editor or git writing after the patch is checked; --force then deletes unsaved work => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F3 [blocker] ctime age does not prove a claim is abandoned; a paused confirm can lose a claim, a failed rollback looks like a committed delete, and rollback can overwrite a replacement file => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F4 the server's pruneFiles unlinks the original path without claiming or rechecking it, so it can delete a replacement file => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F5 git() (src/policy.ts:241-250) decodes output as text, trims the final newline and has a buffer limit; git add -A writes untracked contents into the repository's object store at preview => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F6 worktree `would drop` records have no binding or confirm path => fixed (spec/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F7 rollback and lock tests miss the 3rd claim, an external lock owner, a failed 2nd patch write and a partial delete's message => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F8 single use needs the descriptor kept open with O_NOFOLLOW before the unlink; test a symlinked file and a refused confirm consuming its token => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r1 F9 test/cli.test.ts:1672 is missed; there is no npm test script (use node --test test/package.test.ts); a link check alone does not prove O6 => fixed (plan/2026-12-17-178-cleanup-preview-quarantine.md)
- codex-plan r2: 9 findings
- codex-plan r2 F1 [blocker] a second server, or a crash, can delete a server claim before it is checked; checking expiry twice can accept a different file that also qualifies => open: owner decides scope
- codex-plan r2 F2 [blocker] the index copy loses the index timestamp (src/policy.ts:362-368 keeps it), so a same-size edit can be missed; line-ending normalization can make different bytes produce the same patch => open: owner decides scope
- codex-plan r2 F3 [blocker] after the move, a process with its cwd inside the worktree can create a file; HEAD and identity are checked only before the move => open: owner decides scope
- codex-plan r2 F4 a record-only confirm drops by path after the check, so it can delete a replacement record => open: owner decides scope
- codex-plan r2 F5 .inflight recovery needs ownership rules (a live confirm with no claims yet, only ESRCH proves death, a malformed marker); rename can replace an empty folder; a crash between link and unlink leaves two names => open: owner decides scope
- codex-plan r2 F6 a failure after the move strands moved worktrees, records and locks; a later clean can drop the record of a moved worktree; Rollback calls leftover claims inert though prune deletes them => open: owner decides scope
- codex-plan r2 F7 git apply refuses an empty patch, so an untracked-only, unstaged-only or staged-only worktree cannot be restored with the documented commands (needs --allow-empty) => open: owner decides scope
- codex-plan r2 F8 O1 byte-equal state contradicts the new token; O2 lacks a changed timestamp on a listed run; step 3 lacks the failed second move test; a read-only parent blocks the rename, not the delete => open: owner decides scope
- codex-plan r2 F9 GIT_SAFE disables hooks and fsmonitor only, not filters, and preview should use OFFLINE; test/worktrees.test.ts:196-216 helper expects an array and needs migrating in step 3 => open: owner decides scope
