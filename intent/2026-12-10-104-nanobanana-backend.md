---
status: draft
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

- **O1.** A manager (Claude Code or Codex) can start a Nano Banana 3 run
  with `run_start` (`backend: "nanobanana"`). The generated images are
  written into the run's `cwd` or worktree, and the result's
  `changed_files` lists them.
- **O2.** A finished run can be edited further: `run_send` with
  `follow_up`, or a new run with `resume_session`, continues the same
  Nano Banana 3 interaction instead of starting again.
- **O3.** The caller can choose the image options Nano Banana 3 offers
  for the first version:
  - reference images, given as paths inside `cwd`;
  - aspect ratio and size;
  - transparent, opaque or automatic background;
  - PNG, JPEG or SVG output;
  - upscaling and SVG layering.

  A request outside the role's policy is refused before any API call.
- **O4.** No Claude, Codex or agy child process ever receives the Gemini
  API key. The key is read only by the agent-mcp server.
- **O5.** Spending is bounded. Each role has a limit on image count and
  largest size per run, and a run over it is refused with a fixed error
  code before it is billed.
- **O6.** Failures look the same as for the other backends:
  - a bad or missing key → `auth_required`;
  - HTTP 429 → `quota_exhausted`;
  - an image blocked by safety → a failed run with the reason;
  - `agent-mcp doctor` and `agents_list` report the backend, its key
    status and its models.
- **O7.** The `agent-mcp-delegate` skill and `docs/` explain when and
  how to hand image work to Nano Banana 3.

## Affected users and systems

- **agent-mcp:**
  - a new adapter in `src/backends/`;
  - the `Adapter` contract in `src/backends/types.ts`, which today
    assumes a binary;
  - the `run_start` schema (`src/run-schemas.ts`, `src/server.ts`);
  - `src/policy.ts` (`capFor`, role settings, the new caps);
  - `src/config.ts` and the generated schema;
  - `src/doctor.ts`;
  - docs and skills.
- **Callers:** Claude Code and Codex managers, through the
  `agent-mcp-delegate` and `handoff` skills.
- **The owner's Google account:** every image is billed per token, up
  to 11,340 output tokens for 8K.
- **nixos_config:** it patches agent-mcp, so a contract change can break
  host builds while CI here is green (see memory `nixos-herdr-patch`).

## Constraints

- **Must not:** pass the API key, or any other secret, to a child
  process, its argv, the event log or a result.
- **Must not:** add an npm dependency for the HTTP call; Node's built-in
  `fetch` is enough.
- **Must not:** widen what `review` and `ask` may do. Neither may write
  files.
- **Must:** keep the existing three backends working unchanged.
- **Must:** treat money as `heavy` risk: an enforced cap, tests that
  make no real API calls, and a recorded fixture of the API's response
  shape.
- **Must:** reject reference paths outside `cwd`, and the credential
  paths from #88.
- The API is two days old. Field names are pinned to `Api-Revision:
  2026-05-20` and must be checked against a live call before the plan is
  approved.

## Open questions

1. **Gemini API only, or Vertex AI too?**
   - Vertex needs Google Cloud credentials and the global endpoint, and
     is the only route to 8K through Cloud Storage.
   - Proposal: Gemini API only for v1.
2. **Where does the server get the key?**
   - From `GEMINI_API_KEY` in the server's own environment, or a
     `key_file` path in config (for example a sops or agenix secret, or
     `op read`).
   - Proposal: both, file first.
3. **Which features are in v1?**
   - Proposal: generate, edit, references, aspect and size up to 4K,
     background, PNG/JPEG/SVG, upscale, svg_layering.
   - Later: 8K, Search grounding, masks, segmentation and layer
     decomposition, until their exact field names are confirmed.
4. **What may `ask` do?** Proposal: describe or critique images it is
   given, as text, with no image output.
5. **Default caps?** Proposal: `worker` up to 4 images at 2K per run;
   `manager` up to 8 at 4K; `reviewer` and `explorer` none.
6. **Nested handoff?** May a Claude or Codex worker that is itself an
   agent-mcp run start a `nanobanana` run (depth 2)? Or only the manager
   session? Proposal: manager only for v1.
