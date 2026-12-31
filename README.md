# agent-mcp

One MCP server that lets Claude Code, Codex and agy (the Antigravity CLI)
start, steer, resume, cancel and review runs on each other, with the model
picked per role.

**Status:** in daily use, before 1.0: a minor version can change behaviour, and
the [changelog](https://github.com/olafkfreund/agent-mcp/blob/main/CHANGELOG.md)
says what to do. Not published to npm or the MCP registry; install it from
source or with Nix.

**See it in 80 seconds** (silent, with captions):

[![Video: your coding agent just reviewed its own code. Same model, same blind spots](docs/images/showcase-poster.webp)](docs/video/showcase.mp4)

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
flowchart LR
  caller["Caller: Claude Code, Codex or agy"] -->|MCP over stdio| server["agent-mcp"]
  server --> policy["Policy: workspace, environment, role, MCP allowlist, depth, guards"]
  policy --> runs["Run manager: queue, timeout, cancel, verdict, run store"]
  runs --> codex["codex app-server or exec"]
  runs --> agy["agy stream-json"]
  runs --> claude["claude stream-json"]
```

![A glowing hub linked to three different agent figures, with checked result cards flowing back along the links](docs/images/hero.webp)

## What you get

- Twelve MCP tools for runs and configuration ([reference](docs/tools.md)).
- Three kinds of run: `ask` and `review` are read-only, `implement` edits a
  linked git worktree that agent-mcp can create for you (`worktree: "HEAD"`).
  Every run that starts ends with a verdict based on the exit status and on
  what actually changed.
- Review chains (`review_by`): a successful `implement` run with a diff is
  reviewed by another provider before the run finishes. Council review (`run_batch`): several
  providers review the same thing, with comparable findings.
- Defaults per kind and role, so `backend` is optional, and concurrency
  caps per backend and role.
- Cheapest-first routing: a `route` instead of a model picks the cheapest
  rung of a ladder that has passed this kind of work before. Floors keep
  risky domains on stronger models, `agent-mcp runs label` records each
  attempt's outcome, and `agent-mcp runs report --by route` shows passes,
  failures and tokens per kind of work ([routing](docs/tools.md#routing)).
- Per-tool rules for a role's child MCP servers: `child_mcp_tools` allows
  or blocks single tools, and a backend that can't enforce them refuses the
  run ([`child_mcp_tools`](docs/config.md#child_mcp_tools)).
- Per-project policy: a repository's `.agent-mcp.json` can only tighten
  the rules, and `agent-mcp project check` explains it.
- Finished-run notices in replies, and an optional `on_finish` command for
  desktop notifications.
- Continue a run: steer or follow up while it works, and later resume, fork or
  compact its session, as far as the backend can
  ([tour](docs/showcase.md#15-continue-a-run)).
- `agent-mcp runs --follow`, `runs wait`, `runs why` and `runs diff` in any
  terminal, a status-line command and a Claude Code plugin
  with `/agent-mcp:` commands and a session-start notice of finished runs.
- A server that is still the old version after an upgrade says so, and keeps
  working until you reconnect the client.
- agy is refused in a checkout that would make it run the checkout's own MCP
  servers, hooks or plugins, unless you trust that folder
  ([`trusted_folders`](docs/config.md#trusted_folders)).
- Agent Skills for [delegation](skills/agent-mcp-delegate/SKILL.md) and
  [review](skills/agent-mcp-review/SKILL.md), and guided configuration
  changes ([guided setup](docs/guided-setup.md)).

## Start here

**Let an agent set it up.** Give this to Claude Code, Codex or agy:

```text
Read https://github.com/olafkfreund/agent-mcp/blob/main/AGENTS.md
and follow it to set up agent-mcp for me.
```

The agent asks you before it spends a model turn or changes a client. Signing
in and confirming the config stay with you.

**Or do it yourself:**

1. [Getting started](docs/onboarding.md): from install to everyday use in
   eleven steps.
2. [Feature tour](docs/showcase.md): what each feature does, with real
   output.
3. [Team workflow](docs/workflow.md): how a manager hands plan steps to
   cheaper workers, labels them and keeps the gates.

## Requirements

- Node 22 or newer, and git.
- At least one of the three CLIs, installed and logged in with a
  subscription: `codex login` (ChatGPT), `claude` (your Claude account) or
  agy's sign-in. API keys are never passed to a child.
- A config with at least one role; `routing` is optional.
- Linux. Other systems are untested; reaping orphaned runs and the herdr
  probe work on Linux only.

## Install from source

```sh
git clone https://github.com/olafkfreund/agent-mcp.git ~/src/agent-mcp
cd ~/src/agent-mcp
git checkout "$(git tag --sort=-v:refname | head -n 1)"   # the latest release
npm install && npm run build
npm link
```

`npm link` puts `agent-mcp` on your `PATH`, which the client registrations
below rely on. With Nix, see [docs/install.md](docs/install.md).

Then write a config with at least one role, because there are no default
models. [Getting started](docs/onboarding.md#1-install) has a small one to
copy; [docs/config.md](docs/config.md) has every setting. Check the result:

```sh
agent-mcp doctor
```

## Quick start per client

Each `--print` shows the change and writes nothing. `--yes` applies it.

Claude Code:

```sh
agent-mcp install claude --print
agent-mcp install claude --yes
claude mcp add --scope user agent-mcp -- agent-mcp serve
```

`install claude` only links the skills; the last command registers the
server.

Codex:

```sh
agent-mcp install codex --print
agent-mcp install codex --yes
```

agy:

```sh
agent-mcp install agy --print
agent-mcp install agy --yes
```

## Security model

- A child starts with an allow-listed environment; API-key variables are
  always removed.
- `review` and `ask` are capped to read-only, whatever the role or request
  says.
- `implement` needs a linked git worktree on an unprotected branch with an
  empty index.
- agy does not start in a checkout that names commands of its own, unless the
  folder is in `trusted_folders`.
- Each role lists the MCP servers its child may use. If a backend can't
  enforce the list, the run is refused.
- Delegation depth is limited (default 2).
- A run fails its verdict if HEAD or the branch moves, if anything is staged,
  or if a read-only run changes the workspace.
- A result is advice. It approves nothing.

The verdict detects problems after the fact; it is not a sandbox. Read
[docs/security.md](docs/security.md), including what is not protected.

## Supported versions

| Backend | Tested version |
| --- | --- |
| Codex CLI | 0.178.0 |
| agy | 1.5.18 |
| Claude Code | 2.1.357 |

Codex and Claude Code: on any other version `run_start` answers
`backend_unverified` until a probe has passed for that exact version. agy: by
default another version is admitted when its protocol handshake is the tested one
(otherwise `backend_unverified`) and its permission probe has not failed
(`acp_probe_failed`).

`agent-mcp doctor --probe-if-changed` runs just the probes that are missing and
can spend a model turn for each backend. A running server picks up the result
without a reconnect.

## Vendor terms

agent-mcp is not affiliated with or endorsed by Anthropic, OpenAI or Google.
It runs each vendor's unmodified, official CLI on your machine, under the login
you made in that CLI. It never reads, stores or forwards credentials, and it
does not share, resell or proxy any account. You are responsible for following
each vendor's terms. This is not legal advice; checked on 2026-12-02.

- **Claude Code.** Anthropic allows "an end user … signing in to the unmodified
  Claude Code binary with their own Claude subscription". Third-party
  developers may not "route requests through Free, Pro, Max, or Ultra plan
  credentials on behalf of their users", and products "should use API key
  authentication". Anthropic may enforce "without prior notice"
  ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)).
  Whether a subscription login driven by another agent is covered is unclear.
  Use it with your own login, for your own work. Do not offer it to others or
  run it as a service. `agent-mcp doctor` prints a warning for this.
- **Codex.** agent-mcp always uses the ChatGPT login
  (`forced_login_method=chatgpt`). OpenAI supports ChatGPT sign-in, recommends
  API keys for automation, and limits ChatGPT-login automation to trusted
  private use, not public or open-source repository CI
  ([authentication](https://learn.chatgpt.com/docs/auth),
  [CI/CD authentication](https://learn.chatgpt.com/docs/auth/ci-cd-auth)).
  Use it on your own machine, not on shared runners or in public-repo CI.
- **agy.** Google's [Antigravity terms](https://antigravity.google/terms)
  permit "calling it as a tool or subagent from another harness, using the
  Antigravity CLI in headless mode". They forbid using Antigravity credentials
  such as OAuth tokens inside third-party software, acting as a raw model
  proxy, and sharing, pooling or reselling access. agent-mcp does none of
  these. agy is on by default.

Released without written vendor confirmation, by the owner's decision. Check each
vendor's current terms before relying on a subscription login.

## Documentation

- [Getting started](docs/onboarding.md)
- [Feature tour](docs/showcase.md)
- [Team workflow](docs/workflow.md)
- [Install](docs/install.md)
- [Tools, resources and prompts](docs/tools.md)
- [Configuration](docs/config.md)
- [Security](docs/security.md)
- [Troubleshooting `.agent-mcp.json`](docs/project-policy.md)
- [Writing an adapter](docs/adapters.md)
- [Contributing](CONTRIBUTING.md), [security reports](SECURITY.md) and
  [changelog](CHANGELOG.md)

MIT licence.
