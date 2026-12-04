---
status: draft
issue: 28
spec: spec/2026-12-04-28-stale-self-heal.md
coders:
  1: claude   # independent of the other four roadmap items in flight (#36, #38, #39, #40): own branch and worktree, runs in parallel
  2: claude   # same worker, continues step 1 in its worktree
tiers:
  1: standard   # exit logic in serve() behind four conditions, with an in-process test harness
  2: light      # docs and changelog
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-04-28-stale-self-heal.md
  - src/server.ts
  - src/runs.ts                 # RunManager.busy()
  - test/server.test.ts
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Self-heal a stale server (A1 step 2)

Approved decisions: the precondition was tested live (Claude Code 2.1.336
restarts an exited stdio server on the next call and names itself
`claude-code`; Codex 0.173.0 answers `Transport closed`); the server never
refuses runs for being stale; it exits only for clients in
`RESPAWNING_CLIENTS = new Set(["claude-code"])`, only when stale, idle (no
tool call in progress, no active run) and through the existing `stop()`.

## Steps

1. **Exit when stale and idle** (`src/server.ts`, `src/runs.ts`).
   - `RunManager.busy(): boolean` returns `this.active.size > 0`
     (queued, running, cancelling and reviewing runs are all in `active`).
   - `createServer` (`src/server.ts:253`) records the client name after
     initialization: read `server.server.getClientVersion()?.name` (MCP SDK
     2.4.0) lazily when `maybeExit` runs, through a getter in `Context`.
   - Wrap every tool handler (the `tool(...)` helper in `createServer`) with
     an in-flight counter in `Context` (increment on entry, decrement in
     `finally`), then `setImmediate(() => context.maybeExit())`.
   - `serve()` (`src/server.ts:623`): `maybeExit()` calls the existing
     `stop()` when `stale()`, the client name is in `RESPAWNING_CLIENTS`,
     the in-flight counter is 0 and `!manager.busy()`; it writes one fixed
     stderr line first (`agent-mcp: stale and idle; exiting so the client
     starts the new build`). A `setInterval(maybeExit, staleTtlMs)` with
     `unref()` covers an idle session.
   - Make the exit function injectable (`ServeOptions.exit?`, default the
     current `process.exit`) so tests don't end the test process; reuse the
     existing `staleTtlMs` and `launcherName` options for the fake launcher.
   - Tests (`test/server.test.ts`, following the existing in-process `serve`
     tests and their fake launcher on PATH): stale + `claude-code` + idle →
     exit called once, after the reply; stale + another client name → never;
     stale + a running run (fake backend sleeping) → only after it ends; not
     stale → never; a slow tool call in flight delays it.
   - Check: `npm run check`.
   - Traps: never call `process.exit` directly from new code; `stop()` is
     idempotent and must stay the only exit path. Error text is fixed.
2. **Docs** (`docs/tools.md` stale-server section, `CHANGELOG.md`): Claude
   Code reconnects itself once the old server is idle; other clients still
   need `/mcp` → Reconnect; how to re-run the restart test.
   - Check: `npm run check` (docs link test).

## Tests

`npm run check` (all tests pass), `nix build`. Live after deploy: an idle
Claude Code session reaches the new build without `/mcp`.

## Rollback

Revert the merge commit; sessions go back to the hint only.

## Deviations

None yet.
