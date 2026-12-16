---
status: approved
issue: 139
intent: intent/2026-12-16-139-agy-review-diff.md
---

# Spec: agy reviews with review_target get the diff in the prompt

## Design

1. **A new helper `reviewDiff(cwd, target)` in `src/diff.ts`** returns the text agy gets for a target, or throws.
   Every git call runs with the same environment as `git()` in `src/policy.ts:180` (`gitEnv()`, `LC_ALL=C`,
   `GIT_OPTIONAL_LOCKS=0`) and `GIT_SAFE` (hooks and fsmonitor off), and every diff with `--no-ext-diff
   --no-textconv --no-color -M`. Refs are never passed as typed:
   - a ref that starts with `-` is refused;
   - each ref is resolved first with `rev-parse --verify --quiet --end-of-options <ref>^{commit}`, and only the
     resolved SHA reaches the diff command.

   Every diff, `show` and `ls-files` is limited to the run's workspace with the pathspec `-- .` (git runs with
   `-C <cwd>`), so a review started in a subfolder of a repository never sends another folder's changes; the
   ACP policy already denies agy reads outside its workspace (`docs/security.md:370`). `git show` also gets a
   pinned presentation: `--format=medium --no-notes --no-show-signature`, so the repository's `format.pretty`,
   notes and `log.showSignature` (which runs a signature verifier) don't apply.

   Per target, as Codex's native review, except that `uncommitted` sends only the names of untracked files,
   where Codex reviews their content (owner's decision 3):
   - `uncommitted`: `git diff HEAD` (staged and unstaged tracked changes), then the names of untracked files
     from `ls-files --others --exclude-standard -z` under a line saying their content is not included (owner's
     decision 3);
   - `base:<ref>`: `merge-base HEAD <sha>`, then `git diff <merge-base>` (what changed on this branch, including
     uncommitted work);
   - `commit:<sha>`: `git show <sha>` (its message and diff).
2. **The cap** (owner's decision 1): the helper streams git's output and keeps the first 200,000 characters. It
   counts the whole output and cuts back to the last line break, then adds `agent-mcp: diff cut at 200,000 of
   <N> characters`. Each git call has a 60-second limit.
3. **Failure before agy starts (O3).** In `startAcp` (`src/backends/agy-acp.ts:263`), before agy is spawned,
   a `review` with `review_target` that is not the doctor probe calls `reviewDiff`. If any git call fails, the
   ref is refused or the limit passes, `startAcp` throws an `Error` whose message is
   `review_diff_failed: <step> <status>`, built only from fixed parts: the step (`rev-parse`, `merge-base`,
   `diff`, `show`, `ls-files`, `ref`) and the exit code, signal or `timeout`. agy is never started.
   `errorCode` (`src/runs.ts:149`) maps any message starting with `review_diff_failed` to that fixed code.
   git's own output (stderr, which can echo the caller's ref or paths) is never kept; the debug log, which
   records the error message (`src/debuglog.ts:21`), gets the step and status only.
   An empty diff is not a failure: the prompt then says
   `agent-mcp: the diff for <target> is empty`.
4. **The prompt.** `firstPrompt(spec, diff?)` puts the diff after the `Review target:` line, which stays:
   `Diff for <target>, produced by agent-mcp:`, then the text in a fenced block. The fence is one backtick
   longer than the longest backtick run in the diff, at least three, so the diff can't close it. A resumed
   session gets the same first prompt (`agy-acp.ts:452`).
5. **Scope** (owner's decision 2): agy on ACP only. The print transport (`src/backends/agy.ts:201`), Codex,
   Claude, agy `ask` and `implement`, and runs without `review_target` don't call `reviewDiff`, and their
   prompts don't change. The #136 no-shell note and the denial rule are unchanged.
6. **Docs:**
   - `docs/security.md` §4: replace "pass the diff in the prompt" with a sentence saying that agent-mcp puts
     the `review_target` diff in the prompt itself, with its git safety flags and the cap.
   - `docs/tools.md` near line 151: one sentence on what agy does with `review_target`.
   - `src/server.ts:767-769`, the second-opinion prompt: one clause that on agy, `review_target` puts the diff
     in agy's prompt.
   - `CHANGELOG.md`: one Added line.

## Alternatives rejected

- **Allow `git` commands for agy:** ACP has no sandbox, agy writes the command line, and repository config
  can make `git diff` run programs. Option B, a read-only git tool server, is deferred; the owner chose A.
- **Write the diff to a file for agy to read:** it changes the workspace that the read-only checks watch,
  and agy might not read it.
- **Reuse `captureDiff`:** it writes a file and caps at 1 MiB of bytes. The prompt needs text, a character
  cap and the full count.
- **Compute the diff in `RunManager`:** only agy on ACP needs it, so it lives next to `firstPrompt`.

## Risks

- **Repository config.** Diffing the worktree can run a clean filter that the local `.git/config` defines.
  This is not new: `snapshot()` (`src/policy.ts:288`) already runs `git add -A` on the worktree before every
  review. Hooks, fsmonitor, external diff and textconv stay off.
- **Large diffs** cost tokens up to the cap (about 50,000 tokens). The cut note tells agy the diff is partial.
- **Prompt size.** If agy refuses a 200,000-character prompt, the live check (O5) shows it. The fix would be
  a smaller cap, which needs your approval.
- **Hosts:** p620 and razer at the next agent-mcp bump.

## Verification

- O1: `test/diff.test.ts` on a temporary git repository (a workspace in a subfolder sees only its own
  changes, for all three targets; a repository with `format.pretty`, notes and `log.showSignature` set still
  gives the commit's message): `uncommitted` holds a staged and an unstaged change
  plus an untracked file's name (not its content); `base:main` holds the branch's commits; `commit:<sha>`
  holds that commit. `test/agy-acp.test.ts`: a review with `review_target` has the `Diff for` block in its
  prompt, after the `Review target:` line.
- O2: `test/diff.test.ts`: a diff over 200,000 characters is cut at a line break, ends with the cut note and
  the true count, and is no longer than the cap plus the note.
- O3: `test/diff.test.ts`: a missing ref, a ref starting with `-` and a non-repository directory throw.
  `test/agy-acp.test.ts`: such a review fails with `review_diff_failed` and the fake agy is never spawned. A
  `test/runs.test.ts` check confirms the result's error is the fixed code.
- O4: `npm run check`. The existing ask, implement, probe, print-transport, Codex and Claude prompt tests pass
  unchanged. A test shows a review without `review_target` sends no `Diff for` block.
- O5: pre-merge, from the branch:
  1. `doctor --probe --backend agy` with a scratch `XDG_STATE_HOME`;
  2. an agy review through the branch's `RunManager`, with `review_target: "base:main"` on a scratch repository
     whose branch has a known change, and the prompt "Review this change; answer in three lines." It must
     succeed and its answer must name the change.

  After the deploy, the same review through the deployed code.
