---
status: approved
issue: 104
intent: intent/2026-12-10-104-nanobanana-backend.md
---

# Spec: Hand image work to Nano Banana 3 through agy as a coder

## Design

### Shape

No new backend. An image handoff is an ordinary agy `implement` run.
agy hands the request to its built-in `image-generator` subagent, which
calls `generate_image` on `gemini-nano-banana-3` with the owner's
subscription login.

```mermaid
sequenceDiagram
  participant M as Manager
  participant A as agent-mcp
  participant G as agy (coder)
  participant S as image-generator
  M->>A: run_start agy implement
  A->>G: agy acp, AGY_CODER=1
  G->>S: invoke_subagent (guard: type check)
  S->>S: generate_image (guard: paths)
  S-->>G: image saved
  S-->>S: saves brain/<sessionId>/*.jpg
  G-->>A: invoke_subagent completed
  A->>A: copy into worktree (3c)
  A-->>M: changed_files
```

### Parts

The work splits into four parts, in two repositories.

**1. Live gate, done 2026-12-10.** A scratch recorder ran `agy acp`
directly, logging every JSON-RPC frame, and rejected every permission
request. It found:

- `invoke_subagent` (`TypeName: "image-generator"`) shows up as
  `tool_call` and then `tool_call_update` with `status: "completed"`
  almost at once. There is no `rawOutput` and no path.
- The subagent's own `generate_image` call never appears over ACP, and
  asked for no permission.
- The image is saved as
  `~/.gemini/antigravity-cli/brain/<sessionId>/<name>_<ms>.jpg` (JPEG,
  1024x1024). `<sessionId>` is the id from `session/new`. Next to it
  are `scratch/`, `.system_generated/` and `.user_uploaded/`.
- agy itself reported that the tool cannot choose where it saves.

Still unobserved: a failure frame, and whether the guard hook sees
`generate_image`. Both are covered by parts 2 and 4.

**2. nixos_config#3602, through that repo's own workflow.**
`modules/programs/agy-guard-adapter.sh` gets three new cases. The
default branch stays `deny`.

- `invoke_subagent`: allowed only when exactly one argument key that
  case-folds to `typename` exists, and its value is `image-generator`.
  Duplicate or unknown path-like keys are denied, as the existing
  duplicate-key and path-key checks already do.
- `generate_image`: every `ImagePaths` entry must pass the same checks
  as the write tools:
  - absolute, with no `%`;
  - resolved inside `AGY_WORKTREE`;
  - not in `.git`, `.claude`, `.envrc` and the other protected
    locations;
  - not hard-linked.

  `ImageName` is checked for `/`, `..` and NUL, so it cannot steer the
  output path.
- The subagent's reply tool (its name comes from gate 1(b)): allowed.
  It writes nothing.

Bypass check (reopened after codex r1, F7). After #3602 is deployed,
one live `implement` run asks for an edit with an `ImagePaths` entry
outside the worktree. The guard must deny it. If the subagent's calls
bypass the hook, O5 cannot be met: the work stops and returns to the
owner. A documented gap is not accepted.

Each guard case gets a positive and a negative test in #3602:
- a valid `generate_image`;
- the reply tool;
- a missing, duplicate or other `TypeName`;
- `%`, outside, protected and hard-linked `ImagePaths`;
- an `ImageName` with `/`, `..` or NUL.

**3. Getting the image into the worktree.** Reopened after the gate.

- **3a is rejected:** the tool cannot save into the worktree.
- **3b is rejected:** the guard denies `.gemini` in any argument.
- **3c, with session-folder provenance.** agy gives no structured path,
  so provenance comes from the session folder instead.
  `src/backends/agy-acp.ts` copies only when:
  - **Trigger:** this run is `implement`, and during the current turn a
    `tool_call` named `invoke_subagent`, with
    `rawInput.TypeName === "image-generator"`, reached
    `status: "completed"` for this run's `sessionId`. Every check uses
    the turn's own frames. `review` and `ask` never copy.
  - **Candidates:** the regular files directly in
    `<agy brain root>/<sessionId>/`, never in its subdirectories. Each
    must have an mtime at or after the turn's start, and a name matching
    `^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(png|jpe?g)$`. The brain root
    is `~/.gemini/antigravity-cli/brain`, resolved once with
    `realpath`. The session folder must be a real directory inside it.
  - **Source:** open with `O_NOFOLLOW`; `fstat` shows a regular file
    with link count 1; PNG or JPEG magic bytes; at most 20 MB, enforced
    while reading. Validation and the copy use the same handle.
  - **Destination:** `agy-images/` opened relative to the worktree with
    `O_NOFOLLOW|O_DIRECTORY` (created if missing); the file created with
    `O_CREAT|O_EXCL|O_NOFOLLOW`; a partial file deleted on error.
  - **When:** after the turn's `session/prompt` response and before
    `done` resolves, so the manager's snapshot sees the files.
  - **Errors:** a refused or failed copy is a `warning` event only. It
    is not a `denied_actions` entry, so it never fails a turn that
    otherwise succeeded. With no image copied, the normal `empty_diff`
    verdict applies.
  - The copied files appear in `changed_files` through the existing
    diff (`src/diff.ts:52`).

**4. Failures (O6).** Reopened after the gate. ACP exposes no structured
image error, and #89 forbids classifying text. So agent-mcp adds no
mapping, no retry pattern and no config key.

- An image run that copies nothing and changes nothing else ends
  `empty_diff`, with agy's text in the result. If agy changed other
  files, the run can succeed without an image; the docs tell callers to
  check `changed_files` for `agy-images/`.
- Session-level auth and quota errors keep today's handling.

The docs say this plainly.

**5. Docs (O7).**

- A new section, "Image work", in `skills/agent-mcp-delegate/SKILL.md`,
  with a prompt template:

  ```text
  Use your image-generator subagent to make <subject>, aspect ratio
  <one of 7>, references <worktree paths>.
  ```

  The template names no save location: agy cannot choose one, and
  agent-mcp places the image in `agy-images/`.

  It also covers follow-up edits: a new `implement` run with
  `resume_session`, in the same worktree, with the earlier image (now in
  the worktree) as a reference.
- An agy note in `docs/tools.md`.
- A security note in `docs/security.md`.

## Alternatives rejected

- **A direct Gemini API backend with `GEMINI_API_KEY`.** It would give
  the full feature set (size, transparency, SVG, upscale). The owner
  chose the subscription login and a reduced v1.
- **Calling `cloudcode-pa.googleapis.com` with agy's OAuth token from
  agent-mcp.** It uses agy's credential outside agy, an unpublished
  API, and breaks #88.
- **Running image work as `ask` to avoid the guard.** `ask` must not
  write files, and the image could not reach the worktree.
- **agy copying its own artifact in (3b).** The guard denies `.gemini`
  in any argument (#2291).
- **Tool-result provenance for 3c.** agy sends no path or output for
  `invoke_subagent`.
- **Copying any new image under `brain/`.** Only this session's folder,
  this turn, and a completed image-generator call count.
- **A retry pattern on agy text.** There is no structured status, and
  text classification is forbidden (#89).
- **Documenting a hook bypass.** It contradicts O5.
- **Turning the guard off (`AGY_CODER` unset) for image runs.** That
  removes every write and command check from the run.
- **Allowing all subagents.** Other subagent types can run commands
  and edits under rules the guard does not see.

## Risks

- **Capacity:** `gemini-nano-banana-3` returned 503 at launch. Gate 1
  can be blocked for days, and everything waits on it.
- **agy auto-update:** an update can rename `generate_image`, its
  arguments or the subagent. The guard then denies by default, so it
  fails closed. The ACP handshake gate does not catch tool renames; the
  docs name the symptom.
- **Guard hole:** a `generate_image` reference path outside the
  worktree would let the model read any image the user can read. The
  path checks above, and their tests in nixos_config, cover this.
- **Hosts:** the guard ships to every host through nixos_config. A bug
  blocks all agy coder runs there. p510 needs the owner's OK to
  rebuild.
- **Quota:** image runs share the owner's subscription quota with
  interactive agy use.

## Verification

- **O1:** before merge, 3c unit tests in `test/agy-acp.test.ts`. The
  fake agent replays the recorded frames (sanitised) and writes a JPEG
  into a temporary brain root under the run's session id.
  - The copy happens, and the manager verdict is `succeeded` with the
    file in `changed_files`.
  - Nothing is copied for: no completed image-generator call; another
    `TypeName`; another session's folder; a file older than the turn; a
    subdirectory file; a symlink; a hard link; a swapped source; a
    symlinked `agy-images`; an existing target; oversize; non-image
    magic; `ask` and `review`.
  - A refusal leaves only a warning.

  After deploy: a live `implement` run → `succeeded`, the JPEG is in
  `changed_files`, and `file` reports JPEG image data.
- **O2:** after deploy, a new `implement` run with `resume_session` in
  the same worktree → a second image changes. The recorder shows the
  first image as `ImagePaths`.
- **O3:** the recorder shows the requested `AspectRatio` and
  `ImagePaths`. The #3602 tests deny an outside reference.
- **O4:** before merge:
  - a fake-child test in `test/agy-acp.test.ts` asserts that the
    launched agy environment holds no `*_API_KEY` or `GEMINI_*`
    variable;
  - the existing secret-filter tests (`test/policy.test.ts`) still pass;
  - `grep -rE "ya29\.|oauth|/home/" test/fixtures/agy/` finds nothing
    in the committed recordings.
- **O5:** the #3602 positive and negative guard tests, and the live
  bypass check in part 2.
- **O6:** a fixture test in which the image-generator call completes but
  no image appears → the manager verdict is `empty_diff`, with agy's
  text kept. `test/config.test.ts:48` is unchanged.
- **O7:** `npm run check` (lint, types, tests, skill frontmatter in
  `test/package.test.ts`) passes, and the skill section and docs are in
  the diff.
