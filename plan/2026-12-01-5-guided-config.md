---
status: approved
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
  - test/package.test.ts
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
  0700 and the file 0600. It holds `{patch, sha256_of_base_bytes, loosening,
  created_at}` and **no target** (A4). The ID is a server UUID; `loadPreview`
  rejects anything that doesn't match the UUID format. A preview older than
  one hour has expired.
- Destination: always `configDir()/agent-mcp/config.json` (A4).
- What gets patched: the raw base JSON, or `{}` when there is no base file.
  Validation runs on the merge of the new raw base with the unchanged overlay.
  `loosening` is the union of the classifier run on the raw base (before and
  after) and on the effective config (before and after) (A4).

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
- Confirmation (A3) is a form sent by returning `inputRequired(...)` from the
  handler. Do **not** call `ctx.mcpReq.elicitInput`, which throws on
  2026-07-28 requests. The SDK's legacy shim serves 2025-era clients.
- The form's message lists the `loosening` items first, then the diff summary.
  It carries the preview ID.
- Only an accepted response with `confirm === true` for that preview
  authorises the write. Any of these writes nothing and returns
  `owner_action` with the CLI path:
  - `confirm` is `false`;
  - decline or cancel;
  - no handler;
  - a timeout.
- Re-check the base hash after confirmation, immediately before the write
  (A4).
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

- `roles.*.*.model` or `roles.*.*.effort`, **only when that
  `roles.<role>.<backend>` existed before** (A2). Creating a binding or a
  role is loosening;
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
- `apply` (A1):
  - prints the diff and the loosening list;
  - refuses when `AGENT_MCP_DEPTH` is above 0;
  - refuses managed targets.
- When there are loosening changes, `apply` needs both of these:
  - stdin and stdout are both a TTY;
  - the person types back the short code shown on screen.
- `--yes` is accepted only when there are no loosening changes.
- The threat model goes in the docs: this stops self-approval through
  agent-mcp; it cannot stop an unrestricted shell editing the file (A1).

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
  existing tests in `test/server.test.ts:99–141` enforce this. Step 2
  switches the size check to `Buffer.byteLength` so it counts bytes, not
  UTF-16 units.
  Tool descriptions stay under about 80 characters, and input properties get
  no `.describe()`.

## Steps

The manager commits each step. Implementers never stage, commit, push or
deploy. Each step ends with `npm run check` passing.

1. **Classifier, merge patch, preview store and managed check.**
   - `src/install.ts:143–169`: export `writable` and `apply`; `unifiedDiff`
     (line 90) is already exported. Behaviour is unchanged.
   - New `src/configure.ts`:
     - `mergePatch(base, patch)` (RFC 7386);
     - `loosening(before, after)`;
     - `redact(config)`: drops environment values and keeps names;
     - `isManaged(target, config, env)`;
     - `savePreview(...)`, `loadPreview(id, now)` with expiry;
     - `sha256(bytes)`.
   - `src/config.ts:169–199`: add `loadRawBase(env)`, returning the raw base
     JSON and its bytes, so a patch can apply to it (A4). `loadConfig`
     itself is unchanged.
   - New `test/configure.test.ts`:
     - a table test with one row per config key path in `src/config.ts`,
       each with its expected safe or loosening outcome, plus an unknown key
       that must be loosening;
     - merge-patch cases, including `null` deleting a key;
     - managed detection: a symlink into a fake store directory, a
       read-only file, a protected path;
     - preview expiry, and a target hash mismatch;
     - the transitions one example per key doesn't cover:
       - catch-all and record keys;
       - array growth and shrinkage;
       - `child_mcp: "inherit"`;
       - a guard object at the same path with a different `kind`;
       - deleting an `allowed_models` restriction;
       - creating a role/backend binding (A2);
       - a base loosening that the overlay hides (A4);
     - first-time setup with no base file;
     - a patch that fails the schema;
     - an invalid preview ID;
     - two applies against the same original bytes (the second gets
       `target_changed`);
     - managed via `/nix/store`, using `test/cli.test.ts:526–528`'s pattern:
       never write to the real store, and don't fake it with a temp
       directory.

   → Verify with `npm run check`. The table test must fail if a new key is
   added to the config schema without a classifier row. Build the key list
   from the zod schema's shape, not by hand.

   Traps:
   - Compare whole arrays by set for "adding" or "removing".
   - The order of `protected_paths` doesn't matter.
   - `null` in a patch deletes a key. Deleting a safety key is loosening.
2. **MCP tools and the `configure` prompt.**
   - `src/server.ts`:
     - lines 161–185: extend `tool()` so `handle` receives
       `ctx: ServerContext` and can return `inputRequired(...)` (A3). It is
       currently `handle(input, at)`;
     - register `config_preview` and `config_apply`, with output schemas in
       `outputSchemas`, annotations in `annotations`, and `fallbackText`
       lines;
     - register the `configure` prompt;
     - read the client's capabilities with
       `server.server.getClientCapabilities()?.elicitation?.form`;
     - elicit only through `inputRequired` (SDK 2.4
       `mcp-BCJHyo7l.d.mts:2219–2238,2866–2893`), never `elicitInput`;
     - lines 310–355: register the `configure` prompt next to the existing
       two.
   - `test/server.test.ts`:
     - lines 99–141: update the annotations table and the tool count to nine,
       and switch the size check to `Buffer.byteLength`;
     - lines 207–213: update the prompt-list assertion from two prompts to
       three;
     - the chat fallback and multi-line results: the helper at lines 63–80
       expects single-line text under 300 characters, so exempt the config
       tools the way `run_start` and `run_result` are exempt;
     - both protocol eras (2026-07-28 and the 2025 legacy shim): accepted
       with `confirm: true`, accepted with `confirm: false`, declined,
       cancelled, no handler. Only the first writes;
     - a secret sentinel in a `guard_probe` argument must not appear in the
       preview, diff, form message, managed JSON or errors;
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
   - `src/cli.ts:5–27,49–60`: add `config` to the dispatcher and USAGE.
   - `src/commands.ts:194–196`: add `configCommand` for `show`, `preview` and
     `apply`, reusing step 1's functions.
   - `test/cli.test.ts`:
     - `apply` refuses a managed target and leaves the file unchanged;
     - `apply --yes` on a preview with no loosening writes, creates a `.bak`,
       and keeps the file mode;
     - `apply --yes` on a loosening preview refuses and writes nothing (A1);
     - a loosening preview with no TTY refuses;
     - `AGENT_MCP_DEPTH=1` refuses;
     - typing the wrong short code on a TTY refuses. Simulate the TTY with
       the node-pty-free pattern used in this file, or skip with a reason;
     - CLI output carries no secret sentinel.

   → Verify with `npm run check`.

   Traps: exit codes follow the existing commands (2 for usage, 1 for
   refusals).
4. **Skill, plugin, docs and changelog.**
   - `skills/agent-mcp-configure/SKILL.md`, in the agentskills format with no
     client-specific syntax. It asks one topic at a time, as the spec says.
   - `test/package.test.ts:17–20,48–53,116–126`: list the third skill, and
     check each skill only against the tool names it uses. The configure
     skill uses `config_preview` and `config_apply`, not `run_start`.
   - Plugin: `scripts/plugin-skills.mjs:6–13` copies the whole `skills/`
     directory, so nothing to list. Run its `copy` mode and check the result.
   - `docs/config.md`: one section per setting, with its safety class.
   - New `docs/guided-setup.md`: the flow, the confirmation rule, and the
     behaviour on managed (Nix) configs.
   - `docs/tools.md`: the two tools.
   - `README.md`: one line plus a link.
   - `CHANGELOG.md`.

   → Verify:
   - `npm run check`;
   - `node scripts/plugin-skills.mjs copy`;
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

Revert the PR. That removes the code, but a config already written through
`config_apply` stays as it is:

- **Undo an edited config:** copy its `.bak` back. The `.bak` sits next to
  `configDir()/agent-mcp/config.json`, with a timestamp.
- **Undo a newly created config:** there is no backup, so delete the file.

Preview files under `$XDG_STATE_HOME/agent-mcp/config-previews` are safe to
delete.

## Deviations

- **Step 3 (manager fix).** The shared delegated check in
  `src/configure.ts` failed open on a malformed `AGENT_MCP_DEPTH`, because
  `Number("x") > 0` is false. It now treats any value other than unset,
  empty or `0` as delegated.
- **Step 3 (Codex).** The preview and apply logic moved from `src/server.ts`
  into `src/configure.ts`, so the tool and the CLI share one writer, one
  backup and one set of re-checks.
- **Fixes from the Claude diff review (manager, 2026-12-01).** Verdict NOT
  READY, with one medium finding and five lower ones.
  - **Fixed.**
    - Loosening keys are JSON-quoted in the form, the fallback text and the
      CLI through one `looseningLines()`. The diff goes through one
      `printable()`, which escapes C0, DEL and C1. A model-written key can no
      longer add its own lines to the confirmation form (medium). There is a
      regression test in `test/configure.test.ts`.
    - A symlinked `config.json` counts as managed, so the setup never writes
      through a link to a dotfiles checkout or another file.
      `docs/guided-setup.md` is updated.
    - A preview whose `created_at` is more than 60 s in the future is
      rejected.
    - A preview is deleted after a successful write, so a replay gives
      `preview_expired`.
    - Codex's unrequested change to the `run_send` description is reverted.
  - **Accepted.** Another process can write between the last hash check and
    the rename. That write survives in the `.bak`. This is noted as a
    `shortcut:` comment in `writeConfigPreview`.
