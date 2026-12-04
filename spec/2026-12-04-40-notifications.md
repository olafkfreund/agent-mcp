---
status: approved
issue: 40
intent: intent/2026-12-04-40-notifications.md
---

# Spec: Completion notifications

Decisions from intent review (all suggestions accepted):

1. Off by default; `notify-send` is the documented example, turned on for our
   desktops by nixos_config.
2. Every run that started, any final state, fired by the server that finished
   it; reconciled (`server_exited`) runs don't notify.
3. No built-in agent-bus posting.
4. A notice line in the next tool reply to the owning server, once per run.

## Design

### 1. Config

A new strict section in `src/config.ts` (`prefault({})`):

```json
"notifications": {
  "on_finish": ["notify-send", "agent-mcp", "{backend} {kind} {state}"],
  "timeout_s": 10
}
```

- `on_finish`: optional argv array, 1 to 16 non-empty strings; absent means
  no command. The first element is a command name or an absolute path.
- Placeholders `{run_id}`, `{backend}`, `{kind}`, `{state}` are replaced in
  each argument with validated values (below). No other expansion, no shell.
- `timeout_s`: 1 to 60, default 10.
- `schema/config.schema.json` regenerated; `docs/config.md` gets a
  `## notifications` section. Setting or changing `on_finish` is a
  loosening change in `src/configure.ts` (it runs a program), so
  `config_apply` needs the owner's confirmation, as for a binary.

### 2. One place every finished run passes

A private `RunManager.announce(meta)` called once per run after its final
record is written, on the paths owned by this server:

- `finish()` when the run ends there (not chained);
- `followReview()` after the implement run's final record (the review child
  is skipped: it has `review_of`);
- `dispose()`'s `run_store_failed` fallback;
- `abandon()` (server exit).

Not `reapOne()` (decision 2), not refusals (they never reach these paths).
A `Set` of announced run ids guards against a second call.

`announce` does two things: runs `on_finish` (§3) and queues the run for the
notice line (§4).

### 3. Running `on_finish`

- Values: run id must match the UUID pattern; backend one of the configured
  adapter ids matching `^[a-z]{1,16}$`; kind and state from their enums.
  Anything else becomes `?`.
- `spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore", env })`
  with `env` built from an allowlist only: `PATH`, `HOME`, `USER`, `LANG`,
  `DISPLAY`, `WAYLAND_DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`,
  plus `AGENT_MCP_RUN_ID`, `AGENT_MCP_BACKEND`, `AGENT_MCP_KIND`,
  `AGENT_MCP_STATE`. No API keys, no other variables.
- The process group is killed after `timeout_s`. A spawn error or non-zero
  exit logs one fixed line (`agent-mcp: on_finish failed`) and is otherwise
  ignored; it never changes a run, a reply or a verdict.
- Not awaited: a slow command never delays a reply.

### 4. The notice line

The server (`src/server.ts`) receives announced runs from the manager (a
callback set at construction) and keeps them in a queue. Every tool reply,
before it is sent:

- takes the queued runs, except one whose id is the reply's own `run_id`
  (that reply already reports it);
- adds `finished: [{ run_id, backend, kind, state }]` to the structured
  output (every tool's output schema gains this optional field);
- appends one line per run to the text: `agent-mcp: run <id> <state>
  (<backend> <kind>)`.

Fields as in §3. Each run appears once. The queue holds at most 20 entries
(oldest dropped) so a session that never calls back doesn't grow it.

### 5. Our hosts

The nixos_config deploy PR sets `notifications.on_finish` to the
`notify-send` example on p620 and razer (desktops), not p510.

### 6. Docs

`docs/config.md`, `docs/tools.md` (the `finished` field and line),
`docs/security.md` (what the command gets and never gets), `CHANGELOG.md`.

## Alternatives rejected

- **A shell string for `on_finish`.** Quoting and injection; argv with
  placeholders covers the examples.
- **Passing the answer or reason to the command.** Child text is untrusted
  and can hold secrets.
- **Built-in bus posting.** No bus CLI on our hosts; a script does it.
- **Notifying from reconcile.** Nobody is waiting, and #37 covers it.
- **MCP notifications (`notifications/message`) instead of the notice
  line.** Clients show them inconsistently, and models don't see them.

## Risks

- **A command that hangs** is killed after `timeout_s`; one per finished run
  at most.
- **A noisy notice line** in a session with many runs: once per run, capped
  at 20 queued.
- **Desktop notifications from a headless host** fail quietly (no display).
- **Hosts:** p620 and razer get desktop notifications after deploy.

## Verification

- `npm run check` with new tests:
  - config: valid and invalid `on_finish` (empty, too long, non-string),
    placeholders, loosening classification;
  - `announce`: once per run on success, failure, cancel, server exit and a
    chained review (parent only); never on refusal or reconcile;
  - the command receives exactly the allowlisted environment and the
    substituted argv (a fake command records them); a planted API key and
    the prompt never reach it; a hanging command is killed after the
    timeout; a failing command changes nothing;
  - the notice line: appears once on the next reply of any tool, not on the
    reply about the same run, structured and text forms, the cap of 20.
- `nix build`.
- Live on p620 after deploy: a short `ask` run raises a desktop notification
  and the next tool reply carries the line.
