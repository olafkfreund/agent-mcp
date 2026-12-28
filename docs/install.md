# Installing agent-mcp

An agent can do all of this with you: point it at [AGENTS.md](../AGENTS.md).

## From source

You need Node 22 or newer and git.

```sh
git clone https://github.com/olafkfreund/agent-mcp.git ~/src/agent-mcp
cd ~/src/agent-mcp
git checkout "$(git tag --sort=-v:refname | head -n 1)"   # the latest release
npm install && npm run build
npm link
agent-mcp --version
```

Next, [write a config](onboarding.md#1-install), then
[check the backends](#check-the-backends). Before there is a config, `doctor`
fails with `no role is configured`.

`npm link` puts `agent-mcp` on your `PATH`. The registrations below start the
server as `agent-mcp serve`.

If npm's global prefix is read-only, as with Node from Nix, `npm link` fails:
use the Nix route below, or point `npm_config_prefix` at a directory of your
own and add its `bin` to your `PATH`.

Without a link, run `node dist/cli.js` in place of `agent-mcp`. Client
registrations still expect `agent-mcp` on the `PATH`.

## With Nix

To put it on your `PATH`:

```sh
nix profile add github:olafkfreund/agent-mcp
```

Or add the flake to your Home Manager or NixOS configuration, as below. From a
clone, `nix build` puts it in `./result/bin/agent-mcp`.

## Home Manager

The flake has a module for the package, `config.json` and the skill links.

```nix
# flake inputs: agent-mcp.url = "github:olafkfreund/agent-mcp";
imports = [ inputs.agent-mcp.homeManagerModules.default ];

programs.agent-mcp = {
  enable = true;
  settings.policy.max_concurrent_runs = 2;
  skills = [ "claude" "codex" ];
};
```

| Option | Default | Effect |
| --- | --- | --- |
| `enable` | `false` | Adds `package` to `home.packages`. |
| `package` | this flake's package | The build of agent-mcp to use. |
| `settings` | `{}` | When not empty, becomes `~/.config/agent-mcp/config.json`. |
| `skills` | `[]` | Any of `claude`, `codex`, `agy`: links the package's skills into `~/.claude/skills`, `~/.codex/skills` or `~/.gemini/config/skills`. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are not followed. |

The build runs `agent-mcp config show` on `settings` and fails when agent-mcp
refuses them. The message does not name the setting.

- The module does not register clients. Run `agent-mcp install` for that:
  Codex and agy write their own config files.
- `settings` is stored in the Nix store, which every user of the host can read.
  Keep `policy.coder_markers` values out of it.
- Home Manager will not replace a `config.json` or a skill link that already
  exists, such as one made by `agent-mcp install --yes`. Remove it first.
- `config apply` cannot change the managed file. Change `settings` instead.

## Upgrade

Read the [changelog](../CHANGELOG.md) first: it names what to do before an
update.

From source, in the clone:

```sh
git fetch --tags
git checkout "$(git tag --sort=-v:refname | head -n 1)"
npm install && npm run build
```

With Nix, run `nix profile upgrade agent-mcp`, or update the flake input. Then
run `agent-mcp doctor` and reconnect each client: a running server stays on the
old version until then.

## Check the backends

```sh
agent-mcp doctor
agent-mcp doctor --backend codex --json
```

`doctor` prints one line per check (`ok`, `warn` or `fail`) and exits nonzero
if any check fails. It checks the binary and its version, a handshake, the
model list, API-key variables, the login method, the vendor terms (`terms`),
guards, herdr when enabled, the skill directory, the version gate, quota
windows, whether any role is usable and whether configured models are listed.

- An API-key variable in your environment is a warning, because children never
  receive it. A CLI that is logged in with an API key is a failure.
- agy has no status command, so its login is always a warning.
- `quota` shows each window of a backend that can report one (Codex, agy):
  `weekly 14% used (resets 2026-12-28T06:00Z), 5h 3% used`. It warns when a
  window is used up or the quota cannot be read. With
  `policy.quota_check: false` it is never a warning, and an unreadable quota
  prints nothing. `--probe-if-changed` and a Codex without a ChatGPT login read
  no quota.
- `roles` fails when no role names a model for any enabled backend, since every
  run would be refused. Start from `examples/config.example.json`.
- `role-models` warns about each `roles.<role>.<backend>.model` or
  `routing.ladder[<index>].<backend>.model` of Codex and agy that the CLI does
  not list.
- A backend whose CLI is not installed is a failure. Turn it off with
  `backends.<name>.enabled: false`.
- `agent-mcp doctor --probe` also runs your configured `guard_probe` commands
  and, for an untested version, one read-only model turn. It records the
  results in `probes.json`, one entry per version, so probing a new version
  keeps an older one that a running server still uses verified (#59). The
  model turn only runs when no other check for that backend failed. A model
  turn that ran out of quota, was signed out, timed out, got no answer from
  Codex in time at its start (`backend_start_timeout`) or found the backend
  unavailable fails and is not recorded. Neither is a probe that agy settings
  over the [bound](security.md#agy-settings) kept from starting, nor one that a
  credential or skill path that cannot be written as a Claude rule did
  (`claude_rule_path`): correct the path and probe again.
- After that model turn, a `tools` line says whether the reply carried the
  contents of a file in the probe's temporary directory. A warning means it
  didn't: most often the model skipped its tools, which a low-effort model
  sometimes does, though it may also have read the file and not quoted it.
  Check `tool_calls` on its runs, and use a higher effort for asks that must
  read files (#62).
- `agent-mcp doctor --probe-if-changed` runs only the probes this version has
  no result for yet: the guard probe, the isolated ACP probe, and the model
  turn for an untested version. A recorded result, passed or failed, is never
  probed again, and a disabled backend is skipped. A probe that could not run
  (out of quota, signed out, a guard command that would not start) fails and
  records nothing, so the next call tries again. Only one caller probes a
  backend at a time; another reports `probe-lock` and spends nothing. With
  `--json` the reply adds `probed`: per backend its `version`, a `result`
  (`probed`, `not_run` or `skipped`) and each probe's result (`ok`, `failed`,
  `not_run` or `recorded`). The exit status is as for `--probe` (#124).
- Ctrl-C (or SIGTERM, SIGHUP) during a model probe stops its run, removes the
  temporary directory, records nothing for that probe and exits 130.

## Register with a client

`agent-mcp install <claude|codex|agy>` prints the change and a diff, and
writes nothing without `--yes`. In a diff, only the lines agent-mcp adds or
removes are shown; every other line appears as `[unchanged line]`, because
these files can hold tokens.

With `--yes`:

- an existing file is first copied to `<file>.<timestamp>.bak`; an existing
  backup path is never overwritten;
- the new file replaces the old one atomically, keeping its mode;
- the client's directory must already exist (run the client once); every
  target is checked before the first file is written, so one missing directory
  means nothing is written. Without `--yes` this is not checked;
- targets under a protected path (your `protected_paths` entries, and a
  built-in one for a NixOS configuration checkout) or in the Nix store are
  refused: declare the registration in your own configuration instead.

The output below is what a fresh home directory gives, with `$HOME` standing
for that directory and `<package>` for where agent-mcp is installed. To see
it yourself without touching your own files:

```sh
HOME="$(mktemp -d)" agent-mcp install codex --print
```

### Codex

```sh
agent-mcp install codex --print
```

<!-- output: codex -->
```text

$HOME/.codex/config.toml:
[mcp_servers.agent_mcp]
command = "agent-mcp"
args = ["serve"]
tool_timeout_sec = 60
env_vars = ["AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]

--- $HOME/.codex/config.toml
+++ $HOME/.codex/config.toml
@@ -0,0 +1,5 @@
+[mcp_servers.agent_mcp]
+command = "agent-mcp"
+args = ["serve"]
+tool_timeout_sec = 60
+env_vars = ["AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"]

Skills:
  $HOME/.codex/skills does not exist; skills skipped

Nothing was written. Run again with --yes to apply.
```

`CODEX_HOME` is honoured. The table is only ever appended:

- if an identical table is there, or the one an older version wrote, nothing
  changes;
- if a different one is there, or `agent_mcp` is spelled another way, install
  leaves the file alone, prints the wanted table and exits nonzero.

`env_vars` matters: Codex passes no environment to MCP servers by default.
Without these names, an agent-mcp that Codex starts begins at delegation depth
0, does not load your `AGENT_MCP_CONFIG` overlay (its guards, protected paths
and `retain_days`), and looks for its config and state in the default folders.

Older versions wrote only `AGENT_MCP_DEPTH`. Install leaves such a table alone
and says so; replace its `env_vars` line by hand with the one above. `agent-mcp doctor`
warns (`mcp-entry`) and names the missing variables; it checks this only when
Codex has a ChatGPT login.

### agy

```sh
agent-mcp install agy --allow-tools --print
```

<!-- output: agy --allow-tools -->
```text

$HOME/.gemini/config/mcp_config.json:
{
  "mcpServers": {
    "agent-mcp": {
      "command": "agent-mcp",
      "args": [
        "serve"
      ],
      "timeoutSeconds": 300,
      "tools": {
        "agents_list": {
          "eager": true
        },
        "run_status": {
          "eager": true
        },
        "run_result": {
          "eager": true
        },
        "run_send": {
          "eager": true
        },
        "run_cancel": {
          "eager": true
        }
      }
    }
  }
}

--- $HOME/.gemini/config/mcp_config.json
+++ $HOME/.gemini/config/mcp_config.json
@@ -0,0 +1,28 @@
+{
+  "mcpServers": {
+    "agent-mcp": {
+      "command": "agent-mcp",
+      "args": [
+        "serve"
+      ],
+      "timeoutSeconds": 300,
+      "tools": {
+        "agents_list": {
+          "eager": true
+        },
+        "run_status": {
+          "eager": true
+        },
+        "run_result": {
+          "eager": true
+        },
+        "run_send": {
+          "eager": true
+        },
+        "run_cancel": {
+          "eager": true
+        }
+      }
+    }
+  }
+}

$HOME/.gemini/antigravity-cli/settings.json:
{
  "permissions": {
    "allow": [
      "mcp(agent-mcp/agents_list)",
      "mcp(agent-mcp/run_start)",
      "mcp(agent-mcp/run_status)",
      "mcp(agent-mcp/run_result)",
      "mcp(agent-mcp/run_send)",
      "mcp(agent-mcp/run_cancel)"
    ]
  }
}

--- $HOME/.gemini/antigravity-cli/settings.json
+++ $HOME/.gemini/antigravity-cli/settings.json
@@ -0,0 +1,12 @@
+{
+  "permissions": {
+    "allow": [
+      "mcp(agent-mcp/agents_list)",
+      "mcp(agent-mcp/run_start)",
+      "mcp(agent-mcp/run_status)",
+      "mcp(agent-mcp/run_result)",
+      "mcp(agent-mcp/run_send)",
+      "mcp(agent-mcp/run_cancel)"
+    ]
+  }
+}

Skills:
  $HOME/.gemini/config/skills does not exist; skills skipped

Nothing was written. Run again with --yes to apply.
```

`--allow-tools` is optional. Without it only `mcp_config.json` changes, and
agy asks before each tool call (or denies it in print mode). With it, those six
tools are added to `permissions.allow`, which lets an agy session start runs
without asking. Add it only if you want that.

`run_start` is left lazy: agy drops it when it is marked eager, and loads it on first
use instead. Running install again removes an `eager` setting from an existing
`run_start` entry and keeps the rest of it.

The new entry is merged with what is there, and the file is rewritten with
two-space indentation. A file of an unexpected shape is refused before
anything is written.

### Claude Code

```sh
agent-mcp install claude --print
```

<!-- output: claude -->
```text
Register agent-mcp with Claude Code by running:
  claude mcp add --scope user agent-mcp -- agent-mcp serve
or load the plugin directory from this package:
  claude --plugin-dir <package>/plugins/claude

Skills:
  $HOME/.claude/skills does not exist; skills skipped

Nothing was written. Run again with --yes to apply.
```

`install` never edits Claude Code's own configuration. Use one of:

```sh
claude mcp add --scope user agent-mcp -- agent-mcp serve
```

or load the plugin, which registers the server and brings the skills:

```sh
claude --plugin-dir plugins/claude
```

`install claude --yes` only links the skills. Don't combine it with the
plugin, or both skills appear twice.

The plugin also brings:

- Commands: `/agent-mcp:runs` (recent runs), `/agent-mcp:status <run id>`,
  `/agent-mcp:result <run id>` (the answer, its verdict and any chained
  review) and `/agent-mcp:cancel <run id>` (only for a run this session
  started).
- A SessionStart hook: when a session starts or resumes, it lists up to five
  runs in this project that finished since the previous session started
  here, by run id, backend, kind and state. The first session only sets the
  starting point.

Plugins can't set Claude Code's status line. To show active runs in yours,
add this to your status line script; it prints one line such as
`agent-mcp: 2 running, 1 reviewing`, or nothing:

```sh
agent-mcp runs --active --short 2>/dev/null
```

## Skills

`--yes` links each skill from the package into the client's skill directory,
if that directory exists:

| Client | Directory |
| --- | --- |
| Claude Code | `~/.claude/skills` (or `$CLAUDE_CONFIG_DIR/skills`) |
| Codex | `~/.codex/skills` (or `$CODEX_HOME/skills`) |
| agy | `~/.gemini/config/skills` |

A link that would land under a protected path or in the Nix store is reported
as `skipped (protected or managed by Nix)`; the other files are still written.

Something already at that name is left alone, with one exception: a link into
an older Nix store build of agent-mcp is replaced. Links made from a Nix build
point into the store, so run `install` again after an upgrade.

## Uninstall

Restore the `.bak` file, or remove the `agent_mcp` table from the Codex config
and the `agent-mcp` entries from the agy files, run
`claude mcp remove agent-mcp`, and delete the skill links.
