---
status: approved
issue: 104
spec: spec/2026-12-10-104-nanobanana-backend.md
tiers:
  1: standard  # committed frames must carry no identifier; the fake agent gains an image scenario
  2: heavy     # copies files from outside the worktree into it: provenance, symlink and race safety
  3: light     # one environment test through the production launch path
  4: light     # skill and docs text, checked by npm run check
coders:
  2: codex  # owner wants Codex and agy as coders; heavy step, a second provider implements it
  4: agy    # owner wants Codex and agy as coders; independent once step 2 is done
reviewers:
  - codex  # plan review (team policy)
  - agy    # diff review of step 2, which Codex implemented
  - codex  # diff review of steps 1, 3 and 4, which the manager and agy implemented
files:
  - src/backends/agy-acp.ts
  - test/agy-acp.test.ts
  - test/fixtures/agy/fake-acp.mjs        # image scenario
  - test/fixtures/agy/image-ok.ndjson     # sanitised recorded frames
  - skills/agent-mcp-delegate/SKILL.md
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-10-104-nanobanana-backend.md
dependencies: []
---

# Plan: Hand image work to Nano Banana 3 through agy as a coder

## Approved decisions

From the intent and spec approved at `50d315d`.

- **No new backend, no config key, no API key.** An image handoff is an
  agy `implement` run. agy's `image-generator` subagent calls
  `generate_image` on `gemini-nano-banana-3`, with the owner's agy
  subscription.
  - v1 controls: prompt; `AspectRatio` (`1:1`, `2:3`, `3:2`, `3:4`,
    `4:3`, `9:16`, `16:9`); `ImagePaths`; `ImageName`.
- **What the live gate (2026-12-10) recorded.**
  - `invoke_subagent` (`rawInput.TypeName: "image-generator"`) goes
    `tool_call` → `tool_call_update` `completed`, with no output or
    path.
  - `generate_image` is not visible over ACP and asks no permission.
  - The image lands in
    `~/.gemini/antigravity-cli/brain/<sessionId>/<name>_<ms>.jpg`
    (JPEG, 1024x1024), next to `scratch/`, `.system_generated/` and
    `.user_uploaded/`.
- **The guard belongs to nixos_config#3602, in that repo's workflow.**
  - It allows `invoke_subagent` for a single case-folded `TypeName`
    equal to `image-generator`, `generate_image` with checked
    `ImagePaths` and `ImageName`, and the reply tool. It denies
    everything else.
  - After deploy, a live bypass check: an outside `ImagePaths` must be
    denied by the guard. If the subagent bypasses the hook, the work
    stops and goes back to the owner.
- **3c, the copy in `src/backends/agy-acp.ts`.** 3a and 3b are
  rejected.
  - **Trigger:** an `implement` run, where during the current turn a
    `tool_call` `invoke_subagent` with
    `rawInput.TypeName === "image-generator"` reached `completed` for
    this run's `sessionId`. `review` and `ask` never copy.
  - **Candidates:** regular files directly in
    `<HOME>/.gemini/antigravity-cli/brain/<sessionId>/`. Each needs an
    mtime at or after the turn start and a name matching
    `^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(png|jpe?g)$`.
    - `<HOME>` is `spec.env.HOME`, the child's home.
    - The brain root is resolved with `realpath`, and the session folder
      must be a real directory inside it.
  - **Held directories (codex r3 F2).** Node has no `openat`, so every
    child is reached through a held directory handle at
    `/proc/self/fd/<fd>/<name>`. That path resolves to the held
    directory itself, not by name. On a host without `/proc/self/fd`,
    nothing is copied and a warning is emitted.
    - `sessionId` must match `^[0-9a-f-]{36}$`.
    - The brain root is opened with `O_DIRECTORY`, then the session
      folder through it with `O_DIRECTORY|O_NOFOLLOW`. A symlinked or
      swapped session folder fails here.
    - The brain root's `realpath` is opened with
      `O_DIRECTORY|O_NOFOLLOW`; `fstat` of that handle must match the
      `dev`/`ino` that `stat` gave for the same path (codex r4 F2).
    - Candidates are listed with `readdir` on the held session folder;
      only entries whose dirent type is a regular file go on.
  - **One run per session (codex r4 F1).** Two runs in different
    worktrees can resume the same session. For the turn, the adapter
    holds a lock file `agy-image-sessions/<sessionId>` in agent-mcp's
    state directory (`activeStateDir`), created with
    `O_CREAT|O_EXCL` and removed in `finally`. If it exists, nothing
    is copied and a warning names the lock; a stale lock after a crash
    gives the same warning until it is removed.
  - **Correlation:** a completion matches only a start with the same
    full (untruncated) `toolCallId` and the same `sessionId`; the
    128-character truncation in event output does not apply here.
  - **Source:** opened through the held session folder with
    `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, so a FIFO cannot block the turn
    (codex r4 F3). Then, through that handle: `fstat` shows a regular
    file with link count 1; PNG or JPEG magic bytes; at most 20 MB,
    enforced while reading. Validation and the copy use one handle.
  - **Destination:** the worktree root is opened with
    `O_DIRECTORY|O_NOFOLLOW`; its `fstat` must match the `dev`/`ino`
    of `cwd` recorded before agy started (codex r4 F2). Through it,
    `agy-images/` is created if missing and opened with
    `O_DIRECTORY|O_NOFOLLOW`. Through that, the file is created with
    `O_CREAT|O_EXCL|O_NOFOLLOW`.
    - After the write, `agy-images` reached by name through the
      worktree handle must still have the held handle's `dev`/`ino`.
    - On any error or mismatch, the file is unlinked through the held
      `agy-images` handle, and only if that entry's `lstat` has the
      written file's `dev`/`ino`; a replacement entry is left alone.
  - **Ignored destination (codex r4 F5):** after a copy,
    `git check-ignore -q -- agy-images/<file>` true gives a warning
    that the image is ignored and will not appear in `changed_files`.
  - **When:** after the turn's `session/prompt` response, before `done`
    resolves.
  - **Errors:** a refusal or failed copy is a `warning` event only,
    never a `denied_actions` entry.
- **Failures (O6).** There is no mapping, retry pattern or config key.
  An image run that copies nothing and changes nothing else ends
  `empty_diff`, with agy's text. If agy changed other files, the run
  can succeed without an image.
  Session-level auth and quota errors keep today's handling.
- **Follow-up edits** are a new `implement` run with `resume_session`,
  in the same worktree, with the earlier image (in `agy-images/`) as a
  reference.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 agy implement run puts the image in the worktree and in changed_files | step 2 manager-level test; live run after deploy | post-merge |
| O2 a resume_session run edits the image with the earlier one as ImagePaths | live resume run after deploy; subagent transcript | post-merge |
| O3 caller controls prompt, aspect ratio and references inside the worktree | live run after deploy; #3602 deny tests | post-merge |
| O4 no new credential in any child, config, log or fixture | step 3 test; step 1 fixture test | pre-merge |
| O5 guard allows only image-generator, generate_image in the worktree and the reply | #3602 tests and live bypass check | post-merge |
| O6 an image run with no image and no other change ends empty_diff with agy's text | step 2 test | pre-merge |
| O7 skill and docs explain image handoff with a prompt template | step 4 diff; `npm run check` | pre-merge |

## Steps

1. **Fixtures and the fake agent.**
   - Commit `test/fixtures/agy/image-ok.ndjson`: the recorded
     `invoke_subagent` `tool_call` and `tool_call_update` frames from
     the gate.
     - Replace the session and call ids with `SESSION`/`CALL_1`, and the
       home path with `/HOME`.
     - Replace both `args.Prompt` and `rawInput.Prompt` with generic
       text.
   - Extend `test/fixtures/agy/fake-acp.mjs` with a per-turn `images`
     list. Each entry is
     `{ typeName, file, content: "jpeg"|"png"|"text"|"big", session: "own"|"other", mtime: "now"|"old", link: "none"|"symlink"|"hard" }`.
     Frames and files are set separately (codex r3 F3):
     - `frames`: a list of `{ typeName, session: "own"|"other",
       completes: true|false, completeSession: "own"|"other",
       completeCallId: "same"|"other" }`. Each sends the recorded
       `tool_call` with `session`'s id, and, if `completes`, the
       `completed` update with `completeSession`'s id and the chosen
       call id (codex r4 F4).
     - `uuidSession: true`: `session/new` returns a fresh
       `crypto.randomUUID()`; image scenarios set it. Without it the
       fake keeps `s-acp`, so existing tests are unchanged.
     - `files`: a list of `{ name, content, folder: "own"|"other"|"sub",
       mtime, link }`. Each is written under
       `<HOME>/.gemini/antigravity-cli/brain/<folder>/` before the turn
       ends.
     - `sessionLink: true`: the own session folder is a symlink to
       another directory.
   - Add a test in `test/agy-acp.test.ts` that fails if any file under
     `test/fixtures/agy/` matches a real session-id UUID, `ya29.`,
     `oauth`, `/home/`, `/tmp/claude-` or the scratchpad path.
   - Verify: `npm run check` is green, and the existing fake-agent tests
     are unchanged.
   - Deps: none.
   - Traps:
     - the fake's existing scenarios must keep working;
     - HOME in tests is a temporary directory, never the real one.

2. **The copy (3c) in `src/backends/agy-acp.ts`.**
   - Implement exactly the trigger, candidate, source, destination,
     timing and error rules under Approved decisions.
     - Record the turn start before `session/prompt`.
     - Track `invoke_subagent` call ids from `tool_call` frames whose
       `rawInput.TypeName` is `image-generator` and whose `sessionId`
       matches, cleared each turn.
     - Copy after the prompt response, inside the turn loop, before
       `done`.
   - Tests in `test/agy-acp.test.ts`, through the manager (`runs.ts`),
     in a temporary git worktree.
     - **Copies:** a JPEG and a PNG → `succeeded`, with both in
       `changed_files` under `agy-images/`.
     - **Copies nothing:** a call that never completes; a completion for
       another session, with a valid file in the own folder; a start in
       the own session whose completion carries another session or
       another call id; another
       `TypeName`; a completion from the previous turn, with the file
       written this turn; a file in another session's folder; an old
       mtime; a file in a subfolder; a symlinked file; a hard-linked
       file; a symlinked session folder; text content with a `.jpg`
       name; more than 20 MB; a FIFO named `x.jpg` (the run still
       settles within the test timeout); a second run resuming the same
       session while the first holds the lock; a worktree root that is
       not the recorded `cwd`; a symlinked `agy-images`; an existing
       target (the earlier file stays unchanged); `ask` and `review`
       runs.
     - **Swapped source:** a unit test of the exported source-open
       helper: list the session folder, replace the listed file with a
       symlink, then open → refused.
     - **Ignored:** a worktree whose `.gitignore` has `agy-images/` →
       the copy happens and a warning says it is ignored.
     - **O6:** a completed image-generator call, no file and no other
       change → `empty_diff`, with agy's text kept.
     - **Warnings only:** a refused file next to a good image still
       gives `succeeded`, with the good image copied. The refusal is a
       `warning` event, and `denied_actions` is empty.
   - Verify: `npm run check` is green. Removing the `O_NOFOLLOW` flag or
     the session check makes a named test fail; record that red output.
   - Deps: 1.
   - Traps:
     - no new npm dependency;
     - the swapped-source test calls the helper directly; the fake agent
       cannot time a swap;
     - Linux-only `/proc/self/fd`: on other hosts the tests assert the
       no-copy warning instead;
     - never read files outside the session folder;
     - `final_text` is never parsed (#89).

3. **No credential in the child (O4).**
   - The fake agent records the names (never the values) of its
     environment variables that match `/_API_KEY$|^GEMINI_|^GOOGLE_/`.
   - A test starts an agy `implement` run through the manager, with
     `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `X_API_KEY` and a non-key
     `GEMINI_SENTINEL` set in the server environment. It asserts that the
     child's recorded set of matching names is empty.
   - Verify: `npm run check` is green, and the existing
     `test/policy.test.ts` secret-filter tests pass.
   - Deps: 1.
   - Traps: go through `childEnv` via the manager, not a hand-built
     `spec.env`.

4. **Docs and skill.**
   - `skills/agent-mcp-delegate/SKILL.md`, a new section "Image work":
     - the prompt template (no save location, since agy cannot choose
       one):

       ```text
       Use your image-generator subagent to make <subject>, aspect
       ratio <one of 7>, references <worktree paths>.
       ```

     - it needs the agy `acp` transport (the default); `print` runs never
       copy images;
     - check `changed_files` for `agy-images/`: a run that also changed
       other files can succeed without an image;

     - images arrive in `agy-images/` as JPEG or PNG; a worktree that
       git-ignores `agy-images/` gets a warning and no `changed_files`
       entry;
     - an image run that copies nothing and changes nothing else ends
       `empty_diff`; one that changed other files can succeed without
       an image;
     - follow-up edits with `resume_session`, using the
       `agy-images/` file as the reference;
     - the limits: 7 ratios, no size, transparency or format;
       subscription quota; busy-time failures with no other change end
       `empty_diff` with agy's text;
     - the symptom of an agy tool rename (the guard denies, or no image
       arrives).
   - `docs/tools.md`: an agy image note.
   - `docs/security.md`: the guard allowlist and the copy rules.
   - `CHANGELOG.md`: one line.
   - Verify: `npm run check` is green, including skill frontmatter in
     `test/package.test.ts`.
   - Deps: 2.
   - Traps: keep the skill frontmatter unchanged.

## Post-merge

Evidence source (codex r3 F1): the image subagent runs as its own agy
conversation. The parent session's
`brain/<sessionId>/.system_generated/subagents/<id>.json` names it.
That conversation's
`brain/<id>/.system_generated/logs/transcript.jsonl` holds the
`generate_image` calls with `AspectRatio` and `ImagePaths`, and any
hook denial. `<sessionId>` is the manager run's `session_id`.

1. Confirm nixos_config#3602 is merged and deployed, and that its guard
   tests pass, each case with a positive and a negative test: a valid
   `generate_image`; the reply tool; a missing, duplicate or other
   `TypeName`; `%`, outside, protected and hard-linked `ImagePaths`;
   an `ImageName` with `/`, `..` or NUL. Then run the
   live bypass check: an `implement` image run with `ImagePaths` outside
   the worktree. The subagent transcript must show the call denied by
   the pre-tool hook with the guard's reason. If the call ran, stop and
   go back to the owner.
2. Bump agent-mcp in nixos_config, deploy (p510 needs the owner's OK),
   and reconnect the clients (memory `nixos-herdr-patch`).
3. Live O1 and O3: an agy `implement` run with the template,
   `AspectRatio: "16:9"` and one reference.
   - The result is `succeeded`, and its `changed_files` lists
     `agy-images/<file>`.
   - `file` reports JPEG image data (the spec's live O1 check).
   - The subagent transcript shows `AspectRatio: "16:9"` and the
     reference in `ImagePaths`.
4. Live O2: a new `implement` run with `resume_session`, "make it
   blue". A second image is listed in `changed_files`, and the new
   subagent transcript shows the first `agy-images/` file as
   `ImagePaths`.
5. Tick O1, O2, O3 and O5 on #104, then close it.

## Tests

```bash
npm run check
```

Expected: lint, types and all tests are green, including the new
`test/agy-acp.test.ts` cases.

## Rollback

- Revert the PR. Images stay in agy's folder, and nothing else changes.
- The guard change rolls back through #3602's own revert.

## Deviations

- Step 1: the fixture scan's UUID check covers `image-ok.ndjson` only.
  The #1 recordings (`ask`, `mcp-allowed`, `mcp-deny`,
  `multiturn-sigint`) carry agy session ids and are used by six test
  files; rewriting them is outside this plan's `files:`. The other
  patterns apply to every fixture.
- Step 1: the fake's `files` entries also take `content: "fifo"`
  (made with `mkfifo`), which step 2's FIFO test needs.
- Step 2 (Codex): `prompting` is now false between turns, so a
  permission request that arrives after a prompt's response and before
  the next prompt is cancelled. Before, it stayed true after the first
  prompt. This is stricter and matches the existing "only during this
  run's own turn" comment.
- Step 2 (Codex), residual: the session lock stops a second run from
  copying, but the second run's agy can still write into the shared
  session folder, and the lock holder may then copy that image. Both
  runs are on the same session the caller chose to share.
- Step 4: `test/package.test.ts` caps a skill at 150 lines and
  `agent-mcp-delegate` was at 143, so the skill's "Image work" section
  is three lines (template, `changed_files`, `resume_session`) and
  points to `docs/tools.md`, which carries the full list from step 4.
  `docs/security.md` also notes the shared-session residual above.

## Evidence

- 1: `npm run check` → lint, both tsc passes and 471 tests green
- 1 red: `node --test --test-name-pattern="carry no session" test/agy-acp.test.ts` with a UUID planted in image-ok.ndjson → `AssertionError: image-ok.ndjson carries a session id`
- 2: 837640f..HEAD diff by Codex (run 9e225806, gpt-6.2-astra high); `npm run check` (manager rerun) → lint, both tsc passes and 489 tests green
- 2 red: `node --test test/agy-acp.test.ts` with O_NOFOLLOW removed from openImageSource → `image source open refuses a listed file replaced by a symlink`: `Missing expected rejection: a swapped source symlink must be refused`; with the frame session check removed → `image copy rejects foreign session` and `foreign completion`: `foreign session must not authorize an image copy`
- 3: `npm run check` → lint, both tsc passes and 490 tests green (includes test/policy.test.ts secret filters)
- O4: `node --test --test-name-pattern=O4 test/agy-acp.test.ts` → pass; every `agy acp` launch by the manager records `keyNames: []` with GEMINI_API_KEY, GOOGLE_API_KEY, X_API_KEY and GEMINI_SENTINEL in the server environment
- 3 red: same test with childEnv made to pass GEMINI_SENTINEL → `AssertionError: {"argv":["acp"],...,"keyNames":["GEMINI_SENTINEL"]}`. Breaking stripSecrets in childEnv alone does not leak a *_API_KEY: the launcher strips again (src/backends/codex.ts:151)
- O4: after codex-diff r1, `node --test --test-name-pattern=O4 test/agy-acp.test.ts` with childEnv leaking GEMINI_SENTINEL → `AssertionError: {"argv":["--version"],"keyNames":["GEMINI_SENTINEL"]}`; restored → pass; `npm run check` → exit 0, 490 tests
- 4: agy run 5ca46908 (gemini-4-hydrogen-low) wrote the docs; the manager fixed the brain path (agy's guard denied writing `.gemini`), cut the skill section to fit the 150-line cap, and ran `npm run check` → exit 0, 490 tests green
- O7: skills/agent-mcp-delegate/SKILL.md

## Review triage

- codex r1: 9 findings (model not reported; verdict NOT READY)
- codex r1 F1 [blocker] step 3 copy not confined at point of use: destination parent symlink, check-then-copy race, no byte limit on the open file => fixed (82ad992; plan step 4)
- codex r1 F2 [blocker] step 1 cannot observe what it must: hook logs nothing without AGY_CODER, AGY_GUARD_LOG has no args, ACP events drop args, ask denies run_command, guard denies any arg containing .gemini => fixed (82ad992; raw ACP recorder, 3b rejected)
- codex r1 F3 [blocker] a successful run cannot select the error branch or prove a structured session-bound path => fixed (82ad992; separate G1 failure and G2 success recordings)
- codex r1 F4 [blocker] step 3 trusts session/update without session, turn and tool provenance => fixed (82ad992; plan step 4 provenance rules and tests)
- codex r1 F5 [blocker] step 4 leaves the outcome undefined; global transient default also matches claude and agy print => fixed (82ad992; plan steps 2 and 3)
- codex r1 F6 O2 via follow_up on a finished run returns run_finished; event log lacks args => fixed (82ad992; resume_session and recorder)
- codex r1 F7 step 2 probes incomplete; documenting a hook bypass conflicts with O5 => fixed (82ad992; #3602 tests and live bypass check, stop on bypass)
- codex r1 F8 O4 has no pre-merge proof; debug log has no env snapshot => fixed (82ad992; plan step 5 and fixture grep)
- codex r1 F9 files list misses test/config.test.ts, test/agy-acp.test.ts, test/runs.test.ts; step 5 deps => fixed (82ad992; files list and step 6 deps)
- codex r2: 7 findings (model not reported; verdict NOT READY)
- codex r2 F1 [blocker] G2 has no stop when neither 3a nor every 3c prerequisite is shown; the scratch recorder must answer permissions with production rules; the bypass check must attribute the denial to the guard => fixed (414de30; gate recorded: no structured path, so session-folder provenance; post-merge bypass check reads the hook denial from agy's transcript)
- codex r2 F2 [blocker] backends.agy.transient_errors also retries agy print results (confirmed src/backends/agy.ts:220); add a print regression or scope to ACP => fixed (414de30; no transient_errors key at all)
- codex r2 F3 [blocker] step 3 manager success test needs the step 4 copy (empty_diff otherwise) => fixed (862e674; copy and its manager-level tests are one step)
- codex r2 F4 blocked-image reason, 403 and the 503 matcher text not covered; text-only fallback cannot meet O6 as approved => fixed (414de30; intent O6 reduced to empty_diff with agy's text, owner approved)
- codex r2 F5 copy needs a completion barrier before done; a refusal in denied_actions fails the run (confirmed src/policy.ts:541) => fixed (862e674; copy before done, refusals are warnings only)
- codex r2 F6 O2/O3 post-merge proof must observe the manager-launched child, not a separate recorder run => fixed (862e674; O2/O3 read generate_image args from agy's session transcript of the manager-launched run, checked present 2026-12-10)
- codex r2 F7 O4 test can pass without exercising childEnv; needs the production launch path and a GEMINI_* sentinel => fixed (862e674; step 3 runs through the manager and childEnv with a GEMINI_SENTINEL)
- codex r3: 5 findings (model not reported; verdict NOT READY)
- codex r3 F1 [blocker] O2/O3 evidence: the parent transcript has no generate_image arguments => fixed (post-merge reads the subagent's own transcript, located via .system_generated/subagents/<id>.json; AspectRatio found there 2026-12-10)
- codex r3 F2 [blocker] session folder not pinned between check and open; no openat in Node => fixed (held directory handles via /proc/self/fd, UUID check, symlinked-session test)
- codex r3 F3 [blocker] fake cannot separate frames from files; warning not asserted => fixed (separate frames/files lists, wrong-session, prior-turn and incomplete cases, warning and empty denied_actions asserted)
- codex r3 F4 O6 empty_diff holds only when the coder changed nothing else => fixed (d7b9884, approved 50d315d)
- codex r3 F5 fixture scan misses oauth, both Prompt fields, live changed_files, #3602 case list, acp prerequisite, template "save it as" => fixed (plan steps 1, 3, 4 and post-merge; spec template wording d7b9884, approved 50d315d)
- codex r4: 6 findings (model not reported; verdict NOT READY)
- codex r4 F1 [blocker] two runs resuming one session can both accept the same image => fixed (per-session O_EXCL lock in the state directory; second-run test)
- codex r4 F2 [blocker] brain and worktree roots opened by name without identity check; agy-images move; cleanup by name; swapped-source test substituted => fixed (dev/ino checks on both roots and agy-images, identity-checked unlink, direct swapped-source helper test)
- codex r4 F3 [blocker] a FIFO candidate can block the open before fstat => fixed (O_NONBLOCK open, dirent regular-file filter, FIFO test)
- codex r4 F4 fake ties completion session and call id to the start; full-id correlation; s-acp is not a UUID => fixed (completeSession/completeCallId, untruncated correlation, uuidSession)
- codex r4 F5 git-ignored agy-images gives empty_diff after a copy => fixed (check-ignore warning, test, docs)
- codex r4 F6 O6 condition missing in summary and skill; #3602 list misses % and ImageName cases; O1 live check must be JPEG; stale 414de30 => fixed (wording, full case list, JPEG, 50d315d)
- codex-diff r1: 6 findings (model not reported; verdict NOT READY)
- codex-diff r1 F1 O4 test misses the `agy --version` child, which the fake exits before recording => fixed (fake writes key names for every launch to transcript.ndjson.env; test checks --version and acp launches; red run recorded)
- codex-diff r1 F2 O4 test does not prove the implement child took a turn => fixed (asserts empty_diff and a session/prompt in the transcript)
- codex-diff r1 F3 UUID exemption covers every fixture but image-ok => fixed (only the four #1 recordings are exempt)
- codex-diff r1 F4 security.md presents the guard allowlist as an agent-mcp guarantee => fixed (stated as host-installed via nixos_config#3602, not part of agent-mcp)
- codex-diff r1 F5 tools.md says every busy-time failure ends empty_diff => fixed (only a normally ended turn; session-level failures keep their verdicts)
- codex-diff r1 F6 skill points to docs/tools.md, which the package does not ship => fixed (GitHub URL)
- agy-diff r1: not obtained (review mode denied run_command for the requested `git diff`; verdict failed: denied_actions)
