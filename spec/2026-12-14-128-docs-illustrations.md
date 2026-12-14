---
status: approved
issue: 128
intent: intent/2026-12-14-128-docs-illustrations.md
---

# Spec: illustrations and diagrams that make the docs modern and easy to read

## Design

agy draws five text-free illustrations. The facts go in diagrams: Mermaid, styled to match, editable in the
Markdown. Every image is optimised, has alt text, and can be drawn again from a prompt kept in the repository.

### The look

- **Style:** flat isometric tech illustration with soft gradients and no lettering, numbers or logos.
- **Palette:** a deep-navy card (`#0f172a` to `#1e293b`), slate shapes, and one accent, electric teal (`#14b8a6`).
  Coral (`#f97316`) is used only to mark a refusal or a boundary.
- **Card:** each illustration is drawn on its own rounded navy card. agy's image tool writes JPEG with no
  transparency, so a card that reads on both white and dark backgrounds replaces a light and a dark variant of
  every image.
- **Diagrams:** every Mermaid diagram uses one shared `%%{init}%%` theme block with the same navy, slate and teal,
  so the diagrams and the illustrations look like one set. GitHub renders the `base` theme with `themeVariables`.

### The five illustrations

| File (`docs/images/`) | Page and place | What it shows (no text in the image) |
|---|---|---|
| `hero.webp` | `README.md`, above "What you get" | One central hub linking three distinct agent figures, with checked results flowing back |
| `loop.webp` | `docs/workflow.md`, "The loop" | A manager figure handing cards to a worker; a second figure inspecting the result |
| `boundary.webp` | `docs/security.md`, "What is enforced" | An agent working inside a clear enclosure; files and keys outside it, behind a coral line |
| `first-run.webp` | `docs/onboarding.md`, top | A laptop with a terminal and a small checklist of three ticks |
| `tour.webp` | `docs/showcase.md`, top | A wide panorama of small stations: ask, review, worktree, council, routing |

- Each prompt fixes the style, palette, card, aspect ratio (hero 2.5:1, the rest 16:9) and "no text, no letters,
  no numbers, no logos, no real people".
- The prompts are kept in `docs/images/prompts.md`, one section per file: the prompt, the date, the agy version
  and the model agy reports.
- agy draws each one in an agent-mcp `implement` run (`backend: agy`), in a worktree, given the prompt and the
  target path. agy is named in `coders:`, because the owner asked for agy.
- The manager looks at every result before it is kept. An image with garbled lettering, a face, a logo or anything
  that reads as a real name is drawn again. After three tries it is replaced by a plain card with the accent shape.

### Diagrams

New diagrams go where a flow is only in text today:

- `docs/workflow.md`, "The loop": a flowchart of plan → handoff → worker run → acceptance check → label → diff
  review → commit.
- `docs/security.md`, "What is enforced": a flowchart of caller → admission checks (backend, version and probes,
  policy) → run with role caps → result. Refusals branch off in coral.
- `docs/onboarding.md`, top: a five-step strip: install → check → register → first ask → hand off.

The four existing diagrams (README 1, showcase 3) get the shared theme block. Their content does not change.

### Size and format

- Each JPEG from agy is resized and converted to WebP with PhotoCraft (the owner's routing for image edits).
- Sizes: hero 1600×640, the others 1200×675.
- Budget: at most 200 KB each and 1 MB for all five, checked by a script in the plan's tests.
- Images are referenced with plain Markdown and alt text: `![<what it shows>](images/<file>.webp)`. The README
  uses `docs/images/<file>.webp`.

### Accuracy and privacy

- Facts appear only in the diagrams and the text, never in a generated image.
- Each diagram is checked against the code or the docs page it sits in.
- The prompts carry no names, paths, accounts or secrets. The existing privacy check is extended to
  `docs/images/prompts.md`.

## Alternatives rejected

- **agy draws labelled diagrams too:** image models misspell labels, and a wrong label in a picture cannot be
  edited. The diagrams stay Mermaid.
- **A light and a dark variant of every image (`<picture>`):** this doubles the images and the generation work.
  The navy card reads on both themes.
- **PNG with transparency:** agy writes JPEG. Cutting out the background by hand is fragile and adds work on every
  regeneration.
- **SVG illustrations drawn by hand:** not what the owner asked for (agy), and much slower.
- **More than five images:** the intent caps it at about five. More adds weight without explaining more.

## Risks

- **agy's image quality varies.** The manager's review, three tries, and the plain-card fallback bound this.
- **The style drifts between images.** One fixed style block opens every prompt, and all five are drawn in one
  session where possible.
- **GitHub's Mermaid rendering of `themeVariables` can change.** The diagrams stay readable with the default
  theme, because no meaning depends on colour alone: refusals are also labelled.
- **Repository weight.** It is capped at 1 MB in total by the budget check.
- **agy quota or login failure:** reported verbatim. The figure keeps its plain card until agy is available, and
  no other provider draws it.

## Verification

- **O1.** `README.md` shows `hero.webp` above "What you get". The README's diagram has the shared theme.
- **O2.** Each of the four pages references its illustration and its new or restyled diagram. A `grep` for
  `images/` and `%%{init` on each page.
- **O3.**
  - The five images share the style block, shown by `docs/images/prompts.md`.
  - The manager views all five side by side and in GitHub's rendered preview, in the light and the dark theme,
    before the PR is ready.
- **O4.**
  - Each new diagram is checked against its page and the code: the admission order in `src/runs.ts`, and the loop
    in the handoff skill and `docs/workflow.md`.
  - Every image has alt text: a check finds no `![](`.
- **O5.**
  - The size script reports each image ≤ 200 KB and the total ≤ 1 MB.
  - Every image has a section in `docs/images/prompts.md`.
- **O6.**
  - The link check and the privacy check pass. The privacy check now covers `prompts.md`.
  - `git diff --stat` shows only additions to the pages, except the diagram init lines.
  - The diff review confirms that no text or table was removed.
