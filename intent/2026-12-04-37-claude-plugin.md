---
status: draft
issue: 37
author: olafkfreund
---

# Intent: Complete the Claude plugin

## Problem

The Claude Code plugin (`plugins/claude/`) registers the server and brings
the three skills (`plugins/claude/skills` links to `skills/`). It has nothing
else. Everything about a run goes through the model or a separate terminal:

- **Seeing what runs.** To learn which runs are active, the model calls
  `runs_list` or `run_status`, a tool call and a model turn for a glance.
  There is no at-a-glance view, such as a status line, while working.
- **Runs that finished while you were away.** Runs keep going and are stored
  (`$XDG_STATE_HOME/agent-mcp/runs`, 702 runs on p620 today). Close or
  restart the session and the next one doesn't know a run finished; its
  result sits unread until someone asks.
- **Common actions by hand.** Checking, fetching or cancelling a run means
  asking the model in prose, or remembering the CLI (`agent-mcp runs show`).
  There is no `/agent-mcp:…` command. Cancelling has no CLI at all, and only
  the server that owns a run can stop it (`run_not_owned`).

The research roadmap (B4) and the Codex and workmux comparisons both name
this as daily friction.

## Proposed outcome

- **Slash commands:** `/agent-mcp:runs`, `/agent-mcp:status <id>`,
  `/agent-mcp:result <id>` and `/agent-mcp:cancel <id>`, so the common
  actions are one short command.
- **A SessionStart hook** that tells a new session, in a few fixed-format
  lines, which runs finished since the last session in this project, with
  their id, backend, kind and state, so their results get read.
- **A status-line view:** a CLI command that prints one short line such as
  `agent-mcp: 2 running, 1 reviewing`, fast enough to run on every
  refresh, plus a documented snippet to put it in a status line.
- Plugin users get all of it by installing the plugin; nothing changes for
  anyone who doesn't.

## Affected users and systems

- agent-mcp: `plugins/claude/` (commands, hooks), `src/commands.ts` and
  `src/cli.ts` (the short and since-last-session listings), `src/runs.ts`
  (a cheap read of active runs), docs (`docs/install.md`, `docs/tools.md`).
- Plugin users on any host. On p620, razer and p510, agent-mcp is
  registered by `agent-mcp install claude` and its skills come from
  nixos_config, so the plugin isn't installed there today.
- nixos_config, if our hosts are to get the hook and status line.

## Constraints

- **No child output in hooks or the status line.** A SessionStart hook's
  output enters the model's context, and child text is untrusted (security
  §10): only fixed fields (id, backend, kind, state, reason code, age).
  Never prompts, answers, paths from caller input or events.
- **Cheap.** A status line runs on every refresh. Reading 700 run
  directories each time is too slow; the active view must touch only what
  it needs.
- **Cancel stays with the owning server.** A command can't bypass
  `run_not_owned`; it either goes through this session's server or says
  why it can't.
- **No duplicate skills.** `docs/install.md:276` already warns that the
  plugin plus `agent-mcp install claude` shows each skill twice.
- **Backward compatible.** The plugin manifest and existing install paths
  keep working.

## Open questions

Each has a suggested answer; approving the intent as written accepts them.

1. **How the slash commands work.** Claude Code commands are prompts; a
   `!`-line runs a shell command and puts its output in the prompt.
   *Suggested:* `runs`, `status` and `result` run the CLI (works for runs
   any server started, short fixed output); `cancel` asks the model to call
   `run_cancel`, because only the owning server can stop a run.
2. **What "finished while away" means.** *Suggested:* runs that reached a
   final state after the previous session's start in the same project
   (`request.cwd` inside the project directory, including worktrees made
   from it), newest first, at most 5, with a marker file per project under
   agent-mcp's state directory. No marker yet: list nothing, only set it.
3. **The status line.** Plugins can't set Claude Code's status line.
   *Suggested:* add `agent-mcp runs --active --short` and document a
   one-line snippet; the owner wires it in.
4. **Our own hosts.** *Suggested:* the nixos_config deploy PR adds the
   SessionStart hook and the status-line segment through home-manager,
   without installing the plugin (its server and skills are already
   managed there).
5. **The codelegate "notice line"** (a run you started finished, appended
   to the next agent-mcp tool reply). *Suggested:* leave it to
   notifications (#40); this item stays in the plugin and the CLI.
