# Instructions for agents

agent-mcp is an MCP server that lets Claude Code, Codex and agy (the
Antigravity CLI) start and review runs on each other.

- **You were asked to install, set up, configure, upgrade or repair
  agent-mcp:** follow this file from top to bottom.
- **You are changing this repository's code or docs:** stop here and read
  [CONTRIBUTING.md](CONTRIBUTING.md). Do not start a setup.

"The owner" is the person you are talking to.

## Rules

1. **Never sign in for the owner,** and never read, ask for, print or store a
   password, token or API key. agent-mcp uses the login of each CLI.
2. **Never confirm for the owner.** Some config changes need the owner to type
   a code in a terminal or accept a form. Do not run that step yourself,
   script it, or edit `config.json` by hand to avoid it.
3. **Get a separate yes** before each of these: a command that spends a model
   turn, and a command that changes a client's settings. Say what it does
   first.
4. **Do not loosen anything to get past a refusal.** A refusal names its
   reason. Look it up [below](#when-something-goes-wrong) and fix the cause.
5. **Add a folder to `trusted_folders` only when the owner asks for it.**
6. **Stop and ask** when the same step fails twice.

## Setup

Do the steps in order. Do not start one before the check of the last one
passes. **Owner** marks what only the owner can do.

### 1. Look at the machine

```sh
uname -s
node --version
git --version
command -v codex claude agy agent-mcp
ls -l ~/.config/agent-mcp/config.json
```

**Check:** Linux (other systems are untested), Node 22 or newer, git, and at
least one of `codex`, `claude` and `agy`. If a CLI the owner wants is missing,
ask them to install it.

- `agent-mcp` is already there: go to [Upgrade or repair](#upgrade-or-repair).
- `config.json` is a link into `/nix/store`: the config is managed. In step 5
  use [the managed way](#the-config-is-managed).

### 2. Ask the owner

Ask these together, before you change anything:

1. **Backends:** which of Codex, Claude Code and agy may do work? One is
   enough.
2. **Clients:** in which of the three should agent-mcp's tools appear?
3. **Vendor terms:** ask them to read the entry of each chosen backend under
   [Vendor terms](README.md#vendor-terms). Go on only when they say they have.
4. **Models:** which model for each role? Every run uses a role:

   | Role | Used for |
   | --- | --- |
   | `explorer` | `ask`: questions, read-only. The first test needs it. |
   | `reviewer` | `review`: reviews, read-only |
   | `worker` | `implement`: changes in a separate git worktree |

   There are no default models. To offer choices, list the names:
   `codex debug models` (the `slug` of each model), `agy models`, or for
   Claude Code the aliases `haiku`, `sonnet` and `opus`. A cheap model is
   enough for `explorer`.

### 3. Install

Ask where the source may live; `~/src/agent-mcp` is only an example.

```sh
git clone https://github.com/olafkfreund/agent-mcp.git ~/src/agent-mcp
cd ~/src/agent-mcp
git checkout "$(git tag --sort=-v:refname | head -n 1)"
npm install && npm run build
npm link
```

With Nix, use `nix profile add github:olafkfreund/agent-mcp` instead. On NixOS
or with Home Manager, use the [module](docs/install.md#home-manager).

**Check:** `agent-mcp --version` prints a version. If `npm link` fails because
npm's folder is read-only, see [From source](docs/install.md#from-source).

### 4. Owner: sign in

Ask the owner to do this in their own terminal, for each chosen backend:

| Backend | Sign in |
| --- | --- |
| Codex | `codex login`, with a ChatGPT account |
| Claude Code | `claude`, then follow its login |
| agy | `agy`, then follow its sign-in |

It must be the subscription login, not an API key. Also ask them to start each
chosen **client** once, because step 7 needs the folder it creates.

### 5. Write the config

Put the owner's choices in a patch file, for example `/tmp/agent-mcp-patch.json`.
This one uses Codex for questions and reviews and turns off the other two:

```json
{
  "roles": {
    "explorer": { "codex": { "model": "<model>", "effort": "low" } },
    "reviewer": { "codex": { "model": "<model>", "effort": "medium" } }
  },
  "backends": {
    "claude": { "enabled": false },
    "agy": { "enabled": false }
  }
}
```

- Give `explorer` a model on a chosen backend.
- Turn off each backend that is not installed or not chosen; `doctor` fails
  for it otherwise.
- Every setting is in [the configuration reference](docs/config.md). Set only
  what the owner chose.

```sh
agent-mcp config preview /tmp/agent-mcp-patch.json
```

It writes no settings. It prints JSON with `preview_id`, `diff`, `loosening`
and `managed`.

**Owner:** show them the diff and the whole `loosening` list, then ask them to
run this in their own terminal, with the real id:

```sh
agent-mcp config apply <preview_id>
```

They type the short code it shows. A new role always counts as loosening, so
`--yes` cannot do this and neither can you. A preview is valid for one hour.

If a client with agent-mcp's tools is already connected, you can call
`config_preview` and `config_apply` there instead. The owner then confirms in
the form that the client shows.

**Check:** `agent-mcp config show` has the chosen models.

#### The config is managed

When the preview says `"managed": true`, nothing here can write the file. Give
the owner the settings to put in their own configuration, for example under
`programs.agent-mcp.settings`, and wait until they have activated it.

### 6. Check the backends

```sh
agent-mcp doctor
```

It must end with no `fail` line. A `warn` for `api-key`, `terms`, `guards`,
`skills` or agy's `login` is normal.

A CLI version that agent-mcp was not tested with has to be probed once. **Ask
first: this can spend a model turn for each backend.**

```sh
agent-mcp doctor --probe-if-changed --backend <backend>
```

**Check:** it exits 0. Use `agent-mcp doctor --probe --backend <backend>` only
to repeat a probe that failed; it always spends a turn.

### 7. Register the clients

For each chosen client, show the owner what would change:

```sh
agent-mcp install <claude|codex|agy> --print
```

After their yes:

```sh
agent-mcp install <claude|codex|agy> --yes
```

This links the skills. For Codex and agy it also registers the server, after a
backup of the file it changes. For Claude Code, register the server with a
second command, which needs a yes too:

```sh
claude mcp add --scope user agent-mcp -- agent-mcp serve
```

`install agy --allow-tools` lets agy start runs without asking. Offer it, but
do not choose it for the owner.

**Check:** the install command exits 0. An exit of 1 for Codex means that its
config already has another `agent_mcp` table; show the owner the printed one.

### 8. Try it

**Owner:** ask them to restart the client, or in Claude Code to use `/mcp` →
agent-mcp → Reconnect. In that session, `agents_list` must show the chosen
backend with `"available": true`.

Then ask one real question. **Ask first: this spends a model turn.** In any git
repository with a file to ask about:

```sh
agent-mcp run --backend <backend> --kind ask --prompt "What does README.md say? Answer in one sentence."
agent-mcp runs result <run_id>
```

**Check:** `state` is `succeeded`, and `tool_calls` in the result is above 0. With
0, the model answered without reading anything: ask again, or suggest a
stronger model for `explorer`.

### 9. Tell the owner

Say what is installed and where, which backends and clients work, what you
skipped, and every `warn` line that is left. Delete the patch file. Then point
them to [everyday use](docs/onboarding.md#4-your-first-ask).

## Optional settings

Offer these; do not add them unasked. Each goes through step 5 again.

| The owner wants | Setting |
| --- | --- |
| to leave out `backend` in each call | [`defaults`](docs/config.md#defaults) |
| to keep agents out of a folder | [`policy.protected_paths`](docs/config.md#protected_paths) |
| agy to work in a checkout with its own agy MCP servers, hooks or plugins | [`backends.agy.trusted_folders`](docs/config.md#trusted_folders) |
| a notice when a run ends | [`notifications`](docs/config.md#notifications) |
| the cheapest model that is good enough | [`routing`](docs/config.md#routing) |
| stricter rules in one repository | [`.agent-mcp.json`](docs/config.md#per-project-policy-agent-mcpjson) |

`trusted_folders` lets agy run that checkout's own programs as the owner. Say
so before you preview it.

## Upgrade or repair

```sh
agent-mcp --version
agent-mcp doctor
```

To upgrade a source install, in its folder:

```sh
git fetch --tags
git checkout "$(git tag --sort=-v:refname | head -n 1)"
npm install && npm run build
```

If `git status` shows changes in that folder, ask the owner first. For Nix, use
`nix profile upgrade agent-mcp`, or update the flake input. Read the new part of
[the changelog](CHANGELOG.md) and tell the owner about each "Before you update"
and "Changed" entry.

Then do steps 6 and 8. A client keeps the old server until it reconnects. To
repair, find the message in the table below.

## When something goes wrong

| Message | Do this |
| --- | --- |
| `agent-mcp: command not found` | npm's `bin` folder is not on the `PATH`; see [From source](docs/install.md#from-source) |
| `roles … no role is configured` | do step 5 |
| `login … not logged in` | the owner does step 4 |
| `--yes cannot confirm loosening changes`, `confirmation requires a TTY` | the owner runs `config apply` in a terminal, step 5 |
| `backend_unverified`, `acp_probe_failed` | the probe in step 6, with the owner's yes |
| `backend_required`, `role_backend_missing` | name the backend, or give the role a model for it, step 5 |
| `backend_unavailable` | the CLI is missing, or `doctor` says `disabled in config`; ask before you turn it on |
| `workspace_commands` | agy found commands of the checkout itself; the reply names the file. See [agy and a checkout's own commands](docs/security.md#agy-and-a-checkouts-own-commands) |
| `project_policy_invalid` | run `agent-mcp project check` in that repository |
| `linked_worktree_required` | add `--worktree HEAD` to an `implement` run |
| `invalid_config`, `the config file is invalid or unreadable` | compare the file with [the reference](docs/config.md); unknown keys are refused. The owner corrects it |
| `"stale": true` | the owner reconnects the client |

Every other reason is in [Reasons and error codes](docs/tools.md#reasons-and-error-codes).
For a run that failed, use `agent-mcp runs why <run_id>`.

## Reference

- [Getting started](docs/onboarding.md): the same setup for people, then
  everyday use
- [Install](docs/install.md), [configuration](docs/config.md) and
  [tools and commands](docs/tools.md)
- [Security](docs/security.md): what is protected and what is not
