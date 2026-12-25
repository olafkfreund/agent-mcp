---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: the Codex adapter fails one run at a time, cleans up after itself and reports what happened

## Problem

A review of the Codex adapter found 14 confirmed points, all of low severity. Two pairs describe the same thing. Line numbers
are at 5b0a273; "reproduced" means with fake backends, never against a live Codex.

1. **One record can still end the server.** #224 made a record that agent-mcp cannot handle fail only its own run. Two paths
   escape that guard: a turn completion that waits for an approval reply is handled in a write callback
   (`src/backends/codex.ts:600`), and a line longer than V8's string limit throws while it is joined (`:323`). Before that the
   line grows in memory without a limit. The second path is shared by all three backends. Both reproduced. (gap-adapter-protocol-fuzz:0, codex:1)
2. **Short-lived app-servers leave processes behind.** The probe, the listing, the quota read and the tool discovery each start
   a Codex app-server outside any run. If it leaves a process running, nothing stops that process. Reproduced. (codex:0)
3. **Tool discovery starts one app-server per ruled server**, one after another, before the run itself starts. Reproduced. (codex:2)
4. **`codex exec` runs have no `total_tokens`.** The summary, the route label and the report show nothing for them. Reproduced. (codex:3, design:4)
5. **Reconnects are misreported.** The app-server path shows nothing while Codex retries; the exec path logs each attempt as an
   error, also when the run succeeds. Reproduced. (codex:7)
6. **A Codex that never answers holds its run until the run's own timeout** (20 minutes by default), and the result does not
   say that it never started. Reproduced. (codex:6)
7. **Capabilities promise what Codex refuses.** A steer during a native review is advertised, then answered
   `not_accepting_input`. A review target with an output schema, and an exec review of a resumed session, pass admission and the
   dry run and fail only when the run starts. Reproduced. (codex:4, design:3)
8. **Codex's own sub-agents are invisible** in a run whose role allows them: no events and no tool count. Reproduced with the
   pinned protocol's shapes. (codex:5)
9. **Every `agents_list` starts all listing processes again**: two or three app-servers for Codex, and agy's two listing commands. Both
   skills tell clients to call it before each delegation. Reproduced. (performance:7, server-api:11)
10. **A native Codex review reports no usage**, and no document says so. The recording of the tested version contains none.
    (gap-usage-accounting-e2e:2)

## Proposed outcome

- **O1.** A Codex record that cannot be handled after an approval reply, and an output line over the limit on any backend, fail only their own run, with `backend_event_unhandled`.
- **O2.** When a Codex probe, listing, quota read or tool discovery has ended, no process of its group is left running.
- **O3.** A start with tool rules on several MCP servers uses one discovery app-server, and refuses everything it refused before.
- **O4.** A `codex exec` run that reports input and output tokens also has `total_tokens`.
- **O5.** While Codex retries, the event log has a warning; it has an `error` event only when the run failed.
- **O6.** A Codex that does not answer its first requests ends the run as `backend_start_timeout`.
- **O7.** A combination that Codex can never run is refused at admission, dry run included, and a steer of a native review answers `unsupported`.
- **O8.** A run with `allow_delegate` shows its Codex sub-agents as events.
- **O9.** Two `agents_list` calls within a minute list each backend's models and agents once, and one call starts no app-server for the Codex probe alone while the listing runs.
- **O10.** The documentation says that a native Codex review records no usage, and that sub-agent tokens are not counted.

## Affected users and systems

Everyone who runs Codex through agent-mcp; for the line limit, Claude and agy too, because they share `launch()`; for the
listing, every backend. Clients see the new values `backend_start_timeout`, `output_schema_unsupported` and `resume_unsupported`.

## Constraints

- Protocol behaviour follows the generated types in `src/backends/codex-protocol/0.178` and the recorded fixtures. No live provider runs.
- Tool rules must stay as strict as they are: every check of a discovered row stays.
- Availability and login state in `agents_list` stay live.
- Text from the backend never becomes an event name or a warning text unchecked.
- Seven other packages change neighbouring code at the same time: changes stay local, and nothing is moved or reformatted.

## Open questions

None. They were settled in the spec; the owner approved all three stages in advance.
