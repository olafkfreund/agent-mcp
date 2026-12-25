---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-codex.md
---

# Spec: the Codex adapter fails one run at a time, cleans up after itself and reports what happened

Line numbers are at 5b0a273. A throwaway prototype of the whole design passed `test/codex.test.ts`, `test/server.test.ts`,
`test/claude.test.ts`, `test/agy.test.ts`, `test/agy-acp.test.ts`, the two new manager tests, lint and both type checks, and
each new test failed on the old code. `test/runs.test.ts` was run only in part. Two points below were added after the
prototype and are not in it: the place of the two admission checks, and that a listing without models is not kept.

## Design

### Records that cannot be handled (O1)

- `launch()` (`src/backends/codex.ts:337`) gets `guarded(handle)`: the `try`/`catch` that now surrounds `receive()` (`:398-405`).
  It does nothing once a record was unhandled. `launch()` uses it for `receive()` and returns it.
- The approval write callback (`:600`) runs its deferred `completeTurn()` through `rpc.guarded()`. The other late callbacks are
  already safe: the approval timer passes a fixed text and `startTurn()`'s reply chain has a `catch`.
- `readLines()` (`:319`) counts the characters of the open line. Above 64 MiB it drops the line, calls a new `onTooLong`
  callback once and reads nothing more. `launch()` answers with `guarded(() => { throw new Error("backend output line too long"); })`,
  so the run fails like any other unhandled record. The count is taken before a part is kept, so the join at the end of the
  stream is covered as well.

### Leftovers of an inspection (O2)

`inspect()` (`:1079`) reads the leader's start time right after `connect()`, and after `rpc.closed` calls the existing
`stopGroup()` (`src/process-group.ts:37`) with 500 ms between SIGTERM and SIGKILL. Errors are ignored: the inspection's own
result stands. Without a leftover this costs one scan of `/proc`. The start time is read in the same turn of the event loop in
which `connect()` resolves, before Node can collect the child, so it belongs to the child; `stopGroup()` then refuses a
group whose leader id was reused (#159). As after a run, this is best effort: a process in another session escapes it.

### Tool discovery (O3)

`mcpOverrides()` (`:1057-1074`) first checks that every ruled server is listed, then opens one `inspect()` session and asks for
each server in turn. The time limit is the old one per server times the number of servers, so no start that passes today fails.
The checks of each row stay as they are, in the same words, and run after the session. `enabled_tools` overrides of earlier
servers are no longer passed to the discovery; the query for one server never needed them.

### exec usage and retries (O4, O5)

- exec usage becomes `{ input_tokens, output_tokens, total_tokens }` with the total as the sum, or nothing when either count is
  missing. Cached input is part of the input.
- App-server: an `error` notification with `willRetry: true` emits one `warning` with the text `backend_retrying` per turn, also during a
  compaction.
- exec: whether an `error` event is final is unknown when it arrives. Each becomes a `warning` with the text
  `backend_error_reported`, its message is kept, and one `error` event is written when the run has ended as failed. The
  run's `error` and the 401 classification do not change.

### Start limits (O6)

`initialize` gets 30 s. The reply to `thread/start`, `thread/resume` or `thread/fork` gets 300 s, because Codex starts MCP servers and
loads a long session before it answers. Either limit ends the run as failed with `backend_start_timeout`, a new fixed code in
`errorCode()` (`src/runs.ts:290`). It is not retried unless the owner lists it in `transient_errors`.

### Refusals before the start (O7)

- `capabilities(spec)` (`:1109`) answers `steer: false` for a native review, `output_schema: false` with a review target, and
  `resume: false` for an exec review without a schema. Without a spec nothing changes.
- `prepare()` (`src/runs.ts:903-906`) refuses with `output_schema_unsupported` or `resume_unsupported`, after the fork check,
  so a fork in exec mode keeps `fork_unsupported`. Claude and agy report `true` for both, so nothing changes for them. In a
  batch only the member concerned is refused. The checks in `start()` stay as a second line.
- `send()` also refuses a steer while the active turn is a native review (`NonSteerableTurnKind` in the pinned types).

### Sub-agents (O8)

A completed `subAgentActivity` item emits `{ type: "subagent", name, status }` with the agent's path and the kind, both through
`safeToolName()`. `collabAgentToolCall` joins the item types that emit `tool_call` and `tool_result`.

### Listing (O9)

- `RunManager.info(adapter)`, next to `quota()` and `version()` and in their shape, keeps a `describe()` result for 60 s, keyed by
  the binary's path and file identity. A failed listing is not kept, and neither is one without models: a backend that
  lists nothing while signed out must not look empty for a minute after the login. `describeBackend()` (`src/server.ts:353`)
  uses it. A config reload replaces the adapters, which drops the entry. `agent-mcp doctor` still asks `describe()` itself.
- Codex `probe()` waits for a `describe()` that is under way and uses its success; otherwise it opens its own session as today.

### Documentation of missing usage (O10)

`docs/adapters.md` and `docs/tools.md` say that a native Codex review records no usage and that the report shows this as fewer
`observed_runs`, and that the tokens of Codex sub-agents are not counted.

## Alternatives rejected

- `record()` in `src/runs.ts` catching its own errors as a backstop: no unguarded path is left in this adapter, and a second
  place that classifies the failure could hide the first.
- One start limit of 60 s for all requests: a slow MCP server or a long session would fail good runs.
- One 15 s limit for the shared discovery: a role with several slow servers would start to fail.
- Asking for all servers' tools at once in the discovery: untested against a real Codex, for little gain.
- A usage helper in `types.ts` for all backends: Claude and agy belong to another package, and one small function is enough here.
- Caching the probe: a login or logout would show late.
- One app-server for listing, quota and probe: the quota read may use another environment and folder, and the manager already
  keeps it for 60 s.
- Counting sub-agent tokens now: whether the parent's total already contains them is unknown, so it could count them twice.
- Accepting usage under a review's inner turn id: on a resumed session an update with a foreign id sets the baseline, so a wrong
  guess would misreport such runs.

## Risks

- A legitimate line over 64 MiB would now fail its run. None is known; the run says `backend_event_unhandled` and the debug
  log names the cause.
- A steer of an ordinary follow-up turn in a native review run works today and is refused after this change, because the
  capability belongs to the whole run.
- With several ruled servers and one that hangs, the refusal can take up to 15 s times the number of servers.
- That one Codex app-server answers the status request for several servers in turn is checked against the fake only; no
  recording holds it. If a real Codex did not, the start would be refused as `tool_rules_unenforced`, never run with looser rules:
  the row checks and the inventory check of the run's own thread are unchanged.
- The cleanup after an inspection signals a process group outside any run. Its safety rests on `stopGroup()`'s identity checks
  and on the start time being the child's own; no test here can show that a foreign group is never signalled.
- An owner who lists `backend_start_timeout` in `transient_errors` can get a second copy of a forked session: a fork whose reply
  timed out has no session id, and the retry rule of #202 skips a fork only when its session is known. No turn ran in the first copy.
- A model list can be up to a minute old in `agents_list`.
- Tool counts rise for runs with sub-agents.
- The shapes of live sub-agent activity, and whether a real Codex leaves processes behind, are not checked here.

## Verification

All with fake backends and temporary folders; no live provider.

- O1: a sink that throws on the event of a completion deferred behind a blocked approval reply; a line over a small limit; 70 MB
  without a newline through the real `launch()`.
- O2: the fake app-server starts a process that ignores SIGTERM; it is gone when `describe()` returns.
- O3: rules on two servers: two app-servers in total, both overrides right; all existing refusal tests of #114 unchanged.
- O4, O5: exec and app-server runs that retry and succeed, and an exec run that fails with only `error` events.
- O6: a fake that never answers `initialize`, and one that never answers `thread/start`.
- O7: the capability answers, a steer during a review, and admission with `dry_run` and without.
- O8: activity and collaboration items, one with an unsafe path.
- O9: the number of app-servers when probe and listing run together; the number of `describe()` calls with a set clock.
- O10: reading the documents.
