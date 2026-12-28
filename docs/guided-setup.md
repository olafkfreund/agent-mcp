# Guided setup

Ask your MCP client to configure agent-mcp using the
[`agent-mcp-configure` skill](../skills/agent-mcp-configure/SKILL.md) or the
`configure` prompt. This needs a client that already has agent-mcp's tools. For
a first setup, start with [Getting started](onboarding.md), or point an agent
at [AGENTS.md](../AGENTS.md).

A first setup always needs you: a new role counts as loosening, so an agent
cannot apply it alone.

## Preview settings

The agent starts with `config_preview`. A client that advertises form support
opens a form for backend enablement, Claude worker permissions, Codex worker
sandbox, extra protected paths and branches, and maximum delegation depth.
Leave fields blank to keep their current settings. Everything else, such as
models, `defaults` or [`trusted_folders`](config.md#trusted_folders), goes in a
patch. The worker permission and
sandbox fields require a configured worker model for that backend. For a new
binding, provide the model in a patch. With a client that lacks form support,
the agent asks the same questions one topic at a time in chat, then previews
the answers as a JSON merge patch.

Review the redacted diff and the full list of loosening changes. The patch
updates the base config, starting from an empty object when there is no file.
Objects merge, arrays and scalars replace, and `null` deletes a key. An
`AGENT_MCP_CONFIG` overlay stays in place. The preview reports overrides and
checks for loosening in both the base and effective config, including changes
the overlay hides. Keep secrets out of the form, chat and patch. See the
[configuration reference](config.md) for all settings and their safety classes.

## Confirm the write

The agent calls `config_apply` with the preview ID. On a form-capable client,
the server presents the loosening list and diff and requires an accepted
response with `confirm` set to `true`, bound to that preview on that server.
The current server gives the form up to about 45 seconds within the tool
call. A false answer, decline, cancellation, missing form handler or timeout
leaves the file unchanged and falls back to owner confirmation in the
terminal. On clients without form support, the tool can write a preview with
an empty loosening list. Any loosening requires the terminal.

When the tool returns `owner_action`, run the command it gives you in your
own terminal. If the client times out before displaying the fallback, use
the ID from the preview. The CLI can also show the effective config and
create a preview directly from a JSON patch file.

```sh
agent-mcp config show
agent-mcp config preview patch.json
agent-mcp config apply <preview_id>
```

The CLI displays the diff and loosening list. For loosening changes, both
stdin and stdout must be terminals and you must type the short code shown on
screen. `--yes` applies only when the loosening list is empty. Both apply
paths refuse delegated runs. A preview expires after one hour. If another
process edits the base file before the write, create a fresh preview. A
successful write backs up an existing file and replaces it atomically.

## Managed configuration

If the target is a symlink (for example a Home Manager or dotfiles link),
resolves into `/nix/store`, falls under `~/.config/nixos` or another
protected path, or is unwritable, apply leaves the file in place.
The MCP tool returns redacted JSON for the base settings. Use it to update
the declaration in the owning configuration manager, for example the Nix
configuration that generated a Home Manager symlink. Preserve any values
that the tool redacted. For the module this repository ships, see
[Home Manager](install.md#home-manager).

## Threat model

The confirmation rule stops an agent from approving its own loosening
through agent-mcp. A process with unrestricted shell access can still
edit the file directly. Worker permissions and guards govern that access.
