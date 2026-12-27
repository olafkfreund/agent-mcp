---
status: approved
issue: none
author: olafkfreund
---

# Intent: fix what the Codex review of 0.3.0 found

## Problem

0.3.0 was written and reviewed by Claude agents only. A Codex review of the released code found 19 defects, 8 of them
serious. Each was checked against the code and holds. Most need rare conditions.

## Proposed outcome

- **O1.** Recovery after a crash signals only processes that belong to the run, and one damaged run cannot block it.
- **O2.** `worktree clean` never removes agent-mcp's own store or a link the user changed, and an interrupted clean
  leaves the worktree whole.
- **O3.** A child gets no settings, read access or image write that its request does not allow, and a Basic or Bearer
  credential after several spaces is masked.
- **O4.** Status polls, label imports, lock reads and record reads use bounded memory and file handles.
- **O5.** Imported labels count by their date, and one oversized label does not stop an import.

## Constraints

No change to the tools' schemas, the config format or the store format that an older version could not read.

## Open questions

None. The owner approved fixing all 19 on 2026-12-27.
