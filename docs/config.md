# Configuration

agent-mcp reads JSON from `$XDG_CONFIG_HOME/agent-mcp/config.json`
(`~/.config/agent-mcp/config.json` by default). If `AGENT_MCP_CONFIG` names a
second file, it is laid over the first: objects merge, arrays and single values
replace. A named overlay that doesn't exist is an error, so a typo can't
silently drop guards or protected paths.

Unknown keys in strict sections are rejected. When a file is invalid,
commands identify the file kind (config or overlay).
[`schema/config.schema.json`](../schema/config.schema.json) gives editors
completion and shows the mistake.

The server reloads the config when the files change. The reload happens on the
next call that starts or continues a run (`run_start`, `run_batch`, `run_send`),
and on `agents_list`, `config_preview` or `config_apply`, for these checked at
most every 2 s. Runs already started keep their settings. So do queued runs,
except that right before each launch the newest loaded config decides whether
the backend is disabled, the folder is protected and an implement run's branch
is protected (see [reasons](tools.md#reasons-and-error-codes)). An invalid file is
ignored: the previous config stays in force, `agents_list` reports
`server.config_error: "invalid_config"`, and `run_start` and `run_batch` answers
carry `config_error: "invalid_config"`, until the files load again. A failed
load is tried again on the next check, even when the files did not change. See
[guided setup](guided-setup.md) for configuration through the MCP client or
CLI.

## Minimal example

```json
{
  "$schema": "../schema/config.schema.json",
  "roles": {
    "explorer": { "codex": { "model": "<codex-model>", "effort": "low" } },
    "reviewer": { "claude": { "model": "<claude-model>", "effort": "medium" } },
    "worker": {
      "child_mcp": [],
      "agy": { "model": "<agy-model>" }
    }
  },
  "policy": { "protected_paths": ["~/.config/nixos"] }
}
```

Every run needs a model in its role's backend binding. See the
[example config](../examples/config.example.json) for every role and the
[example overlay](../examples/owner-overlay.example.json) for guards, coder
markers and herdr.

## Safety classes

Guided setup checks changes to both the raw base and the effective
configuration. A change is **safe** only when it meets a rule below in both
views where it changes a value. For example, changing an omitted boolean to
explicit `false` counts as loosening even when the effective value goes from
`true` to `false`. All other changes, including changes at unknown paths and
whole-section deletions, are **loosening**. The schema still validates the
result.

## `$schema`

Optional schema URI for editor tooling. Changes are **loosening**.

## `roles`

The optional roles are `manager`, `reviewer`, `worker` and `explorer`.
Creating or removing a role is **loosening**.

### `child_mcp`

MCP server names available to the child. Defaults to `[]`. Use `"inherit"`
for all servers. Removing names from an explicit list is **safe**. Adding
names, deleting the setting, or switching to or from `"inherit"` is
**loosening**.

### `child_mcp_tools`

Per-tool rules for the servers in `child_mcp`, keyed by server name. Each
server gets exactly one list, `allow` or `block`, of 1 to 64 patterns:

```json
"child_mcp_tools": {
  "github": { "allow": ["get_*", "list_*"] },
  "llm-index": { "block": ["reindex"] }
}
```

A pattern uses letters, digits, `_`, `.`, `-` and `*`, which matches any run
of characters; it must match the whole tool name. A server without a rule
keeps all its tools. Under a list `child_mcp`, a rule may name only listed
servers; under `"inherit"`, any server. Adding a rule, removing patterns
from an `allow` list, or adding patterns to a `block` list is **safe**. Any
other change is **loosening**.

A rule for `agent-mcp` that delegation filtering drops (no
`allow_delegate`) is dropped with it. Rules need a verified backend version,
whatever `allow_unverified` says (`tool_rules_unverified`). A backend that
can't enforce them refuses the run (`tool_rules_unenforced`):

| Backend | Rules |
| --- | --- |
| Claude | enforced by a `PreToolUse` hook; needs 2.1.295 or later |
| Codex (app-server) | enforced: only the allowed tools are enabled, and the thread is checked before the first turn |
| Codex (exec mode, or a profile) | refused |
| agy (ACP) | enforced per permission request |
| agy (`transport: "print"`) | refused |

A dry run returns the effective `child_mcp_tools`, and `agent-mcp doctor`
prints each role's. See [security](security.md#5-child-mcp-allowlist).

### `allow_delegate`

Allows `agent-mcp` itself in `child_mcp` and is required for `"inherit"`. It
also governs each backend's native sub-agents; see
[security](security.md#6-delegation-depth) (#145). Defaults to `false`. Switching from `true` to `false` is **safe**. Other
changes are **loosening**.

### `allowed_models`

Optional allowlist for per-run model overrides. Removing names from an
existing list is **safe**. Other changes, including adding or deleting the
setting itself, are **loosening**.

### `skills`

The skills a run of this role may be given through `run_start` or
`run_batch` (`skills`, #110): skill names (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`),
or exactly `["*"]` for any skill in the trusted folders (see the top-level
`skills`); mixing `"*"` with names is a config error. Unset means none.
Removing names, or replacing `["*"]` with names, is **safe**; adding names
or `"*"` is **loosening**.

### Backend bindings

`claude`, `codex`, `agy` or another backend name can have per-role settings.
Bindings are unset by default. Creating or removing a binding is
**loosening**. `review` and `ask` stay read-only.

#### `model`

Required model name. Changing it in an existing binding is **safe** only
when the new model is in the role's resulting `allowed_models`, overlay
included. Without that list, and for other changes, it is **loosening**.

#### `effort`

Optional reasoning effort. agy model names usually carry it. On agy's ACP
transport (the default) it is `low`, `medium`, `high` or `xhigh`; `max` is
print-only. Changing it in an existing binding, including removing it, is **safe**.

#### `service_tier`

Optional under `roles.<role>.codex`. Set it to `default` or `priority`.
A run can override it with `service_tier` in `run_start` or `--service-tier`
on the CLI. If both are omitted, Codex uses its configured tier. Priority can
use quota faster. Changing this setting requires confirmation.

#### `mode`

agy's `--mode` for `implement`, defaulting to `accept-edits`. On ACP it is
`accept-edits` or `default`; `auto` is refused because agy may not ask before
commands in it. On the print transport it is `accept-edits` or `auto`. Changes
are **loosening**. On ACP `default` and `accept-edits` behave the same: agy
edits workspace files without asking either way (probed on agy 1.5.31, #144).

#### `sandbox`

Codex accepts `read-only`, `workspace-write` (default for `implement`) or
`danger-full-access`. For agy, the setting is a boolean. Claude has no
`sandbox` setting. Changes are **loosening**.

#### `permission_mode`

Claude defaults to `acceptEdits` for `implement` because headless
`default` mode denies edits. For agy on the print transport,
`bypassPermissions` skips permission prompts on `implement`, and `review` and
`ask` always skip them. On ACP (the default) the setting has no effect:
agent-mcp answers every permission request itself, and denies commands on
`review` and `ask`. Changes are **loosening**.

#### `agent`

Optional named agent for the backend. Changes are **loosening**.

#### `profile`

Optional Codex profile. A profile selects exec mode. Changes are
**loosening**.

#### `lean`

Claude only: how lean a Claude run starts (#106). Every field is optional;
an unset field takes the default for the run's kind. Changes are
**loosening**.

- `connectors`: keep the claude.ai connectors (`false` sets
  `ENABLE_CLAUDEAI_MCP_SERVERS=false` and `"disableClaudeAiConnectors": true`).
  Default `false`.
- `exclude_dynamic`: pass `--exclude-dynamic-system-prompt-sections`.
  Default `true`.
- `skill_budget`: `SLASH_COMMAND_TOOL_CHAR_BUDGET`, which caps the skills
  list. Default `1500`; `0` removes any inherited
  `SLASH_COMMAND_TOOL_CHAR_BUDGET` from the child environment.
- `tools`: the `--tools` list. `true` is the kind's default list, `false`
  passes no flag, and a list of single tool names replaces the default.
  Each element must match `^[A-Za-z][A-Za-z0-9_]*$`, and `default` is
  refused, because Claude Code splits `--tools` on commas and reads
  `default` as every tool.
- `slash_commands`: `false` passes `--disable-slash-commands`. Default
  `true` for `implement`, `false` for `review` and `ask`.

Defaults by run kind:

| Field | `implement` | `review`, `ask` |
| --- | --- | --- |
| `connectors` | `false` | `false` |
| `exclude_dynamic` | `true` | `true` |
| `skill_budget` | `1500` | `1500` |
| `tools` | `Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP` | `Bash,Read,Glob,Grep,ToolSearch` |
| `slash_commands` | `true` | `false` |

The lean environment is applied last over the child environment, so a set
value replaces an inherited one and `skill_budget: 0` removes an inherited
`SLASH_COMMAND_TOOL_CHAR_BUDGET`.

`review` and `ask` runs never get `Edit`, `Write` or `NotebookEdit` (they
are removed from any list). Setting `tools: false` on a `review` or `ask`
run still gives it the read-only default list, and a list emptied by
filtering becomes `--tools ""` so the flag is never omitted.

`Task` and `Agent` (Claude's in-process subagents) are removed from any list
unless the role sets `allow_delegate: true`, and always on `review` and
`ask` runs. With `tools: false`, an `implement` run whose role lacks
`allow_delegate` gets `--disallowedTools Task,Agent`, one whose role sets it
gets every tool, and `review` and `ask` runs get the read-only list.
Delegation goes through agent-mcp runs.

`WebSearch` is in no default list: use `web` below for web research. `Skill` is in no default list either: assign skills with the run's
`skills` field, allowed by the role's `skills` list.

#### `web`

`roles.<role>.claude.web` and `roles.<role>.codex.web` (#204) turn the
provider's own web tools on (`true`) or off (`false`). Left out, your existing
tool and permission settings decide: Codex searches the web by default. Claude
does not, except with `lean.tools: false` or a list that names the tools, when
your permissions allow them. Set `false` where a role must not use them.

- Claude: `true` adds `WebSearch` and `WebFetch` and allows them; `false`
  removes and denies them, even when `lean.tools` lists them.
- Codex: `true` sets `web_search` to `live`, `false` to `disabled`.
- agy has no such switch, so its block refuses the key.

It does not cover connectors, child MCP servers or a shell with network
access. Config only: neither a run request nor a project file can set it, but
a caller picks the role. A chained review uses the `reviewer` role's setting.
Any change is **loosening**. See
[security.md](security.md) before turning it on.

#### `project_settings`

Claude only: whether a run loads the settings of the checkout it runs in.
Default `false`. Those settings hold hooks and `env`, which run outside every
sandbox, on `review` and `ask` runs too. A role with `true` runs the hooks of
**any** checkout it is pointed at.

Left out or `false` (`--setting-sources user`), a run

- **drops** the checkout's `.claude/settings.json` and
  `.claude/settings.local.json` with their hooks, `env`, permission rules and
  plugins, its `.mcp.json` servers, its agents, skills and commands, and
  `CLAUDE.local.md`. Permission rules you saved in
  `.claude/settings.local.json` yourself are dropped too, and an `agent`
  defined by the project needs `true`;
- **keeps** the checkout's `CLAUDE.md` with its `@` imports,
  `.claude/CLAUDE.md` and `.claude/rules/`, your own user settings, agents,
  skills and `CLAUDE.md`, and managed settings in `/etc/claude-code`.

A `review` or `ask` run in a subfolder also loads the `CLAUDE.md` files from
the checkout's top down. An `implement` run in a subfolder loads only its own
folder's and logs a warning: Claude may edit an added folder without asking.
`CLAUDE.md` files above the checkout are not loaded. With
`child_mcp: "inherit"` your local-scope MCP servers are still passed on.

Config only: neither a run request nor a project file can set it. Turning it
on is **loosening**; turning it off or removing it is **safe**.

#### `fallback_models`

Claude only: 1 to 3 models Claude Code tries in order when the role's model
is overloaded (`--fallback-model a,b`, #208). Each name must match
`^\w[\w.:@/-]{0,63}$` (no comma: Claude Code splits the flag on commas) and,
when the role has `allowed_models`, be in that list. Config only: a run
request cannot ask for one. Any change is **loosening**.

Only an unrouted run gets the list. A run with a `route`, a `tier`, a
routing floor (from its role, kind or domain) or a chained review's
inherited labels passes no fallback, and turns off a `fallbackModel` from your
own Claude settings, so floors and the routing history
stay true to the model that ran. The result's `model_used` names the model
that answered.

Claude Code answers the alias `haiku` with Sonnet in plan mode, which every
read-only run uses. agent-mcp passes `claude-haiku-5-5` there instead; the run
still records `haiku` (#210).

## `backends`

Settings for `claude`, `codex`, `agy` and any other backend name the
configuration references. Removing a backend entry is **loosening**.

### `enabled`

Defaults to `true`. See the
[vendor terms](../README.md#vendor-terms) for each backend. Switching
from `true` to `false` is **safe**. Other changes are **loosening**.

### `binary`

A bare name, an absolute path or a path that starts with `~/`. A relative path
(`./x`, `bin/x`) is refused, and the config does not load. A path or a bare name
(looked up on `PATH`) is resolved to a real file again at most every 5 seconds,
and each run uses the file whose version passed the gate. Defaults to the
backend's name. Changes are **loosening**.

### `extra_env`

Names of extra environment variables passed to the child. Defaults to
`[]`. API-key variables covered by the policy are stripped. Changes are
**loosening**.

### `allow_unverified`

Lets `review` and `ask` run on an unverified backend version. Defaults to
`false`. Switching from `true` to `false` is **safe**. Other changes are
**loosening**.

### `profile_mode`

Codex only. Defaults to `"app-server"` and can be set to `"exec"`.
Changes are **loosening**.

### `transport`

agy only. Defaults to `"acp"`, which runs `agy acp` and answers each of
agy's permission requests by the run's policy. The child gets its own agy
CLI settings directory (`agent-mcp-child`), so your interactive agy
permission settings do not apply to it. `"print"` runs the older
`agy --print` path, which enforces the policy with `--settings` deny rules.
Changes are **loosening**.

### `trusted_folders`

agy only. Absolute or `~/` paths, `[]` by default. agy runs the MCP servers,
hooks and plugins that a checkout names, so agent-mcp refuses an agy run where
it finds such files (`workspace_commands`; see
[security](security.md#agy-and-a-checkouts-own-commands)). Files in a listed
folder, or in a folder below it, are not refused:

```json
"backends": { "agy": { "trusted_folders": ["~/code/my-project"] } }
```

- The folder stays trusted when somebody else's branch is checked out in it.
- A worktree that agent-mcp creates is judged by its own path. To use agy with
  `worktree` on a trusted repository, also list the folder of the worktrees
  ([`worktrees.root`](#worktrees)).
- Paths are compared after links are resolved. If the folder's `.agents`, or a
  file in it, links to another folder, list that one as well. An entry that does
  not exist trusts nothing.

Adding a folder is **loosening**; removing one is **safe**. A repository's
`.agent-mcp.json` cannot set it.

## `policy`

### `protected_paths`

Directories off-limits to runs, specified as absolute or `~/` paths.
Defaults to `[]`. An unresolved path blocks every run with
`protected_path_unresolved`. Adding entries while retaining existing
protections is **safe**. Removing protections or deleting the setting is
**loosening**.

### `credential_paths`

Credential files and directories a child must not read, specified as
absolute or `~/` paths (#88). Defaults to 31 entries: `~/.ssh`, `~/.aws`,
`~/.gnupg`, `~/.netrc`, `~/.git-credentials`, `~/.kube/config`,
`~/.docker/config.json`, `~/.config/gh/hosts.yml`, `~/.config/gcloud`,
`~/.azure`, `~/.npmrc`, `~/.pypirc`, `~/.vault-token`,
`~/.config/sops/age`, `~/.config/op`, `~/.password-store`,
`~/.local/share/keyrings`, `~/.config/rclone/rclone.conf`,
`~/.terraform.d/credentials.tfrc.json`, `~/.cargo/credentials.toml`,
`~/.config/glab-cli`,
`~/.codex/auth.json`, `~/.claude.json`, `~/.claude/.credentials.json`,
`~/.gemini/oauth_creds.json`, and agy's settings:
`~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/config.json`,
`~/.gemini/config/hooks.json`, `~/.gemini/config/mcp_config.json`,
`~/.gemini/config/hooks` and `~/.gemini/config/plugins` (#149).
`~/.gemini/config/skills`, agy's default skill folder, is left out. With the
default list, `auth.json` under a set `CODEX_HOME` (the server's, or one from
`coder_markers`) is protected too; a relative `CODEX_HOME` resolves against the
run's cwd and `~` in it is not expanded (#150). Setting it replaces the default; `[]` turns
the feature off. A tool that needs one of these files fails in a child, such as a
Cargo build with a private registry. On agy a command naming a folder that only
starts like an entry is denied too (`~/.config/opencode` for `~/.config/op`). How
each backend enforces it is in [security](security.md#credential-paths). Adding entries while retaining
existing ones is **safe**. Removing entries or deleting the setting is
**loosening**. So is making the default list explicit while a `CODEX_HOME` is
set, even as a copy of the defaults, since an explicit list ends the generated
login above; use `extra_credential_paths` to extend the default instead.

### `extra_credential_paths`

Credential paths added to `credential_paths`, which keeps its default.
Defaults to `[]`. Adding entries is **safe**; removing them is
**loosening**.

### `protected_branches`

Branches where `implement` is refused. Defaults to `["main", "master"]`.
Adding entries while retaining existing protections is **safe**. Removing
protections or deleting the setting is **loosening**.

### `max_depth`

Delegation depth at which `run_start` is refused. Defaults to `2`.
Lowering an existing numeric value is **safe**. Other changes are
**loosening**.

### `default_timeout_s`

Default run timeout in seconds. Defaults to `1200` and must be at most
`max_timeout_s` and at most `2147483`. Changes are **loosening**.

### `max_timeout_s`

Maximum run timeout in seconds. Defaults to `3600` and must be at most
`2147483`, the longest timer Node.js can hold. Lowering an existing
numeric value is **safe**. Other changes are **loosening**.

### `max_concurrent_runs`

Number of active runs before further runs queue. Defaults to `4`.
Changes are **loosening**.

### `max_queued_runs`

Number of runs that may wait in one server's queue. A further `run_start`, or a
dry run of it, is refused with `queue_full`, also when the new run could start
at once under its own caps. Runs admitted at the same moment can pass the limit
by their own number. Defaults to `100`. Changes are **loosening**.

### `queue_timeout_s`

Longest time in seconds a run may wait in the queue, set when it is admitted
and at most `2147483`. A run that waits longer ends `timed_out` without a
`started_at`, and needs no label. Unset by default: a run waits as long as it takes. Changes are
**loosening**.

A chained review (`review_by`) is exempt from `max_queued_runs` and
`queue_timeout_s`.

### `max_concurrent_per_backend` and `max_concurrent_per_role`

Extra caps under `max_concurrent_runs`: a map from a configured backend id,
or from a role (`manager`, `reviewer`, `worker`, `explorer`), to a positive
number of active runs. A run waits for a free slot of its backend and of its
role; runs for other backends and roles start meanwhile, in queue order.
Default `{}` (no extra cap). Adding a cap or lowering one is **safe**; raising
or removing one is **loosening**.

### `retain_days`

Days a finished run's directory is kept before it is pruned. Pruning runs
at server start, once a day, and on `agent-mcp runs prune --confirm <token>`
after a preview (#178). A nested server, one whose `AGENT_MCP_DEPTH` is not
`0`, never prunes. A server that removes runs or batches says so on stderr:
`agent-mcp: pruned <n> runs, <m> batches`.
A confirm checks this value again, so raising it after the preview refuses
the confirm. Only finished
runs are removed. Batch records older than this are removed once all their
member runs have finished or are gone. Config previews are removed an hour
after they were made, even with `0`. Notification cursors (`sessions/`) are
never pruned. Defaults to `30`; `0` keeps every run. Changes are
**loosening**.

### `max_result_chars`

The longest `final_text` a tool reply carries. A longer answer is cut, and
the result says `truncated: true` and links the full text as `final`.
Defaults to `20000`. Changes are **loosening**.

### `quota_check`

Whether a run is refused with `quota_exhausted` when its backend reports that
the quota for its model is used up (#201). Codex and agy report it without a
model turn. Claude does not: its windows come from its last run, at most an
hour old, and are unknown before the first run and after a server restart.
So after a used-up window, signing in to another account or raising the limit
does not help at once: Claude runs can be refused for up to an hour more, or
until the window resets if that is sooner. Restart the server, or set
`quota_check: false`, to run before that.
The answer is reused for 60 seconds, and a quota that cannot be read within
5 seconds lets the run through. A run already in the queue is not checked
again.
Defaults to `true`. Changes are **loosening**.

### `required_guards`

Per-backend lists of guards checked before `implement`. Defaults to
`{}`. Adding a guard while retaining existing guards is **safe**.
Removing one, changing its `path` or `kind`, or deleting the setting is
**loosening**. Reordering alone is **safe** for these and the other
lists that the classifier compares as sets.

Each guard's `path` is an absolute or `~/` path. Its `kind` is `file` or
`executable`. An absent guard or a non-executable `executable` guard
causes `guard_missing`. Claude children also get each executable guard as
a blocking `PreToolUse` hook on `Bash`.

### `guard_probe`

Per-backend command arguments for testing a guard. Defaults to `{}`.
When configured, `implement` requires a passed probe for the current
backend version or returns `guard_unprobed`. The command runs with the
child environment, without empty and relative `PATH` entries, during
`agent-mcp doctor --probe`. Exit 0 means passed.
The first word is a command name, an absolute path or a `~/` path. A relative
path such as `./guard` is refused: the config does not load until it is changed.
The result belongs to this exact command: after a change, and once after an
update from a version that did not record the command, `implement` returns
`guard_unprobed` until `agent-mcp doctor --probe` has run again.
Changes are **loosening**. The confirmation shows the new command (and new
`coder_markers`) to you only, on the form or your terminal; replies, printed
previews and logs name the setting without its value.

### `transient_errors`

Error text patterns that get one retry. Defaults to
`["connecting to sandbox server"]`. Changes are **loosening**.

For a failed Claude API call the text is `claude api error: <class> <status>`,
for example `claude api error: server_error 529`; a part Claude Code did not
report is left out. No default pattern matches it. A match in stderr does not
retry a Claude run that reached a limit of its own (`error_max_*`), nor an agy
ACP run that ended with one of agent-mcp's fixed failures (`unsupported: …`,
`agy acp turn ended: …`).

### `coder_markers`

Per-backend environment variables set for `implement` children so hooks
can recognise them. Defaults to `{}`. Changes are **loosening**.

## `worktrees`

Worktrees that `run_start` creates for an `implement` run given `worktree`
(#34), and `agent-mcp worktree clean`. Entries in `copy` and `symlink` are
paths relative to the source checkout's top level: no `..`, no leading `-`,
not `.git`. They come only from this config, never from the repository.

### `root`

Where created worktrees live, as `<root>/<repo>/agent/<kind>-<id>`.
Defaults to `$XDG_DATA_HOME/agent-mcp/worktrees`
(`~/.local/share/agent-mcp/worktrees`). Checked against `protected_paths`.
Changes are **loosening**.

### `copy`

Files copied into a new worktree, such as `.env`. Regular files only, which
must be git-ignored; a missing file is skipped. Copying a secret hands it to
the child. Defaults to `[]`. Changes are **loosening**.

### `symlink`

Paths linked into a new worktree, such as `node_modules`. The child sees the
live source. Git-ignore them with a pattern without a trailing slash:
`node_modules/` matches only a folder, never a link, so git shows the link as
untracked and the child can commit it. Defaults to `[]`. Changes are
**loosening**.

### `retain_days`

Days `agent-mcp worktree clean` keeps a created worktree with no commits. A
`--confirm` checks the age again against the same value.
Defaults to `7`; `0` never removes one by age. Changes are **loosening**.

## `defaults`

What a `run_start` (or `agent-mcp run`) that leaves something out uses:

```json
"defaults": {
  "kinds": { "review": "codex", "ask": "codex" },
  "roles": { "worker": "claude" },
  "wait_s": 20
}
```

- `kinds` (`implement`, `review`, `ask`) and `roles` (the four roles) name
  a configured backend. Without `backend`, a run uses the request's role
  (given, or derived from its kind), then its kind; with no match it is
  refused with `backend_required`.
- `wait_s`: 0 to 50, default `20`, when the request has no `wait_s`.

Changes are **safe**: they only choose among backends the config already
allows.

## `notifications`

A command to run when a run finishes (#40). Off unless `on_finish` is set:

```json
"notifications": {
  "on_finish": ["notify-send", "agent-mcp", "{backend} {kind} {state}"],
  "timeout_s": 10
}
```

- `on_finish`: the command and its arguments, 1 to 16 strings, run without a
  shell. The first is a command name (looked up on `PATH`) or an absolute
  path; a relative path such as `./hook` is refused. `{run_id}`,
  `{backend}`, `{kind}` and `{state}` in any argument are replaced with the
  run's values. The command also gets `AGENT_MCP_RUN_ID`,
  `AGENT_MCP_BACKEND`, `AGENT_MCP_KIND` and `AGENT_MCP_STATE`, plus only
  `PATH`, `HOME`, `USER`, `LANG`, `DISPLAY`, `WAYLAND_DISPLAY`,
  `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` from the server's
  environment.
- `timeout_s`: 1 to 60, default `10`. The whole process group is stopped at
  the deadline, even after the server has exited.

Setting or changing `on_finish` is **loosening** (it runs a program);
`timeout_s` changes are **safe**.

## `skills`

`folders`: the trusted skill folders, absolute or starting with `~/`,
searched in order for `<folder>/<name>/SKILL.md` (#110). Missing folders are skipped; an empty list is refused. Default, when
unset: `~/.agents/skills`, then Claude's, Codex's and agy's own skill
folders. Removing entries from the end is **safe**; adding, replacing,
reordering or removing other entries, and removing the setting, are
**loosening**, because they can change which file a name finds.

## `herdr`

The wrapper is used only when the server runs inside herdr (`HERDR_ENV=1`)
or the Herdr app (`HC_TERMINAL_ID` non-empty), and `agent-mcp doctor --probe`
has recorded that it passes stdin and stdout through unchanged and that the
child ends within 10 s after the wrapper's process group is killed (Linux).
Otherwise, with `herdr.enabled` on, children are spawned directly and stderr
gets one warning per backend and reason. Run `agent-mcp doctor --probe`
from the context you use; one recorded result covers both. Only the `HERDR_*`
variables the wrapper needs, plus `HC_TERMINAL_ID`, are passed to the
wrapper; a child spawned directly gets neither.

The probe also checks that the wrapper passes `AGENT_MCP_DEPTH` on unchanged,
which the delegation limit needs. If not, `doctor` says
`herdr changed AGENT_MCP_DEPTH, spawning directly`. Results recorded before
this check do not count: run `agent-mcp doctor` once after the update, and
again whenever you change the wrapper, since the recorded result is reused.

### `herdr.enabled`

Spawns children as `<wrapper> <backend> <command…>` when enabled.
Defaults to `false`. Changes are **loosening**.

### `wrapper`

Wrapper command: a command name, an absolute path or a `~/` path. Defaults to
`"herdr-run"`. A name is looked up in the absolute entries of `PATH` only. A
relative path such as `./tools/herdr-run` is refused: the config does not load
until it is changed. Changes are **loosening**.

## `routing`

Cheapest-first routing (#118). Optional; without it there are no floors and
no route memory, and runs behave as before.

### `ladder`

2 to 16 rungs, cheapest first. Each rung has a unique `id` and a pair
`{ "model", "effort" }` for at least one of `claude`, `codex` and `agy`.
`effort` is optional (agy puts the effort in the model name). A pair is on the
ladder only when its effort matches the rung's exactly, so a rung without an
effort matches only a run without one, and a role's default `effort` counts as
the run's. Rung order is the cost order.

### `start`

The cold-start rung per tier: `light`, `standard` and `heavy`. A run with
no tier, or a tier without an entry, starts at `standard`. History picks below
the start rung freely, but above it only on model failures: passes on dearer
rungs alone do not raise a pick.

### `floors`

The lowest rung a run may use, by `roles` (`manager`, `reviewer`, `worker`,
`explorer`), by `tiers` (tier label to rung id) and by `domains` (domain to
rung id). Every reference must name a rung `id`. Every change under `routing` is **loosening**, raising a floor included.

### `memory_days`

How far back route memory is read when picking a rung. Defaults to `90`; 1 to 3650.
Within that window only a rung's ten newest `pass` and `model-fail` labels
count, and only those of the rung's current pair.
Retries count every label of their task whatever its age.

A worked example: the managed role table as a ladder. Every model the roles
use is on it, so no current role pair is `off_ladder`.

```json
"routing": {
  "ladder": [
    { "id": "r0", "claude": { "model": "haiku", "effort": "low" }, "codex": { "model": "gpt-6-luna", "effort": "low" },
      "agy": { "model": "gemini-4-hydrogen-low" } },
    { "id": "r1", "claude": { "model": "haiku", "effort": "medium" }, "codex": { "model": "gpt-6-luna", "effort": "medium" },
      "agy": { "model": "gemini-4-hydrogen-low" } },
    { "id": "r3", "claude": { "model": "sonnet", "effort": "medium" }, "codex": { "model": "gpt-6.2-sol", "effort": "medium" },
      "agy": { "model": "gemini-4-hydrogen-medium" } },
    { "id": "r5", "claude": { "model": "opus", "effort": "medium" }, "codex": { "model": "gpt-6.2-astra", "effort": "medium" },
      "agy": { "model": "gemini-4-neon-medium" } },
    { "id": "r6", "claude": { "model": "opus", "effort": "high" }, "codex": { "model": "gpt-6.2-astra", "effort": "high" },
      "agy": { "model": "gemini-4-neon-high" } }
  ],
  "start": { "light": "r0", "standard": "r3", "heavy": "r6" },
  "floors": {
    "roles": { "reviewer": "r5", "manager": "r5" },
    "tiers": { "standard": "r3", "heavy": "r5" },
    "domains": { "security": "r5", "data": "r5" }
  },
  "memory_days": 90
}
```

Labels go to `route-memory.ndjson` in the state directory (mode 0600), one line
per `agent-mcp runs label`, with the run's model and effort and no prompt, path
or cause text. Changing a rung's pair retires its labels; a line from an earlier
version names no model and always counts. Run pruning never touches it.
`runs labels export` and `runs labels import` move labels between hosts with the
same `ladder`. See [routing](tools.md#routing).

## Per-project policy (`.agent-mcp.json`)

A repository may tighten the owner's policy for runs inside it with
`.agent-mcp.json` at its git top level (#38). It is read fresh for every
run, from the top level of the run's `cwd` (for `worktree`, the source
checkout; a chained review keeps its implementer's). Outside a git work
tree it is ignored.

```json
{
  "$schema": "https://raw.githubusercontent.com/olafkfreund/agent-mcp/main/schema/project.schema.json",
  "protected_paths": ["secrets", "/srv/shared"],
  "protected_branches": ["release"],
  "max_timeout_s": 900,
  "max_concurrent_runs": 1,
  "max_depth": 1,
  "backends": { "agy": { "enabled": false } }
}
```

| Key | Effect |
|---|---|
| `protected_paths` | Added to the owner's list (up to 64). A relative entry is resolved against the top level; `~` is not expanded. A path that doesn't exist refuses runs with `protected_path_unresolved`, as an owner path does. |
| `protected_branches` | Added to the owner's list (up to 64). |
| `credential_paths` | Added to the owner's credential paths (up to 64), as absolute or `~/` paths (#88). A project can only add: there is no way to remove an owner or default path. |
| `max_timeout_s`, `max_depth` | The lower of this and the owner's applies. The owner's `default_timeout_s` is lowered to fit. |
| `max_concurrent_runs` | At most this many runs of this repository at once, per server, under the owner's global cap. Every linked worktree of the repository counts toward it (#59). |
| `backends.<id>.enabled` | Only `false`: that backend is refused here, even as a default. |

Nothing else is read: no commands, models, defaults, environment or
notifications. A value above the owner's is not an error; the owner's
applies. Anything the file can't express (an unknown key, a wrong type,
`enabled: true`, an unknown backend, a symlink, more than 64 KiB) makes the
file invalid, and every run there is refused with `project_policy_invalid`.
See [project-policy.md](project-policy.md) to diagnose and fix it.

## State

Under `$XDG_STATE_HOME/agent-mcp/` (`~/.local/state/agent-mcp/` by default):

- `runs/<id>/`: `meta.json`, `events.ndjson`, `final.md` and files generated
  for the backend. The directory is private (mode 0700). Finished runs
  are pruned after [`policy.retain_days`](#retain_days), 30 by default; `0`
  keeps them.
- `probes.json`: per backend `{version, ok, at, guard?}`, plus the herdr probe
  result. `ok` counts for that exact version only.
- `config-previews/<id>.json`: saved merge patches and their base hashes.
  Preview files are private (mode 0600) and expire after one hour.

To keep the state on another disk, make the whole `agent-mcp` folder a symlink or
set `XDG_STATE_HOME`. Do not link `runs/` alone: a symlinked `runs/` is never
pruned, so its old runs stay.

## Environment variables

| Variable | Use |
| --- | --- |
| `AGENT_MCP_CONFIG` | overlay file |
| `AGENT_MCP_DEPTH` | delegation depth; set by agent-mcp on children |
| `AGENT_MCP_RUN_ID` | the run's id; set by agent-mcp on the backends it starts, so that the next server finds them after a crash |
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | locations; relative values are ignored |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and any other `*_API_KEY` or `*_API_KEY_FILE`, `ANTHROPIC_AUTH_TOKEN`, `NIX_CONFIG` | never passed to a child, also when `extra_env` names them |
| `HERDR_ENV`, `HERDR_SOCKET_PATH`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`, `HERDR_BIN_PATH`, `HC_TERMINAL_ID` | set by herdr; passed on to the [`wrapper`](#wrapper) command only |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | passed to that backend's children; skills are looked up where that backend itself looks, also when the path has a `..` after a link; a relative `CLAUDE_CONFIG_DIR`, also from `coder_markers`, is resolved against the server's folder |
