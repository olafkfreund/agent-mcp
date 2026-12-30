# Instructions for agents

agent-mcp is an MCP server that lets Claude Code, Codex and agy (the
Antigravity CLI) start and review runs on each other.

- **You were asked to install, set up, configure, upgrade or repair
  agent-mcp:** follow this file from top to bottom.
- **You were asked to use agent-mcp,** and it works already: read the
  [rules](#rules), then go to [Use it](#use-it).
- **You are changing this repository's code or docs:** stop here and read
  [CONTRIBUTING.md](CONTRIBUTING.md). Do not start a setup.

Keep following the copy you were given: the release you install can hold an
older one, or none.

"The owner" is the person you are talking to.

## Rules

1. **Never sign in for the owner,** and never read, ask for, print or store a
   password, token or API key. agent-mcp uses the login of each CLI.
2. **Never confirm for the owner.** Some config changes need the owner to type
   a code in a terminal or accept a form. Do not run that step yourself,
   script it, or edit `config.json` by hand to avoid it.
3. **Get a separate yes** before each of these: a command that spends a model
   turn, and a command that changes a client's settings. Say what it does
   first. In [daily use](#use-it), the owner's request to delegate or review is
   the yes for that run.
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
ask them to install it with its vendor's instructions. On a new machine
`agent-mcp` prints nothing and `config.json` does not exist: that is normal.

- `agent-mcp` is already there: go to [Upgrade or repair](#upgrade-or-repair).
- `config.json` is a link into `/nix/store`: the config is managed. In step 5
  use [the managed way](#the-config-is-managed).

### 2. Ask the owner

Ask these together, before you change anything:

1. **Backends:** which of Codex, Claude Code and agy may do work? One is
   enough.
2. **Clients:** in which of the three should agent-mcp's tools appear?
3. **Vendor terms:** ask them to read the entry of each chosen backend under
   Vendor terms, <https://github.com/olafkfreund/agent-mcp#vendor-terms>. Go on
   only when they say they have.
4. **Source:** where may the source live? `~/src/agent-mcp` is the example
   below. Not needed with Nix.
5. **Models:** which model, and which effort (such as `low` or `medium`), for
   each role? Every run uses a role:

   | Role | Used for |
   | --- | --- |
   | `explorer` | `ask`: questions, read-only. The first test needs it. |
   | `reviewer` | `review`: reviews, read-only |
   | `worker` | `implement`: changes in a separate git worktree |

   Only `explorer` is needed now. Without a model, `review` or `implement` is
   refused until the owner adds one.

   There are no default models. For Claude Code, offer the aliases `haiku`,
   `sonnet` and `opus`. For the other two, list the names:

   ```sh
   codex debug models | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const m of JSON.parse(s).models)if(m.visibility==="list")console.log(m.slug)})'
   agy models
   ```

   A cheap model with effort `low` is enough for `explorer`. For agy, the
   effort is part of the model name.

### 3. Install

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
chosen **client** once and sign in there too: step 7 needs the folder it
creates, and step 8 a working session.

**Check:** `codex login status` says `Logged in using ChatGPT`;
`claude auth status` says `"loggedIn": true`. agy has no such command: take the
owner's word for it.

### 5. Write the config

Put the owner's choices in a patch file in a folder of your own, not under a
fixed name in `/tmp`; it is `patch.json` below. This one uses Codex for questions and reviews and turns off the other two:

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

- Give `explorer` a model on **every** chosen backend. The first question and
  the version probe of step 6 both use that role, also for a backend that the
  owner wants only for reviews.
- Turn off each backend that is not installed or not chosen; `doctor` fails
  for it otherwise.
- Every setting is in [the configuration reference](docs/config.md). Set only
  what the owner chose.

```sh
agent-mcp config preview patch.json > preview.json
node -e 'const p=JSON.parse(require("fs").readFileSync("preview.json","utf8"));console.log(p.diff);console.log({preview_id:p.preview_id,managed:p.managed,loosening:p.loosening})'
```

It writes no settings. The second command prints the long JSON line in a
readable way. Turning a backend off is listed under `loosening` too: every
change that is not known to be safe is. The `next` text in the JSON is for
connected clients; here the owner does the next step.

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

There must be no `fail` line. A `warn` for `api-key`, `terms`, `guards`,
`skills`, `interrupt`, agy's `login`, or `disabled in config` for a backend you
turned off is normal.

A `warn` for `version-gate`, `guard-probe` or agy's `acp-probe` means that the
installed CLI version has to be probed once. Use the command below, also where
the line itself names `--probe`. **Ask first: this can spend a model turn for
each backend.**

```sh
agent-mcp doctor --probe-if-changed --backend <backend>
```

**Check:** it exits 0. Use `agent-mcp doctor --probe --backend <backend>` only
to repeat a probe that failed; it always spends a turn.

### 7. Register the clients

agent-mcp comes with skills that teach a client when to delegate and how to
review. They are linked only into a skills folder that exists; on a new machine
it often does not. For each chosen client, look at what would change:

```sh
agent-mcp install <claude|codex|agy> --print
```

When it says `skills skipped`, ask the owner whether they want the skills. If
so, make the folder it names with `mkdir -p` and print again.

Then ask the owner for a yes to this command:

```sh
agent-mcp install <claude|codex|agy> --yes
```

- **Codex and agy:** this registers the server, after a backup of the file it
  changes, and links the skills. `install agy --allow-tools` also lets agy
  start runs without asking. Offer it, but do not choose it for the owner.
- **Claude Code:** this only links the skills. A second command registers the
  server for every project, in Claude Code's own user settings. Ask for a
  separate yes:

  ```sh
  claude mcp add --scope user agent-mcp -- agent-mcp serve
  ```

  The plugin that `--print` also names replaces both commands. Do not use it
  together with them.

**Check:**

- `claude mcp get agent-mcp` says `Connected`; `codex mcp list` shows
  `agent_mcp`; for agy, `~/.gemini/config/mcp_config.json` has an `agent-mcp`
  entry.
- If the owner wanted the skills, the client's skills folder has
  `agent-mcp-delegate`, `agent-mcp-review` and `agent-mcp-configure`.

If the install command fails, show the owner its message. `does not exist; run
the client once first` means step 4 is not done for that client. A message about
an existing `agent_mcp` table in Codex's config means that the owner decides
which one to keep.

### 8. Try it

**Owner:** ask them to restart the client, or in Claude Code to use `/mcp` →
agent-mcp → Reconnect. Then they ask that session to call `agents_list`: it
must show the chosen backend with `"available": true`. If you are that session,
call it yourself after the reconnect.

From a shell, this asks whether a run would start. It spends nothing and must
say `"admitted":true`:

```sh
agent-mcp run --dry-run --backend <backend> --kind ask
```

Then ask one real question. **Ask first: this spends a model turn.** Run it
inside a git repository that has a `README.md`; the clone of step 3 will do:

```sh
agent-mcp run --backend <backend> --kind ask --prompt "What does README.md say? Answer in one sentence."
agent-mcp runs result <run_id>
```

**Check:** `state` is `succeeded`, and `tool_calls` in the result is above 0. With
0, the model answered without reading anything: ask again, or suggest a
stronger model for `explorer`.

### 9. Tell the owner

Say what is installed and where, which backends and clients work, which roles
have no model and so what cannot run yet, what you skipped, and every `warn`
line that is left. Delete `patch.json` and `preview.json`. Then point them to
[everyday use](docs/onboarding.md#4-your-first-ask).

## Use it

A run is another agent working for you. Its answer and its changes are advice:
you check them, and you stage and commit. Do small tasks yourself.

When the owner asks for a delegation or a review, that is the yes for that run.
Ask first when a run is your own idea.

| Kind | Use it for | The other agent may |
| --- | --- | --- |
| `ask` | a question about the code | only read |
| `review` | a second opinion on a change, best from another backend than the author's | only read |
| `implement` | a change that you can describe completely | edit files in a separate git worktree |

1. **Look:** `agents_list` shows which backends are ready. When the owner names
   none, use the config's default or a ready one, and say which.
2. **Start:** `run_start` with `kind`, `cwd` (the repository's absolute path),
   `prompt`, and `backend` unless the config has a default. The other agent sees
   nothing of your conversation: put the goal, the files, the limits and the
   check to run in the prompt. For `implement` add `worktree: "HEAD"`. It starts
   from the last commit, so changes that are not committed are not in it.
   `review_by` with a second backend adds a review of the result.
3. **Wait:** `run_status` with the `run_id`, `until: "terminal"` and
   `wait_s: 50`. When the state is still `queued`, `running`, `reviewing` or
   `cancelling`, call it again. Do not start the run a second time.
4. **Check** before you rely on it. The last `run_status` has the `result`; if
   not, call `run_result`.
   - `verdict.status` must be `succeeded`. Otherwise read `reason` and `error`.
   - After `ask` and `review`: with `tool_calls: 0` the other agent opened no file
     itself, so it knows only what the prompt or the diff gave it. Check each
     claim against the code.
   - After `implement`: read the diff in the worktree that the result names,
     and run the tests there yourself.
   - With `review_by`: `review.state` must be `succeeded` too, because a failed
     review does not fail the run. Read the review with `run_result` and
     `review.run_id`.
5. **Go on:** `run_send` talks to a run that is still active. For a finished
   one, start a new run with its `session_id` as `resume_session`.

Without the tools, the same works from a shell:

```sh
agent-mcp run --backend <backend> --kind review --prompt "Review the last commit for bugs."
agent-mcp run --backend <backend> --kind implement --worktree HEAD --prompt "<the task>"
agent-mcp runs wait <run_id>
agent-mcp runs result <run_id>
agent-mcp runs diff <run_id>
```

The skills `agent-mcp-delegate` and `agent-mcp-review` say more, and
[the tools reference](docs/tools.md) has every option.

## Optional settings

Offer these; do not add them unasked. Each goes through step 5 again, except
`.agent-mcp.json`: that file goes in the root of the one repository it is for,
and `agent-mcp project check` there tells whether it is valid.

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

First read what is new, before you change anything. In the folder of a source
install:

```sh
git status --short
git fetch --tags
git show "$(git tag --sort=-v:refname | head -n 1):CHANGELOG.md" | head -n 60
```

For a Nix install, read
[the changelog](https://github.com/olafkfreund/agent-mcp/blob/main/CHANGELOG.md).
Tell the owner about each "Before you update" entry since their version and do
what it asks. If `git status` shows changes, ask the owner what to do with them.
Then upgrade:

```sh
git checkout "$(git tag --sort=-v:refname | head -n 1)"
npm install && npm run build
```

For Nix, use `nix profile upgrade agent-mcp`, or update the flake input.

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
