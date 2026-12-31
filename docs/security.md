# Security

agent-mcp lets one agent run another on your machine, as your user. It limits
what a child is given and checks what it did. It is **not a sandbox**: how
strongly a child is confined depends on the backend's own permission mode or
sandbox.

Report a vulnerability privately: see [SECURITY.md](../SECURITY.md).

## What is enforced

![An agent working at a terminal inside a glass enclosure, with folders, a key and documents outside it behind a coral line](images/boundary.webp)

A `run_start` passes these checks in this order before a child starts. The
chart shows the normal path with example refusal reasons; the full list is in
[Refusals](tools.md#refusals). An admitted `dry_run` stops before the child.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
flowchart TD
  req["run_start"] --> cwd["cwd: absolute, exists, not protected"]
  cwd -->|invalid_cwd, protected_path| no0["refused"]
  cwd --> proj["Project policy and protected paths"]
  proj -->|protected_path| no1["refused"]
  proj --> backend["Backend, timeout and delegation depth"]
  backend -->|backend_unavailable, invalid_timeout, max_depth| no2["refused"]
  backend --> gate["Version gate and agy's ACP probe"]
  gate -->|backend_unverified, acp_probe_failed| no3["refused"]
  gate --> ws["Workspace: cwd, branch, worktree, staged changes"]
  ws -->|protected_branch, staged_changes| no4["refused"]
  ws --> role["Role: model, permissions, skills, child MCP allowlist"]
  role -->|model_not_allowed, tool_rules_unenforced| no5["refused"]
  role --> guards["Guards"]
  guards -->|guard_missing, guard_unprobed| no6["refused"]
  guards --> run["Child starts: API keys stripped, timeout set"]
  run --> verdict["Verdict: what really changed"]
  classDef refused stroke:#f97316,stroke-width:2px
  class no0,no1,no2,no3,no4,no5,no6 refused
```

A `run_batch` member is an ordinary read-only `review` or `ask` run.
Each member goes through the version gate, workspace checks and concurrency
limit, and gets its own verdict. The batch record links member IDs in an
owner-only directory. Treat each answer as advice that needs verification.

### 1. Workspace

- `cwd` must be absolute and exist. It is resolved through symlinks first, then
  refused if it lies under a `protected_paths` entry. A protected path that
  can't be resolved blocks every run.
- A `cwd` inside a bare git repository is refused with `invalid_cwd`, for every
  kind. A repository can commit a folder shaped like one (`HEAD`, `objects`,
  `refs` and a `config`), and git run there would take its configuration, with
  commands to run, from that folder. A linked worktree of a bare repository
  works as any other. Git older than 2.38 does not know the setting this uses
  (`safe.bareRepository=explicit`), and the check does nothing there.
- `implement` needs a linked git worktree, on a branch (not detached) that is
  not protected, with an empty index. A lock file in the worktree allows one
  `implement` run at a time.
- Right before the backend starts, agent-mcp records the branch, HEAD, the staged tree and a
  content tree of tracked and untracked non-ignored files, built in a temporary
  index. Your index is never written, and neither is the repository's object
  store: the objects of this record and of the one taken at the end go to
  `runs/<id>/objects` (0700) in the state directory. They can hold the content
  of untracked files. The folder is deleted once the run's diff is written; a
  server that dies first leaves it there until the run is pruned. Only in a
  repository whose path holds a control character do they still go to its
  object store.

### Per-project policy (#38)

- `.agent-mcp.json` is repository content, so it can only tighten: it adds
  protected paths and branches and credential paths, lowers limits and
  disables backends.
  Only its credential paths reach a child, as deny rules (Claude's settings
  file, Codex's permission profile in argv or the app-server config);
  nothing else from it reaches a child's argv, environment or model choice.
- It is opened without following symlinks and without blocking (a FIFO
  can't hang the server), checked to be a regular file, and read through
  the same handle up to 64 KiB.
- An invalid file refuses the run with the fixed `project_policy_invalid`;
  no reply, record or `doctor` line quotes the file. Only `agent-mcp project
  check`, run by the owner, prints its problems, with control characters
  escaped.
- The run's `cwd` resolves once; the file is read from that path's top
  level, which must contain it. A process that can swap directories under
  the checkout mid-call is out of scope, as for the workspace checks.
- A chained review keeps its implementer's project restrictions, applied to
  the owner's current config, so the implementer can't drop them by deleting
  the worktree's copy, and a backend the owner disabled meanwhile stays
  disabled.
- A `cwd` outside a git work tree (including inside `.git`) has no project
  policy: the file is a repository's opt-in, not a sandbox. The owner's
  `protected_paths` remain the boundary. Only git's own answer counts as
  "outside": if git fails or does not answer, for example in a repository
  of another user, the run is refused with `project_policy_invalid`.

### Notifications (#40)

- `notifications.on_finish` comes only from the owner's config; changing it
  is a loosening change. Its first word is a command name or an absolute
  path, never a relative one.
- It runs without a shell. Its arguments and environment hold only the run
  id (UUID form), backend (a configured id), kind and final state, plus
  `PATH`, `HOME`, `USER`, `LANG`, `DISPLAY`, `WAYLAND_DISPLAY`,
  `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR`. No API keys, prompts,
  answers, reasons or paths.
- A detached supervisor kills the command's whole process group after
  `timeout_s`, even after the server has exited. A failure logs one fixed
  line and never changes a run or a reply; one that happens after the server
  has exited is not logged. The command's `PATH` keeps only absolute
  entries, and it runs from `/`.
- The `finished` notices in tool replies carry the same four fixed fields.

### Plugin hook, commands and status line (#37)

- The SessionStart notice (`runs news`) enters the model's context, so it
  prints only values from fixed lists: a run id in UUID form, the backend
  (`codex`, `agy`, `claude`), the kind, the final state and a chained
  review's backend and state. Anything else prints `?`. It never prints
  reasons, prompts, answers or paths.
- The index of active runs holds one empty file per run id. The status line
  reads it and the run records it names, nothing else. `runs --active` without
  `--short` also reads the time each run's event log last changed (`lstat`, so
  a link is not followed), not its contents.
- `/agent-mcp:status` and `/agent-mcp:result` put `$ARGUMENTS` into a shell
  command line before the shell runs it. That is the text you typed, run by
  your own shell, the same as typing `agent-mcp runs result <id>` yourself.
- `/agent-mcp:result` shows a run's answer and review text, which come from
  other agents: the command tells the model to treat them as advice.
- The three read commands are allowed `runs list`, `runs show` and
  `runs result` only, so none of them lets the model run `runs cancel`
  without a prompt.
- `agent-mcp runs cancel <id>` creates the empty file `runs/<id>/cancel`
  (0600) in the state directory. The server that owns the run removes it and
  cancels the run; other servers never look at it, and the `run_cancel` tool
  still answers `run_not_owned` for another server's run. Any process of your
  user that can write the store, an unsandboxed child included, can create
  that file, as it can already edit the store or kill the server. The command
  refuses when `AGENT_MCP_DEPTH` is set and not `0`. That stops mistakes; it
  is not a security boundary.

### Chained reviews (#35)

- `review_by` starts the review through the same checks as any `review`
  run: version gate, role settings, read-only capabilities (Codex
  `read-only` sandbox), and a verdict that fails it if a file changed. It
  runs at the server's own depth, so it adds no delegation level, and it
  counts against `max_concurrent_runs`.
- The reviewer's prompt holds the `implement` prompt, the changed paths and
  the diff, marked as material to review, and never the implementer's
  answer, events or session. That is a prompt guarantee only: like any
  child, the reviewer can read files your user can read, including the run
  store, and its write limits are those of a direct `review` run on that
  backend (see "What is not protected"). A review that changes files fails,
  and its edits stay for you to inspect.
- Both of the review's snapshots leave out the files a created worktree
  copied or linked (#34), so a copied secret gets into neither the review's
  temporary objects nor git's object store.
- An unknown `review_by` value is refused and never stored. The review
  checks run after the backend check, so an unknown `backend` is refused as
  `backend_unavailable`, as before.
- The worktree lock is held until the review ends. Server exit stops the
  review's process before the `implement` run's lock goes (with a 0.5 s
  wait for it to exit), and the next start's reconcile looks the review up
  by `review_of` once the owner is known to be gone and stops it first. Not
  covered: a review whose process started but whose process group wasn't
  recorded yet when the server was killed, the same gap every run has.

### Created worktrees (#34)

- `run_start` with `worktree` checks the planned path against
  `protected_paths` before writing anything, and refuses a source `cwd` under
  them. Every directory below `worktrees.root` must be a real directory, not
  a symlink.
- Every git command agent-mcp runs (creation, snapshots, rollback, clean)
  has `core.hooksPath=/dev/null` and `core.fsmonitor=false`, so committed
  hooks (such as husky's) never run, and drops `GIT_*` and API keys from its
  environment. It also has `safe.bareRepository=explicit` (see section 1),
  except where it runs in the git directory a worktree's record names. `git`
  itself is looked up only in the absolute entries of `PATH`, so an empty or
  relative entry cannot pick one from the checkout. An absolute entry that points
  into a checkout (`PATH_add node_modules/.bin`) is trusted. Your own git config (global and the checkout's `.git/config`)
  is trusted, as for any `implement` run: filters and other drivers it
  configures still run.
- `worktrees.copy` and `worktrees.symlink` come only from your config. A
  source must resolve inside the checkout and outside `.git`. A copy must be
  a regular file, read through a descriptor opened without following
  symlinks and checked again after opening; it is written with `O_EXCL`
  under parents that are real directories, and must be git-ignored. Both
  snapshots leave copied and linked paths out even if the child edits
  `.gitignore`, so they never reach the snapshots' temporary objects or the
  run's diff. Copying a secret such as `.env` hands it to the child. A symlink
  gives the child the live source. Not covered: another process of your user
  swapping a parent directory for a symlink between the check and the write;
  such a process can read the source file anyway.
- A refused run removes its new worktree only while it is untouched: branch
  at the base, no lock of another run, nothing in the tree but the copies.
  A failed `git worktree add` removes nothing.
- The worktree's git directory holds a random marker that the record repeats,
  so `clean` never removes a worktree re-added at a recorded path.
- A worktree under `worktrees.root` that no record names is only listed by
  `clean`, never offered for removal.
- The record of a created worktree is in
  `$XDG_STATE_HOME/agent-mcp/worktrees/`, outside the worktree and the run
  store. Like the run store, any process of your user can edit it. It lists
  what agent-mcp placed in the worktree: the target of each link, and a
  SHA-256 hash of each copied file, never its content. The hash of a short or
  guessable secret can be guessed from the record, which is a 0600 file. A
  record with an invalid list is ignored, and its worktree stays.
- `agent-mcp worktree clean` and `agent-mcp runs prune` only preview. They
  remove nothing without `--confirm <token>` (#178). A token is a random UUID
  in a 0600 file under `$XDG_STATE_HOME/agent-mcp/cleanup-previews/` (0700).
  Only one confirm can use it, and only within 10 minutes. It removes nothing
  but the items its preview listed, after checking each one again.
- `worktree clean --confirm` holds the worktree's implement lock while it
  checks and removes. Before it moves any record aside it writes a journal
  (0600, in a 0700 folder under the state directory), so the next
  `worktree clean` can put the records of an interrupted cleanup back. It never removes a worktree
  with a live lock, unmerged commits, or a branch, `HEAD` or repository that
  no longer matches the record. It keeps a worktree with uncommitted or untracked work, and uses
  `git worktree remove` without force, so git refuses anything dirty too. Only a preview with
  `--include-dirty` offers to remove such a worktree: the confirm saves the work as patches first, then
  uses `--force`. If that is interrupted, the next preview, with or without the flag, offers to finish or
  undo it ([details](tools.md#command-line)). It deletes the branch with `git branch -d`, never by force.
  Ignored files are deleted with the tree; the preview names them (#190), but
  leaves out the copies and links that agent-mcp placed there, which come from
  the source checkout, while they are unchanged. A copy the child edited, or a
  link it replaced, is named like any other ignored file, and is deleted too.
  For a worktree created before the record had that list, the preview leaves
  out the configured `copy` and `symlink` entries, changed or not. The lock is agent-mcp's own, so a
  file saved, or a worktree moved with plain `git`, between the last check and
  the removal is not caught.
- `worktree clean` scans `/proc` for processes holding a worktree before
  removing it, with or without `--include-dirty` (#182, #225), but other users' processes and same-uid
  processes the kernel will not let us inspect (non-dumpable, extra
  capabilities, or another user namespace) are not seen, and a window remains
  between the last check and git's deletion. Patch capture and
  comparison use a temporary index and object directory, so nothing is added to
  the repository's object store and a partial clone never fetches. A dirty
  worktree with ignored files, submodules, nested repositories or special files
  is refused, not saved. Copies and links that agent-mcp placed and git ignores
  are the exception: one that still has the hash or target in the worktree's
  record is left out of the patches and deleted with the worktree, and one that
  does not is refused like any ignored file. The cleanup journal repeats that
  list, so recovery applies the same rule. A worktree whose only extra files are ignored counts as
  clean and is removed with them, with or without `--include-dirty`
  ([#190](https://github.com/olafkfreund/agent-mcp/issues/190)), unless another
  worktree of the same repository lies in it: then it is kept. An independent
  clone, or a worktree of another repository, in an ignored folder is not
  detected and is deleted with it. The patches
  restore file contents, git modes and the index, but not ownership,
  timestamps, empty directories or permission bits beyond the executable bit.
- `runs prune --confirm` and the server's own prune move an item aside, check
  it again, and only then delete it (`runs prune` without a token only reads).
  The server's prune claims a batch, config preview or cleanup token only once
  it looks expired, so an unexpired one is never moved. Each claim names an owner record (pid and start time) and is
  deleted only after its owner commits, or by a later pass once that owner is
  proven gone, from `/proc`, or has given the claim up (#183). A process that
  reused the pid has another start time, so that owner counts as gone. An
  owner that can't be proven gone (no start time, an unreadable record, a
  non-Linux host) keeps its claims, and the prune reports them. Claims from versions before
  #183 are reported and never deleted. Accepted gap: Node has no rename that
  refuses to replace, so an empty folder created at a run's path in the instant
  before the run is put back is replaced.

### 2. Environment

A child gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TERM`,
`TZ`, `XDG_*`, `SHELL`, `TMPDIR`, `NIX_*`, `SSH_AUTH_SOCK`, the backend's
config directory variable, your `extra_env` names, any coder markers,
`AGENT_MCP_DEPTH`, `AGENT_MCP_RUN_ID` (the run's own id) and, when it is set, `AGENT_MCP_CONFIG` as an absolute path,
so that a nested server applies your overlay too. Variables ending in `_API_KEY` or `_API_KEY_FILE`,
`ANTHROPIC_AUTH_TOKEN` and `NIX_CONFIG` (which can carry a GitHub token) are
always removed. Codex is also started with
`forced_login_method=chatgpt`.

Note that `SSH_AUTH_SOCK` is passed through, so a child that may run commands
can use your SSH agent.

### 3. Model per role

The role decides the model and permissions. `allowed_models` limits per-run
overrides.

### 4. Permissions by kind

| Backend | `review` and `ask` | `implement` (default) |
| --- | --- | --- |
| Codex | sandbox `read-only` | sandbox `workspace-write` |
| agy (ACP, default) | `plan` mode; every shell command denied | `accept-edits` mode; commands allowed |
| agy (`transport: "print"`) | `--mode plan`, permission prompts skipped | `--mode accept-edits` |
| Claude | `--permission-mode plan` | `--permission-mode acceptEdits` (role default) |

A role may set a stronger or weaker permission for `implement`. A request can
only lower it. Codex approval requests are declined without asking anyone.

agy's ACP rows hold only when two things are true (#126):

- agent-mcp starts `agy acp` with its own CLI settings directory
  (`--cli_dir_name agent-mcp-child`), so the owner's interactive agy
  permission settings never answer a request for agent-mcp's child. The folder
  isolates agy's cache and logs only: the owner's `settings.json` and
  `~/.gemini/config` are shared with the child (see [agy settings](#agy-settings));
- `agent-mcp doctor --probe --backend agy` passed for the installed agy
  version. A failed probe refuses every agy ACP run (`acp_probe_failed`),
  whatever `allow_unverified` says. A version not yet probed is admitted with
  an `acp_unprobed` warning.
On Claude, `review` and `ask` runs also lack write tools (`Edit`, `Write`,
`NotebookEdit`) by construction: they are absent from `--tools`, not merely
denied by permission mode. No Claude run gets the subagent tool (`Task`,
also named `Agent`) unless its role sets `allow_delegate: true`, and `review`
and `ask` runs never do: in-process subagents would bypass agent-mcp's depth,
concurrency, model and run-log controls. With `tools: false`, an `implement`
run whose role lacks `allow_delegate` gets `--disallowedTools Task,Agent`; one
whose role sets it gets every tool, subagents included; and `review` and `ask`
runs get the read-only list whatever `allow_delegate` says.
Claude's tool list is an allowlist. `implement` runs get `Bash`, `Read`,
`Edit`, `Write`, `Glob`, `Grep`, `ToolSearch` and `LSP`; `review` and `ask`
runs get the same without `Edit`, `Write` and `LSP`, since a language server
can run repository code. `WebSearch` is in no default list: an owner opts an
ask role in through `lean.tools` (see the example in
[config.md](config.md#lean)), which brings untrusted web text into that run.
On ACP, agy asks before each shell command and MCP tool call, and agent-mcp
answers: a `review` or `ask` run has every command denied, and an `implement`
run has them allowed, unless its mode is `plan`: then they are denied as for an
`ask`. agy does not ask before workspace edits on ACP, so those
still rely on plan mode and the workspace checks. Because commands are denied,
an agy reviewer can't run `git diff`; for a `review` with `review_target`,
agent-mcp runs git itself (hooks, fsmonitor, external diff and textconv off)
and puts up to 200,000 characters of the diff in the first prompt (#139).
A `review`, `ask` or `plan` mode run's first prompt also tells agy it has no shell and to
work from file reads, except doctor's probe run, which must still try a
command (#136).
On the print transport, agy skips permission prompts on every `review` and
`ask` run, and on `implement` only when the role sets
`permission_mode: "bypassPermissions"`. A read-only agy run there relies on
plan mode and the after-the-fact workspace checks, not on permission prompts. Those checks detect, but do not prevent,
net changes to tracked or non-ignored files, the index, HEAD or the branch in
a Git worktree.

**Claude project settings.** A Claude run loads no settings from the checkout,
whatever its kind: a repository's hooks, `env`, plugins and `.mcp.json`
servers would run outside every sandbox. The checkout's `CLAUDE.md` still
loads. Only `roles.<role>.claude.project_settings: true` in your config brings
the settings back; what is dropped and kept is in
[config.md](config.md#project_settings). agent-mcp's own deny rules and hooks
come from the generated `--settings` file and apply either way.

### 5. Child MCP allowlist

A role's `child_mcp` lists the servers its child may use. If a list can't be
enforced, the run is refused. `agent-mcp` itself is dropped from the list
unless `allow_delegate` is set, and `"inherit"` requires it.

| Backend | How |
| --- | --- |
| Codex (app-server) | every other configured server is disabled with a config override, as is the built-in apps server, and before the first turn the thread's whole reported inventory is checked: any other server, or an inventory that can't be read, fails the run with `mcp_inventory_unexpected` (#146) |
| Codex (exec mode, or a profile) | the overrides only: exec has no thread, so the configured list is what is checked, not what Codex connects to |
| agy (ACP, default) | each `call_mcp_tool` permission request is allowed only when its server is on the list (any server for `"inherit"`); every other request is denied. An eager tool (`mcp_<server>_<tool>`) is resolved against the server names `agy mcp list` reports at start and must match exactly one, then is checked the same way; otherwise it is denied (#144). agy reads MCP resources (`list_resources`, `read_resource`) without asking: a read of a server not on the list is detected, recorded as a denial and the turn is stopped, so the run fails, but the read itself is not prevented (#144) |
| agy (`transport: "print"`) | deny rules in `--settings`; an empty list denies `mcp(*)`. A non-empty list also denies the servers of a trusted checkout (`mcp_config.json`). If the server list can't be read, the run is refused |
| Claude | `--strict-mcp-config` with only the listed servers, copied from your user and local scope in `.claude.json`; local scope wins. Local scope is looked up where Claude does: under the main checkout, also from a subfolder or a linked worktree (for a worktree of a bare repository, under that repository), and outside Git under the exact folder. Project `.mcp.json` servers are not used. A missing definition refuses the run. With `"inherit"`, Claude loads your user scope itself and gets every local-scope server in the same kind of file; project `.mcp.json` servers load only with `project_settings: true`, and then start without asking. The generated file is private and removed after the run |

A Claude run with a list `child_mcp` and lean connectors off warns
`mcp_inventory_unexpected: <names>` when Claude Code's init event names a
server the list does not. The run is not refused. Find where that server is
configured (for example a plugin or managed settings) and remove it there. If
the role should have it, define it in your user or local scope in `.claude.json`
and then add it to `child_mcp`: a listed name without a definition there refuses
every run of the role.

#### agy and a checkout's own commands

agy loads MCP servers, hooks and plugins from the folders `.agents`, `.agent`,
`_agents` and `_agent` of a checkout and runs their commands as you, before
agent-mcp can deny anything and on read-only runs too. agent-mcp therefore
refuses an agy run with `workspace_commands` when one of those folders holds
`mcp_config.json`, `hooks.json`, `plugins`, `plugins.json`, `sidecars` or
`sidecars.json` (#243).

- It looks in the run's folder, in each `read_dirs` folder and in every folder
  above them, up to your home folder, which is left out. It does not stop at
  the repository, because a planted `.git` could hide files. So a file above
  your repositories counts too, even where agy would not load it.
- A file counts by being there. Its content is not read, so an empty file is
  refused as well, and so is a link or folder that cannot be looked up.
- It looks at admission and again right before every launch.
- The rule is the same for every role and for `child_mcp: "inherit"`.

To allow a checkout, list it in
[`trusted_folders`](config.md#trusted_folders).

Not covered:

- a file that appears between the last look and agy's own reading, or that an
  `implement` run writes itself while agy runs;
- a program that a custom agent definition (`.agents/agents`) might start: not
  tested;
- other file names in a later agy version. The names were checked on 1.6.4;
- agy's own helper commands (version, handshake, lists, usage), which are not
  checked first. On 1.6.4 they start nothing from a checkout.

An agy ACP run whose `child_mcp` is not empty warns `mcp_discovery_failed`
when `agy mcp list` or a trusted checkout's `mcp_config.json` can't be read at
start. The run goes on, but every eager tool (`mcp_<server>_<tool>`) is denied,
and a denied request fails the run. Run `agy mcp list` in the run's folder to
see the cause.

#### Per-tool rules (`child_mcp_tools`, #114)

A role's `child_mcp_tools` narrows a listed server to some of its tools. A
rule only narrows: it can't add a server, and a run whose backend can't
enforce it is refused with `tool_rules_unenforced`.

| Backend | How |
| --- | --- |
| Claude | a `PreToolUse` hook on `mcp__.*`, carrying the rules in its command. It blocks a refused call, and fails closed on any input it can't read |
| Codex (app-server) | the servers' tools are discovered first, by one app-server in the run's own launch context, and only the allowed ones are written to `enabled_tools`. Before the first turn the same walk of the thread's own inventory checks that list and the allow-list (#146) |
| Codex (exec mode, or a profile) | refused: exec mode has no thread to check |
| agy (ACP) | each `call_mcp_tool` permission request is checked by its `ToolName`; a ruled server's call without one is refused |
| agy (`transport: "print"`) | refused: deny rules can't express an allow list |

- **Codex hides tools** instead of refusing calls: the model never sees a
  tool outside the list, so there is no `tool_denied` event. The
  `tool_rules` event records the exact list each server got.
- **Version rule.** Rules need a verified backend version, and
  `allow_unverified` doesn't cover them: an unverified version is refused
  with `tool_rules_unverified`. Claude also needs 2.1.295 or later, which
  added the hook input and `onFailure: "block"` the gate relies on.
- **Claude's gate checks its rules itself**, on every call, and blocks on
  anything it doesn't know: an unknown key, an empty list or a pattern the
  config would refuse.
- **Codex's residual limit.** A reported server outside the allow-list now
  fails the run (#146). An environment registration that the thread-scoped
  `mcpServerStatus/list` doesn't report stays outside what agent-mcp can see.
  A plugin-provided server can't be disabled by agent-mcp: allow it or remove
  it. The unexpected names go to `debug.log` only. A server agent-mcp
  disabled passes only while Codex reports it as `"disabled"` (Codex 0.178).
- **Claude's record.** The enforcement is the hook, which the run can't
  rewrite: the rules travel only in the settings passed at launch. The
  `tool_denied` record is read from the blocked call's result, which must
  carry a per-run nonce, so a tool could forge one only by returning that
  nonce.

### Web access (#204)

`roles.<role>.claude.web` and `roles.<role>.codex.web` turn the provider's
own web tools on or off. A run with web access can send what it reads to
outside servers, for example inside a search or a URL, and a web page can
carry instructions aimed at the agent. Set it to `false` for roles that read
private code and do not need the web: Codex searches it by default.

- Only your config sets it, never a run request or a project file. A caller
  picks the role, so it picks among the access you gave your roles.
- It covers the provider's web tools only: Codex `web_search`, and Claude
  `WebSearch` and `WebFetch`. Connectors, child MCP servers and a shell with
  network access have their own settings.

### Images (#207)

`images` sends files to the provider. agent-mcp reads each file once, checks
what it opened, and sends those bytes, so a file cannot be swapped in between.
Protected paths and credential locations are refused, as for `read_dirs`, and
so is a file with a second hard link, which could be a protected file under
another name. The first bytes must be those of an image: that stops a mistake,
such as naming a key file, not a file made to look like an image. The content
stays in memory: agent-mcp does not write it to the run's record, events or
debug log. What the agent answers is kept as always, also if it repeats it.
Text inside an image can carry instructions aimed at the agent.

### 6. Delegation depth

Each child gets `AGENT_MCP_DEPTH` one higher than its server. `run_start` is
refused at `max_depth` (default 2), whatever the allowlist says.

Codex does not pass its environment to MCP servers. agent-mcp therefore sets
the depth, `AGENT_MCP_CONFIG`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and
`XDG_DATA_HOME` on its own entry in Codex's MCP list; except for the depth, a
name in the entry's own `env` keeps its value. It knows the entry by its name
(`agent-mcp` or `agent_mcp`) or by `agent-mcp` in its command or arguments. A
server that Codex starts through any other entry begins at depth 0, without
your overlay, unless that entry passes the variables itself.

A child that can run commands can also remove `AGENT_MCP_DEPTH` and start
`agent-mcp` again at depth 0. The depth limit stops accidental recursion, not
a program that runs as you and works around it.

`max_depth` counts agent-mcp runs only. A backend's own sub-agents are governed
by the role's `allow_delegate` (#145):

| Backend | Without `allow_delegate` |
| --- | --- |
| Claude | the subagent tool is kept out of the run (prevented) |
| Codex | `multi_agent` and `multi_agent_v2` are disabled on both transports (prevented) |
| agy (ACP) | a call to `invoke_subagent`, `run_workflow` or `swarm` is detected after the fact and fails the run (`denied_actions`, reason `delegation`); image generation on `implement` is allowed |
| agy (`transport: "print"`) | not covered |

With `allow_delegate`, Codex's sub-agents show as `subagent` events on the
app-server transport; exec mode reports none. Their own tool calls are not
reported, and usage reported on a sub-agent's own thread is not added to the
run.

### 7. Guards

Configured guards must be present before `implement` starts, and a configured
guard probe must have passed for the current version. Coder markers let your
own hooks recognise a child. Public defaults configure no guards, and
`doctor` says so.

### 8. Verdict

A run succeeds only if all of these hold:

- the process exited 0 and the backend reported success;
- nothing was denied, with the one exception below, and the answer isn't empty;
- in a git repository, the branch and HEAD are unchanged;
- `implement`: the content changed and **nothing is staged**;
- `review` and `ask`: neither the content nor the staged state changed.

Outside git the workspace checks are skipped and the verdict says
`workspace_unverified`.

The exception: in a Claude `implement` run, a `Read` that one of your own Claude
Code hooks refused doesn't fail the run, for example a hook that asks for a large
file to be read in parts. Claude Code itself has to report that a hook refused
it, and the path must not be a credential path or in a known folder for runtime
secrets, such as `/run/secrets`. The refusal is still logged and listed in `denials`. If a hook of
yours protects a file and such a run should fail, add the path to
`extra_credential_paths`. The path is compared as Claude wrote it, so also add any
symlink that leads to the file.

### 9. Retry and limits

One retry, only for a configured transient error. A wall-clock timeout per run
(default 1200 s), at most 4 concurrent runs per
server process (`policy.max_concurrent_runs`), and cancellation of the whole
process group: a graceful stop, then SIGTERM, then SIGKILL after 10 s.

### 10. Output hygiene

Tool results carry fixed codes instead of backend error text, and never
environment values, raw config, stderr or transcripts. Transcripts are only in
the events resource. The prompt is not stored in run metadata as a field. A
child's structured output that repeats a prompt of 32 characters or more has
it replaced with `[redacted]`; a shorter prompt, and any prompt text that
happens to appear in a changed file's path or a session id, is kept as is
(#59). A refusal
record holds metadata only: no prompt, environment or config. A validated tool
name is the only child-supplied value in status events. The `final` and `diff`
resources, like the events resource, hold child and worktree content: the diff
is stored with mode 0600 in the private run directory and is never put in a
tool reply. Pruning deletes only run directories it can prove are old,
finished runs of the store: never a symlink, an unknown name or a running run.
It also deletes batch records whose member runs have all finished or are
gone, and config previews more than an hour old. It reads those only from
real directories in the store, and deletes only files that parse as its own
records (#59). Only a server at depth 0 prunes: one that a child started may
have loaded another `retain_days`, so with any other `AGENT_MCP_DEPTH`, a
malformed one too, it deletes nothing. A server that does prune writes the
number of runs and batches it removed to stderr. A child that removes the
variable counts as depth 0 (section 6).

The debug log (#67), `debug.log` in the state directory, holds the cause of
each exception a run drops: admission and refusal-record failures (the
`preflight_failed` reply), lost record writes and event lines, adapter
throws and chained-review failures. Each entry has a time, a fixed site
name, the run id and the exception's class and message, cut at 4096
characters. A value that isn't an `Error` is logged by type only. It never
holds a stack, an answer or the request; a run's prompt of 32 characters or
more is replaced with `[redacted]` wherever an exception message repeats
it, and a shorter one is kept, as for structured output. Two servers
rotating the log at the same moment can lose one older generation. The file is `0600` and is
created without following a symlink or writing into a FIFO. At 1 MiB it is
rotated to `debug.log.1`, so at most about 2 MiB is kept. No tool reply,
resource or `doctor` line reads it. Only `agent-mcp runs why`, run by the
owner, prints it.

## Credential paths

Children are kept from the files in `policy.credential_paths` (31 defaults:
SSH, cloud, Git, registry (npm, PyPI, Cargo), sops age keys, 1Password's CLI,
`pass`, desktop keyrings, rclone, Terraform, `glab`, the three agents' own
logins and agy's six settings paths, `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/config.json`,
`hooks.json`, `mcp_config.json`, `hooks/` and `plugins/`; `~/.gemini/config/skills`
is left out because it is agy's default skill folder, #149) plus
`policy.extra_credential_paths` and any project `credential_paths` (#88).
How far depends on the backend, and `agents_list` and `doctor` report it:

| Backend | How | Reported | Gap |
| --- | --- | --- | --- |
| Claude | `permissions.deny` in the generated settings: `Read` and `Edit` on `//<path>`, which cover everything under it; a `Read` deny also blocks Write, and `Edit` covers NotebookEdit. `[` and `]` in a path are escaped; a path with a backslash, a control character or white space at the end cannot be written as a rule, so the run is refused | `partial` | a shell command such as `cat ~/.ssh/id` isn't covered by those rules |
| Codex | a named permission profile (`default_permissions`) extending `:read-only` or `:workspace`, with each path set to `deny`, in place of the sandbox mode | `partial` | a blocked read emits no event, so it never reaches `denied_actions`; `danger-full-access` can't carry the profile (`unenforced`); checked on codex-cli 0.175 |
| agy (ACP) | with a passed ACP probe for the installed version (see [permissions by kind](#4-permissions-by-kind)), a read outside the workspace raises a permission request that agent-mcp denies; an `implement` shell command naming a credential path (expanded, `~`, `~user`, `$HOME` or `${HOME}`) is denied, and so is one naming agy's settings paths under the child's HOME, built in even with `credential_paths: []` (#149); `review` and `ask` deny every command | `partial` | a direct read of a credential path inside the workspace raises no request; a path the command builds itself, for example from another variable, is not caught (see below) |
| agy (`transport: "print"`) | none | `unenforced` | everything |

Denials go into `denied_actions` by tool name only; no event names a path
outside the workspace.

On ACP, the check on agy's shell commands also resolves each word: relative paths,
`..`, symlinks and `name=path` words, from the command's working directory. It
reads text and does not run a shell. A path built by the command itself, from
another variable, a `cd`, a script or a pattern such as `*`, is not seen. `~user`
counts as the home folder for the login name and for the folder's own name. agy
1.6.2 does not report a working directory, so the run's `cwd` is used.
The check also matches a path as plain text, so a command naming a folder that
only starts like an entry is denied too, such as `~/.config/opencode` for
`~/.config/op`.

A tool that needs one of these files fails in a child: a Cargo build that needs a
private registry's token, as `npm` with a token in `~/.npmrc`. An explicit
`credential_paths` replaces the whole list and gets none of the defaults; add
paths of your own, such as `/run/secrets`, with `extra_credential_paths`.

`.env` files in the workspace stay readable. `credential_paths: []` turns
the feature off.

## agy settings

agy reads its settings from the owner's `~/.gemini`: `antigravity-cli/settings.json`
and `config/` (`config.json`, `hooks.json`, `mcp_config.json`, `hooks/`, `plugins/`,
`skills/`). The child shares them, and agy writes files without asking (#149):

- A command naming one of them is denied, so a shell edit is prevented. So is one
  with a word that is exactly `~/.gemini`, `~/.gemini/config` or
  `~/.gemini/antigravity-cli`, such as `rm -rf ~/.gemini/config`; other paths below
  them, such as `~/.gemini/config/skills/x`, are allowed. A pattern such as
  `~/.gemini/*`, or one of these three folders inside a quoted script
  (`sh -c '…'`), is still not seen.
- Any other change (agy's own file tools included) is detected after the run:
  agent-mcp fingerprints those files and the listings of `hooks/`, `plugins/` and
  `skills/` before the run and compares them after. A change fails the run with
  `agy_settings_changed` and a warning naming the file; check that file. agent-mcp
  never restores it, and the run is never retried.
- A listing is bounded to 2,000 entries and a file to 16 MiB. Past that a change
  cannot be ruled out, so the run is refused before its agy launch, with reason
  `unsupported` and `agy settings too large to verify: <name>`. Remove or move
  entries out of that folder (or shrink that file) until it is within the bound. A
  folder that grows past it during the run fails with `agy_settings_changed`.
  A doctor probe refused this way says `agy_settings_too_large` and is not recorded;
  run it again after the fix.
  Symlinked folders are followed and their entries count, so a re-pointed link or an
  edit inside a linked skill is seen.
- The comparison runs again after agent-mcp has stopped the run's process group,
  and on a start that fails after agy's agent or MCP server discovery ran. So a
  cancelled or timed-out run, a process agy left in its group, and that
  discovery are covered. A cancelled or timed-out run keeps its state, with
  `error` and reason `agy_settings_changed` (#159).
- If agent-mcp cannot confirm that no process of the group is left, the run's log
  says `cleanup_unverified` and a later write is not seen. Not covered: a process
  that left the group, a run still going when the server exits, and agy commands
  run before the run's first fingerprint (probes, an implement run's version and
  handshake rechecks) (#159).
- Plan mode writes `implementation_plan.md` under
  `~/.gemini/antigravity-cli/brain/`, outside the workspace; that folder is not
  watched.

## agy image work

- **Guard allowlist** (not part of agent-mcp; public defaults configure no
  guard). Only a host that installs the `nixos_config` coder-guard with
  `nixos_config#3602`, and has checked that agy's image subagent passes
  through it, enforces this. That guard `invoke_subagent` only for a single case-folded `TypeName` equal to
  `image-generator`, `generate_image` with checked `ImagePaths` and
  `ImageName`, and the reply tool; denies everything else.
- **Copy rules** (`src/backends/agy-acp.ts`):
  - **Trigger:** an `implement` run on `acp` where during the current turn an
    `invoke_subagent` call with `rawInput.TypeName === "image-generator"`
    reaches `completed` for this run's `sessionId` (matching full `toolCallId`
    and `sessionId`). `review`, `ask` and `print` runs never copy.
  - **Candidates:** regular files directly in
    `$HOME/.gemini/antigravity-cli/brain/<sessionId>/` (the child's `HOME`) with mtime at or after the turn start and a name matching
    `^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(png|jpe?g)$`.
  - **Held directories:** `sessionId` must match `^[0-9a-f-]{36}$`; the
    brain root's `realpath` and session folder are opened with `O_DIRECTORY`
    and `O_NOFOLLOW` (with `fstat` `dev`/`ino` checks) and children are reached
    through `/proc/self/fd/<fd>/<name>`. Without `/proc/self/fd`, nothing is
    copied and a warning is emitted.
  - **Session lock:** `agy-image-sessions/<sessionId>` in the state directory
    is held with `O_CREAT|O_EXCL` for the turn; a second concurrent run on the
    same session skips copying and emits a warning. The lock does not stop
    the second run's agy from writing into the shared folder, so the holder
    can copy an image the other run made.
  - **Source and destination checks:** sources are opened with
    `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` (regular file, link count 1, PNG or JPEG
    magic bytes, at most 20 MB). The worktree root is verified against `cwd`
    `dev`/`ino`, `agy-images/` is opened with `O_DIRECTORY|O_NOFOLLOW`, and
    targets are created with `O_CREAT|O_EXCL|O_NOFOLLOW` (verified and unlinked
    on mismatch). If `git check-ignore -q -- agy-images/<file>` is true, a
    warning notes it will not appear in `changed_files`.
  - **Warnings only:** any refusal or copy error emits a `warning` event and
    never adds to `denied_actions`. An older image that is already in
    `agy-images/` was delivered by an earlier turn and gives no warning.

## Amendments from review

- **A1.** The MCP allowlist is enforced or the run is refused.
- **A2.** The baseline is content-sensitive, so a change to an already
  modified file is noticed.
- **A3.** Tool deadlines count from the request: 45 s of work plus a reserve.
- **A4.** `run_start` is always annotated as destructive.
- **A5.** The kind caps permissions, and a resumed session gets the current
  policy, not the one it started with. For agy on ACP, a read-only kind means
  plan mode with every shell command denied by permission answer (#87); on
  the print transport, plan mode with permission prompts skipped, backed by
  the workspace checks (#23). For Codex on the app server, the reply to
  `thread/start` and `thread/resume` is checked before the first turn (cwd,
  approval policy, sandbox type, network, writable roots); a mismatch fails
  the run with `effective_settings_mismatch` (#147).
  A resumed or forked session still holds everything the earlier session read,
  also in a narrower role or another worktree: resume or fork only a session
  whose content the new run may see (#202).
- **A6.** Runs belong to the server that started them. Only runs whose owner
  process is gone are reaped.

## The role contract

Every child is told, as system instructions where the backend allows it (agy:
at the start of the first turn), that it is a subagent and not the manager: do
only the given task; never stage, commit, push, deploy, switch branches,
restart services, garbage-collect or reboot; edit nothing outside the working
directory (nothing at all for `review` and `ask`); treat inherited manager
rules as not applying. This is an instruction, not an enforcement.

## Version gate

Each run is bound to the real file whose version passed the gate: an absolute
`binary` is resolved to one file, and a bare name is looked up on `PATH` again
at most every 5 seconds. Runs are refused on a version that is neither the
tested one nor probed. Every run checks that the same file (path and file
identity) is still in place right before it starts; `implement` also checks the
version again before each start and retry (#59). `allow_unverified` opens `review` and `ask`
only.

## Reloads and upgrades

- A config reload never makes policy looser than a restart with the same
  files would. An invalid file keeps the previous config.
- The staleness check resolves `agent-mcp` on the server's `PATH` only. It
  reports a stale server and never refuses a run because of it.
- A stale server keeps running its current runs and never exits by itself,
  under any client: reconnect the client to use the new version
  ([tools](tools.md), #80). Claude Code 2.1.337 and Codex 0.173.0 don't
  restart an exited stdio server.
- A child's leftover processes are stopped when its run ends normally,
  before the final snapshot (#59). This is best effort: on Linux, only when
  the process group's leader start time was recorded, so a reused process
  group id is never signalled. Elsewhere, or when the group can't be
  verified, the run records a `cleanup_unverified` event and the verdict is
  unchanged. Only the run's process group is stopped: a child that starts
  a new session (`setsid`, a double fork into another group) escapes it.
  The same cleanup, also best effort, follows each short-lived Codex
  app-server that serves a probe, a model listing, a quota read or tool
  discovery; it records no event.
- A leftover that keeps the backend's output open no longer holds the run:
  2 s after the backend exits, agent-mcp stops reading its output, records
  a `warning` event with the fixed text `output_held_open`, and the cleanup
  above stops the leftover (#63).

## Skills

Assigned skills are instructions, not code, and only come from trusted folders (`skills.folders`). The skill's folder and its `SKILL.md`, and the real paths they link to, must all lie under the real path of a trusted folder or under `/nix/store/`, where home-manager puts the owner's skills, and never inside a credential path. The file is checked again once opened, read with a 64 KiB bound, and refused unless it is valid UTF-8. A trusted folder that cannot be searched refuses the name instead of falling back to a later folder. Each role's `skills` allowlist limits which names a run may request. On Claude, the skill folder is granted read-only through `Read` allow rules in the per-run settings (no `--add-dir`), and an `Edit` deny on it blocks every editing tool, which holds in `bypassPermissions` too. Shell commands are not covered by these rules, the same limit as for credential paths. Skills assigned to the lightest Codex model may be ignored: `gpt-6-luna` at low effort did not follow developer instructions in testing.

## What is not protected

- **Your own global setup applies to children.** They load your global
  instructions, hooks, skills and user settings, as any session of yours would.
- **Project text can instruct the child.** `CLAUDE.md` and any other file of
  the checkout that the child reads can hold instructions aimed at it.
- **agy in a trusted folder.** In a folder you list in `trusted_folders`, agy
  runs the checkout's MCP servers, hooks and plugins as you, on read-only runs
  too. The [check for other folders](#agy-and-a-checkouts-own-commands) has
  gaps of its own.
- **Reading.** Apart from [credential paths](#credential-paths), within
  each backend's gaps, a child, read-only or not, can read any file your
  user can. `protected_paths` limits where a run starts, not what it can
  access.
- **Detection, not prevention.** The verdict notices staged changes, a moved
  HEAD or an edited workspace after the fact. It doesn't undo them, and it
  doesn't see ignored files, files outside the repository, pushes or network
  calls.
- **Read-only agy runs on the print transport can run any command.** They skip permission prompts,
  so a `review` or `ask` run on agy can write ignored files, files outside
  the repository, or anything when `cwd` is not a Git worktree, push, or call
  the network, without agent-mcp noticing. Edits to tracked or non-ignored
  files in a Git worktree fail the run but are not undone.
- **Backend enforcement.** Plan modes and sandboxes are the vendors'. Guards
  can have gaps.
- **Network.** agent-mcp restricts no network access.
- **Open questions.** Whether agy loads plugin MCP servers that it doesn't
  list (a non-empty allowlist would miss them; an empty one is covered);
  whether headless Claude denies allowlisted MCP tools.
- **The debug log** holds exception messages, which can name accounts or
  paths. It is private to your user and read only through the CLI.
- **Event logs** hold transcript and backend error text, which may include
  anything the child saw. They are private to your user. Before an event is
  written, agent-mcp replaces text that looks like a secret with
  `[redacted:<kind>]`: private keys (PEM, PGP and age), GitHub, GitLab, npm,
  Hugging Face, Stripe, Anthropic, OpenAI, Google (API keys and OAuth access
  tokens), AWS and Slack tokens, 1Password service account tokens, JWTs (after a
  hyphen, only if at most 512 letters, digits, `_` and `-` come before it),
  `Bearer` values, `Basic` values after `Authorization`, passwords in URLs
  (`https://user:password@host`, from 8 to 255 characters without a space, `"`,
  `/` or `@`, and not if it starts like a port: one to five digits and then `'`,
  `<`, `>`, `?`, `#` or `,`), and values assigned to keys such as `api_key`,
  `token`, `secret` or `password`, also with a prefix (`DB_PASSWORD`). An
  assigned value is recognised from 16 characters on, so a short password stays,
  and at most its first 4,096 characters are replaced.
  Streamed text is held back at least until a line is complete, at most 32,768
  characters, so a secret split over the pieces of one message is found; one
  split over two messages, or by a tool call between them, is not. A server that
  is killed outright loses the text it still holds from the log. The child's answer is kept as
  written; a match there adds the warning `secret_pattern_in_answer: <kinds>`
  to the log. Patterns can miss a secret in another shape, and logs written
  before this change are not rewritten (#174).
- **Crashes.** If the server is killed outright, children keep running until
  the next server start reaps them (Linux only). A run whose process group was
  not recorded yet is found by `AGENT_MCP_RUN_ID` in the environment of its
  processes. Helper commands such as `codex mcp list` run in the server's own
  session and never get it, so that session is not touched, and one that
  outlives a crash is not stopped. When the processes can't be shown to be gone, the run stays `running` and
  its worktree locked, and the next recovery pass looks again. Accepted gap: a
  backend that hides its environment from `/proc`, as a hardened binary can, is
  not seen then, and a run in its worktree may start beside it.
- **Same-user trust.** Anything running as your user can edit the config, the
  state directory or the backends.

## Vendor terms

See the [README](../README.md#vendor-terms).
