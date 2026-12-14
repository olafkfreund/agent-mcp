---
status: approved
issue: 128
author: olafkfreund
---

# Intent: illustrations and diagrams that make the docs modern and easy to read

## Problem

The README and the nine pages in `docs/` hold about 3,400 lines of text and tables, with 4 Mermaid diagrams and no
images. A new reader has nothing that shows, at a glance:

- what agent-mcp is: one server that hands work to Claude Code, Codex and agy, and checks what comes back;
- how a team uses it: a manager plans, workers implement, another provider reviews;
- where its guarantees end: what each backend can and cannot touch.

The pages read as reference manuals, not as a modern project. The owner wants them illustrated with agy, so they
look good and the key ideas land before the details.

## Proposed outcome

- **O1.** The README opens with a hero illustration and a short visual overview of what agent-mcp does.
- **O2.** The showcase, the onboarding guide, the workflow page (#125) and the security page each have at least one
  illustration or diagram, placed where it explains the section it sits in.
- **O3.** The illustrations share one modern visual style: colour, line weight and look. They read well in GitHub's
  light and dark themes.
- **O4.** Every figure that carries facts (steps, names, arrows, labels) is accurate to the current behaviour, and
  every image has alt text that says what it shows.
- **O5.** The docs stay light to clone and fast to render: optimised images, with a size budget per image and in
  total. Every illustration can be made again from a stored prompt.
- **O6.** Nothing in the docs gets worse: the link and privacy checks pass, no text or table is lost, and no image
  shows a real name, account, path or secret.

## Affected users and systems

- `README.md`, `docs/showcase.md`, `docs/onboarding.md`, `docs/workflow.md` (from #125) and `docs/security.md`.
- A new image folder under `docs/`.
- agy, through agent-mcp, as the illustrator.
- Readers on GitHub, and new users onboarding.

## Constraints

- Builds on #125. It starts after #125 is merged, so `docs/workflow.md` exists on `main`.
- agy runs through agent-mcp with subscription logins only (#1831). Prompts carry no private data.
- Docs only: no code or behaviour change.
- Image models garble text in pictures. A figure whose labels must be exact cannot rely on generated lettering.

## Open questions

1. **What agy draws, and what is a diagram.**
   - agy draws text-free illustrations (the hero and the concept art), and every figure with labels stays an
     editable Mermaid or SVG diagram, styled to match.
   - Or agy draws everything, labels included.

   Recommended: the first, because generated lettering is often wrong and a labelled image can't be fixed by
   editing.
2. **How many images.** Recommended: one hero, plus one illustration per page in O2, so about 5 illustrations,
   alongside new or restyled diagrams where a flow is now only described in text.
3. **Style.** Recommended: flat, isometric, tech illustration in one restrained palette with one accent colour,
   on a transparent or neutral background so it works in light and dark themes. The owner can name another style.
