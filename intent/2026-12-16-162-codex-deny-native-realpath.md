---
status: approved
issue: 162
author: olafkfreund
---

# Intent: Codex credential deny targets resolve paths the way the OS does

## Problem

- `denyTarget` (`src/backends/codex.ts:166-184`) decides where Codex's sandbox denies each `credential_paths`
  entry. It resolves paths with Node's JavaScript `realpathSync`, which folds `..` in a symlink's target
  before following the links in front of it. The OS follows each link first. When a credential path is reached
  through a symlink whose target contains `..`, the two can disagree, and the deny rule can land on a path
  other than the one Codex would actually open, leaving the real credential readable.
- Its fallbacks for a missing path or a dangling link (`resolve(dirname(path), link)`, `join(real, basename)`)
  make the same lexical step.
- #147 already fixed this for the effective-settings check with `nativeTarget` (`realpathSync.native`). The
  deny targets were left on the old resolution.
- Risk is low: credential paths come from the owner's config, not from a child. But a deny list that does not
  match the OS is a security control that can silently miss.

## Proposed outcome

- **O1.** Each credential path is denied at the location the OS resolves it to, including through a symlink
  whose target holds `..` after another symlink (a test where lexical and OS resolution differ).
- **O2.** The existing cases keep their behaviour: an existing file or folder at its real path; an absent path
  under its resolved ancestors; a dangling symlink at its target (which may appear mid-run); a loop, an
  unreachable path or a device left out.
- **O3.** `npm run check` passes, and one live restricted Codex exec run on p620 with a symlinked credential path
  shows the profile denies the real target.

## Affected users and systems

- agent-mcp's Codex adapter, every run with `credential_paths` (the default list included); p620 and razer
  after the next deploy.

## Constraints

- Keep the deny target semantics above; only the resolution changes. A dangling link must still be denied at its
  target, so `nativeTarget`'s "dangling links fail" cannot be reused as is.
- No new dependency. Linux only, as the sandbox is.
- Never read the contents of any credential file in tests or live checks; tests use scratch files.

## Open questions

None.
