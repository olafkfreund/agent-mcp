---
status: approved
issue: 110
author: olafkfreund
---

# Intent: Assign skills to delegated runs, from any manager to any backend

## Problem

A delegated run can't be given a skill. Since #106 a Claude worker lacks the `Skill` tool. Turning it back on
costs about 5,072 tokens on every request (measured on Claude Code 2.1.346) and shows the worker all 73 of the
owner's skills, including manager-only ones (`handoff`, `second-opinion`, `schedule`, `agent-bus`). Codex and agy
workers have no shared way to receive a skill either.

Today a manager can only paste a skill's path into the prompt and hope the worker reads it. Nothing limits which
skills a worker may get, and nothing records it. A step whose goal depends on a procedure (`nixos-secrets`,
`clean-code`, a repo's own skill) therefore depends on the worker guessing it needs one.

The owner wants this to work in every direction. The manager can be Claude Code, Codex or agy; the delegated run
can be any of the three backends on any model the manager names.

## Proposed outcome

- **O1.** A `run_start` or `run_batch` request can name skills for the run, and the run's agent receives each
  named skill's instructions before it starts the task.
- **O2.** O1 works for every pair of caller and backend: a Claude Code, Codex or agy session calling agent-mcp,
  and a `claude`, `codex` or `agy` run on whatever model the request names.
- **O3.** A run that is allowed to delegate (`allow_delegate` with agent-mcp in its `child_mcp`) can name skills
  for its own runs the same way.
- **O4.** A run gets only skills its role allows in the owner's config. A name that is unknown, not allowed, or
  resolves outside the owner's trusted skill folders is refused before the run starts, with a reason.
- **O5.** The run record (`run_status`, `run_result`, `runs show`) lists the skills a run received.
- **O6.** A run that names no skills starts exactly as today: same prompt, same tokens.
- **O7.** The plan template, the `handoff` skill and the `second-opinion` skill can carry a step's skills, so a
  manager passes them without typing them by hand.

## Affected users and systems

- agent-mcp: `run_start` and `run_batch` input, run admission, the run record, config schema and docs.
- All three backends' task message; no backend loses or gains a tool.
- Managers in Claude Code, Codex and agy that use agent-mcp; their `handoff` and `second-opinion` skills live in
  nixos_config and change there (O7).
- p620 and razer after a release and a flake bump.

## Constraints

- Skill content is instructions, so names resolve only from folders the owner trusts, never from a path in the
  request or from repository content the owner has not allowed.
- No new tool in any agent's tool list, and no token cost for runs without skills (#106's savings stay).
- Must not let a skill widen a run: permission mode, `--tools`, sandbox, credential paths and the read-only rule
  for review and ask runs stay as they are.
- Existing configs keep loading; a role without a skill allowlist gets no skills.
- Out of scope: Claude's built-in `Skill` tool, and skill features that need the interactive runtime
  (`$ARGUMENTS`, commands run at load time, forked contexts). None of the owner's 73 skills use them today.

## Open questions

1. Which folders are trusted by default? Proposed: each backend's own skill folder (`~/.claude/skills`,
   `~/.codex/skills`, `~/.gemini/config/skills`) plus `~/.agents/skills`, and none from the repository unless the
   owner adds it.
2. May review and ask runs get skills? Proposed: yes, from the role's allowlist; skills don't change their
   read-only tools.
3. What size cap per run? Proposed: 64 KB of skill text in total; a larger request is refused.
4. How does a skill's extra files reach the run? Proposed: the task message names the skill's folder, and the
   run reads files from it with its own read tool. That folder is outside the worktree, so the spec must check
   each backend can read it.
