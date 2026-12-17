---
status: draft
issue: 178
spec: spec/2026-12-17-178-cleanup-preview-quarantine.md
coders:
  2: codex  # independent once step 1 is done (passes its own runs tests); another provider named: the owner wants Codex as a coder
  3: agy    # independent once step 1 is done (passes its own worktree tests); another provider named: the owner wants agy as a coder
tiers:
  1: "heavy — secrets: the patch file holds worktree contents; the token must be single use"
  2: "heavy — concurrency and deletion: the confirm races the server's prune on the same claim names"
  3: "heavy — data loss: removes dirty worktrees with --force; the patch is the only copy of that work"
  4: "standard — flags, output and usage errors in two files, with CLI tests"
  5: "light — documentation and CHANGELOG only, checked by the docs link test"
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
  - test/server.test.ts  # only if the prune timer test needs the new leftover rule
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - docs/onboarding.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: preview, confirm and quarantine for runs prune and worktree clean

Carries over every decision of the approved spec (`spec/2026-12-17-178-cleanup-preview-quarantine.md`):

- **Token.** `src/cleanup.ts` stores `<state>/cleanup-previews/<uuid>.json`: directory mode 0700, file mode
  0600 written with flag `wx`, parsed with a strict Zod schema
  `{ kind: "runs-prune" | "worktree-clean", created_at, include_dirty?, items }`. It is valid for 10
  minutes, allowing 60 s of clock skew. It must be a UUID v4, the directory must not be a symlink, and it is
  read with `O_NOFOLLOW`. These copy `savePreview` and `loadPreview` (`src/configure.ts:186-213`).
  **Single use:** a confirm unlinks the file first and goes on only if that unlink succeeded. A refused
  confirm has still used its token. A preview with nothing to remove writes no token.
- **Binding.**
  - A run: id, `dev`, `ino`, and `finished_at` (or `created_at` when `finished_at` is absent).
  - A batch or config preview: id and the sha256 of its bytes.
  - A worktree: record `run_id`, path, `HEAD`, reason (`merged` or `abandoned`), `dirty`, and for a dirty
    one the sha256 of its patch.

  At confirm time the run cutoff comes from the current `policy.retain_days`. Only listed items are ever
  removed.
- **runs prune.**
  - Plain `runs prune` and `runs prune --dry-run` are the preview. They print one line per item
    (`would prune run <id> (finished <ISO>)`, `would prune batch <id>`, `would prune preview <id>`), today's
    count line, `token <uuid> (valid 10 minutes)` and `agent-mcp runs prune --confirm <uuid>`.
  - `--confirm <token>` runs three phases. **check** every item: any failure removes nothing, exits 1 and
    names the item. **quarantine** each item by renaming it to `.pruning-<id>-<uuid>` (a run directory) or
    `.pruning-<id>-<uuid>.json` (a batch or preview file), then check it again; on any failure move every
    item claimed so far back, exit 1 and say `nothing was removed`. **delete**, then call `clearActive` for
    runs; a failed delete is reported and the claim stays for the next pass.
  - `--confirm` with `--dry-run` is a usage error.
  - The server's prune is unchanged except for one rule: a leftover `.pruning-*` claim is removed only when
    its `ctime` is more than an hour old. Expired cleanup tokens are pruned with config previews.
- **worktree clean.**
  - `worktree clean [--dry-run] [--include-dirty]` is the preview: today's lines, then the token.
    `--include-dirty` lifts only the `uncommitted changes` keep rule, for a worktree that is otherwise merged
    or abandoned; that worktree's line ends `(uncommitted changes saved as a patch, <size>)`.
  - The patch is made with a temporary index under `<state>/worktree-patches/`:
    `GIT_INDEX_FILE=<tmp> git read-tree HEAD`, then `git add -A`, then `git diff --cached --binary HEAD`,
    then the temporary index is removed. The worktree's own index is never touched. Ignored files are left
    out.
  - `--confirm <token>` runs three phases. **check**: take every lock with `acquireLock` in path order, run
    `cleanOne`'s identity check (directory, common dir, branch, marker), and check `HEAD`, the reason and
    the patch sha256 again. Any failure releases all locks, removes nothing and exits 1. **save** each patch
    to `<state>/worktree-patches/<run_id>-<UTC stamp>.patch` (mode 0600, flag `wx`, directory 0700); a write
    failure removes nothing. **remove**: a clean worktree as today (`git worktree remove -- <path>`, then
    `git branch -d`); a dirty one with `git worktree remove --force -- <path>`, never deleting its branch
    (no `-d`, never `-D`). The line ends `(patch <path>, branch <name> kept)`.
  - `--include-dirty` with `--confirm` is a usage error. agent-mcp never deletes a patch file.
- **Breaking change.** Plain `runs prune` and `worktree clean` only preview, and exit 0.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Without a token both commands delete nothing, list every item and print a token for that list | test/cleanup.test.ts, test/runs.test.ts, test/worktrees.test.ts and test/cli.test.ts preview tests | pre-merge |
| O2 With the token exactly the listed items go; any change, gone item, newer run or expired token removes nothing and says why | confirm refusal tests in test/runs.test.ts, test/worktrees.test.ts and test/cleanup.test.ts | pre-merge |
| O3 Runs, batches and previews are moved aside then deleted and moved back on failure; a worktree's work is saved as a patch and its branch kept first | fault-injection test in test/runs.test.ts and the patch test in test/worktrees.test.ts | pre-merge |
| O4 A dirty worktree goes only with --include-dirty, after its patch is saved and printed, branch kept | test/worktrees.test.ts include-dirty test with git apply --index | pre-merge |
| O5 Running runs and in-use worktrees are never removed | test/runs.test.ts and test/worktrees.test.ts state-change tests | pre-merge |
| O6 docs and --help describe the flow, token lifetime and where quarantine and patches live | npm test docs link test and agent-mcp --help output | pre-merge |

## Steps

1. `src/cleanup.ts` (new): `saveCleanupToken(kind, items, includeDirty?)` returns the uuid;
   `useCleanupToken(uuid, kind)` unlinks first and then returns the parsed token, or a reason
   (`token unknown, used or expired`, `token is for <kind>`); `CLEANUP_TOKEN_MS = 600_000`;
   `worktreePatch(path, stateDir)` returns `{ bytes, sha256 }` through a temporary index. Tests in
   `test/cleanup.test.ts`: save and use, reuse refused, concurrent use (two `useCleanupToken` calls, exactly
   one succeeds), expired (now + 10 min + 1 ms), clock skew within 60 s accepted, wrong kind, a malformed
   id, a symlinked directory, file mode 0600 and directory mode 0700; a patch with a tracked change, an
   untracked file, a binary file and an ignored file is applied with `git apply --index` in a fresh clone,
   and the worktree's `git status --porcelain` is byte-equal before and after.
   → verify by `node --test test/cleanup.test.ts` and `npm run lint`
   Deps: none
   Traps: no token-shaped string in fixtures (the gitleaks `secrets` job, #175); UUIDs are fine. Use
   `randomUUID` from `node:crypto`. Run git with `git(cwd, args, index)` from `src/policy.ts:241` (its `index` argument is the temporary index) and `gitEnv` so hooks
   don't run (see `test/worktrees.test.ts:341`).
   Skills: none
2. `src/runs.ts`: split `prune` (1769-1797) into `previewPrune()`, which returns the bound items without
   changing anything, and `pruneConfirmed(token)`, which runs check, quarantine and delete. The server's
   `prune()` keeps its per-item path (1824-1870) unchanged. Add the one-hour `ctime` guard to the leftover
   rule (1835-1838) and apply it to `.pruning-*.json` files in `pruneFiles` (1800-1822). Add
   `cleanup-previews` older than `CLEANUP_TOKEN_MS` to the expired-file pass. Tests in `test/runs.test.ts`
   next to 1494-1650 and 2983-3100:
   - the preview removes nothing (state tree byte-equal);
   - the happy path removes exactly the listed runs, batches and previews, and not a run made old after the
     preview;
   - refusals for a new inode, a larger `retain_days`, a removed run, a changed batch, and a run that is no
     longer final;
   - fault injection: the check after the rename fails on the 3rd of 4 runs, so runs 1 and 2 are back at
     their paths with the same inode, nothing is deleted and exit says so;
   - a claim younger than an hour survives a server pass, and an older one is removed;
   - the existing tests at 1536 (two pruners) and 1619 (leftover claim) still pass. Update 1619 to age its
     claim's `ctime`, or use the injected clock if `ctime` can't be set.

   → verify by `node --test test/runs.test.ts` and `npm run lint`
   Deps: 1
   Traps: the herdr patch in nixos_config edits the import hunk at the top of `src/runs.ts`. Add new imports
   on their own line below the existing imports, and don't reorder or rewrap existing import lines.
   `src/runs.ts` imports `configure.ts` lazily inside `prune` (1775) because of an import cycle; keep that.
   Skills: none
3. `src/worktrees.ts`: `cleanWorktrees` (281-295) gains `includeDirty` and returns, besides the entries, the
   bound items for each `would remove` (path, `run_id`, `HEAD`, reason, `dirty`, patch sha256 and size).
   Factor the identity check of `cleanOne` (327-339) into a helper used by both paths. Add
   `cleanConfirmed(token, stateDir, config)` for the check, save and remove phases. Tests in
   `test/worktrees.test.ts`, next to 211-400:
   - the preview removes nothing;
   - a dirty abandoned worktree is kept without `--include-dirty`, and listed with it;
   - the confirm writes a 0600 patch, `git apply --index` on a new worktree of the kept branch restores the
     changes, and the branch still exists;
   - refusals for a new commit, an edited file (the patch sha differs), a held lock and a re-added path; each
     removes nothing and leaves every lock released;
   - a clean merged worktree still loses its branch via `-d`;
   - the existing tests still pass.

   → verify by `node --test test/worktrees.test.ts` and `npm run lint`
   Deps: 1
   Traps: never `git branch -D`. `--force` only on a worktree listed as dirty in the token. Locks are files
   in the worktree's git dir and are removed with the worktree. Keep the comment at 356 true.
   Skills: none
4. `src/commands.ts` (380-393, 528-547) and `src/cli.ts` (32, 36): the `--confirm <token>` and
   `--include-dirty` flags, the preview output with one line per item and the token lines, usage errors for
   `--confirm` with `--dry-run`, and for `--include-dirty` with `--confirm`, and exit 1 with
   `agent-mcp runs prune: <id>: <reason>; nothing was removed` (and the same shape for `worktree clean`).
   Update `test/cli.test.ts:1308` (plain prune now previews) and `1405`, and add a preview-then-confirm
   end-to-end test for each command.
   → verify by `node --test test/cli.test.ts` and `npm run check`
   Deps: 2, 3
   Traps: a preview may now write only the token file. It must not create the run store when there is
   nothing to prune (`createStore: !dryRun` at 384 stays false for a preview).
   Skills: none
5. Docs: `docs/tools.md` (598-655), `docs/config.md` (352-357, 424), `docs/security.md` (174: tokens, patch
   files hold worktree contents, mode 0600), `docs/onboarding.md` (483-494),
   `skills/agent-mcp-delegate/SKILL.md:52`, and `CHANGELOG.md`, with the breaking change first.
   → verify by `npm test` (the docs link and anchor tests) and a read of `agent-mcp --help`
   Deps: 4
   Traps: heading anchors are checked in CI (#175). Keep existing anchors or update the links to them.
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config, refresh the herdr patch if it no longer applies, build p620 and razer, and
   deploy. Then run `agent-mcp doctor`, plus `agent-mcp runs prune` and `agent-mcp worktree clean` (preview
   only) on p620.

## Tests

- `npm run check`: lint, both type checks and every test; all pass.
- By hand on a scratch state dir:
  `XDG_STATE_HOME=<tmp> agent-mcp runs prune`, then `--confirm <token>`, then `--confirm <token>`
  again. Expected: a preview, then `pruned …`, then `token unknown, used or expired`.

## Rollback

Revert the merge commit and redeploy the previous nixos_config bump. Tokens and patches already written are
inert files under the state dir and can be left alone or deleted.

## Deviations

None yet.

## Evidence

## Review triage
- codex-plan r1: 9 findings
- codex-plan r1 F1 [blocker] the patch loses changes that are staged but reverted in the working tree (read-tree HEAD + add -A ignores the real index); dirty submodules are not covered => open: reopen the spec
- codex-plan r1 F2 [blocker] the lock does not stop an editor or git writing after the patch is checked; --force then deletes unsaved work => open: reopen the spec
- codex-plan r1 F3 [blocker] ctime age does not prove a claim is abandoned; a paused confirm can lose a claim, a failed rollback looks like a committed delete, and rollback can overwrite a replacement file => open: reopen the spec
- codex-plan r1 F4 the server's pruneFiles unlinks the original path without claiming or rechecking it, so it can delete a replacement file => open: reopen the spec
- codex-plan r1 F5 git() (src/policy.ts:241-250) decodes output as text, trims the final newline and has a buffer limit; git add -A writes untracked contents into the repository's object store at preview => open: reopen the spec
- codex-plan r1 F6 worktree `would drop` records have no binding or confirm path => open: reopen the spec
- codex-plan r1 F7 rollback and lock tests miss the 3rd claim, an external lock owner, a failed 2nd patch write and a partial delete's message => open: revise the plan
- codex-plan r1 F8 single use needs the descriptor kept open with O_NOFOLLOW before the unlink; test a symlinked file and a refused confirm consuming its token => open: revise the plan
- codex-plan r1 F9 test/cli.test.ts:1672 is missed; there is no npm test script (use node --test test/package.test.ts); a link check alone does not prove O6 => open: revise the plan
