---
status: approved
issue: 128
spec: spec/2026-12-14-128-docs-illustrations.md
coders:
  2: agy   # the owner asked for agy to draw the illustrations
tiers:
  1: "light — a new prompts file, checked by the privacy check"
  2: "light — image generation only, no repository logic; checked by the manager's view of every image"
  3: "light — resize and convert five images, checked by the size budget script"
  4: "light — Mermaid diagrams in docs, checked against the code and by GitHub's renderer"
  5: "light — image references and alt text in five pages, checked by the link, alt and privacy checks"
reviewers:
  - codex-diff  # agent-team diff review by a provider that implemented nothing here (agy drew, Claude wrote)
files:
  - docs/images/prompts.md
  - docs/images/hero.webp
  - docs/images/loop.webp
  - docs/images/boundary.webp
  - docs/images/first-run.webp
  - docs/images/tour.webp
  - README.md
  - docs/showcase.md
  - docs/onboarding.md
  - docs/workflow.md
  - docs/security.md
  - plan/2026-12-14-128-docs-illustrations.md
dependencies: []
---

# Plan: illustrations and diagrams that make the docs modern and easy to read

Approved spec decisions, carried over:

- **agy draws five text-free illustrations.** No lettering, numbers, logos or real people. Facts live only in
  Mermaid diagrams and text.
- **Look:**
  - flat isometric tech illustration with soft gradients;
  - each one on its own rounded deep-navy card (`#0f172a` to `#1e293b`), with slate shapes and one electric-teal
    accent (`#14b8a6`);
  - coral (`#f97316`) only for a refusal or a boundary;
  - aspect ratio 2.5:1 for the hero and 16:9 for the rest.
- **The five files** (`docs/images/`):

  | File | Page and place | What it shows |
  |---|---|---|
  | `hero.webp` | `README.md`, above "What you get" | a hub linking three agent figures, checked results flowing back |
  | `loop.webp` | `docs/workflow.md`, "The loop" | a manager handing cards to a worker, a second figure inspecting the result |
  | `boundary.webp` | `docs/security.md`, "What is enforced" | an agent inside a clear enclosure; files and keys outside it, behind a coral line |
  | `first-run.webp` | `docs/onboarding.md`, top | a laptop with a terminal and a checklist of three ticks |
  | `tour.webp` | `docs/showcase.md`, top | a panorama of small stations: ask, review, worktree, council, routing |

- **Prompts:** kept in `docs/images/prompts.md`, one section per file: the prompt, the date, the agy version and
  the model agy reports.
- **Drawing:** agy draws in an agent-mcp `implement` run. The manager views every image before keeping it. An
  image with lettering, a face, a logo or anything that reads as a real name is redrawn, up to three tries, then
  replaced by a plain navy card with the accent shape. If agy is out of quota or logged out, the failure is
  reported verbatim and no other provider draws.
- **Size:** converted to WebP with PhotoCraft; hero 1600×640, the others 1200×675; at most 200 KB each and 1 MB
  in total.
- **Diagrams:**
  - one shared `%%{init: {'theme': 'base', 'themeVariables': {...}}}%%` block (navy, slate, teal), added to the 4
    existing diagrams (README 1, showcase 3) without changing their content;
  - new diagrams in `docs/workflow.md` (the loop), `docs/security.md` (admission) and `docs/onboarding.md`
    (five steps). Refusals are labelled, not only coloured.
- **Markdown:** `![<what it shows>](images/<file>.webp)`, and `docs/images/<file>.webp` from the README. No text
  or table is removed.

Step 2 goes to agy because the owner asked for it. Every other step is sequential and stays with the manager.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the README opens with a hero illustration and a visual overview | `grep -n 'images/hero.webp' README.md` above "What you get"; the README diagram has the theme block | pre-merge |
| O2 the showcase, onboarding, workflow and security pages each have an illustration or diagram | `grep -c 'images/' and '%%{init'` on each page | pre-merge |
| O3 one modern style that reads in light and dark | one style block in prompts.md; the manager's side-by-side view in both GitHub themes | pre-merge |
| O4 figures are accurate and images have alt text | the diagram checks in step 4; the alt check finds no `![](` | pre-merge |
| O5 light, fast and reproducible | the size script: each ≤ 200 KB, total ≤ 1 MB; a prompts.md section per image | pre-merge |
| O6 nothing gets worse | the link and privacy checks pass; the diff removes no text or table | pre-merge |

## Steps

1. `docs/images/prompts.md` (new): a style block (the look above, plus "no text, no letters, no numbers, no
   logos, no real people, no faces") and one section per file. Each section holds its subject from the table,
   its aspect ratio and output path, and placeholders for date, agy version and model.
   → verify by the privacy check over `docs/images/prompts.md`.
   Deps: none.
   Traps: no names, paths, hosts or accounts in any prompt.
   Skills: none.
2. agy draws the five images in one agent-mcp run:
   - `run_start` with `backend: agy`, `kind: implement`, `role: worker`, `tier: light`, and the light tier's agy
     model and effort;
   - `worktree: "docs/128-illustrations"`;
   - the prompt: the style block and the five sections from `docs/images/prompts.md`, the order to write each
     image as `docs/images/src/<name>.jpg`, and "change no other file".

   The manager views each image (Read), and redraws a failed one with `resume_session` and the reason, up to
   three tries per image. The plain-card fallback follows the rule above. The manager then fills in the date, agy
   version and model in each prompts.md section.
   → verify by viewing all five images: no lettering, faces or logos, style and palette as specified.
   Deps: 1.
   Traps: agy writes JPEG; agent-mcp copies generated images into the worktree; `src/*.jpg` is not committed
   (step 3 removes it).
   Skills: none.
3. PhotoCraft (the owner's routing for image edits): open each `docs/images/src/<name>.jpg`, crop to its aspect
   ratio, resize to 1600×640 (hero) or 1200×675, and export `docs/images/<name>.webp`. Then delete
   `docs/images/src/`.
   → verify by the size script (Tests): each ≤ 200 KB, total ≤ 1 MB, five files.
   Deps: 2.
   Traps: absolute paths for PhotoCraft; lower the WebP quality before resizing below the stated size.
   Skills: craftapps.
4. Diagrams:
   - Add the shared theme block to the README diagram (`README.md:10`) and the showcase diagrams
     (`docs/showcase.md:12`, `:158`, `:289`).
   - Add a `flowchart` to `docs/workflow.md` under "The loop": plan → handoff → worker run → acceptance check →
     label → diff review → commit, matching the five-step list there and the handoff skill.
   - Add a `flowchart` to `docs/security.md` under "What is enforced": caller → admission (backend and version
     gate, probes, project policy, workspace) → run with role caps → result. Refusals branch off as labelled edges.
     The order is copied from `src/runs.ts` admission and the numbered sections of `docs/security.md`.
   - Add a five-step `flowchart LR` to `docs/onboarding.md` after the intro: install → check → register → first
     ask → hand off.

   → verify by the alt and diagram check (Tests), and by GitHub's rendered preview of the pushed branch for each
   page.
   Deps: none.
   Traps: GitHub's Mermaid version; no meaning by colour alone.
   Skills: none.
5. Place the illustrations with alt text: `README.md` (hero above "What you get"), `docs/workflow.md` ("The
   loop"), `docs/security.md` ("What is enforced"), `docs/onboarding.md` (top) and `docs/showcase.md` (top).
   Extend the privacy check's file list with `docs/images/prompts.md` and `docs/security.md`.
   → verify by the link check, the privacy check, the alt and diagram check, and `git diff --stat main`.
   Deps: 3, 4.
   Traps: README paths are `docs/images/…`; paths from `docs/*.md` are `images/…`.
   Skills: none.

## Post-merge

1. Check the rendered README and the four pages on `main` in GitHub's light and dark themes.

## Tests

**Link check:** the script in `plan/2026-12-14-122-routing-workflow-docs.md` (Tests), run from the repository root
→ `links ok`.

**Privacy check:** that script, with these files → `privacy ok`:
`docs/images/prompts.md docs/workflow.md docs/showcase.md docs/onboarding.md docs/security.md README.md`.

**Size check:**

```sh
python3 -I - <<'PY'
import pathlib, sys
files = sorted(pathlib.Path("docs/images").glob("*.webp"))
sizes = {f.name: f.stat().st_size for f in files}
bad = [n for n, s in sizes.items() if s > 200_000]
total = sum(sizes.values())
print(sizes, "total", total)
sys.exit(1 if len(files) != 5 or bad or total > 1_000_000 else 0)
PY
```

**Alt and diagram check:**

```sh
! grep -n '!\[\](' README.md docs/*.md && for f in README.md docs/showcase.md docs/onboarding.md docs/workflow.md docs/security.md; do echo "$f images=$(grep -c 'images/' $f) init=$(grep -c '%%{init' $f)"; done
```

Each of the five files reports `images=1` or more, and each file with a diagram reports `init` equal to its
diagram count.

Also:

- `npm run check` → all pass (unchanged code).
- `git diff --stat main` → only the files listed in `files:`.

## Rollback

Revert the PR. Docs and images only.

## Deviations

- Step 2: agy's image tool draws at most 16:9, so the hero is 16:9, not 2.5:1. Cropping it would cut the card's rounded
  border, so the hero is 1200×675 like the others; prompts.md says so.
- Step 2: agy's own hook stopped it copying its images into `docs/images/src/` (it may not touch its own state
  directory). The manager took them from agent-mcp's copy in the run's `agy-images/` instead.
- Step 4: the diagrams were checked with mermaid-cli 12.0.0 on light and dark backgrounds, not in GitHub's preview of
  the pushed branch. The GitHub light and dark check is the Post-merge item, and O3 stays open until it is done.

## Evidence

- 1: `privacy check docs/images/prompts.md` → privacy ok
- 2: agent-mcp run 0145ab6c (agy, tier light, gemini-4-hydrogen-low) → succeeded; five images, each viewed by the manager: no lettering, faces or logos, palette as specified
- 3: `size check` → 5 files, largest 27172 bytes, total 102218 bytes
- 4: `mermaid-cli 12.0.0 (mmdc) on all 7 diagrams` → 7 render, exit 0; viewed on white and on #0d1117: labels readable, refusals labelled and coral-edged
- 4: security diagram order checked against src/runs.ts (project policy 508, backend and depth 510-519, version gate 529-583, workspace 595, model 618, caps 634, child MCP 646, guards 647, env 648)
- 5: `alt and diagram check` → no `![](`; images=1 on README, showcase, onboarding, workflow; security images=3 (the image and two prose mentions); init equals mermaid count on each file
- 5: `link check` → links ok; `privacy check` (prompts.md, workflow, showcase, onboarding, security, README) → privacy ok
- 5: `git diff --name-only origin/main` → only the files in `files:` plus this task's intent and spec
- O1: `grep -n images/hero.webp README.md` → line 21, above "What you get"; the README diagram has the theme block
- O2: `alt and diagram check` → each of showcase, onboarding, workflow and security has an illustration and a themed diagram
- O3: one style block in docs/images/prompts.md; diagrams rendered locally on light and dark backgrounds (GitHub preview: post-merge)
- O4: diagram order checked against src/runs.ts; `alt and diagram check` → no empty alt
- O6: `link check` → links ok; `privacy check` → privacy ok; `git diff --stat origin/main` → 0 deletions
- O5: `size check` → each ≤ 200 KB, total 102218 bytes

## Review triage
- codex-diff r1: 4 findings
- codex-diff r1 F1 the loop diagram skips triage and labelling on a failure => fixed (docs/workflow.md diagram: triage and label, model-fail next rung, env-fail same rung, brief-fail back to the manager)
- codex-diff r1 F2 the cwd check runs before project policy => fixed (docs/security.md: cwd first)
- codex-diff r1 F3 the chart claims every refusal => fixed (intro says normal path with examples and links Refusals; invalid_timeout and tool_rules_unenforced added)
- codex-diff r1 F4 GitHub light and dark previews were not checked => deferred: #128
