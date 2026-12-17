---
status: approved
issue: 175
coders:
  1: agy    # another provider named: the owner asked for Codex and agy as coders
  2: agy    # another provider named; same small CI step, same session
tiers:
  1: "standard — new slug logic in one test file, about 40 lines, checked by the test and a red run"
  2: "light — one CI job, no code, checked by the same command run locally"
reviewers:
  - codex-diff  # diff review: agy implements, so Codex reviews
files:
  - plan/2026-12-17-175-doc-anchors-gitleaks.md
  - test/package.test.ts
  - .github/workflows/ci.yml
dependencies:
  - .github/workflows/ci.yml  # runs gitleaks from the flake's pinned nixpkgs; no new action
---

# Plan: check doc heading anchors and scan git history for secrets

## Why

`test/package.test.ts:116` checks that each relative doc link resolves, but it drops the `#anchor`
(`target.split("#")[0]`) and skips same-page `#...` links, so a link to a renamed heading passes. The test
also covers only 11 of the 15 Markdown pages: `docs/onboarding.md`, `docs/showcase.md`, `docs/workflow.md`
and `docs/project-policy.md` are missing from the list at line 100. CI (`.github/workflows/ci.yml`) has no
secret scan. Both gaps came from a review of alanperius/claudexx (`tools/check_doc_links.py` checks anchors,
its `tests.yml` runs gitleaks).

## Proposed outcome

- **O1.** A doc link whose `#anchor` names no heading in its target page fails `npm run check`.
- **O2.** All 15 Markdown pages are covered by the link test.
- **O3.** CI fails when the git history holds a secret that gitleaks detects.

## Design

- Anchors use GitHub's rule: lower-case the heading text, drop characters other than letters, digits,
  spaces, `-` and `_`, turn spaces into `-`, and add `-1`, `-2` to repeats. Headings are `#` lines
  outside fenced code. Explicit `<a id="...">`/`name=` anchors also count. Links to `http(s):` stay unchecked.
- Same-page `#x` links are checked against their own page.
- The four missing pages join the `docs` list (exact list in O2). They pass the machine-name assertion today
  (`grep` on 2026-12-17 found nothing).
- gitleaks runs in the existing `nix` job style: `nix run --inputs-from . nixpkgs#gitleaks -- git --redact`,
  with `fetch-depth: 0` on checkout so the whole history is scanned. That keeps versions pinned by
  `flake.lock` and adds no third-party action. A local run on 2026-12-17 scanned 1,005 commits with
  gitleaks 8.30.1: no leaks found.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 A broken doc anchor fails the check | red run: one anchor broken on purpose fails the test; restored, it passes | pre-merge |
| O2 All 15 pages are covered | the `docs` list equals README.md, CONTRIBUTING.md, SECURITY.md, CHANGELOG.md, every `docs/*.md` (one level) and `docs/notes/spikes.md`: 15 pages. `docs/images/prompts.md` and the dated probe reports under `docs/notes/` stay out | pre-merge |
| O3 CI scans the history for secrets | a disposable repo whose first commit adds a synthetic token and whose second commit deletes it: the pinned command exits 1 with one finding; plus the `secrets` job passing on the PR | pre-merge |

## Steps

1. `test/package.test.ts:100-126`: add the four pages to `docs`; add a small `anchors(text)` helper
   (GitHub slug rules above); in the link loop, check the `#fragment` of each relative or same-page link
   against the target's anchors → verify with `node --test --test-name-pattern "relative links" test/package.test.ts`,
   a red run (break one real anchor in a scratch copy, or point a test link at `#no-such-heading`), and
   `npm run check`. Fix any real broken anchor the check finds in the docs, and list it in Evidence.
   Deps: none
   Traps: headings inside fenced code are not anchors; `&` and backticks vanish from slugs; a worktree
   needs `npm ci` before tests.
   Skills: none
2. `.github/workflows/ci.yml`: add a `secrets` job: checkout (same pinned SHA, `fetch-depth: 0`),
   `cachix/install-nix-action` (same pinned SHA), then
   `nix run --inputs-from . nixpkgs#gitleaks -- git --no-banner --redact .` → verify by running that
   command locally (exit 0), by the same command in a disposable repo with a synthetic token committed and
   then deleted (exit 1, one finding: proves history, not just the tree, is scanned), and by the job
   passing on the PR.
   Deps: none
   Traps: a shallow checkout scans one commit only; the synthetic token lives only in the throwaway repo
   under the scratch folder, never in this repository.
   Skills: none

## Tests

- `npm run check` passes.
- Red run for step 1, recorded in Evidence.
- The `secrets` job passes on the PR.

## Rollback

Revert the commit; both checks are additive.

## Deviations

None yet.

## Evidence

- 1: test/package.test.ts
- 1 red: `node --test --test-name-pattern "relative links" test/package.test.ts` with docs/tools.md's `](#routing)` changed to `](#no-such-heading)` → fail 1: `docs/tools.md: #no-such-heading (missing #no-such-heading)`
- 1: `node --test --test-name-pattern "relative links" test/package.test.ts` → pass 1, fail 0 (no real broken anchor found in the 15 pages)
- 1: `npm run check` → pass 809, fail 0, skipped 0
- 2: .github/workflows/ci.yml
- 2: `nix run --inputs-from . nixpkgs#gitleaks -- git --no-banner --redact .` → exit 0
- O1: the red run above → fail 1 naming the broken anchor
- O2: `docs` list in test/package.test.ts → README.md, CONTRIBUTING.md, SECURITY.md, CHANGELOG.md, docs/notes/spikes.md and the 10 docs/*.md pages (15)
- O3: `gitleaks git --redact <throwaway repo: commit 1 adds a random ghp_ token, commit 2 deletes it>` → exit 1, leaks found: 1
- 1: after codex-diff r1: `node --test --test-name-pattern "#175|relative links" test/package.test.ts` → pass 2, fail 0; `npm run check` → pass 810, fail 0, skipped 0
- 1 red: the review's cases against dddecef's anchors() → fence `inside` (should be `outside`), repeats `foo,foo-1` (no `foo-2`), emphasis `__setup__-and-more` (should be `setup-and-more`)
- O3: gitleaks 8.30.1 from the flake's pinned nixpkgs (`nix run --inputs-from . nixpkgs#gitleaks`), the same command the `secrets` job runs
- O3: `gh pr checks 179` → secrets pass (twice: push and pull_request), node pass, nix pass

## Review triage

- codex-plan r1: 2 findings
- codex-plan r1 F1 [blocker] O3's checks would pass if the job scanned only the current tree => fixed (a disposable repo with a synthetic token added then deleted must make the pinned command exit 1)
- codex-plan r1 F2 O2's page set was ambiguous: three more nested Markdown files exist => fixed (O2 names the exact 15 pages and the ones left out)
- codex-diff r1: 4 findings
- codex-diff r1 F1 [blocker] fence handling: `~~~js` closed an open fence, and links inside fenced examples were checked => fixed (prose() follows GFM: only a bare marker of the same kind and length closes; links are read from prose only; unit test)
- codex-diff r1 F2 repeated slugs could collide (`foo-1` twice) and emphasis markers stayed in slugs => fixed (next free `-n` suffix; `*` and word-edge `_` dropped outside code spans; unit test)
- codex-diff r1 F3 `?query` and percent-encoding in link targets were compared raw => fixed (query dropped, path and fragment decoded)
- codex-diff r1 F4 [blocker] O3 lacked the PR job result and the scanner's provenance => fixed (provenance in Evidence; the PR's `secrets` job passed on #179)
