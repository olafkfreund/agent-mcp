---
status: draft
issue: 38
author: olafkfreund
---

# Intent: Control knobs

## Problem

Every `run_start` must name a `backend`, even when the caller always uses the
same one for a kind of work, and `wait_s` is always 20 unless passed.
Concurrency has one global cap (`policy.max_concurrent_runs`, default 4): a
burst of Claude runs can take every slot, and there is no way to say "at most
one Codex run at a time" to protect a quota. And policy is global: a project
that needs a stricter rule (more protected paths, a shorter timeout, a
backend switched off) can't say so for itself.

## Proposed outcome

- **Defaults:** the owner's config can name a default backend per kind and
  per role, and a default `wait_s`, so `backend` becomes optional.
- **Concurrency per backend and per role:** extra caps under the global
  one; a capped run waits without blocking runs for other backends.
- **Per-project policy:** a `.agent-mcp.json` at a repository's top level can
  only tighten policy, field by field.
- Callers that pass everything keep today's behaviour.

`on_finish` moves to #40 (notifications), which owns it.

## Affected users and systems

- agent-mcp: `src/config.ts`, `schema/config.schema.json`,
  `src/configure.ts` (loosening rules), `src/runs.ts` (`runRequestSchema`,
  `prepare`, `drain`), `src/server.ts` (the `run_start` schema and the agy
  1000-byte budget), docs and skills.
- Callers and skills that always pass `backend` keep working.
- p620, razer and p510 after deploy.

## Constraints

- **A repository can never loosen anything.** The per-project file only adds
  protected paths and branches, lowers limits, or disables backends. It never
  supplies commands, hooks, binaries, `extra_env`, models or `on_finish`;
  unknown or loosening keys are refused with a fixed reason.
- **The run record names the backend actually used**, so `runs_list`, usage
  reports and verdicts stay unambiguous.
- **No head-of-line blocking:** a run waiting for a per-backend slot doesn't
  stop others from starting.
- **Schema budget:** `run_start` is at 990 of the 1000 bytes agy accepts.
- **Error text** never echoes input (security §10).

## Open questions

Each has a suggested answer; approving the intent as written accepts them.

1. **One item or two.** *Suggested:* two PRs under this issue: (a) defaults
   and concurrency, (b) per-project policy, each with its own spec and plan.
   (b) is a trust boundary and deserves its own review.
2. **Default backend lookup.** *Suggested:* the request, then
   `defaults.roles.<role>`, then `defaults.kinds.<kind>`; none →
   `backend_required`.
3. **Per-project fields.** *Suggested:* `protected_paths` and
   `protected_branches` (added to the owner's), `max_timeout_s`,
   `max_concurrent_runs` and `max_depth` (only lower), and
   `backends.<id>.enabled: false`. Nothing else.
4. **Where the file is read.** *Suggested:* only at the git top level of the
   run's `cwd` (for a created worktree, of its source checkout), read fresh
   for each run, and ignored outside a git work tree.
