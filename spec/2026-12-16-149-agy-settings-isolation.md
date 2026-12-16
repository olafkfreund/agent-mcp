---
status: approved
issue: 149
intent: intent/2026-12-16-149-agy-settings-isolation.md
---

# Spec: agy runs can't weaken later runs through agy's settings

## Facts (p620, agy 1.5.31)

- `--cli_dir_name agent-mcp-child` is `~/.gemini/antigravity-cli/agent-mcp-child/`, which holds only `cache`
  and `log`. The settings agy reads are shared with your interactive agy:
  `~/.gemini/antigravity-cli/settings.json` (keys include `permissions`, `allowNonWorkspaceAccess`,
  `trustedWorkspaces`) and `~/.gemini/config/` (`config.json`, `hooks.json` with your `coder-guard` and
  `host-guard`, `mcp_config.json`, `plugins/`, `skills/`).
- The #144 probe showed agy writes files without asking (`write_file`, `default` and `accept-edits`), and in
  plan mode wrote under `~/.gemini/antigravity-cli/brain/`. So an implement run can change those settings
  through a command **or** an edit, and only commands pass through `answerPermission`.
- A per-run `--cli_dir_name` would isolate only cache and logs, not these files (rejected below).
- `session/new` answers `modes.availableModes[].id` and `configOptions[].id` (probe code).

## Design

1. **Commands (O1):** for agy implement runs, `answerPermission` always adds
   the agy settings paths to the credential paths it checks: `~/.gemini/antigravity-cli/settings.json`,
   `~/.gemini/config/{config.json,hooks.json,mcp_config.json}` and the folders `~/.gemini/config/{hooks,
   plugins}` (owner's decision: not `~/.gemini/config/skills`, agy's default skill folder, which would make
   those skills `skill_untrusted`; step 2's fingerprint still watches it)
   (built in, so `credential_paths: []` can't turn it off); a command naming them is denied with
   `credential_path`. `credentialDefaults` (`src/config.ts:105`) also gains the same paths, so Claude and Codex runs
   protect them too.
2. **Edits and anything else (O2, detect):** before and after every agy run of any kind, agent-mcp takes a
   fingerprint (path, size, mtime, SHA-256) of: `settings.json`, `~/.gemini/config/{config.json,
   hooks.json,mcp_config.json}` and the file lists of `~/.gemini/config/{hooks,plugins,skills}`. A difference
   fails the run with the fixed reason `agy_settings_changed`; the event names the changed entry by its
   fixed label (e.g. `hooks.json`), never content. agent-mcp never writes or restores these files (intent
   constraint); the docs tell you to check the named file. A file missing both times is fine.
3. **Modes and efforts (O3):** after `session/new`, if `modes.availableModes` is a list, the requested mode
   must be in it **and** in today's safe set (`ACP_IMPLEMENT_MODES`, never `auto`); if `configOptions` has
   `thought_level` with option values, the requested effort must be one of them; absent lists fall back to
   today's checks (`agy-acp.ts:17-21`, which keep running before launch). A refusal is `unsupported`.
4. `docs/security.md`: the shared settings, what is detected versus prevented, and the brain folder write.
   `CHANGELOG.md`: Security lines.

## Alternatives rejected

- **Fresh `--cli_dir_name` per run** (agy scout's option b): that folder holds only cache and logs here.
- **Resetting the settings before read-only runs:** would change your own agy settings (constraint).
- **`--gemini-dir` per run:** loses the login and your MCP servers.

## Risks

- Your own edits to these files during an agy run fail that run (rare; rerun).
- Fingerprinting `plugins/` and `skills/` trees: file lists only (names, sizes, mtimes), bounded to 2,000
  entries; over the bound counts as changed.

## Verification

- O1: `test/agy-acp.test.ts`: implement `cat ~/.gemini/config/hooks.json` and a `$HOME/.gemini/...` form →
  denied `credential_path`, also with `credential_paths: []`.
- O2: test with a fake HOME: the fake agy edits `hooks.json` during an implement turn → run failed
  `agy_settings_changed`; untouched → succeeds.
- O3: fake `session/new` listing modes without `accept-edits` → `unsupported`; without lists → today's checks.
- O4: `npm run check`; live agy review and implement on p620 succeed.

## Owner decisions while planning

- The protected agy paths leave out `~/.gemini/config/skills` (option a).
- A settings change by a cancelled or timed-out run, or by a process agy leaves behind, is not reported; the
  next run's first fingerprint includes it. Accepted as a documented gap; follow-up issue to move the check
  into `RunManager`.
