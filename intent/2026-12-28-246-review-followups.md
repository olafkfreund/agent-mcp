---
status: approved
issue: 246
author: olafkfreund
---

# Intent: recovery and cleanup keep what they should, and a Claude run reads the right config folder

## Problem

The last corrections in 0.3.1 had no review of their own. A review of them found eight items. Seven hold, checked in the
code; the eighth concerns a version that was never released.

1. **Links that agent-mcp placed in a worktree can be handled wrongly** around an interrupted or failed cleanup:
   - Putting links back after a failed removal does not check that their folder is still the same one.
   - An entry that replaced a link a moment before the removal is removed in its place.
   - When recovery stops at one link, its advice makes it skip the links after that one.
   - The token of a recovery preview does not cover the list of links.
2. **A Claude run can look in the wrong config folder** when the configured path goes through a link and then up a level.
   It then refuses the run, or reads MCP servers from another file.
3. **Label import counts characters, not bytes,** for the size limit of the first line. The input is still bounded.
4. **A cleanup step in status polling has no test.** The step itself works.

## Proposed outcome

- **O1.** Putting links back never writes outside the worktree.
- **O2.** Cleanup removes only a link that agent-mcp placed. A file that took its place survives.
- **O3.** After an interrupted cleanup, every link is put back or named as missing, also when one of them fails.
- **O4.** A recovery that would do something other than its preview showed is refused.
- **O5.** A Claude run reads its MCP servers from the same folder that Claude itself uses.
- **O6.** Label import refuses a first line over the limit in bytes, and a test notices when status polling stops cleaning
  up after itself.

## Affected users and systems

Users of created worktrees with configured links, users who set `CLAUDE_CONFIG_DIR` to such a path, and label import.

## Constraints

- Must not remove or overwrite anything it cannot show to be its own.
- Recovery files written by 0.3.0 and 0.3.1 must keep working.
- Works on Linux and macOS. Where the system cannot rule out a race, it keeps the worktree and says so.

## Open questions

1. **Order with #245?** Both change `src/worktrees.ts`. Suggested: #245 first, then this one.
2. **One release for both?** Suggested: yes, 0.3.2, together with #244.
