# Writing an adapter

A backend is one file in `src/backends/` implementing `Adapter`, plus its
tests. Policy, the verdict, the run store, timeouts and the queue live outside
adapters. An adapter maps a validated `RunSpec` to the CLI and never widens it.

## The interface

From `src/backends/types.ts`:

```ts
export interface Adapter {
  readonly id: string;
  readonly testedVersion: string;
  version(): Promise<string | undefined>;
  probe(): Promise<ProbeResult>;
  describe(): Promise<BackendInfo>;
  capabilities(spec?: RunSpec): Capabilities;
  start(spec: RunSpec, sink: EventSink): Promise<RunHandle>;
}

export interface RunHandle {
  readonly pid: number | undefined;
  sessionId(): string | undefined;
  send(message: string, how: "steer" | "follow_up"): Promise<void>;
  cancel(): Promise<void>;
  readonly done: Promise<BackendOutcome>;
}
```

- `version()` runs only the version command. `probe()` may do a handshake.
- `start()` rejects if the backend can't be started safely. Await the spawn
  before creating `done`; `done` always resolves.
- `pid` is the leader of a new process group, so cancel and reaping reach every
  child process. Use `launch` from `src/backends/transport.ts`: it creates the
  group, parses NDJSON, applies the environment exclusions and the herdr
  wrapper, and shuts the child down. A record whose handling throws fails that
  run only, as `backend_event_unhandled`; handling that runs later than the
  record, such as in a write callback, goes through the returned `guarded`.
  One output line may hold 64 MiB (counted in characters); a longer one fails
  the run the same way.
- `send` rejects with `UnsupportedError` for a `how` the backend lacks.
- Emit common `RunEvent`s to the sink. Their text is stored in the event log.
- `BackendOutcome.error` is mapped to a fixed code for callers. Match
  configured transient errors there so the one retry can happen. A specific
  failure, such as a reached turn limit, wins over a match in stderr.

## Capabilities

`steer`, `follow_up`, `resume`, `fork`, `images`, `compact`, `native_review`, `output_schema`, `interrupt`
and `mcp_allowlist`. Report `mcp_allowlist: "enforced"` only if you can prove
that a server left off the list is unreachable. Otherwise report
`"unenforced"`: the run manager then runs only roles with
`child_mcp: "inherit"`. If an enforcing adapter can't build the list for one
run, `start()` must reject.

Claude steers with a `priority: "next"` user message and `--replay-user-messages`:
the CLI echoes each message it takes, with the `uuid` the adapter gave it. The
adapter accepts a steer only after the echo of the run's first prompt, and keeps
stdin open after a result while a steer has no echo yet (for at most 30 s), because
the CLI then runs that steer as its next turn. Echoes are never run events.

In the one recording of it (Codex 0.172, not repeated on 0.178) Codex sends no token usage for a native review: a `review`
without `output_schema`, which includes every chained `review_by: codex` run. Such a run records no usage and lowers
`observed_runs`. A follow-up on it is an ordinary turn, so the run then records the usage Codex reports for its thread;
whether that includes the review was not checked. A review with `output_schema` runs as an ordinary turn and has usage.
Usage reported on a Codex sub-agent's own thread is not added to the run; whether the parent's total includes it was not
checked against a live Codex.

## Wiring

- Add the adapter to `backendAdapters` in `src/backends/all.ts`.
- Add the backend's permission mapping to `capFor` in `src/policy.ts`; a
  backend without one is refused. `review` and `ask` must map to read-only.
- Add its config keys in `src/config.ts`, then run `npm run schema`.
- Add its binary, login check and API-key pattern in `src/doctor.ts`, and its
  skill directory and registration in `src/install.ts` if it is also a client.
- Pin the binary with `pinnedBinary` from `src/binary.ts`.

## Version gating

Set `testedVersion` to the exact version your fixtures were recorded on. Other
versions are refused until `agent-mcp doctor --probe` passes for them.

A transport with its own protocol handshake can gate on that instead: set
`testedHandshake` and implement `handshake()`, which starts the CLI, makes no
model turn and returns the handshake value or `undefined`. A mismatch is
refused even with `allow_unverified`, and the handshake runs again before
every run, whatever its kind (`src/runs.ts`, the `adapter.handshake` check). The guards and `doctor --probe` stay keyed by the CLI version.

### agy over ACP

agy runs as `agy acp` by default (`backends.agy.transport: "acp"`), speaking
the Agent Client Protocol over stdio. The handshake is `acp-1`: protocol
version 1 from the "Antigravity ACP Server". agy asks before shell commands
(`run_command`) and MCP tool calls (`call_mcp_tool`), and agent-mcp answers
each request by the run's policy. agy does **not** ask before editing files in
the workspace, so `review` and `ask` run in `plan` mode and still rely on the
workspace checks for edits. `--settings` deny rules don't apply on ACP, so
they are not passed. `transport: "print"` keeps the older `agy --print` path.

## Tests

Tests never call a real model. `test/fake-backend.ts` stands in for the CLI:
point `backends.<id>.binary` at a small shell script that sets
`FAKE_BACKEND_ARGS` and runs it. It can replay a recording, wait for input
lines or SIGINT between events, capture argv, stdin and environment variable
names, write noise, delay, ignore SIGTERM and set the exit code.
`test/fake-adapter.ts` is a complete small adapter, and the quickest reference.

Record fixtures under `test/fixtures/<id>/` as NDJSON. Remove account ids,
emails, host paths and real prompt text before committing them.

## Checklist

Each adapter in the repository has tests for:

- argv and input for every kind, including that read-only kinds stay
  read-only on resume;
- an answer, structured output, and malformed structured output;
- follow-up queued during a turn; `steer` or its refusal;
- cancel, ending the whole process group;
- shutdown after the last turn, counting only our own signal as a clean exit;
- denied actions or approvals, answered from policy;
- the MCP allowlist, and refusal when it can't be enforced;
- output that isn't protocol (logged as a fixed warning, never copied);
- no raw stderr or discovery output in errors;
- `version`, `probe` and `describe`, including their failures.
