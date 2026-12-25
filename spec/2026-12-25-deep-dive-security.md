---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-security.md
---

# Spec: repository content and nested servers cannot step around the owner's rules

Line numbers are at 5b0a273.

## What was measured

The installed Claude Code 2.1.358 ran offline: `unshare -c -n`, a temporary HOME and `CLAUDE_CONFIG_DIR`, a fake token, and
`ANTHROPIC_BASE_URL` on a capture server inside the same namespace. The captured request bodies and marker files show what loaded.
Claude skips a `CLAUDE.md` that lies in a session scratchpad, so the fixtures were shown to it under `/mnt` through a bind mount
private to the namespace. No provider was reached.

| Loaded from the checkout | no flag (today) | `--setting-sources user` | the same, plus `--add-dir <cwd>` and `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` |
|---|---|---|---|
| hooks and `env` in `.claude/settings.json` and `settings.local.json` | yes | no | no |
| `.mcp.json` server, when no `--strict-mcp-config` is passed (`child_mcp: "inherit"`) | yes, started, also without `enableAllProjectMcpServers` and without a trust record | no | no |
| plugin from a marketplace inside the repository | yes, in a folder with a trust record, or once the user's config knows the marketplace | no | no |
| `CLAUDE.md`, its `@` imports, `.claude/CLAUDE.md`, `.claude/rules/` | yes | **no** | yes |
| `CLAUDE.local.md`, and `CLAUDE.md` in folders above | yes | no | no |
| project agents, skills and commands | yes | no | no |
| the owner's own `CLAUDE.md`, settings, agents, skills | yes | yes | yes |
| managed settings in `/etc/claude-code` and their plugins | yes | yes | yes |

A second pass before coding repeated the rows for hooks, `.mcp.json`, the plugin, `CLAUDE.md` and skills, with and without a trust record,
and the results for a subfolder, the `--settings` file, local-scope keying and a bracket in a deny rule, from fresh fixtures. All agreed.

Claude Code's documentation says that a folder given with `--add-dir` also loads its `.claude/skills/` and the `enabledPlugins` and
`extraKnownMarketplaces` of its settings. On 2.1.358 with `--setting-sources user` neither loaded, for the run's own folder and for a folder
above it. The design relies on this, so the offline end-to-end run checks it on every Claude version that is marked as tested.

Further results:

- From a subfolder, the `@` imports of a `CLAUDE.md` above the run's folder are not loaded, with the two flags and without any flag. Nothing
  is lost there.

- `permissions.allow` from project settings is already ignored in a folder without a trust record; hooks and `env` are not.
- With `user`, a project agent named by `--agent` is ignored by the CLI. The adapter already refuses that run
  (`unknown claude agent`, `claude.ts:324`).
- With `user`, Claude also stops loading **local-scope** MCP servers. A file given with `--mcp-config` and no
  `--strict-mcp-config` still loads, and wins over a user-scope server of the same name.
- Claude keys local scope by the main checkout. From a subfolder and from a linked worktree it used
  `projects[<main checkout>]`, also when the subfolder or worktree had its own entry. Outside git it uses the exact folder.
- The generated `--settings` file still works with `user`: its deny rules and its `PreToolUse` hook applied.
- Deny rules: a rule on a symlink also denies the real path, and the reverse. `(`, `)`, `*`, `?`, `{`, `!`, `#` and `,` work as
  written. A raw `[` makes the rule match nothing, and `\[` and `\]` fix that. A path with a backslash or a trailing space
  is not denied in any spelling tried. Escaping `?` breaks a rule that worked.
- `codex mcp list --json` (0.180.0) reports each server's `env` and `env_vars`.
- `safe.bareRepository=explicit` (git 2.56.1) refuses the crafted folder and a real bare repository, and accepts a checkout, a
  linked worktree and a `.git` folder. The policy, diff, project, worktree-patches and worktrees test files pass with it.

## Design

### Git (O1)

- `GIT_SAFE` (`policy.ts:360`) gains `-c safe.bareRepository=explicit`. Every git call that spreads it is covered.
- `insideWorktree()` reports git's refusal as its own value. `checkWorkspace()` refuses the run with `invalid_cwd`;
  `snapshot()` calls it unverified, so a child that builds such a folder fails its run as `modified_workspace`.
- Calls that run in a recorded `common_dir` (`worktrees.ts`) must still work when the source repository is bare: they pass
  `-c safe.bareRepository=all` after `GIT_SAFE`. That path comes from agent-mcp's own record.
- `gitEnv()` drops empty and relative `PATH` entries, as `notify.ts:36` does. `codex.ts:913` uses the shared `git()`.
- `herdr.wrapper` and the first word of a `guard_probe` must be a bare name, an absolute path or `~/…`. Both are expanded today
  (`config.ts:407`, `doctor.ts:347`), so `~/…` keeps working. Doctor runs the probe in the temporary folder, so a relative first word
  would run a file from there. A bare wrapper name is resolved with `resolveOnPath()`, by the probe and by the launch.

### Nested servers (O2)

- `childEnv()` passes `AGENT_MCP_CONFIG` as the absolute path that `configFiles()` would use, to every child. A child without
  delegation gets it too: it may start `agent-mcp` from its shell, and then the owner's rules should hold.
- Codex passes no environment to MCP servers. Beside the depth override the adapter sets `AGENT_MCP_CONFIG`, `XDG_CONFIG_HOME`,
  `XDG_STATE_HOME` and `XDG_DATA_HOME` when they are set, except a name that the entry's own `env` sets.
- An entry named `agent_mcp` or `agent-mcp` counts as agent-mcp whatever its command is, as in `childMcp()`.
- `install codex` writes those names into `env_vars`. A table from an earlier version still counts as installed, and `doctor`
  warns about what it lacks.
- A server whose `AGENT_MCP_DEPTH` is not `0` never prunes, at start or daily. A server that prunes says how much it removed.
- A child that removes `AGENT_MCP_DEPTH` itself still starts at depth 0. That is same-user trust; `docs/security.md` says so.

### Claude project settings (O3)

- New role key `roles.<role>.claude.project_settings`, a boolean, default `false`. `true` gives today's behaviour.
- Without it the adapter passes `--setting-sources user`, sets `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`, and passes
  `--add-dir` for the run's folder. That folder is already the working directory, so no permission is widened.
- When the run starts below the checkout's top, `ask` and `review` also add every folder from the top down, so their
  `CLAUDE.md` files load. Read-only runs cannot edit, and `docs/security.md` already says reading is not confined. An
  `implement` run gets only its own folder, because an added folder is one Claude may edit without asking; it logs a warning.
- With `child_mcp: "inherit"` the adapter passes the owner's local-scope servers in `mcp.json`, without
  `--strict-mcp-config`, so `inherit` still means all of the owner's servers.
- Turning the key on is loosening; turning it off or removing it is safe. A project file cannot set it.

### Claude MCP scope (O4)

`mcpServers()` looks local scope up under the main checkout inside git and under the run's folder outside it, as Claude does. A
server found there wins over user scope. This replaces the exact-folder lookup of `plan/2026-11-30-1-agent-mcp.md:808-810`, which was
chosen before Claude's own keying was measured.

### Credential paths (O5)

- The adapter writes `\[` and `\]` in its `Read` and `Edit` rules, for credential paths and skill folders. It refuses to start
  when a path holds a backslash, a control character or a trailing space, because no rule can name it.
- Eight defaults are added (31 in all): `~/.config/sops/age`, `~/.config/op`, `~/.password-store`, `~/.local/share/keyrings`,
  `~/.config/rclone/rclone.conf`, `~/.terraform.d/credentials.tfrc.json`, `~/.cargo/credentials.toml`, `~/.config/glab-cli`. This
  relaxes the rule of spec 88 that each default is tested on each backend; the mechanism is tested, not each path. `/run/agenix` and
  `/run/secrets` go into the example overlay, since they belong to one kind of host.
- Measured with the files made unreadable in a temporary home, offline: `cargo build --offline` and `cargo metadata` (1.99.0) succeed
  and never open `credentials.toml`; `terraform version` (1.17.3) prints a configuration error and still exits 0; `npm run` works with an
  unreadable `~/.npmrc`. A build that needs a private registry's token fails in a child, as it does for `~/.npmrc` today.
- The agy command guard matches a credential path as a substring, so `~/.config/op` also denies an agy command that names
  `~/.config/opencode` or another folder that starts the same way. That errs on the safe side and is documented.
- The agy guard accepts `~<login>` and `~<name of the home folder>` like `~`. It also denies a word that resolves to exactly
  `~/.gemini`, `~/.gemini/config` or `~/.gemini/antigravity-cli`.

### Log masker (O6)

- The JWT pattern starts once per run of token characters and takes up to 64 characters of prefix, so `x-eyJ…` is still masked.
- `StreamMask.feed()` searches a large remainder again only after it grew by a sixteenth.
- New kinds: `age`, `basic`, `url_password`, `gitlab`, `npm`, `huggingface`, `stripe`, `onepassword`, `google_oauth`; the key
  marker accepts `PRIVATE KEY BLOCK`. `Basic` counts only after `Authorization`.
- A prototype passed all 37 tests in `test/secrets.test.ts` and 6,000 rounds of stream against whole text without a difference.
  1 MB of `eyJaaaaaaaa-` went from 2,032 ms to 23 ms, and 20,000 key markers from 14.2 s to 0.65 s.

### Display and input (O7)

- `printable()` also escapes `\p{Cf}` and `\p{Default_Ignorable_Code_Point}`, and keeps line feeds.
- One helper formats an escaped character by code point; `cli.ts`, `project.ts` and `configure.ts` use it.
- `review_target` refuses a ref that starts with `-`, the rule `diff.ts:53` already has. The pattern exists twice, in
  `run-schemas.ts:58` and in the published tool input (`server.ts:225`); both use one exported pattern.

## Alternatives rejected

- **`--setting-sources user` alone.** It silently drops project `CLAUDE.md`.
- **`user,project` with `disableAllHooks`.** It would switch off agent-mcp's own guard and tool-rule hooks, and still load the
  project's `env`, plugins and MCP servers.
- **`user,local` for `inherit`.** It loads `settings.local.json`, which a child can write.
- **Copying `CLAUDE.md` into the prompt or a generated folder.** Tried with a linked file: its imports and rules are lost.
- **Adding the checkout's top for `implement` in a subfolder.** It widens what Claude may edit without asking.
- **`--restricted`.** It ignores the owner's settings too.
- **Treating the crafted git folder as unverified at admission.** The outer checkout's `.agent-mcp.json` would be skipped quietly.
- **Resolving git to an absolute path at six call sites.** One filter in `gitEnv()` covers them.
- **Reading the depth from ancestors in `/proc`.** Linux only, and a child that unsets the variable can also leave its parent.
- **Refusing rule characters in `credential_paths` schemas.** An escape keeps such a path protected and no config stops loading.
- **Passing both the written and the real credential path.** Claude already matches both.
- **Refusing a run when a parent folder defines the MCP server.** Claude's keying is now known, so the right server can be used.
- **The simple JWT lookbehind `(?<![\w-])`.** It stops masking a token after a hyphen.
- **Leaving `~/.cargo/credentials.toml` out because Cargo might stop on an unreadable file.** Measured: a build does not open it.
- **A word boundary after a credential path in the agy guard**, to stop `~/.config/op` from matching `~/.config/opencode`. The
  substring match also covers copies such as `~/.ssh.bak` today; narrowing a guard is not part of this work.

## Risks

- **Owners who rely on project settings** lose hooks, permission rules, agents, skills and `.mcp.json` in Claude runs until they set
  `project_settings`. The changelog and `docs/config.md` say so first.
- **`CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` covers every added folder**, so the `CLAUDE.md` of folders in the owner's own
  `permissions.additionalDirectories` loads as well. That is the owner's content.
- **Claude may change these flags.** The offline end-to-end run in CI uses the real CLI and checks three things: the project hook does
  not run, the `CLAUDE.md` text is in the request, and a project skill is not. The plugin and `.mcp.json` rows cannot fail in that run
  (no trust record, and `--strict-mcp-config`), so they rest on the measurement above and are measured again by hand when the tested
  Claude version changes.
- **Runs started inside a bare repository** worked unverified and are now refused.
- **A missing overlay stops a nested server.** That is the documented behaviour for a named overlay.
- **agy starts the servers of `.agents/mcp_config.json`** in the checkout and in the folders above it (`agy-acp.ts:58`,
  `docs/notes/spikes.md:121`). agent-mcp denies their tool calls when they are not in `child_mcp`, but the server command itself runs,
  on read-only runs too. This is the same hole as Claude's project hooks and it stays open: finding a switch in agy needs a live agy
  run, and refusing every run in such a checkout would break owners who use these servers. `docs/security.md` states it as a fact.

## Verification

- O1: `test/policy.test.ts`, `test/project.test.ts`, `test/worktrees.test.ts`, `test/config.test.ts`, `test/probes.test.ts`.
- O2: `test/policy.test.ts`, `test/codex.test.ts`, `test/server.test.ts`, `test/cli.test.ts`, `test/doctor.test.ts`.
- O3: `test/claude.test.ts`, and the real CLI in `scripts/offline-e2e.sh --backend claude normal`.
- O4: `test/claude.test.ts` with a real repository, a subfolder and a linked worktree.
- O5: `test/claude.test.ts`, `test/agy-acp.test.ts`, `test/config.test.ts`.
- O6: `test/secrets.test.ts`.
- O7: `test/configure.test.ts`, `test/project.test.ts`, `test/server.test.ts`.
