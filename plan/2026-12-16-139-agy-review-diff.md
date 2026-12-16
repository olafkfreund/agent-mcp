---
status: draft
issue: 139
spec: spec/2026-12-16-139-agy-review-diff.md
coders:
  1: codex   # another provider named: the owner wants Codex coding on agent-mcp
  2: codex   # another provider named: the owner wants Codex coding on agent-mcp
tiers:
  1: "heavy — runs git on caller-supplied refs (option injection, repository config) at a trust boundary"
  2: "standard — wires the helper into agy ACP startup and the prompt, with a fixed error code and tests"
  3: "light — docs, one caller-guidance clause and a changelog line, checked by grep and npm run check"
reviewers:
  - codex-plan  # agent-team plan review (Codex is the plan reviewer); step 1 is heavy
  - agy-diff    # agent-team diff review: Codex implements, so agy reviews; the owner wants agy reviewing
files:
  - src/diff.ts
  - src/backends/agy-acp.ts
  - src/runs.ts
  - src/server.ts
  - test/diff.test.ts
  - test/agy-acp.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - docs/security.md
  - docs/tools.md
  - CHANGELOG.md
  - plan/2026-12-16-139-agy-review-diff.md
dependencies: []
---

# Plan: agy reviews with review_target get the diff in the prompt

Approved decisions (spec, approved in `c37de12`; intent decisions in `1c95d6d`):

- New `reviewDiff(cwd: string, target: ReviewTarget): Promise<string>` in `src/diff.ts`. Every git call uses the
  environment of `git()` (`src/policy.ts:180`: `gitEnv()`, `LC_ALL=C`, `GIT_OPTIONAL_LOCKS=0`) and `GIT_SAFE`
  (`src/policy.ts:175`); every diff adds `--no-ext-diff --no-textconv --no-color -M`. A ref starting with `-` is
  refused; each ref is resolved with `rev-parse --verify --quiet --end-of-options <ref>^{commit}` and only the
  resolved SHA reaches a diff command.
- Targets (as Codex's native review): `uncommitted` = `git diff HEAD` plus untracked names from
  `ls-files --others --exclude-standard -z` under a line saying their content is not included; `base:<ref>` =
  `merge-base HEAD <sha>`, then `git diff <merge-base>`; `commit:<sha>` = `git show <sha>`.
- Cap: stream git's stdout, keep the first 200,000 characters, count the whole output, cut back to the last line
  break, add `agent-mcp: diff cut at 200,000 of <N> characters`. Each git call has a 60-second limit. The cap
  applies to the whole text (diff and untracked names).
- An empty diff is not a failure: the text is `agent-mcp: the diff for <target> is empty`.
- `startAcp` (`src/backends/agy-acp.ts:263`) calls `reviewDiff` for a `review` with `review_target` and no
  `acp_probe`, before `launch` (line 298), so agy is never spawned on failure; any failure throws
  `Error("review_diff_failed")`. `errorCode` (`src/runs.ts:149`) returns `review_diff_failed` as a fixed code.
- `firstPrompt(spec, diff?)` puts, after the `Review target:` line (which stays), `Diff for <target>, produced
  by agent-mcp:` and the text in a fenced block whose fence is one backtick longer than the longest backtick run
  in the text, at least three. Resumed sessions get the same first prompt (line 452).
- Scope: agy ACP only. Print transport (`src/backends/agy.ts:201`), Codex, Claude, agy `ask` and `implement`, and
  runs without `review_target` are unchanged. The #136 no-shell note and the denial rule are unchanged.
- Docs: `docs/security.md` §4 replaces "pass the diff in the prompt"; `docs/tools.md` near line 151 one sentence;
  `src/server.ts:767-769` second-opinion text one clause; `CHANGELOG.md` one Added line.
- Rejected: allowing `git` for agy; a diff file in the workspace; reusing `captureDiff`; computing it in
  `RunManager`. Option B (a git tool server) is deferred.
- Accepted risk: a clean filter from the local `.git/config` can run when the worktree is diffed; `snapshot()`
  (`src/policy.ts:288`) already runs `git add -A` before every review, so this is not new.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 an agy ACP review with review_target gets the diff | `node --test` diff and agy-acp tests | pre-merge |
| O2 a diff over the cap is cut with a note and count | `node --test test/diff.test.ts` | pre-merge |
| O3 an unresolvable target fails before agy starts | `node --test` diff, agy-acp and runs tests | pre-merge |
| O4 other backends, kinds and runs unchanged | `npm run check` | pre-merge |
| O5 a live agy review with only base:main reviews the diff | branch `RunManager` live run | pre-merge |

## Steps

1. `src/diff.ts`, new `test/diff.test.ts`:
   - add `reviewDiff` as above, exported, with a small internal streaming runner (spawn, stdout only, stderr
     ignored, 60-second kill, non-zero exit throws). Keep `captureDiff` unchanged;
   - the character cap is a named constant `REVIEW_DIFF_CAP = 200_000`;
   - tests on a temporary repository (`git init -b main`, as `test/agy-acp.test.ts:420` does):
     - `uncommitted`: a staged and an unstaged change appear; an untracked file's name appears, its content
       does not;
     - `base:main` from a branch with one commit: that commit's change appears, the file on `main` that the
       branch did not touch does not;
     - `commit:<sha>`: that commit's message and change appear;
     - a clean tree with `uncommitted` gives the empty-diff text;
     - over the cap (one file of about 250,000 characters across many lines): the result ends with
       `agent-mcp: diff cut at 200,000 of <N> characters` with the true N, the kept part ends at a line break
       and is at most 200,000 characters;
     - `base:-x`, `base:no-such-ref`, `commit:0000000` and a directory that is not a repository all reject;
     - a repository with `core.hooksPath` and `diff.external` set in `.git/config` to scripts that write a
       marker file: after `reviewDiff`, no marker file exists.
   - red first: the tests fail before `reviewDiff` exists (import error is acceptable for a new export; record
     the failing command).
   → verify by `node --test test/diff.test.ts`, then `npm run check`
   Deps: none
   Traps: lint is `oxlint --type-aware --deny-warnings`; never pass an unresolved ref to `diff` or `show`;
   `execFile`'s default `maxBuffer` (1 MiB) would throw on large diffs, so stream instead
   Skills: none

2. `src/backends/agy-acp.ts:125-137` and `:263-298`, `src/runs.ts:149`, `test/agy-acp.test.ts`,
   `test/runs.test.ts`:
   - `startAcp`: after the mode and effort checks, before `launch`, when `spec.kind === "review" &&
     spec.review_target && !spec.acp_probe`, `const diff = await reviewDiff(spec.cwd, spec.review_target)
     .catch(() => { throw new Error("review_diff_failed"); })`; pass it to `firstPrompt(spec, diff)` at line 452;
   - `firstPrompt(spec, diff?)`: after the `Review target:` entry, add the `Diff for` block when `diff` is a
     string; fence as decided;
   - `errorCode`: add `"review_diff_failed"` to the list of codes returned as they are (line 152);
   - tests in `test/agy-acp.test.ts`:
     - the existing review test (line 102) runs in the harness cwd, which is not a repository: before starting,
       `git init -b main` there and commit one file, so `uncommitted` resolves; its other assertions stay;
     - new "agy acp review with review_target sends the diff after the target line (#139)": a repository with
       one uncommitted change; the `session/prompt` text has `Review target: uncommitted`, then the `Diff for
       uncommitted, produced by agent-mcp:` block containing the change;
     - new "agy acp fails a review whose target git can't resolve, before spawning agy (#139)": `review_target:
       "base:no-such-ref"`; the outcome is failed with error `review_diff_failed`, and `fake.transcript()` is
       empty (agy never ran);
     - a review without `review_target` and an `ask` have no `Diff for` text;
     - a diff containing a line of four backticks gets a fence of at least five;
   - `test/runs.test.ts`: an adapter whose `start` throws `Error("review_diff_failed")` gives a result `error`
     of `review_diff_failed`.
   → verify by `node --test test/agy-acp.test.ts test/runs.test.ts test/agy.test.ts`, then `npm run check`
   Deps: 1
   Traps: do not change `answerPermission`, `src/policy.ts` or `src/backends/agy.ts`; the #136 prompt tests
   (ask, implement, probe exact text) must pass unchanged; the doctor probe test must pass unchanged
   Skills: none

3. `docs/security.md:238-242`, `docs/tools.md:151`, `src/server.ts:767-769`, `CHANGELOG.md`:
   - `docs/security.md`: replace "Because commands are denied, an agy reviewer can't run `git diff`: pass the
     diff in the prompt." with "Because commands are denied, an agy reviewer can't run `git diff`; for a
     `review` with `review_target`, agent-mcp runs git itself (hooks, fsmonitor, external diff and textconv
     off) and puts up to 200,000 characters of the diff in the first prompt (#139)."
   - `docs/tools.md`: after the Codex sentence at line 151, "On agy (ACP), `review_target` makes agent-mcp put
     the target's diff in the prompt, which agy follows (#139)."
   - `src/server.ts` second-opinion text: after "...the result says prompt_ignored." add " On agy,
     review_target puts the diff in agy's prompt and the prompt is still followed."
   - `CHANGELOG.md` Unreleased, first line: "- Added: an agy review on ACP with `review_target` gets the
     target's diff in its prompt, produced by agent-mcp with its git safety flags and cut at 200,000
     characters; a target git can't resolve fails with `review_diff_failed` (#139)."
   → verify by `grep -n "#139" docs/security.md docs/tools.md CHANGELOG.md` and `npm run check`
   Deps: 2
   Traps: `test/server.test.ts:492` matches `/review_target only for a plain native review[\s\S]*prompt_ignored/`;
   keep that wording; add a check there for the new clause
   Skills: none

## Post-merge

1. Bump agent-mcp in nixos_config and deploy to p620 and razer (procedure as for #136); `systemctl --failed`
   and `systemctl --user --failed` empty on both.
2. On the deployed code: `agent-mcp doctor --probe-if-changed --backend agy` reports `acp-probe` ok, and the O5
   review through the deployed `RunManager` succeeds and names the change.

## Tests

- `node --test test/diff.test.ts test/agy-acp.test.ts test/runs.test.ts test/agy.test.ts` → all pass.
- `npm run check` → 0 fail.
- Live (manager, pre-merge), one absolute scratch `XDG_STATE_HOME`:
  1. `XDG_STATE_HOME=<scratch>/state node src/cli.ts doctor --probe --backend agy` → `agy` / `acp-probe` `ok`;
  2. a scratch repository on branch `feature` off `main`, with one commit that adds a function with an obvious
     off-by-one; a scratchpad driver builds this worktree's `RunManager` (default config, `stateDir` the scratch
     state) and starts `{ backend: "agy", kind: "review", role: "reviewer", review_target: "base:main",
     prompt: "Review this change; answer in three lines." }` → `succeeded`, no denials, and the answer names the
     added function or the off-by-one.

## Rollback

Revert the squash commit; redeploy the previous agent-mcp pin. No data or state format changes.

## Deviations

None yet.

## Evidence

## Review triage
