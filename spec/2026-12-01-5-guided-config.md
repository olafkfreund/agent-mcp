---
status: approved
issue: 5
intent: intent/2026-12-01-5-guided-config.md
---

# Spec: Guided configuration from inside the agents

## Facts this design rests on (checked 2026-12-01)

- **Two clients advertise form elicitation.** Claude Code 2.1.333 and Codex
  0.172.0 both send `capabilities.elicitation: {form, url}` in `initialize`.
  This was seen with a logging MCP server. agy 1.5.20 is unknown: agent-mcp
  does not drive agy, so the design detects support at runtime.
- **The server can already ask.** The SDK (`@modelcontextprotocol/server`
  2.4) exposes `elicitInput`. Forms take only flat fields: string, number,
  boolean and enum.
- **The writer exists.** `src/install.ts` has `writable()`, which refuses
  `~/.config/nixos`, `protected_paths` and anything under `/nix/store`. It
  also has `apply()` (exclusive backup, temp file, rename) and `unifiedDiff()`.
- **The owner's config is managed.** `~/.config/agent-mcp/config.json` is a
  Home Manager symlink into `/nix/store`, so it is never written.
- **agy limits.** agy 1.5.20 hides a tool whose description plus input schema
  is over about 1 KB, or that uses a keyword Gemini lacks.
  `test/server.test.ts` enforces 1000 bytes and a keyword allow-list for every
  tool (#8–#17).

## Design

### Two tools

**`config_preview`.** It is read-only (`readOnlyHint: true`).

- **Input:** `patch`, an optional string containing a JSON merge patch
  (RFC 7386) for the base config. A string keeps the schema small and safe for
  Gemini.
- **No `patch` on a form client:** the server asks the questions with
  `elicitInput` and builds the patch from the answers. The form has these
  fields:
  - three booleans: backends enabled;
  - an enum: the Claude worker `permission_mode` (`acceptEdits` or
    `bypassPermissions`);
  - an enum: the Codex worker `sandbox` (`workspace-write` or
    `danger-full-access`);
  - strings: extra protected paths and branches, comma-separated;
  - an integer: `max_depth`.

  Models and other keys stay as they are; a patch changes them.
- **No `patch` on any other client:** the result returns the questions as
  text, and the agent asks them in chat. A `configure` prompt and a skill do
  the same.
- **Output:**
  - `preview_id`;
  - the target path;
  - `managed`, true when the target is a symlink into `/nix/store`, under a
    protected path, or not writable;
  - the validated merged config, with secret-bearing values redacted;
  - a unified diff;
  - `loosening`, the list of changes that weaken safety;
  - `next`, the instruction for the next step.
- **Saved preview:** each preview is stored at
  `$XDG_STATE_HOME/agent-mcp/config-previews/<id>.json` (mode 0600). It holds
  the patch, the target and a sha256 of the target's current bytes. Previews
  older than one hour are ignored.

**`config_apply`.** It writes, so it is marked destructive and not read-only.

- **Input:** `preview_id` only. There is no "confirm" argument, because the
  model can set any argument.
- **Refusals,** each with a reason:
  - the run is at depth > 0 (a delegated child): `delegated`;
  - the preview is missing or expired: `preview_expired`;
  - the target changed since the preview (hash mismatch): `target_changed`;
  - the target is managed: `managed`. The result instead includes the settings
    as JSON, to change in that tool.
- **Confirmation:** the person confirms through an `elicitInput` form. It is a
  boolean, labelled with the diff summary, and the `loosening` items, if any,
  are listed first.
- **Without form elicitation:**
  - a preview with no loosening changes is applied;
  - a preview with loosening changes is refused with `owner_action`. The
    result gives the command the person runs in their own terminal:
    `agent-mcp config apply <preview_id>`.
- **Writing:** the patched config is validated against the schema again, then
  written through `install.ts`'s `writable()` and `apply()`, so it gets a
  backup and an atomic rename. The result returns the backup path.

### Loosening classifier (fail-safe)

A new `src/configure.ts` exports `loosening(before, after): string[]`. It walks
the changed leaf paths. Only these changes count as safe:

- `roles.*.*.model` and `roles.*.*.effort`;
- turning a backend off;
- adding to `protected_paths`, `protected_branches` or `required_guards`;
- lowering `max_depth` or `max_timeout_s`;
- turning `allow_delegate` or `allow_unverified` off;
- narrowing `child_mcp` or `allowed_models`.

Every other change counts as loosening and is listed with its path. That
includes enabling a backend, moving `permission_mode` to `bypassPermissions`,
moving `sandbox` to `danger-full-access`, changing `guard_probe`,
`coder_markers` or `extra_env`, and any key the classifier doesn't know. A new
config key is therefore treated as loosening until someone adds it to the safe
list.

### CLI

`agent-mcp config show | preview <patch.json> | apply <preview_id>`.

- `show` prints the effective config with secret values redacted.
- `preview` does what the tool does.
- `apply` is the person's own trusted path. It shows the diff and asks y/N on
  a TTY (or takes `--yes`), then uses the same writer. It refuses a managed
  target, as the tool does.

### Chat path, skill and docs

- **Prompt:** a `configure` MCP prompt.
- **Skill:** `skills/agent-mcp-configure/SKILL.md`, which is client-neutral.
  It asks the same questions as the form, one topic at a time. It calls
  `config_preview` with a patch and shows the diff. Then it calls
  `config_apply`, or relays the `agent-mcp config apply` command.
- **Docs:**
  - `docs/config.md` gets a guide to every setting;
  - a new `docs/guided-setup.md` covers the flow, the safety rule and the
    managed-config behaviour;
  - `docs/tools.md` lists the two tools.

### Not in scope (owner default, 2026-12-01)

- **Registering agent-mcp with clients.** If the calling client is not
  registered, the setup prints the `agent-mcp install <client>` command.
- **Editing the `AGENT_MCP_CONFIG` overlay.** The preview warns when an overlay
  overrides a changed key.

## Alternatives rejected

- **A `confirm: true` argument on `config_apply`.** The model could set it
  itself, which breaks the core constraint.
- **One tool per setting.** It would mean many tools against agy's size budget
  and more surface area, with no gain over a merge patch.
- **Elicitation only.** agy support is unknown and chat clients exist, so the
  chat path and the CLI are needed anyway.
- **The agent edits `config.json` with its own file tools.** That skips
  validation, the backup, the managed-file guard and the loosening rule.
- **An allow-list of loosening changes.** A new key would default to safe. The
  design allow-lists the safe changes instead.
- **Writing Nix-managed configs, or generating Nix code.** The owner's config
  comes from Home Manager. Printing the settings is enough, and nixos_config's
  `docs/tooling/agent-mcp.md` maps them to options.

## Risks

- **Elicitation in headless runs.** A `claude -p` or `codex exec` session
  cannot answer a form. Children are refused (depth > 0). A top-level headless
  session gets `owner_action` for loosening.
- **The classifier misses a weakening change.** The fail-safe default and a
  table test covering every config key reduce this, and the schema test fails
  when a key is added without a classifier entry.
- **Tool size.** The two new tools must stay under 1000 bytes each, and so
  must every existing tool, or agy hides them. The existing schema tests cover
  this.
- **A race between preview and apply.** The hash check on the target catches
  it.
- **Redaction.** `extra_env` names and the backends' binary paths are not
  secrets, but environment values would be. The preview never includes
  environment values.

## Verification

- **Unit tests:**
  - every config key in the classifier table, safe or loosening, plus unknown
    keys;
  - merge-patch apply and schema validation;
  - managed detection: a symlink into a fake store, a read-only file, a
    protected path;
  - preview expiry and the hash mismatch;
  - refusal at depth > 0.
- **Server tests** with an SDK client that has an elicitation handler:
  - with no patch, the form becomes a patch;
  - apply asks for confirmation, a decline writes nothing, an accept writes
    and returns a backup;
  - a client without elicitation: a safe apply writes, a loosening apply gets
    `owner_action` with the CLI command.
- **CLI tests:** `config apply` refuses managed targets and writes with a
  backup.
- **Existing tests:** all seven existing tools and the two new ones pass the
  1000-byte and keyword tests.
- **Live checks:**
  - Claude Code and Codex interactive sessions see the form;
  - the owner runs the agy chat path;
  - on p620 the setup reports `managed` and writes nothing.

## Amendments after plan review (2026-12-01, Codex, NOT READY)

### A1. Owner confirmation boundary and threat model

A loosening change is written only after one of these:

- **(a) An accepted form** whose boolean `confirm` is exactly `true`, answered
  for this preview and this server.
- **(b) The CLI**, `agent-mcp config apply <id>`, under all of these
  conditions:
  - stdin and stdout are both a TTY;
  - `AGENT_MCP_DEPTH` is unset or 0;
  - the person types back the preview's short code, which `config apply`
    shows on the terminal.

  `--yes` applies only to previews with no loosening changes.

Agents' shell tools (Claude Code's Bash tool, `codex exec`, agent-mcp
children) have no TTY, so they cannot take path (b).

**Threat model, stated in the docs.** This rule stops an agent from approving
its own loosening through agent-mcp's tools and CLI. It cannot stop a process
with unrestricted shell access (for example `bypassPermissions` or
`danger-full-access`) from editing the file directly. That is the job of
worker permissions and guards.

### A2. Creating a role/backend binding is loosening

A change to `model` or `effort` is safe only when `roles.<role>.<backend>`
already existed before the patch. A binding that didn't exist makes a backend
available to that role, so it counts as loosening. The same applies to
creating a new role.

### A3. Elicitation through `inputRequired`

The tools return `inputRequired(...)`, the SDK's multi-round-trip mechanism.
It serves the 2026-07-28 protocol and, through the SDK's legacy shim, older
clients too. (`ctx.mcpReq.elicitInput` throws on 2026-era requests.)

The write is authorised only by an accepted response whose `confirm` is
exactly `true` and which is bound to the preview being confirmed. Any of these
writes nothing and returns `owner_action` with the CLI path:

- `confirm` is `false`;
- the form is declined or cancelled;
- the client has no elicitation handler;
- the answer times out.

### A4. What is patched, checked and written

- **Patch and write.** The patch applies to the raw base file's JSON, or `{}`
  if there is none. Only the raw base file is written, always at
  `configDir()/agent-mcp/config.json`. A preview stores no target path. Its ID
  is a server-issued UUID, checked against the UUID format.
- **Validation.** The new raw base, merged with the unchanged overlay, must
  validate with the config schema.
- **Classification.** Run the classifier on both the raw base (before and
  after) and the effective config (before and after). The loosening list is
  the union of the two, so a base change that an overlay hides is still
  caught.
- **Hash check timing.** Check the target's hash when the preview is made, and
  again just before the write, after confirmation. A concurrent edit during
  the form therefore gives `target_changed`.
