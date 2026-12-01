---
status: draft
issue: 5
spec: spec/2026-12-01-5-guided-config.md
coders:
  1: codex   # loosening classifier and preview store: small, security-relevant logic
  2: codex   # MCP tools and elicitation: protocol work, adjacent to Codex's own recent fixes here
  3: codex   # CLI config command: shares step 1's code
  4: codex   # skill and docs: one implementer keeps the diff reviewer independent (Claude)
reviewers:
  - codex    # plan review (team policy default when Claude is the manager)
  - claude   # diff review: fresh Claude reviewer through agent-mcp; Codex implemented every step
files:
  - plan/2026-12-01-5-guided-config.md
  - src/configure.ts
  - src/install.ts
  - src/server.ts
  - src/commands.ts
  - src/cli.ts
  - test/configure.test.ts
  - test/server.test.ts
  - test/cli.test.ts
  - skills/agent-mcp-configure/SKILL.md
  - plugins/claude/**
  - docs/config.md
  - docs/guided-setup.md
  - docs/tools.md
  - README.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Guided configuration from inside the agents

## Approved decisions (from the spec; implement without reopening them)

### Tools

There are two new MCP tools; the total goes from seven to nine.

**`config_preview`**
- Annotations: `readOnlyHint: true`, `destructiveHint: false`,
  `idempotentHint: true`, `openWorldHint: false`.
- Input: `patch`, an optional string holding a JSON merge patch
  (RFC 7386) against the base config.
- No `patch`, and the client advertises `capabilities.elicitation.form`: ask
  with a form through elicitation. The form has these flat fields:
  - `claude_enabled`, `codex_enabled`, `agy_enabled` (booleans);
  - `claude_worker_permission`, an enum of `acceptEdits` or
    `bypassPermissions`;
  - `codex_worker_sandbox`, an enum of `workspace-write` or
    `danger-full-access`;
  - `extra_protected_paths` and `extra_protected_branches`, strings,
    comma-separated;
  - `max_depth`, an integer.

  Build the patch from the answers. A declined or cancelled form returns
  `reason: "declined"` and writes nothing.
- No `patch` and no form support: return `questions`, a short text list of
  the same questions, for the agent to ask in chat.
- Output fields:
  - `preview_id`;
  - `target`;
  - `managed`;
  - `config`, redacted;
  - `diff`;
  - `loosening`, a string array;
  - `next`;
  - optional `questions`;
  - optional `overlay_overrides`.
- Saved preview: written to
  `$XDG_STATE_HOME/agent-mcp/config-previews/<id>.json`, with the directory
  0700 and the file 0600. It holds `{patch, target, sha256_of_target_bytes,
  created_at}`. A preview older than one hour has expired.

**`config_apply`**
- Annotations: `readOnlyHint: false`, `destructiveHint: true`,
  `idempotentHint: false`, `openWorldHint: false`.
- Input: `preview_id` only. Never add a confirm argument.
- Refusal reasons:
  - `delegated` when `AGENT_MCP_DEPTH` is above 0;
  - `preview_expired`;
  - `target_changed`, when the hash differs;
  - `managed`, which also returns the merged settings as JSON for the owning
    tool.
- Confirmation is a boolean form. Its message lists the `loosening` items
  first, then the diff summary. Decline or cancel writes nothing.
- Without form support:
  - empty `loosening`: apply;
  - otherwise: `reason: "owner_action"`, with
    `command: "agent-mcp config apply <preview_id>"`.
- Before writing, re-validate the merged config with the schema. Then write
  through `install.ts`'s `writable()` and `apply()` (exclusive backup, temp
  file, rename). Return `backup`.

### Loosening classifier

The classifier, `loosening(before, after): string[]` in `src/configure.ts`,
is fail-safe. A change is safe only if it is one of these:

- `roles.*.*.model` or `roles.*.*.effort`;
- `backends.*.enabled` going from true to false;
- adding to `policy.protected_paths`, `policy.protected_branches` or
  `policy.required_guards.*`;
- lowering `policy.max_depth` or `policy.max_timeout_s`;
- `roles.*.allow_delegate` or `backends.*.allow_unverified` going from true to
  false;
- removing from `roles.*.child_mcp` or `roles.*.allowed_models`.

Every other changed path, including unknown keys, is listed as loosening.

### Managed targets

A target is managed if any of these hold:

- it resolves into `/nix/store`;
- it is under `~/.config/nixos` or a `protected_paths` entry, which
  `writable()` already refuses;
- it is not writable by the user.

### CLI

```text
agent-mcp config show
agent-mcp config preview <patch.json>
agent-mcp config apply <preview_id> [--yes]
```

- `show` prints the effective config, redacted.
- `apply` prints the diff and asks y/N on a TTY. Without a TTY it needs
  `--yes`. It refuses managed targets.

### Prompt, skill and docs

- A `configure` MCP prompt.
- `skills/agent-mcp-configure/SKILL.md`, client-neutral. It covers the chat
  path, showing the diff, and relaying `owner_action`.
- Docs: `docs/config.md` (a guide to every setting), `docs/guided-setup.md`
  (new), and `docs/tools.md`.

### Not in scope (owner default, 2026-12-01)

- Registering clients. Print `agent-mcp install <client>` instead.
- Writing the `AGENT_MCP_CONFIG` overlay. The preview lists overridden keys
  in `overlay_overrides`.

### Hard constraints

- **No secrets.** The preview, the result and the form carry no API keys,
  tokens, account ids or environment values.
- **agy limits.** Each of the nine tools keeps description plus compact input
  schema at 1000 bytes or less, using only Gemini-supported keywords. The
  existing tests in `test/server.test.ts` (around lines 112–135) enforce this.
  Tool descriptions stay under about 80 characters, and input properties get
  no `.describe()`.

## Steps

The manager commits each step. Implementers never stage, commit, push or
deploy. Each step ends with `npm run check` passing.

1. **Classifier, merge patch, preview store and managed check.**
   - `src/install.ts`: export `writable`, `apply` and `unifiedDiff`. They
     already exist; behaviour is unchanged.
   - New `src/configure.ts`:
     - `mergePatch(base, patch)` (RFC 7386);
     - `loosening(before, after)`;
     - `redact(config)`: drops environment values and keeps names;
     - `isManaged(target, config, env)`;
     - `savePreview(...)`, `loadPreview(id, now)` with expiry;
     - `sha256(bytes)`.
   - New `test/configure.test.ts`:
     - a table test with one row per config key path in `src/config.ts`,
       each with its expected safe or loosening outcome, plus an unknown key
       that must be loosening;
     - merge-patch cases, including `null` deleting a key;
     - managed detection: a symlink into a fake store directory, a
       read-only file, a protected path;
     - preview expiry, and a target hash mismatch.

   → Verify with `npm run check`. The table test must fail if a new key is
   added to the config schema without a classifier row. Build the key list
   from the zod schema's shape, not by hand.

   Traps:
   - Compare whole arrays by set for "adding" or "removing".
   - The order of `protected_paths` doesn't matter.
   - `null` in a patch deletes a key. Deleting a safety key is loosening.
2. **MCP tools and the `configure` prompt.**
   - `src/server.ts`:
     - extend `tool()` so `handle` receives `ctx: ServerContext` (it is
       currently `handle(input, at)`);
     - register `config_preview` and `config_apply`, with output schemas in
       `outputSchemas`, annotations in `annotations`, and `fallbackText`
       lines;
     - register the `configure` prompt;
     - read the client's capabilities with
       `server.server.getClientCapabilities()?.elicitation?.form`;
     - elicit with the request context's `elicitInput` (SDK 2.4, `mcp-*.d.mts`
       around line 2238).
   - `test/server.test.ts`:
     - update the annotations table and the tool count to nine;
     - test with an SDK client that has an elicitation handler:
       - no patch, form answered, gives a preview;
       - apply, form declined, writes nothing;
       - apply, form accepted, writes and returns a backup;
     - test with a client without elicitation:
       - a safe patch is applied;
       - a loosening patch gives `owner_action` with the command;
     - `AGENT_MCP_DEPTH=1` gives `delegated`;
     - a managed target (a symlink into a temporary "store") gives `managed`,
       and the file is unchanged.

   → Verify with `npm run check`. The existing size and keyword tests pass
   for all nine tools.

   Traps:
   - `patch` is a string. Parse it inside the handler and return
     `invalid_patch` on bad JSON.
   - Never echo the raw patch or form values in errors (see the existing
     sentinel test around line 399).
   - Log to stderr only.
3. **CLI `config` command.**
   - `src/cli.ts`: add `config` to the dispatcher and USAGE.
   - `src/commands.ts`: add `configCommand` for `show`, `preview` and
     `apply`, reusing step 1's functions.
   - `test/cli.test.ts`:
     - `apply` refuses a managed target and leaves the file unchanged;
     - `apply --yes` writes, creates a `.bak`, and keeps the file mode;
     - with no TTY and no `--yes`, it refuses and writes nothing.

   → Verify with `npm run check`.

   Traps: exit codes follow the existing commands (2 for usage, 1 for
   refusals).
4. **Skill, plugin, docs and changelog.**
   - `skills/agent-mcp-configure/SKILL.md`, in the agentskills format with no
     client-specific syntax.
   - Plugin: add the skill to `plugins/claude` if `scripts/plugin-skills.mjs`
     needs a listing.
   - `docs/config.md`: one section per setting, with its safety class.
   - New `docs/guided-setup.md`: the flow, the confirmation rule, and the
     behaviour on managed (Nix) configs.
   - `docs/tools.md`: the two tools.
   - `README.md`: one line plus a link.
   - `CHANGELOG.md`.

   → Verify:
   - `npm run check`;
   - `node scripts/plugin-skills.mjs`, if it has a check mode;
   - links resolve.

   Traps: no owner hostnames, emails or secret paths in public docs.

## Tests

- `npm run check`: tsc and every suite pass.
- `nix build` succeeds.
- Live checks, by the manager after the last step:
  - a Claude Code session shows the form, and on p620 reports `managed`;
  - a Codex session shows the form;
  - the owner runs the agy chat path in their own session.
- CI is green on the PR.

## Rollback

Revert the PR. Nothing else changes. The new tools only add files under
`$XDG_STATE_HOME/agent-mcp/config-previews`, which is safe to delete, and the
`.bak` files next to any config they wrote.

## Deviations

None yet.
