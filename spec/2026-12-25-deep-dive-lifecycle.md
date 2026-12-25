---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-lifecycle.md
---

# Spec: a run always ends, and only its owner's death frees its worktree

Line numbers are at 5b0a273.

## Design

### Failed stops and lock releases (O1)

`stopHandle()` (`src/runs.ts:1377`) keeps a rejection for backends without `afterStop`, and `finish()` and `dispose()` both
throw on it before they write a record. The rejection is now caught for every backend and remembered on the run. The run
ends with its real state and gets the event `cleanup_unverified`. There is still no second attempt to stop (#159).
A rejected stop before a retry (`:1302`) ends the run `failed` with `cleanup_failed`, which is never retried.

A lock release that fails is caught where it is called (`:985`, `:1421`, `:1581`, `:1850`) and goes to the debug log, as
`followReview()` already does at `:1532`. The real verdict is kept.

**Consequence:** a run whose stop failed now releases its worktree lock although a process may still be alive. agy runs
already behave so. The event says it.

### Final records that cannot be written (O2)

One failed final write still ends the run as `run_store_failed` (#59, tested). When that second write fails too, `dispose()`
puts the record in `unsaved`, the map #224 made for reviewed runs. New for all entries of `unsaved`:

- `get()`, `result()`, `status()` and `cancel()` of the owning server answer from the map;
- a timer tries to write them every 30 s, beside the existing attempt at each reconcile;
- `shutdown()` tries once more within its existing limit.

Recovery passes keep reading the disk, so the active marker stays until the record is really there. So do prune, labels,
`runs_list` and the final and diff resources: until the write succeeds, `runs_list` shows the run as `running`.

`startBatch()` (`:583-593`) reads its reply from disk only when its last record write succeeded. Otherwise it uses the
reply from memory that already exists below it.

### Who owns a run or a lock (O3)

An owner is `{pid, start_time}` today. A pid means something only inside one PID namespace of one running kernel. Three
optional fields are added wherever an owner is written:

- `boot`: `/proc/sys/kernel/random/boot_id`;
- `ns`: the target of `/proc/self/ns/pid`;
- `machine`: the first 32 hex digits of SHA-256 over `agent-mcp:` and `/etc/machine-id`. The raw id should not be shared.

`ownerState()` decides:

| Recorded owner | Answer |
|---|---|
| no `boot` and no `ns` (0.2.0) | today's pid check |
| same `boot`, same `ns` | today's pid check |
| same `boot`, other `ns` | `unknown` |
| a `boot` on one side only | `unknown` |
| other `boot`, same `machine` | `gone`: this machine has restarted |
| other `boot`, neither side has a `machine` | today's pid check |
| other `boot`, anything else | `unknown` |

A value that both sides lack counts as the same. A host that cannot read its own boot id or namespace therefore judges
its own records by the pid check, as today, and does not lock itself out.

`unknown` keeps locks and records, as everywhere since #224. A VM can have the host's namespace number, so `ns` alone is not
enough, and it has another boot id while the host runs, so `boot` alone does not prove death.

The `.reap` marker is taken over by an atomic rename, so its owner must stay in its name. The name gets the same three
values as a suffix. A 0.2.0 server does not know the longer name and treats it as held.

The run's own lock release (`src/policy.ts:435`) removes the lock only while its content is what this run wrote.

### Files after a power loss (O4)

The lock and a run's first `meta.json` are written with `flush: true`, so their data is on disk before their name is. Later
writes replace an existing name and are left as they are. `atomicMeta()` removes its temporary file when it fails.

A zero-length lock cannot belong to a live server of any version, because the name is linked only after the content was
written. It counts as stale and is removed under the `.reap` lock, after a second look. A lock with other damaged content
still counts as held.

### Stopping many runs (O5)

`stopGroup()` walks all of `/proc` even when the group is empty. It now asks `kill(-pgid, 0)` first. Only `ESRCH` skips the
walk; every other answer goes on as today. The question comes after the check for a foreign leader. `shutdown()` reads the
process table at most once, at the first stop that needs it, and hands it to all its stops. A stop still reads fresh
start times before each signal, and a confirmed stop's second look reads `/proc` itself.

### An agent without a recorded group (O6)

Each child gets `AGENT_MCP_RUN_ID`. When recovery finds a started run without a recorded group, it looks for processes with
that value in `/proc/<pid>/environ` and stops the group of each one's session leader, also when that leader is gone. Every
process of such a session descends from the run's child, so nothing else is stopped. The lock is removed and the record
ended only when those sessions are known to be empty. In these cases the run is left as it is, its worktree refuses new
runs, and the next recovery pass looks again:

- a group could not be stopped, or `/proc` could not be read;
- a process is left in one of those sessions, for example in a process group of its own;
- the recovering server itself belongs to one of them (a nested server).

The search runs only for a record that carries this boot's id. A 0.2.0 record has none and its children carry no
variable, and after a restart of the machine nothing of the run is alive: both go on as today.

A process whose environment the kernel will not show (non-dumpable, extra capabilities, another user namespace) is not
seen. #182 decided the same for the process check of `worktree clean`, after 23 such processes of the owner's user were
counted on one host. So a backend that hides its environment and has no visible child when recovery runs is still
missed, as today; the docs say so.

### Backend outcomes and helper commands (O7)

`outcomeOf()` (`src/backends/codex.ts:440`) wraps the outcome of all five transports. It now also checks types:

| Field | When wrong |
|---|---|
| `final_text`, `error`, `denied_actions` | run `failed`, `backend_event_unhandled`, no answer |
| `session_id` that `validSessionId` refuses | dropped, the run keeps its result; the manager checks the handle's id the same way |
| `structured_output` nested deeper than 200 levels | dropped, so the run ends `schema_mismatch` |

Claude and agy print read their denial list before `outcomeOf()` sees anything. There, a list that is not an array is a
record agent-mcp cannot handle: the run ends `backend_event_unhandled` through the path #224 built. An event text that is
not a string is replaced by a fixed text.

The timed helper commands get `killSignal: "SIGKILL"`, as `src/backends/agy-acp.ts:77` has, and the untimed `git rev-parse`
of Codex exec gets 5 s.

### The queue (O8, O9)

Right before each launch, for every kind, `execute()` checks the current config: the backend must still be enabled and the
folder unprotected. For a run in a created worktree, which lives under `worktrees.root`, the folder it was asked for is
checked too. The run ends `failed` with admission's reason (`backend_unavailable`, `protected_path`,
`protected_path_unresolved`). Everything else a queued run was admitted with stays, as #29 decided.

`session_busy`: a run with `resume_session` and without `fork` is refused while an unfinished run of the same backend in this
server uses that session. The check runs in the same synchronous step that adds the run to the active list. A run whose
backend has ended no longer counts, so an immediate follow-up works.

`policy.max_queued_runs`, default 100: admission refuses with `queue_full`. `policy.queue_timeout_s`, no default: a run that
has waited so long ends `timed_out` without a `started_at`. Chained reviews are exempt from both, because their implement
run has already been paid for.

### Start and prune (O10)

`serve()` passes `reconcileOnStart: false`, because it reconciles itself before pruning. `pruneRuns()` checks runs in groups
of 16 and returns 0 unless `runs/` is a real directory, as its siblings do.

### `batch_cancel` (O11)

A new tool with `batch_id`. It cancels every member that has a run id and answers like `batch_status`. A member of another
server keeps running and has the reason `run_not_owned`.

## Versions side by side

| Written by | Read by | Result |
|---|---|---|
| 0.2.0 owner, lock, marker | new | as today |
| new owner in a record or lock | 0.2.0 | extra keys are ignored: today's behaviour, today's namespace fault included |
| new `.reap` marker left by a killed server | 0.2.0 | held, until a new server or the documented `rm` clears it |
| new worktree journal | 0.2.0 | extra keys are dropped by its schema |
| config with a new policy field | 0.2.0 | refused as `invalid_config`; only when the owner sets one |

No new top-level key is added to a run record, because the 0.2.0 server checks some of what it returns strictly.

## Decisions taken for the owner

1. A failed stop releases the lock and says so with an event, instead of keeping the worktree locked until a restart.
2. An owner that cannot be judged counts as alive. After a container restart on the same host, or a reboot of a machine
   whose `/etc/machine-id` changes at each boot, an unfinished run's lock must be removed by hand. The docs say how.
3. The queue limit is on by default at 100; the wait limit is off.
4. Two queued runs on one session are refused too, although the queue might have run them one after the other.
5. A queued run is re-checked for the disabled backend and the protected folder only, not against the whole config.
6. Lease files (persistence:5) are not built. They need new fields in every lock and marker, and a paused server or two
   clocks would make a live server look dead. Linux with a normal `/proc` is the supported system.
7. `doctor --repair` (persistence:6) is not built. For most of the leftovers nothing proves that their owner is gone.
   The empty lock heals itself, and the docs get one recipe for each of the others. A `doctor` list of the leftovers
   with their ages is deferred.
8. Recovery by `AGENT_MCP_RUN_ID` does not see a process that hides its environment, following #182. Keeping the lock
   for every such process instead would block worktrees for as long as unrelated processes live.
9. A failed stop before a retry ends the run with the error `cleanup_failed` on every backend. So far that code meant
   that a backend's own clean-up had failed.

## Alternatives rejected

- Writing the final record of every run through `saveReviewed()`: it would undo the tested rule of #59.
- `gone` whenever the boot id differs: wrong for a VM that shares the folder.
- Putting the marker's owner in its content: the takeover by rename would keep the old content.
- Racing `adapter.start()` against a stop: an abandoned start could still launch a backend later.
- Keeping the lock whenever a process hides its environment: `ssh-agent` does, so worktrees would stay locked. Limiting
  that to processes started within two minutes of the record's last write does not help on a host where agents start
  all the time: the lock would stay in nearly every case, to cover a window of 2 ms.
- Ending queued runs on any config change: unrelated edits would fail them.

## Risks

- **Lock takeover and recovery** are the delicate parts. A mistake frees a live worktree or blocks a dead one. Every rule
  fails towards "blocked", and each has a test with real processes.
- `AGENT_MCP_RUN_ID` in the environment also reaches daemons the agent started in sessions of their own, and recovery
  stops those too. Only a run without a recorded group is looked up this way, so this is limited to a crash in the
  start phase.
- A host without user namespaces cannot run the namespace test. It is skipped there; the table above is tested with
  written owners everywhere.

## Verification

Temporary repositories, HOME and state folders, and fake backends only.

- O1: a rejecting group stop on cancel, on timeout and before a retry, and a rejecting lock release: the stored state is
  final, and the next implement run starts where the lock file is gone.
- O2: the last two writes fail: status, result and cancel answer the end at once; the store recovers and the record
  appears without another run. A batch whose second write fails names its run.
- O3: every row of the table with written owners; a real `unshare` reader leaves a live run and its lock alone; a release
  leaves a foreign lock.
- O4: a zero-length lock is replaced, a damaged one is not; a failed write leaves no temporary file.
- O5: a stop of an empty group reads no process table; a shutdown of 12 stubborn runs saves 12 records.
- O6: two real servers, the first killed while running and in the start phase; a member left without its leader; a
  process left in another group of the session; a 0.2.0 record beside a process that carries its id.
- O7: each wrong field through `outcomeOf()`; a number as session id and a string as denial list through the run manager;
  a helper that ignores SIGTERM.
- O8, O9: a config change while a run waits, also for the folder a worktree was made from; parallel resumes; a full
  queue; a wait limit.
- O10: one recovery pass at start; a symlinked `runs/` with old runs stays whole.
- O11: a batch with a running, a finished and a foreign member.
