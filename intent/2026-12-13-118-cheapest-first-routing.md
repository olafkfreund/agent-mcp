---
status: approved
issue: 118
author: olafkfreund
---

# Intent: Cheapest-first routing for delegated runs

## Problem

A delegated run starts on whatever model the manager writes into the plan's `tiers:`, chosen by judgment at
planning time. Nothing tells the manager that a cheaper model has passed the same kind of work before, so steps
start a tier too high "to be safe", and the manager itself runs on opus/high. The escalation ladder in the
`handoff` skill (effort up, classify the failure, tier up) exists only as prose, and so do the floors that keep
reviews and security work off weak models. Nothing stops a reviewer from running on a light model.

blauwtje/bossy (reviewed 2026-12-13) shows the pattern: an 8-rung ladder of model and effort, a pick from logged
outcomes (the cheapest rung with at least two passes and more passes than fails, probing one rung lower when it is
untested), one rung up per model failure, a stop after 3 failures or 2 model failures, and floors enforced by a
hook. Its own numbers are thin (3 tasks; the Opus fallback was never exercised; Sonnet alone was 9% cheaper), so
we adopt the mechanism and measure it ourselves rather than trust its savings figure.

agent-mcp already stores `tier`, `model`, `effort`, `escalated_from` and the verdict for each run, and
`runs report` groups them by backend, model and tier. Because every delegation to Claude, Codex and agy goes
through agent-mcp, it is the one place where route memory and floors work for all three providers.

## Proposed outcome

- **O1.** The owner's config holds one ladder of rungs from cheapest to dearest, and each rung names a model and
  effort per backend (Claude, Codex, agy). Renaming a model is a config change, not a code change.
- **O2.** A run can carry what kind of work it was (a work class and a domain) and, after verification, why it
  failed (model, brief or environment). Old records and older clients keep working.
- **O3.** Given a work class, a domain and a backend, agent-mcp returns a starting rung for that backend: the
  cheapest rung with at least two passes and more passes than fails in the last 90 days, one rung lower if that
  rung is untested, and a configured default when there is no history.
- **O4.** After a failed run, agent-mcp returns the next rung: the same rung for a brief or environment failure,
  one rung up for a model failure, and a stop after 3 failures or 2 model failures for the same task.
- **O5.** `run_start` refuses a run whose model and effort sit below the floor for its role, tier or domain (for
  example a reviewer, a `heavy` tier, or security and data work), and the refusal names the floor and the reason.
- **O6.** Only runs the manager has verified count as passes in route memory; a run that merely `succeeded`
  or an unlabeled old run never lowers a pick. Token counts never steer the pick, so a run without usage data
  counts by its label alone.
- **O7.** `runs report` shows, per work class, the rung runs started on and the rung they passed on, so the owner
  can see whether cheapest-first saves money before widening it.

## Affected users and systems

- agent-mcp: run store and schemas (`src/runs.ts`, `src/run-schemas.ts`), config (`docs/config.md`), CLI
  (`src/commands.ts`), report (`src/report.ts`), MCP tool schemas (`src/server.ts`).
- Managers in Claude Code, Codex and agy that delegate through agent-mcp.
- Follow-up outside this repo (NixOS config): the managed CLAUDE.md role table (manager on opus/medium,
  implementation in a fresh Sonnet session, gating the diff review) and the `handoff` skill calling the pick.

## Constraints

- No new dependency. Add no MCP tool (there are eleven today, `src/server.ts:487-618`) unless the spec shows a
  new one is worth its per-request tokens. New `run_start` fields stay plain: agy drops a tool whose schema
  uses patterns it can't parse or exceeds its declaration budget (`src/server.ts:189-203`, #17, #112).
- The floor applies to the model and effort a run actually gets, after defaults and overrides, on every path
  that starts a run: `run_start`, `run_batch` and chained `review_by` reviews.
- Route memory must outlive run pruning: `policy.retain_days` defaults to 30 (`src/config.ts:121`) while the
  pick looks back 90 days.
- A refused run must not break `runs report`, which throws on a terminal run without a model
  (`src/report.ts:53`).
- The pick is advice to the manager; the manager can override it, and an override is recorded.
- Floors are never lowered by history: memory can only choose at or above the floor.
- Spec, plan and review work keeps the judgment floor (opus/medium or the Codex and agy equivalents).
- Old run records without the new fields still read and report.

## Findings from Codex and agy (read-only asks, 2026-12-13)

Both read this intent, the bossy clone, the managed policy and the `handoff` skill. Checked against the source:

- Codex native review (`review/start`) takes no effort (`src/backends/codex.ts:464`), so a reviewer's effort
  floor isn't applied there today. Codex reports tokens but no dollar cost; app-server totals are per thread,
  so a resumed attempt needs a delta (`src/backends/codex.ts:428`, `:605`).
- agy names carry the effort (`gemini-4-hydrogen-low`); its rungs need an optional effort, and several rungs
  can map to the same agy pair, so "next rung" must mean the next *different* pair. agy-acp records missing
  usage as 0 tokens (`src/backends/agy-acp.ts:360`), which would look like a free run.
- No backend reports dollars (`src/backends/types.ts:115`), so the pick orders by ladder position, with
  tokens as a secondary signal.
- Proposed Codex ladder: luna low → luna medium → sol medium → sol high → astra medium → astra high, which keeps
  the managed light, standard, reviewer and heavy anchors.

## Open questions

1. How the pick reaches a run: a CLI command the manager calls (`runs pick`), a `tier: "auto"` value that
   `run_start` resolves itself, or both. *Codex and agy both say both, from one resolver: `auto` in `run_start`
   for agy and Codex managers (no extra shell turn or ACP permission prompt), `runs pick` and `dry_run` to
   explain a pick.*
2. Who records the failure cause: the manager after checking the diff (a new `runs label` command or a field on
   the retry's `run_start`), or a classifier run as the `handoff` skill does today. *Both say the manager
   labels each attempt; Codex keeps the classifier for unclear cases.*
3. Whether a floor refusal is a hard error or a warning with an explicit override field. *Both say a hard
   error with no per-run override; exceptions live in the owner's config, like `allowed_models`.*
4. agy has fewer model sizes than Claude and Codex; how its rungs map where it has no equivalent. *Both say
   allow sparse or repeated mappings, skip a repeated pair when climbing, and refuse when no pair meets the
   floor.*
5. Whether to keep a separate compact route-memory log (survives pruning) or raise run retention to 90 days.
6. Whether to fix Codex native review effort and agy's zero-usage reporting here or in their own issues.
