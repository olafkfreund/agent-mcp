---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: one place for each rule, and tests that do not depend on the clock

## Problem

The other eight packages of the deep dive are merged. What is left is about structure. No user sees a fault today, except where
noted, but these make the next change harder or riskier:

- `src/runs.ts` (2,986 lines) holds the prune code, about 420 lines that delete user files, in the same class as admission and
  execution. The claim, recheck, commit and delete sequence is written twice there almost line for line.
- Every status line call and every `runs wait` loads all of `src/policy.ts`, only to ask whether a process is alive. The approved spec 60
  (lines 192-194) said it must not.
- Three import cycles, and every adapter loads the Codex adapter to start a child process.
- The same small rules are written two to four times: the terminal sanitiser, the capture of a CLI's stderr, agy's fenced JSON.
- Whether a run belongs to a project is decided in two places that disagree. `runs list --project` and `runs news` miss a run that
  was resumed in a worktree another run had created, although `docs/tools.md` says it is listed. `runs_list` shows it.
- A file where a run folder should be gives "not found" on one read path and an internal error on five others.
- Tests of the server stop fail on a busy machine: the real 0.5 s save window is part of the test (3 of about 19 runs).
- Some branches that must fail closed, or must not quote a message, have no test.
- `skills/agent-mcp-delegate/SKILL.md` says that only Codex takes a steer, and does not know retries, dry runs, forks and compaction.
  `docs/config.md` leaves out two limits, and one sentence suggests that raising a routing floor is a safe change.

## Proposed outcome

- **O1.** The untested branches named above each have a test that fails when the branch is broken.
- **O2.** The server-stop tests that expect a saved record pass on a machine that is up to about 2 s late, where 0.25 s is too much today.
- **O3.** The status line, `runs --follow`, `runs wait` and `runs observe` load neither `policy.ts`, the config, zod nor Ajv.
- **O4.** `src/` has no static import cycle, and no adapter imports another backend's adapter for its child process.
- **O5.** The terminal sanitiser, the stderr capture, agy's fenced JSON and the gate details of a refusal are each written once.
- **O6.** A file in place of a run folder is "not found" on every read path.
- **O7.** The prune code is a module of its own, and claiming and deleting one expired item is written once, with the same files,
  messages and order as before.
- **O8.** One function decides whether a run belongs to a project, for `runs_list`, `runs list --project` and `runs news`.
- **O9.** The delegate skill and `docs/config.md` say what the code does.

## Affected users and systems

Maintainers and reviewers. Callers see O6, O8 and O9 only. No host, configuration or stored file changes.

## Constraints

- Tool replies, CLI output, files on disk, the claim and lock protocols and their order of fsync, rename and unlink stay the same,
  except for O6 and O8.
- Moving code and changing it are separate commits. A move keeps comments, error handling and validation.
- No longer sleeps in tests, and no abstraction that does not remove real duplication.
- The shipped skill stays within its 150-line limit.

## Open questions

None. The decisions are in the spec.
