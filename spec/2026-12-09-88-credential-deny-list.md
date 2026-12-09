---
status: approved
issue: 88
intent: intent/2026-12-09-88-credential-deny-list.md
---

# Spec: Deny children access to credential files by default

## Design

### The list

A new setting, `policy.credential_paths`, in `src/config.ts`. It is a
list of paths written relative to `~` and expanded with `expandHome`.

The default is a short list, chosen so each entry can be tested on each
backend:

```text
~/.ssh  ~/.aws  ~/.gnupg  ~/.netrc  ~/.git-credentials  ~/.kube/config
~/.docker/config.json  ~/.config/gh/hosts.yml  ~/.config/gcloud  ~/.azure
~/.npmrc  ~/.pypirc  ~/.vault-token
~/.codex/auth.json  ~/.claude.json  ~/.claude/.credentials.json  ~/.gemini/oauth_creds.json
```

- **User config:** may add paths, for example `/run/agenix`, and may
  replace the whole list.
- **Project file:** may only add paths. A project list that would remove
  a default is refused, as other loosening project settings are refused
  today (`docs/project-policy.md`).
- **`.env` files in the workspace stay readable.** Denying them breaks
  ordinary tasks, and they belong to the project.

The backend process still reads its own login. The deny rules apply to
the model's tools, not to the CLI that runs them.

### Per backend

| Backend | How | Gap |
|---|---|---|
| Claude | `permissions.deny` in the generated `settings.json` (`src/backends/claude.ts`, `settings()`): `Read(//<abs>)` and `Read(//<abs>/**)` (Claude reads a single leading `/` as relative to the settings file), and the same for `Edit` and `Write` | A `Bash` command such as `cat ~/.ssh/id` is not covered by `Read` rules. For review and ask (`plan` mode), the docs say so |
| Codex | A named permission profile in place of the sandbox mode: `default_permissions = "agent-mcp"` and `permissions.agent-mcp = { extends = ":read-only" or ":workspace", filesystem = { "<abs>" = "deny", … } }`, through the app-server `config` and the `exec` `-c` overrides. The plan's step 1 showed a denied read fails while workspace reads work | `partial`: Codex emits no event for a blocked read, so it never reaches `denied_actions`. `danger-full-access` can't be extended and stays unenforced |
| agy, ACP transport (#87) | Permission answers: an `execute` request whose `CommandLine` names a credential path is denied, in every run kind, implement included. Reads outside the workspace were already refused by agy in the #87 probes; step 1 confirms that for `~/.ssh` | Workspace-relative symlinks to a credential path are not resolved |
| agy, `--print` transport | Not enforced | `doctor` and `agents_list` report `unenforced` |

A run whose child hit a deny rule reports it through `denied_actions`,
as today, except on Codex, which gives no signal (above). Events log the tool name only, never the path.

### Order

This lands after #87: the agy part depends on the ACP transport, and
the Claude and Codex parts don't block on it.

## Alternatives rejected

- **hmoc-steward-acp's list of about 40 globs:** many of its entries are
  for tools we don't run (OpenCode, Devin, Cursor, Copilot), and each
  entry needs a test per backend.
- **Refusing all Codex runs when the list can't be enforced:** that
  would block every Codex run on a missing feature. A reported gap is
  clearer.
- **Reusing `protected_paths`:** that setting decides where a run may
  start. Changing its meaning would break existing configs.
- **A mount namespace or bubblewrap for every child:** strongest, but it
  is the sandbox wrapper the owner retired in #2812.

## Risks

- **Claude:** a deny rule that is too broad could block the Claude CLI
  from its own config. The rules name exact credential files, not
  `~/.claude` as a whole.
- **Codex:** the profile replaces the `sandbox` parameter, so a wrong
  base profile changes what a run may write. Tests pin read-only to
  `:read-only` and workspace-write to `:workspace`; the spike showed
  workspace reads still work.
- **False sense of safety:** the gaps above are listed in
  `docs/security.md`.
- **Hosts:** deployed through nixos_config. p510 needs the owner's OK.

## Verification

- **Unit tests:**
  - the config default, a user addition, and a project addition;
  - a project file that removes a default is refused;
  - Claude `settings.json` contains the deny rules;
  - the Codex `thread/start` params and `exec` overrides carry the
    profile and no `sandbox`;
  - an agy ACP command naming `~/.ssh/x` is denied in implement.
- **Live, with a scratch file in a test credential directory** that the
  owner adds through config, never a real key:
  - a Claude ask to read it ends `denied_actions`;
  - a Codex ask to read it fails the read, and `doctor` reports
    `partial`;
  - an agy ask to `cat` it is denied.
- `npm run check` passes, and `nix build` succeeds.
