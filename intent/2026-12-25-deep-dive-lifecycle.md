---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: a run always ends, and only its owner's death frees its worktree

## Problem

A deep dive over the run store, the locks, crash recovery and shutdown found these faults. Each was reproduced or
confirmed in the code by a second reader.

- A run can stay unfinished for as long as its server lives: when stopping its processes fails, when its lock cannot be
  removed, or when its last record cannot be written. Callers then wait for an end that never comes, and the worktree
  may stay locked.
- A server or command in a container, a sandbox or a VM that shares the state folder or a worktree takes live runs for
  dead. It marks them failed and removes their lock, so two agents can write to one worktree.
- A server killed in the moment between starting an agent and noting its process group leaves an agent that nobody can
  find. The next server frees the worktree beside it. No test kills a real server and starts a second one.
- A power loss can leave an empty lock file that refuses the worktree until someone deletes it by hand.
- Stopping a server with about ten or more running runs saves none of their final records.
- One malformed field, or a very deeply nested answer, from a backend loses the session id, usage and diff of a run.
  A backend helper command that ignores a polite stop holds a run past its timeout.
- A queued run starts on a backend that the owner has since disabled, or in a folder that is now protected.
- Two runs can resume one session at the same time, the queue has no limit, and a batch cannot be cancelled in one call.
- `run_batch` can hide a run it started when its own record cannot be written.
- A server start reads the store more often than needed, and prunes through a `runs/` folder that is a symlink although
  the preview says it would not.

## Proposed outcome

- **O1.** A run whose stop or lock release fails still gets a final record, and the caller sees its end.
- **O2.** A run whose final record could not be written answers with its end at once, and the record is written when the
  store works again. `run_batch` names every run it started, even when its own record could not be written.
- **O3.** A process in another PID namespace or on another machine never takes a live owner for dead, and never removes a
  lock that is not its own.
- **O4.** An empty lock file does not block a worktree, and new locks and first records survive a power loss.
- **O5.** Stopping a server with 12 running runs saves 12 final records.
- **O6.** After a hard kill at any moment of a run, the next server stops the run's processes that it can see before it
  frees the worktree. A test proves it with two real servers.
- **O7.** A malformed backend outcome ends that run with a clear reason and keeps what was valid. A helper command that
  ignores SIGTERM ends at its own time limit.
- **O8.** A queued run does not start on a disabled backend or in a protected folder.
- **O9.** A second run on a session in use is refused with `session_busy`. The queue has a limit, and the owner can limit
  the wait.
- **O10.** A server start makes one recovery pass, and a symlinked `runs/` is never pruned.
- **O11.** One call cancels a batch.

## Affected users and systems

Every user of the server on Linux. Callers see new reasons (`session_busy`, `queue_full`), one new tool and two new
policy fields. Nobody needs to change a config.

## Constraints

- Records, locks and markers written by 0.2.0 must be read as today. An older server on the same state folder must keep
  working, or refuse; it must never remove something live because of a new field.
- When it is not certain that an owner is gone, the lock stays.
- No live provider runs in tests.
- Other packages change the same files at the same time: changes stay local, nothing is moved or reformatted.

## Open questions

None. The owner approved all stages in advance; the choices made in his place are listed in the spec under
"Decisions taken for the owner".
