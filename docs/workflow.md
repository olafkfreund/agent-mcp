# The team workflow

This page shows one way to run a coding team on agent-mcp: who does what,
how tiers pick a model, how results are labelled, and where a person decides.
For each tool and setting, see [tools](tools.md) and [config](config.md).

## The loop

![A manager at a desk hands a card to a worker at a workbench, and a third figure inspects the finished card with a magnifying glass](images/loop.webp)

One task has one manager session. Everything else is a run the manager starts.

| Who | Does | Writes to the repository |
|---|---|---|
| Manager | Plans, reviews and commits | Yes |
| Worker | Implements one plan step, with `run_start` and `kind: implement` in a linked worktree | Only in its worktree |
| Reviewer | Reads the diff or plan, on a provider other than the implementer | No |

1. The manager writes a plan with small steps, each with a check.
2. A worker implements one step.
3. The manager reads the diff and reruns the check.
4. A reviewer on another provider reviews the diff.
5. The manager commits.

A manager with a shell need not poll: `agent-mcp runs wait <id>...` in the
background returns when the runs end, and its
[exit status](tools.md) tells success from failure.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
flowchart LR
  plan["Manager: plan with checks"] --> handoff["handoff: run_start, kind implement"]
  handoff --> worker["Worker run in its own worktree"]
  worker --> check["Manager reruns the step's check"]
  check -->|fails| triage["Triage, then label: model-fail, brief-fail or env-fail"]
  triage -->|model-fail: runs next, next rung| worker
  triage -->|env-fail: same rung| worker
  triage -->|brief-fail or routing_blocked| back["Back to the manager"]
  check -->|passes| label["Label the attempt pass"]
  label --> review["Diff review on another provider"]
  review --> commit["Manager commits"]
```

## Roles and models

agent-mcp has four roles. Each role binds a model to each backend.

| Role | Does | Claude | Codex | agy |
|---|---|---|---|---|
| `manager` | Plans, reviews, commits | `<claude-model>` | `<codex-model>` | `<agy-model>` |
| `reviewer` | Read-only reviews | `<claude-model>` | `<codex-model>` | `<agy-model>` |
| `worker` | Implements plan steps | `<claude-model>` | `<codex-model>` | `<agy-model>` |
| `explorer` | Looks things up | `<claude-model>` | `<codex-model>` | `<agy-model>` |

The placeholders are the ones in `examples/config.example.json`.
[Config](config.md#roles) describes every role setting.

**Example: the owner's table in December 2026.** Your models will differ.

| Role | Claude | Codex | agy |
|---|---|---|---|
| `manager` | `opus` (high) | `gpt-6.2-astra` (high) | `gemini-4-neon-high` |
| `reviewer` | `opus` (medium) | `gpt-6.2-astra` (medium) | `gemini-4-neon-medium` |
| `worker` | `sonnet` (medium) | `gpt-6.2-sol` (medium) | `gemini-4-hydrogen-medium` |
| `explorer` | `haiku` (low) | `gpt-6-luna` (low) | `gemini-4-hydrogen-low` |

## Tiers and routing

Each plan step gets a tier. The tier names a rung on the
[`routing`](config.md#routing) ladder through `routing.start`.

| Tier | Use it for |
|---|---|
| `light` | Mechanical edits and small documentation changes with a check |
| `standard` | Local new logic or routine changes with a regression check |
| `heavy` | Security, secrets, money, migration, concurrency or deployment changes |

A tiered handoff passes `tier` and `route: "<work class>[/<domain>]"`, with no
`model` or `effort`. agent-mcp then picks the rung. The pick rule, from
[tools](tools.md#routing):

> A `route` without `model` and `effort` picks a rung from route memory: the
> cheapest rung with at least two passes and more passes than model failures,
> one rung lower if that is untested. Without one it climbs above the highest
> rung that is too weak (two or more model failures and no more passes than
> failures), else it takes the tier's start rung, always raised to the floor.
> History goes below the start rung freely, but above it (or above a higher
> floor) only when a rung in between is too weak.

Floors stop a run from going too low. Set domain floors, in
`routing.floors.domains`, for risky work such as security, secrets and deploys.

Without `route` there is no automatic pick. The given pair is still checked
against any role, kind or tier floor that applies, and can be refused
(`below_floor`, `off_ladder`). Only a run that no floor covers is left as it
was.

## Labels and retries

Route memory holds only the manager's labels. A run that succeeded teaches
nothing until the manager labels it.

The manager reruns the step's check, then labels the attempt once:

```sh
agent-mcp runs label <id> --outcome pass
```

A failed attempt is triaged first. The class decides the label.

| Triage class | Label |
|---|---|
| Capability: the model could not do it | `model-fail` |
| Plan gap: the brief was wrong or incomplete | `brief-fail` |
| Environment or flaky check, out of quota or signed out | `env-fail` |

`model-fail` is refused on a run that ended out of quota or signed out.

Before a retry, ask for the next rung:

```sh
agent-mcp runs next <id>
```

A model failure climbs to the next different pair; a brief or environment
failure stays on the same rung. `runs next` answers `routing_blocked` after
three failures or two model failures. A `routing_blocked` answer or a
`brief-fail` returns the step to the manager.
There are at most three attempts per step. A retry passes `escalated_from`, so
agent-mcp can follow the task's attempts.

## Reviews

| Review | How | Use it for |
|---|---|---|
| Quick | `review_by` on an `implement` run chains a review on another backend | One worker's diff |
| Council | `run_batch` with `kind: review` asks two or more backends | A plan or diff that needs several opinions |

Plan and diff reviews run under a reviewer contract: a fixed set of rules for
what the reviewer reads and how it reports. See
[tools](tools.md#run_batch-batch_status-and-batch_cancel) for the batch fields.

Review output is advice. It never approves a plan, a diff or a merge. The
manager verifies each finding before acting on it.

## Gates stay with a person

agent-mcp approves nothing. A verdict says what a run did, not that you want it.

Keep the gates in the repository, where they have history:

1. **Intent:** why the change is needed. A person approves it.
2. **Spec:** what will be built. A person approves it.
3. **Plan:** the steps and their checks. A person approves it.

No implementation starts before the plan is approved. One example is the
owner's NixOS setup, which puts these rules in its `handoff` and
`second-opinion` skills.

## Watching cost

`runs report` counts finished runs. Always pass `--since`, as a UTC timestamp
ending in `Z`. Add `--by route` to group routed tasks instead.

```sh
agent-mcp runs report --since 2026-11-14T00:00:00Z
agent-mcp runs report --since 2026-11-14T00:00:00Z --by route
```

A 30-day sample, summed per backend. The source is:

```sh
agent-mcp runs report --since 2026-11-14T00:00:00Z --until 2026-12-14T15:51:26Z
```

| Backend | Runs | Verdict passed |
|---|---|---|
| Codex | 1,190 | 1,101 |
| Claude | 390 | 307 |
| agy | 367 | 244 |

"Passed" is the run's verdict. It is not a person's acceptance.

Token sums cover only runs that reported usage. Each token field has an
`observed_runs` count, so compare it with `runs` before you read a sum.
Runs from this version on include the attempt before a transient retry in their
totals; older records do not.
[Tools](tools.md#usage-reports) lists every column.

## Onboarding a teammate

Start with [getting started](onboarding.md), or let an agent do the setup with
[AGENTS.md](../AGENTS.md). The
[feature tour](showcase.md) shows each feature.

- [ ] Install the CLIs and use their subscription logins: `codex login`,
      `claude` and agy's sign-in.
- [ ] Share a config with `roles`, `routing.ladder`, `routing.start` and
      `routing.floors.domains`.
- [ ] Run `agent-mcp doctor`.
- [ ] If agy works in checkouts with their own agy MCP servers, hooks or
      plugins: decide which to trust, and list them in
      [`trusted_folders`](config.md#trusted_folders). Each teammate decides for
      their own machine.
- [ ] Register the server: `agent-mcp install <client> --print`, then
      `agent-mcp install <client> --yes`. For Claude Code, `install claude`
      only links the skills; register the server with
      `claude mcp add --scope user agent-mcp -- agent-mcp serve`.
- [ ] Add the `agent-mcp-delegate` and `agent-mcp-review` skills.
- [ ] Run a first `ask`, a first review and a first `implement`.
- [ ] Run a first routed task and label it.

Read [security](security.md) before you widen what a role may do.
