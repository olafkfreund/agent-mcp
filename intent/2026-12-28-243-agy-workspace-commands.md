---
status: approved
issue: 243
author: olafkfreund
---

# Intent: a checkout cannot make agy run its commands

Checked on 2026-12-28 with agy 1.6.4 and agent-mcp 0.3.2 over ACP, using small test checkouts whose files write a marker.

## Problem

1. **A read-only agy run starts programs the checkout names.** An `ask` in a checkout with `.agents/mcp_config.json`
   started the server in it, as the user, before any tool call that agent-mcp could deny.
2. **Hooks do the same, which the issue does not mention.** Commands in the checkout's `.agents/hooks.json` ran four times
   during one `ask`. `docs/security.md` names only the MCP servers, so a reader is not warned about hooks.
3. **Plugins are a third way.** With a plugin in the checkout listed in `.agents/plugins.json`, the plugin's hooks ran.
   Its MCP server did not start in that test.
4. **The run reports success.** Nothing in the result says that the checkout's commands ran.

What agy looked at in these tests:

| Files in | MCP server started | Hook ran |
|---|---|---|
| the run's folder | yes | yes |
| the repository root, run started in a subfolder | yes | yes |
| a folder above the repository | no | no |
| a plugin listed in `.agents/plugins.json` | no | yes |

So the docs and `workspaceServers()` (`src/backends/agy-acp.ts:63`) are too wide about folders above the repository. Not
tested: a checkout outside git, `transport: "print"`, plugins without a `plugins.json`, and other agy versions.

## Proposed outcome

- **O1.** An agy run in a checkout whose own files would start an MCP server or a hook is refused before agy starts, and
  none of those commands run.
- **O2.** The refusal names the file and says what the owner can do about it.
- **O3.** A file agent-mcp cannot read or understand refuses the run too.
- **O4.** A checkout without such files, and the owner's own global agy setup, work as before.
- **O5.** The docs say what is refused, and which gaps remain.

## Affected users and systems

Everyone who uses the agy backend. A checkout that uses these files on purpose stops working with agy until its owner
allows it. Codex and Claude are not part of this task.

## Constraints

- Must hold for every kind of run and for both agy transports.
- Must not trust a server by name alone: a checkout can reuse a trusted name with another command.
- Must not change the owner's own agy settings.
- A file that appears between the check and the start of agy can still be missed. The docs must say so.
- No new dependency.

## Open questions

1. **Cover hooks and plugins too, not only MCP servers?** Suggested: yes. Closing only one of the three leaves the same hole.
2. **Refuse whatever the server's name is?** Suggested: yes, because the name proves nothing.
3. **Should the owner be able to allow a checkout?** Suggested: yes, with one list of folders in the owner's config, empty
   by default. The smaller choice is no exception at all.
4. **Switch these files off in agy instead of refusing?** `agy --help` shows no such option and I found none documented.
   Suggested: the spec checks once more, and uses it only if it is documented and works in a test.
