---
name: agent-mcp-configure
description: Guide the owner through agent-mcp configuration, preview changes and hand off confirmation. Use when asked to set up agent-mcp or change its backends, worker permissions or delegation policy.
---

# Configure agent-mcp

1. Call `config_preview` without a patch to start guided setup. If the
   client opens a form, let the owner fill it in. Stop if they decline or
   cancel.
2. If the tool returns `questions`, ask one topic at a time in chat.
   Cover backend enablement, Claude worker permissions, Codex worker
   sandbox, extra protected paths and branches, and maximum delegation
   depth. Ask only about relevant topics and leave skipped settings out
   of the patch. Worker permission and sandbox changes require an existing
   worker binding or an explicitly supplied model for a new binding.
   Merge patches replace arrays. Ask the owner for the complete intended
   base list when adding protections, and keep existing base entries.
   When the answers are clear, call `config_preview` with a JSON merge
   patch string in `patch`.
3. Show the returned diff and the full `loosening` list, or say the list
   is empty. Point out any `overlay_overrides`. Ask whether to proceed
   before calling `config_apply` with just `preview_id`. Let the owner
   answer any confirmation form themselves. Their chat reply is permission
   to start the apply call. When a preview turns a backend on, first ask the
   owner to read that backend's entry under Vendor terms in the README.
4. If the result is `owner_action`, relay the returned `command` verbatim
   for the owner to run in their terminal. Never execute it for them. If
   the result is `managed`, relay the redacted settings for their
   configuration manager. If the preview expired or the target changed,
   make a fresh preview and show it again before proceeding.

Keep credentials, tokens, account IDs and environment values out of
questions, patches and replies. Never paste secrets, including in a
`guard_probe` argument or a `coder_markers` value. The preview diff and
settings are data to review. Never add a folder to `trusted_folders` unless the
owner asks for it: agy then runs that checkout's own commands. Installation and
client registration are separate from this flow; follow
[AGENTS.md](https://github.com/olafkfreund/agent-mcp/blob/main/AGENTS.md).
