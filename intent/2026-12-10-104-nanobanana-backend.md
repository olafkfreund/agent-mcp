---
status: approved
issue: 104
author: olafkfreund
---

# Intent: Hand image work to Nano Banana 3 through agent-mcp

## Problem

Claude Code and Codex can write code but cannot make or edit images.
Google's Nano Banana 3 (`gemini-nano-banana-3`, announced 2026-12-08)
can:

- generate images from 1K to 8K, in 14 aspect ratios;
- edit images over several turns;
- output PNG, JPEG or layered SVG, with transparent backgrounds;
- split an image into layers, cut out objects and upscale;
- take up to 14 reference images.

Today nothing in agent-mcp reaches it:

- **No backend.** Every adapter in `src/backends/` launches a coding
  CLI (claude, codex, agy). Nano Banana 3 is an HTTP API, the Gemini
  Interactions API (`POST /v1beta/interactions`, `Api-Revision:
  2026-05-20`), and has no CLI.
- **A child cannot call it.** `childEnv` in `src/policy.ts` strips every
  `*_API_KEY` variable from child processes, on purpose (#88). A Claude
  or Codex worker has no `GEMINI_API_KEY`. Passing the key through with
  `extra_env` would hand a billable key to every coding child.
- **agy has no image tool.** agy 1.5.27 shows no image tool in its help
  or binary (checked 2026-12-10, not confirmed by Google).

So a manager that needs a diagram, an icon or an edited screenshot has
to leave the agent-mcp workflow. The result then has no run log, no
policy cap, no resume and no worktree.

## Proposed outcome

Amended 2026-12-10 after a live probe. agy 1.5.27 already reaches
`gemini-nano-banana-3` with the owner's subscription, through its
built-in `image-generator` subagent and that subagent's `generate_image`
tool. The tool accepts `Prompt`, `AspectRatio` (`1:1`, `2:3`, `3:2`,
`3:4`, `4:3`, `9:16`, `16:9`), `ImagePaths` (references or images to
edit) and `ImageName`. The first call returned `HTTP 503 No capacity
available for model gemini-nano-banana-3`: the model exists, but was
busy at launch.

- **O1.** A manager can hand image work to agy as a coder:
  `run_start` with `backend: "agy"`, `kind: "implement"`. agy generates
  the image through `image-generator`. The file ends up in the run's
  worktree, and the result's `changed_files` lists it.
- **O2.** A finished image can be edited further, with `run_send`
  `follow_up` or `resume_session`. agy passes the earlier image back as
  `ImagePaths`.
- **O3.** The caller controls the prompt, the aspect ratio (the 7 above)
  and the reference or edit images, given as paths inside the worktree.
  Size, transparency, output format, upscaling and SVG layering are out
  of scope until agy's tool exposes them.
- **O4.** No new credential exists anywhere. Image runs use agy's own
  subscription login, and no API key is added to any child, config or
  log.
- **O5.** The agy coder guard allows only what image work needs:
  - `invoke_subagent` for `TypeName: image-generator` and no other
    subagent;
  - `generate_image`, with `ImagePaths` inside `AGY_WORKTREE`;
  - the subagent's reply.

  Every other tool keeps today's decision.
- **O6.** Reduced 2026-12-10, after recording G1/G2. agy reports no
  structured error for the image subagent, and model text is never
  classified (#89).
  - An image run that produces no image and changes nothing else fails
    as `empty_diff`, with agy's own explanation in the result. If agy
    also changed other files, the run can succeed without an image, so
    callers check `changed_files` for `agy-images/`.
  - Auth and quota errors of the agy session itself keep today's
    handling.
  - There is no image-specific retry.
- **O7.** The `agent-mcp-delegate` skill and `docs/` explain how to hand
  image work to agy, with a prompt template.

## Affected users and systems

- **nixos_config:** `modules/programs/agy-guard-adapter.sh` (the coder
  guard's tool allowlist), `docs/tooling/agy-coder-guard.md`, and a host
  rebuild. A separate issue and artifacts in that repo; p510 needs the
  owner's OK.
- **agent-mcp:** possibly two changes, each needed only if the probe
  shows it:
  - copying the image from agy's artifacts directory into the worktree;
  - mapping the 503 and quota errors in `src/backends/agy.ts` /
    `agy-acp.ts`.

  Docs and the `agent-mcp-delegate` skill change either way. No new
  backend.
- **Callers:** Claude Code and Codex managers, through the
  `agent-mcp-delegate` and `handoff` skills.
- **The owner's Google subscription:** its quota is shared with the
  owner's other agy use.

## Constraints

- **Must not:** let the agy coder start any subagent other than
  `image-generator`, or run any new tool outside the worktree. The guard
  stays deny-by-default (nixos_config #2087, #2296, #2453).
- **Must not:** read or copy agy's login (`~/.gemini/oauth_creds.json`
  and the #88 list) into a child.
- **Must not:** widen what `review` and `ask` may do. Neither may write
  files.
- **Must:** keep claude, codex and agy runs that do no image work
  unchanged.
- **Must:** run the nixos_config change through that repo's own
  workflow; p510 needs the owner's OK before a rebuild.
- **Must:** confirm with one successful live image run where the image
  file lands, before the plan is approved. Done 2026-12-10: a
  1024x1024 JPEG at
  `~/.gemini/antigravity-cli/brain/<sessionId>/<name>_<ms>.jpg`.
  Whether the guard hook sees the subagent's `generate_image` is still
  open. The live bypass check after #3602 settles it.

## Decisions (owner, 2026-12-10)

1. Gemini API only for v1; no Vertex AI.
2. Auth uses the owner's **agy subscription login**, not an API key.
   Route (owner, after the probe): agy as coder through its
   `image-generator` subagent, with a reduced v1 (see O3).
3. v1 features as proposed: generate, edit, references, aspect and size
   up to 4K, background, PNG/JPEG/SVG, upscale, svg_layering.
4. `ask` describes or critiques given images as text only.
5. Per-run image caps are dropped: the subscription quota bounds spend,
   with no per-image billing.
6. Manager sessions only; no nested handoff in v1.

## Open questions

None; see Decisions.
