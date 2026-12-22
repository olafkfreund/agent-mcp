---
status: approved
issue: 128
tiers:
  1: "light — one line in one documentation file, checked by rendering the diagram"
reviewers:
  - codex-diff  # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-21-128-lifecycle-label.md
  - docs/showcase.md
dependencies: []
---

# Plan: the run lifecycle diagram's label is readable

## Why

#128's O3 needs every diagram to read in GitHub's light and dark themes. On 2026-12-21 all seven diagrams were
viewed on `main` in light mode in a real Chrome. Six read well. In the run lifecycle diagram
(`docs/showcase.md:294`), the "implement with review_by" label is grey `#64748b` text on a slate `#334155` box,
a contrast of 2.2:1, and is hard to read in both themes.

## Proposed outcome

- **O1.** The "implement with review_by" label has a contrast of at least 4.5:1 on its box.
- **O2.** The label reads on GitHub in the light and dark themes, which completes #128's O3.

## Design

Add `'transitionLabelColor': '#f8fafc'` to the theme block of that one diagram. Mermaid's state diagrams take
the transition label colour from this variable and fall back to `textColor`, which the shared style sets to
grey for text drawn straight on the page. `#f8fafc` is the style's existing light text colour; on `#334155` it
gives 9.9:1.

Alternatives rejected:

- **Lighten `textColor`.** Text drawn on the page itself, such as sequence messages, would vanish on white.
- **Add the variable to all seven theme blocks and the shared style.** Only state diagrams use it, and there
  is one.

Risk: GitHub's Mermaid version could ignore the variable. O2 checks the real page.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The label has a contrast of at least 4.5:1 | mermaid-cli render of the edited diagram on white and on `#0d1117`: the label is `#f8fafc` on `#334155` (9.9:1) | pre-merge |
| O2 The label reads on GitHub in both themes | the diagram on `main` viewed in Chrome in light and dark | post-merge |

## Steps

1. `docs/showcase.md:294`: add `'transitionLabelColor': '#f8fafc', ` before `'edgeLabelBackground'` → verify by
   rendering the block with mermaid-cli on white and on `#0d1117`, and `npm run check`.
   Deps: none.
   Traps: none.
   Skills: none.

## Post-merge

1. View the diagram on `main` in light and dark, tick O3 on #128 and close it.

## Tests

- mermaid-cli renders the edited block without an error, and the label is light on slate.
- `npm run check` → exit 0.

## Rollback

Revert the commit.

## Deviations

None yet.

## Evidence

- 1: 5a4a609
- 1: `npm run check` → exit 0; tests 996, pass 995, fail 0
- O1: `mmdc -i final.mmd -o final.svg` (mermaid-cli 12.0.0, the edited block) → `.edgeLabel .label text{fill:#f8fafc;}`; PNG renders on white and on `#0d1117` viewed, the label is light on slate in both; `#f8fafc` on `#334155` is 9.9:1 (before: 2.2:1)

## Review triage

- codex-diff r1: 0 findings
