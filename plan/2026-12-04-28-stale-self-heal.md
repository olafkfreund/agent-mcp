---
status: approved
issue: 28
spec: spec/2026-12-04-28-stale-self-heal.md
coders:
  1: claude   # independent of the other four roadmap items in flight (#36, #38, #39, #40): own branch and worktree, runs in parallel
  2: claude   # same worker, continues step 1 in its worktree
tiers:
  1: heavy      # process exit with calls, elicitations and run preparation in flight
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

## Plan review

Codex (gpt-6.2-astra) reviewed this draft: NOT READY, 5 findings, all
confirmed against the code. The rules below are part of the plan and
override the steps where they differ.

1. **A call counts until its final reply.** The in-flight counter covers a
   tool call from entry until a reply that is not `inputRequired`; a
   `config_apply` waiting for the owner's confirmation (legacy elicitation,
   `src/server.ts:265`, `:320`, `:482`) keeps the server busy until it is
   answered or abandoned.
2. **Run preparation counts as busy.** `RunManager.busy()` is true while any
   `prepare()` is in progress (a counter incremented on entry and
   decremented in its `finally`, after cleanup), including the preparations
   `followReview` starts, as well as while `active` is not empty.
3. **The exit boundary.** Once `stopping` is set, every tool (not only
   `run_start`) answers `server_exiting` at once. `stop()` then waits, within
   the existing shutdown budget, for in-flight calls to reply, and for
   `process.stdout` to flush (the write callback of an empty write) before
   `process.exit`. The stale log line is written inside the same one-time
   transition, so it appears once.
4. **Tests use the existing child-process harness** (`setup()` in
   `test/server.test.ts`, the stdout and real-exit pattern at
   `:583-601`), not an injected exit function: the harness gains a
   client-name option (default `"test"`) and captures stderr. Cases: stale +
   `claude-code` + idle → the child exits after the reply is on stdout;
   stale + `"test"` → it never exits; an idle timer alone triggers the exit
   (no further call); a pending `config_apply` confirmation across a timer
   tick delays the exit until answered; a `run_start` whose preparation is
   slow (a fake backend with a slow version lookup) delays it; a launcher
   that disappears after start is not stale.
5. **Live check restored:** on p620, with a Claude Code session idle about
   30 s after a deploy and no call in between, the next `agents_list` shows
   the new version and `server.stale: false`; `run_result` for a run
   finished before the exit works from the new server.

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

Steps 1 and 2 were implemented by a Claude worker (agent-mcp run 9ad72dcb,
Opus, heavy). Its run ended `denied_actions` because the guard blocked one
shell command that accidentally contained `git checkout -p`; nothing in it
ran. The manager verified the branch, HEAD and empty index, reran
`npm run check` (247 pass) and reviewed the diff before committing.

- No injectable exit function: the plan review's rule 4 (the child-process
  harness) replaces it.
- `test/fake-adapter.ts` gains a `versionDelayMs` option for the
  slow-preparation test; it was not in the file list.
- `serve()` reads the client name from the `McpServer` it keeps, at check
  time, instead of a getter in `Context`.
- "Not stale → never exits" has no test of its own: every test with the
  default client name and the disappearing-launcher test cover it.
- A client on the 2026-07-28 protocol answers a confirmation with a new
  request id; the server then stays busy until the `deadlineMs + 1 s` hold
  expires: cautious, not wrong. Claude Code uses the legacy flow.

Diff review (Codex gpt-6.2-astra, NOT READY, 5 findings, all confirmed and
fixed):

- `runs_list` while the server exits returns `{ runs: [], reason:
  "server_exiting" }` (its output schema gains `reason`), not an empty
  success.
- `stop()` flushes stdout only after the run manager has stopped and every
  in-flight reply is written, and again if a call answered meanwhile
  (bounded by the exit budget plus 500 ms).
- Resource reads (`run`, `run-final`, `run-diff`, `run-events`) count as
  calls in progress, so the server never exits in the middle of one. This
  extends the approved idle definition (tools and runs) to every request.
- A test of `RunManager.busy()` during a slow preparation with nothing
  accepted yet; it fails without the preparation counter.
- A Claude Code client's stale hint says the server restarts on the new
  build once idle, instead of asking for `/mcp` → Reconnect.
