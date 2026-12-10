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
  S-->>A: tool result (path, structured)
  A->>A: copy into worktree (3c)
  A-->>M: changed_files
```

### Parts

The work splits into four parts, in two repositories.

**1. Live gate, run first.** Reopened after codex r1 (F2, F3).
agent-mcp's events drop tool arguments (`src/backends/agy-acp.ts:195-204`),
and the guard logs only names, and only when `AGY_CODER=1`. So the gate
does not use agent-mcp or the guard log. A small recorder runs
`agy acp` directly in a throwaway worktree and saves every JSON-RPC
message both ways. Before anything is committed, it replaces the home
path, the session and conversation ids, and any token-shaped value with
placeholders.

It records two runs.

- **Failure run.** It can run now, while the model answers 503. It
  shows whether a failed `generate_image` reaches the client as a
  structured status, and if so the exact field.
- **Success run.** Once the model has capacity, it shows:
  - **(a)** the `session/update` messages for `invoke_subagent` and any
    subagent calls, with their arguments, results and ids;
  - **(b)** whether the subagent's calls reach the client at all. They
    reach the hook if they reach `session/request_permission` or carry a
    hook decision. Otherwise this is settled under part 2 by a live
    deny test;
  - **(c)** where the image is saved, and whether that path appears in a
    structured tool result for this session and call id;
  - **(d)** whether `generate_image` can save inside the worktree when
    asked (3a).

The recordings are the fixtures for parts 3 and 4.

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

**3. Getting the image into the worktree.** Reopened after codex r1
(F1, F2, F4).

- **3a.** If gate 1(d) shows that `generate_image` saves inside the
  worktree when asked, nothing more is needed.
- **3b, rejected.** The guard denies any tool argument containing
  `.gemini` (`coder-guard:52-54`), so agy can never copy its own
  artifact in. For the same reason, a follow-up edit can only reference
  an image already in the worktree.
- **3c.** Otherwise, agent-mcp copies the image, in
  `src/backends/agy-acp.ts`.
  - **Provenance.** A copy is made only for a `tool_call_update` with
    `status: "completed"` that matches all of these:
    - this run's session id;
    - the current `implement` turn;
    - a call id first seen as the image tool (its name comes from gate
      1(a)).

    Updates for another session, an unrelated tool, a cancelled turn or
    a duplicate are ignored. `review` and `ask` never copy.
  - **Source.** Open the path with `O_NOFOLLOW`, then check through that
    handle:
    - `fstat` shows a regular file with link count 1;
    - the real path of the opened handle (`/proc/self/fd`) lies inside
      agy's artifacts directory for this session;
    - the PNG or JPEG magic bytes;
    - at most 20 MB, enforced while reading.

    Validation and copying read from the same handle.
  - **Destination.**
    - Open the worktree root, and create or open `agy-images` relative
      to it, with `O_NOFOLLOW` and `O_DIRECTORY`.
    - Create the file in it exclusively (`O_CREAT|O_EXCL|O_NOFOLLOW`).
    - Reject a basename with `/`, NUL or a leading `.`.
    - Delete a partial file if the copy fails.

    Every refusal becomes a `warning` event and a `denied_actions`
    entry.
  - The copied files appear in `changed_files` through the existing
    diff (`src/diff.ts:52`).

**4. Failures (O6).** Reopened after codex r1 (F3, F5). agy's
`image-generator` retries up to three times on its own.

- **The outcome.** An `implement` turn whose image tool result failed,
  with no later successful image result in the same turn, ends as
  `BackendOutcome.status: "failed"`. Its `error` is the structured
  status text. A failed attempt followed by a successful one ends
  `succeeded`.
- **Structured error** (from the failure recording):
  - 503 / `UNAVAILABLE` → a failed outcome. The one existing retry
    (`src/runs.ts:811-818`) applies through a new **per-backend**
    `backends.agy.transient_errors` entry, `"No capacity available"`.
    The global `policy.transient_errors` default stays unchanged, so
    Claude and agy-print matching is unaffected. The manager uses the
    global list plus the backend's own.
  - 429 / `RESOURCE_EXHAUSTED` → `failure: "quota_exhausted"`, never
    retried.
  - 401/403 / `UNAUTHENTICATED`, `PERMISSION_DENIED` →
    `failure: "auth_required"`.
- **Text only.** If the failure recording shows no structured status,
  nothing is parsed (#89). The run ends `empty_diff` under the normal
  verdict, with agy's text, and the docs say so.

**5. Docs (O7).**

- A new section, "Image work", in `skills/agent-mcp-delegate/SKILL.md`,
  with a prompt template:

  ```text
  Use your image-generator subagent to make <subject>, aspect ratio
  <one of 7>, references <worktree paths>; save it as <path>.
  ```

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
- **A global transient pattern.** It would also retry matching Claude
  and agy-print errors.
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

- **O1:** before merge, the 3c unit tests in `test/agy-acp.test.ts`,
  using the success recording:
  - the copy happens;
  - these are refused: a symlinked or swapped source, a hard-linked
    source, a symlinked `agy-images` parent, an existing target, a
    foreign session, an unrelated tool, a cancelled turn, a duplicate
    update, oversize or non-image content, `ask` and `review`, and
    cleanup after a failed copy.

  After deploy: a live `implement` run → `succeeded`, the PNG is in
  `changed_files`, and `file` reports PNG image data.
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
- **O6:** before merge, manager-level tests in `test/runs.test.ts`
  driving the fake ACP agent with the failure recording:
  - persistent 503 → exactly two launches, then failed;
  - 429 → one launch, `quota_exhausted`;
  - 401/403 → one launch, `auth_required`;
  - a failed attempt then success → `succeeded`;
  - or, for the text-only branch, `empty_diff` with agy's text.

  `test/config.test.ts:48` still asserts the unchanged global default.
- **O7:** `npm run check` (lint, types, tests, skill frontmatter in
  `test/package.test.ts`) passes, and the skill section and docs are in
  the diff.
