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
  G->>G: place file in worktree
  A-->>M: changed_files
```

### Parts

The work splits into four parts, in two repositories.

**1. Live gate, run first.** Once `gemini-nano-banana-3` has capacity,
one agy `ask` run in a throwaway worktree records three things. The
results go in the plan's Evidence and fixtures.

- **(a)** The ACP `session/update` events agent-mcp receives for
  `invoke_subagent`, and for the subagent's own calls, if any reach it.
  Today's mapping is `src/backends/agy-acp.ts:195-204`.
- **(b)** The hook payload of `invoke_subagent`, `generate_image` and
  the reply. A logging hook records these, through the guard's existing
  `AGY_GUARD_LOG`.
- **(c)** The absolute path of the saved image, and whether it is under
  `~/.gemini/antigravity-cli/brain/<conversation>/`.

  The run is `ask` because the guard is not active there, so the gate
  works before nixos_config#3602 ships.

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

If gate 1(b) shows the subagent's calls do not pass through the hook,
the `generate_image` case is unnecessary. Its `ImagePaths` then cannot
be checked by the guard, and the plan records that gap in
`docs/security.md` instead of claiming it is enforced.

**3. Getting the image into the worktree.** Taken in this order; gate
1(c) decides which one.

- **3a.** The subagent can be told an output inside the worktree. Then
  nothing more is needed.
- **3b.** agy's main agent copies the artifact in with `run_command`.
  This is used only if `claude-coder-guard` already allows a `cp` whose
  source is agy's artifacts directory. No guard change is made for
  this.
- **3c.** Otherwise, agent-mcp copies it. After an agy `implement` run,
  `src/backends/agy-acp.ts` takes image paths only from the structured
  tool-result events of gate 1(a), never from model text. It copies
  only files that are:
  - under agy's artifacts directory for this run's session id;
  - PNG or JPEG by their magic bytes;
  - at most 20 MB.

  They go into `<worktree>/agy-images/<name>`. Symlinks and existing
  targets are refused. The copied files then appear in `changed_files`
  through the existing diff (`src/diff.ts:52`).

**4. Failures (O6).** agy's `image-generator` already retries up to
three times (agy changelog, 1.5.x). agent-mcp adds no second retry
loop.

- **Structured error:** if gate 1(a) shows a structured error code in
  the tool result (`UNAVAILABLE` 503, `RESOURCE_EXHAUSTED`,
  `UNAUTHENTICATED`), `agy-acp.ts` maps it:
  - 503 → `BackendOutcome.error`, with `"No capacity available"` added
    to the default `transient_errors` (`src/config.ts:81`), so the
    existing one retry applies;
  - 429 → `failure: "quota_exhausted"`;
  - 401/403 → `failure: "auth_required"`.
- **No structured error:** if the error is only in model text, nothing
  is parsed (#89 forbids classifying text). The run fails with
  `empty_diff`, and `final_text` carries agy's error. The docs then say
  so plainly.

**5. Docs (O7).**

- A new section, "Image work", in `skills/agent-mcp-delegate/SKILL.md`,
  with a prompt template:

  ```text
  Use your image-generator subagent to make <subject>, aspect ratio
  <one of 7>, references <worktree paths>; save it as <path>.
  ```

  It also covers follow-up edits by `run_send` with the earlier image
  as a reference.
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

- **O1:** an agy `implement` run in a worktree with the image prompt →
  `state: succeeded`, and `changed_files` lists the PNG (`file` reports
  PNG image data). Recorded in Evidence. Plus unit tests for 3c, if
  used: a fixture event stream → the copied file; a symlink, an
  oversize file or a path outside the artifacts directory → refused.
- **O2:** `run_send` `follow_up` "make it blue" on the O1 run → a second
  image changes, and its `ImagePaths` was the first image (event log).
- **O3:** the run's tool-call event shows the requested `AspectRatio`
  and `ImagePaths`. A reference outside the worktree → denied by the
  guard (nixos_config test).
- **O4:** `git grep -nE "GEMINI_API_KEY|oauth_creds"` on the diff →
  only the existing #88 deny list. The child environment of an image
  run (debug log) holds no new variable.
- **O5:** nixos_config guard tests:
  - `invoke_subagent` with another `TypeName`, two type keys, or none →
    deny;
  - `image-generator` → allow;
  - `generate_image` with an outside path, a `%` path or a hard-linked
    path → deny.
- **O6:** unit tests with recorded ACP fixtures:
  - a 503 → transient, one retry;
  - a 429 → `quota_exhausted`;
  - a 401 → `auth_required`;
  - or, if gate 1(a) shows no structured error, a test that such a run
    ends `empty_diff` with agy's text, plus the docs note.
- **O7:** `npm test` (the skill-lint script `scripts/plugin-skills.mjs`)
  passes, and the new skill section and docs are in the diff.
