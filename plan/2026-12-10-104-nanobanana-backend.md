---
status: draft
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

From the intent and spec approved at `414de30`.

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
  - **Source:** `O_NOFOLLOW` open; `fstat` shows a regular file with
    link count 1; PNG or JPEG magic bytes; at most 20 MB, enforced
    while reading. Validation and the copy use one handle.
  - **Destination:** `agy-images/` opened relative to the worktree with
    `O_NOFOLLOW|O_DIRECTORY` (created if missing); the file created with
    `O_CREAT|O_EXCL|O_NOFOLLOW`; a partial file deleted on error.
  - **When:** after the turn's `session/prompt` response, before `done`
    resolves.
  - **Errors:** a refusal or failed copy is a `warning` event only,
    never a `denied_actions` entry.
- **Failures (O6).** There is no mapping, retry pattern or config key.
  An image run that copies nothing ends `empty_diff`, with agy's text.
  Session-level auth and quota errors keep today's handling.
- **Follow-up edits** are a new `implement` run with `resume_session`,
  in the same worktree, with the earlier image (in `agy-images/`) as a
  reference.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 agy implement run puts the image in the worktree and in changed_files | step 2 manager-level test; live run after deploy | post-merge |
| O2 a resume_session run edits the image with the earlier one as ImagePaths | live resume run after deploy, frames from agy's own session transcript | post-merge |
| O3 caller controls prompt, aspect ratio and references inside the worktree | live run after deploy; #3602 deny tests | post-merge |
| O4 no new credential in any child, config, log or fixture | step 3 test; step 1 fixture test | pre-merge |
| O5 guard allows only image-generator, generate_image in the worktree and the reply | #3602 tests and live bypass check | post-merge |
| O6 an image run with no image ends empty_diff with agy's text | step 2 test | pre-merge |
| O7 skill and docs explain image handoff with a prompt template | step 4 diff; `npm run check` | pre-merge |

## Steps

1. **Fixtures and the fake agent.**
   - Commit `test/fixtures/agy/image-ok.ndjson`: the recorded
     `invoke_subagent` `tool_call` and `tool_call_update` frames from
     the gate.
     - Replace the session and call ids with `SESSION`/`CALL_1`, and the
       home path with `/HOME`.
     - Keep the `rawInput.Prompt` text generic.
   - Extend `test/fixtures/agy/fake-acp.mjs` with a per-turn `images`
     list. Each entry is
     `{ typeName, file, content: "jpeg"|"png"|"text"|"big", session: "own"|"other", mtime: "now"|"old", link: "none"|"symlink"|"hard" }`.
     For each entry the fake:
     - sends the recorded frame pair with this session's id;
     - writes the file into `<HOME>/.gemini/antigravity-cli/brain/<session>/`
       before the `completed` update.
   - Add a test in `test/agy-acp.test.ts` that fails if any file under
     `test/fixtures/agy/` matches a real session-id UUID, `ya29.`,
     `/home/` or the scratchpad path.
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
     - **Copies nothing:** no completed call; another `TypeName`; another
       session's folder; an old mtime; a file in a subfolder; a symlink;
       a hard link; text content with a `.jpg` name; more than 20 MB; a
       symlinked `agy-images`; an existing target (the earlier file is
       left untouched); `ask` and `review` runs.
     - **O6:** a completed image-generator call and no file →
       `empty_diff`, with agy's text kept.
     - **Errors are warnings only:** a refusal next to a good image still
       gives `succeeded`.
   - Verify: `npm run check` is green. Removing the `O_NOFOLLOW` flag or
     the session check makes a named test fail; record that red output.
   - Deps: 1.
   - Traps:
     - no new npm dependency;
     - the swapped-source race is closed by using a single handle and is
       not separately tested;
     - never read files outside the session folder;
     - `final_text` is never parsed (#89).

3. **No credential in the child (O4).**
   - The fake agent records the names (never the values) of its
     environment variables that match `/_API_KEY$|^GEMINI_|^GOOGLE_/`.
   - A test starts an agy `implement` run through the manager, with
     `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `X_API_KEY` and a non-key
     `GEMINI_SENTINEL` set in the server environment. It asserts that
     none reaches the child.
   - Verify: `npm run check` is green, and the existing
     `test/policy.test.ts` secret-filter tests pass.
   - Deps: 1.
   - Traps: go through `childEnv` via the manager, not a hand-built
     `spec.env`.

4. **Docs and skill.**
   - `skills/agent-mcp-delegate/SKILL.md`, a new section "Image work":
     - the prompt template:

       ```text
       Use your image-generator subagent to make <subject>, aspect
       ratio <one of 7>, references <worktree paths>.
       ```

     - images arrive in `agy-images/` as JPEG or PNG;
     - follow-up edits with `resume_session`, using the
       `agy-images/` file as the reference;
     - the limits: 7 ratios, no size, transparency or format;
       subscription quota; busy-time failures end `empty_diff` with
       agy's text;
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

1. Confirm nixos_config#3602 is merged and deployed. Run the live bypass
   check: an `implement` image run with `ImagePaths` outside the
   worktree. The hook denial must appear in agy's session transcript
   (`brain/<sessionId>/.system_generated/logs`). If it doesn't, stop
   and go back to the owner.
2. Bump agent-mcp in nixos_config, deploy (p510 needs the owner's OK),
   and reconnect the clients (memory `nixos-herdr-patch`).
3. Live O1 and O3: an agy `implement` run with the template,
   `AspectRatio: "16:9"` and one reference → `succeeded`, a JPEG in
   `agy-images/`, and `file` reports JPEG image data. Read the
   `generate_image` arguments from agy's session transcript.
4. Live O2: a new `implement` run with `resume_session`, "make it blue"
   → a second image. The transcript shows the first image as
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

None yet.

## Evidence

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
