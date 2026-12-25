---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: the MCP surface tells callers the truth, and tells it cheaply

One of eight packages from the deep dive of 2026-12-25. This one is the MCP surface: tool replies, polling, notices and the
configuration tools. All line numbers are at 5b0a273. The ids in brackets are the work items of the deep dive.

## Problem

1. **A cancelled call swallows finish notices** (server-api:0). The SDK drops the reply of a cancelled call, but the server
   has already taken the queued notices for it. The caller never learns that its run ended. Reproduced.
2. **A broken connection leaves the server deaf** (server-api:1). When stdout breaks or one request line passes 10 MiB, the
   SDK closes the transport and pauses stdin. The server then never sees the client leave, and its agents work on without
   supervision until they end. Reproduced.
3. **The configuration tools go wrong in three corners** (gap-config-lifecycle:2 to 4). A client that declares a bare
   `elicitation: {}` on the 2026-07-28 protocol gets no confirmation form for safe changes. A config read that fails once for
   a reason outside the file is never retried, so the old policy stays in force. A broken file is reported as
   `internal_error`. All reproduced, the second by injection.
4. **`waiting_on.held` counts confirmations that are over**, for up to 46 s (gap-config-lifecycle:5). Reproduced.
5. **One record from a newer version breaks `runs_list`** (server-api:3, design:0). Servers of different versions share one
   store, and the output schemas are strict, so an unknown key in one record fails the whole reply. Reproduced.
6. **Error replies mislead or say too little** (server-api:5, server-api:7, gap-config-lifecycle:6). A failed read of a live
   run answers `state: "failed"` without `isError`. `invalid_request` does not name the field. `run_start` does not say that
   it used the old policy because the new config does not load. Reproduced.
7. **Polling costs more context than it informs** (server-api:4, server-api:6, features-caller:0, features-caller:1).
   Each `until: "terminal"` poll without a cursor repeats the same 100 event stubs, about 4.6 KB. A running batch repeats every
   finished answer on each poll. A `wait_s` of 45 to 50 loses the progress and events of the final read. Reproduced.
8. **A caller with parallel runs cannot wait for the first one to end** (features-caller:4).
9. **Each progress tick reads the whole event log again**, and blocks the server while parsing it (server-api:10,
   persistence:4). Measured: 33 ms at 10 MB, 169 ms at 50 MB.
10. **A lost run id is hard to find** (features-caller:6, server-api:9). `runs_list` filters by one state only, over the runs
    of every project.
11. **A result does not say how large the change is** (features-caller:7), so a manager reads a diff of up to 1 MiB blind.
12. **A cold caller gets no guidance** (server-api:8), and the delegate skill does not say how to resume a run in its
    worktree (features-caller:5).

## Proposed outcome

- **O1.** After a cancelled call, the next delivered reply still carries the notices of the runs that finished, and a cancelled `run_start` keeps its run.
- **O2.** When the connection closes for any reason, the server cancels its runs and exits.
- **O3.** A form-capable client is always asked before a write, a config that could not be read is retried on the next check, and a broken config file is reported as `invalid_config`.
- **O4.** `waiting_on.held` drops as soon as a confirmation is answered, on both protocols.
- **O5.** A record written by a newer version never makes `runs_list`, `run_status`, `run_result` or `batch_status` fail because of keys this version does not know.
- **O6.** A tool failure carries `isError`, an `invalid_request` names the field where that is known, and `run_start` and `run_batch` say when they used the previous policy.
- **O7.** A poll until the end carries no event stubs unless the caller passes a cursor, streamed text counts as one entry, a running batch carries no answers, and a long `wait_s` keeps the final read.
- **O8.** `run_status` with `until: "any"` answers when any run of this server finishes.
- **O9.** A progress tick reads only what was added to the event log since the previous tick.
- **O10.** `runs_list` can be limited to a directory, a backend, a kind and to unfinished runs.
- **O11.** The result of a run with a diff carries the added and deleted lines, the size of the stored diff and whether it was cut.
- **O12.** The server sends short usage instructions, and the delegate skill says how to resume in a created worktree.
- **O13.** agy still loads all tools with those instructions.

## Affected users and systems

Every MCP client of agent-mcp (Claude Code, Codex, agy), the bundled skills, and stale servers that share a run store with a
newer one. No host needs a special deployment.

## Constraints

- Tool input stays backward compatible. Output schemas change only by adding optional fields.
- agy drops a tool whose description and input schema pass about 1000 bytes. `run_start` is at 970, so it gets no new input.
- A new key inside a stored `request`, `result` or `label` breaks servers that are already running. New data goes to the top
  level of the record.
- No reply or error echoes caller text, child text or unknown keys.
- No live provider runs in this package. What needs one is a post-merge check.
- Seven other packages change the same files in parallel, so changes stay local and no code moves.

## Open questions

None. The owner approved all items on 2026-12-25; the choices left open by the findings are settled in the spec.
