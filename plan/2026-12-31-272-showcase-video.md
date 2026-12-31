---
status: approved
issue: 272
tiers:
  1: "light — a self-contained page and render script outside the product, checked by eye and by ffprobe"
  2: "light — links in two documents and a changelog line, with existing checks"
reviewers:
  - codex (diff) # agent-team mode is on
files:
  - docs/video/**
  - docs/images/showcase-poster.webp
  - README.md
  - docs/showcase.md
  - CHANGELOG.md
  - plan/2026-12-31-272-showcase-video.md
dependencies: []
---

# Plan: a short showcase video

## Why

The documentation has still pictures only. Someone who sees agent-mcp for the first time, for example on Reddit, has no
quick way to see which problem it solves and what it does.

## Proposed outcome

- **O1.** A silent, captioned video of about 75 seconds shows the problem, the answer and the main features.
- **O2.** The run output in it comes from real runs on 0.4.4; what is shortened or sped up says so.
- **O3.** The README and the feature tour link to it, and it can be rendered again from the repository.

## Design

One HTML page with a `seek(t)` timeline, and a script that takes one Chromium screenshot per frame and encodes H.264
(1920×1080, 30 fps). No new dependency. The README shows a poster that links to the file, because GitHub does not play a
repository video inside a README. Scenes: one agent reviewing itself, what agent-mcp is, implement with a review by another
provider, what the review found, several reviewers, routing, the verdict and guard rails, how to start.
Rejected: a raw terminal recording, which is unreadable on a phone and hides the point; a voice-over, because feeds play
without sound. Risk: the video ages as features change; the source is kept so that it can be redone.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Video shows problem, answer, features | frames looked at, `ffprobe` | pre-merge |
| O2 Output is real and marked | comparison with the captured runs | pre-merge |
| O3 Linked and repeatable | links exist, render script produced the file | pre-merge |

## Steps

1. `docs/video/`: page, render script, video; `docs/images/showcase-poster.webp` → verify by looking at frames of every scene and `ffprobe`
   Deps: none
   Traps: no host names, home paths, account data or real prompts in any frame
   Skills: none
2. `README.md`, `docs/showcase.md`, `CHANGELOG.md`: poster and links → verify by the documentation tests and the link check
   Deps: 1
   Traps: none
   Skills: none

## Tests

The tests that read the documentation pass; every new relative link exists.

## Rollback

Revert the pull request.

## Deviations

None yet.

## Evidence

## Review triage
