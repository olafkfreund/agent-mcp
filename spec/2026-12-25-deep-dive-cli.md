---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-cli.md
---

# Spec: command line faults, gaps and start-up cost

## Design

### Start-up cost (O3, O4)

`src/active.ts` and `src/tool-gate.ts` both reach Ajv through line 1 of `src/policy.ts`. Ajv is used there in one place,
`schemaCheck()` (`:798`). It is loaded on first use through the `createRequire` that the file already has for the worker.
Nothing moves, so the lifecycle package can edit `ownerState()` in place at the same time. A scratch copy showed that
`active.ts` then loads no Ajv file and that `runs --active --short` starts about 30 ms sooner from source.
`active.ts` still imports `policy.ts`, so the rule of `spec/2026-12-10-60-runs-cleanup.md:192-194` (only `states.ts` and `run-store.ts`) stays
unmet until the structure package moves the owner functions. The import guard forbids Ajv, zod, `config` and `runs`.

`src/tool-gate.ts` checks the decoded rules by hand instead of through zod. The gate is a fail-closed boundary, so the check accepts only
an object whose own values are exactly `{allow: [...]}` or `{block: [...]}`, with 1 to 64 strings that match the pattern rule of
`src/config.ts:49`. Everything else gives code 2. `toolAllowed()` stays the only copy of the matching rule. One test feeds the
same bad rules to the gate and to `childMcpTools`.

`backendAdapters()` moves from `src/server.ts:907` to `src/backends/all.ts`. `server.ts` re-exports it, so tests keep their import.

### Cancel from any terminal (O1)

A new file `src/cancel.ts` holds both ends of the mechanism.

- **Request.** The CLI creates an empty file `runs/<id>/cancel` in the state directory (exclusive create, 0600). It does so only for a valid id whose
  record exists and is not final. Something at that name that is no regular file is refused with `request_failed`, exit 1.
- **Owner.** `RunManager` checks once a second, on an unref'd timer that exists only while it has active runs, for that file in the folders
  of **its own** active runs. It removes the file, then calls its existing `cancel()`. The verdict, lock and notice follow the
  normal path, for queued, running and reviewing runs. It never looks at a run it does not own.
- **Answer.** The CLI polls the record. It prints `{run_id, state}` and exits 0 once the run is final. If the file is still there after 10 s, the
  owner is an older version or hangs: the CLI takes the request back, prints `reason: "not_picked_up"` and exits 1. If the request was
  taken but the run is not final after 50 s, it prints `reason: "still_stopping"` and exits 1.
- **Dead owner.** When `ownerGone()` is true, the CLI runs the normal reconcile and prints the state after it.
- **Who may ask.** The command refuses with `delegated` when `AGENT_MCP_DEPTH` is set and not 0, as `config apply` does
  (`src/configure.ts:332`). This stops mistakes, not an attacker: a process of the same user can write the file itself, as it can
  already edit the run store or kill the server. `docs/security.md` says so. The plugin's three read commands get allow rules for
  their own subcommand only, so none of them permits `runs cancel` without a prompt. This replaces `Bash(agent-mcp runs:*)` in
  `spec/2026-12-04-37-claude-plugin.md:110`.
- The MCP tool `run_cancel` still answers `run_not_owned` for another server's run.

### Waiting (O2)

`runs wait <id>... [--any]` is a new function in `src/active.ts`. It prints one final line per run in the follow view's format and nothing
else. Exit status: 0 when every awaited run succeeded, 1 when one ended otherwise, 2 for a usage error, 3 when a run
has no record, an unknown state or a dead owner. 3 wins over 1. With `--any` it returns after the first run or runs that
end. A record is read again before a run counts as gone, because its server may write the end and exit between two reads.

### Faults (O5)

- **Closed pipe.** The entry block of `src/cli.ts` ignores `EPIPE` on stdout for every command but `serve`, so a command that writes files or
  owns a run is never cut short. The follow view ends with 0.
- **Vanished record.** `status()` can answer undefined for a live run on a loaded machine. `run` then asks `manager.get()`. Only when that also finds
  nothing does it stop the run, print `run_not_found` and exit 1.
- **Probe interrupted.** `modelProbe()` handles SIGINT, SIGTERM and SIGHUP while its run is alive: stop the run, remove the temp folder, release the
  probe lock, record nothing, exit 130.
- **Install.** With `--yes`, the parent folder of every changed file is checked before the first write. The preview does not change: `docs/install.md:96`
  runs it in an empty home, and `test/package.test.ts:151` compares that output with the docs. A skill link that may not be written
  is reported as skipped and does not fail the command, in the preview too.

### Help and `run` options (O6)

`-h`, `help`, and `--help` or `-h` after a command print the usage and exit 0. For `run` this holds only when it is the first argument: `run` is for
scripts, and any later `-h` keeps the one JSON failure line and exit 1, so a prompt of `-h` can never look like success. With no command and a terminal on stdin, one hint goes to stderr and
the server still starts. `run` gains `--worktree <base>`, `--review-by <backend>` and a repeatable `--read-dir <dir>`. Its JSON line gains `worktree`, and
`review` without the review's text, only when present. The exit status still follows the run's own state.

### Doctor (O7)

- `quota`: read through `RunManager.quota()`, which has the 5 s limit and the catch. It is skipped without a version, without a ChatGPT login on
  Codex, and under `--probe-if-changed`. `warn` when a window is used up or the read fails, else `ok`. With `policy.quota_check` off, admission ignores
  quota, so the line never warns and an unreadable quota prints nothing.
- `roles`: `fail` when no role names a model for any enabled backend (the rule of `resolveModel()`), because every run is then refused.
- `role-models`: for Codex and agy, `warn` with the config path of each role model and ladder rung (by its position) that the CLI does not list.

### Reads (O8)

`runs show` and `runs list` wait for one full reconcile before they read. `runs why` reads the log in one pass with `readNewLines()`; its output does not change. `runs observe`
reads 16 records at a time and takes an opt-in `--limit <n>`.

### Live views (O9)

- One `message` line per uninterrupted stream every 10 seconds of event time. This replaces "one `message` line per tick" in
  `spec/2026-12-04-39-runs-follow.md:65`.
- `runs --follow <id> --replay` prints a finished run's events before its summary. Without the flag nothing changes.
- `runs --active` adds `idle_s`, from the modification time of the event log. `--short` does not change. This amends "the same JSON lines as `runs list`"
  in `spec/2026-12-04-37-claude-plugin.md:47`: the lines are now those of `runs list` plus this one field.

### Finding and reading runs (O10)

- `runs result <id> --full` puts the whole answer in `final_text` and leaves out `truncated` and `final`.
- `runs diff <id>` writes the stored diff as it is. On a terminal it escapes control and bidirectional characters, because the text comes from a child.
- `runs list` gains `--backend`, `--kind`, `--project <dir>`, `--since` and `--unlabelled`, applied before `--limit`.
- `--since` and `--until` also take an age such as `30m`, `24h` or `7d`.

### Labels between hosts (O11)

A new file `src/label-transfer.ts`. `runs labels export` prints a header with a format number and a SHA-256 of the ladder, then one line per run.
`runs labels import <file|->` refuses the whole input when the header is missing or the ladder differs. It rebuilds each line from known fields, checked
against the closed sets and patterns of a run request. It skips lines that are malformed, dated more than a day ahead, or not newer than the
local label of that run. It prints `{imported, skipped, invalid}`.

### Home Manager (O12)

`nix/home-manager.nix`, exported as `homeManagerModules.default`: `enable`, `package`, `settings` and `skills` (a list of clients). `settings`
becomes `config.json`, checked at build time by `agent-mcp config show`, so the program's own schema and cross-field rules apply. Registering a client stays
with `agent-mcp install`: Codex and agy write their own config files, and a read-only link would break them. `settings` ends up in the Nix store, which
every user of the host can read: the docs say so and name `policy.coder_markers` as the values to keep out. The build check discards the output of `config show`.

## Alternatives rejected

- **Move the owner functions into a new module.** Three findings propose it. It would collide with two lifecycle items in the same lines, for a few more milliseconds.
- **Node's compile cache.** It would write to a shared temp folder on every call; the gain is under 50 ms.
- **`fs.watch` for cancel requests.** Not reliable on every file system, and a one-second check of at most a few files costs nothing.
- **Signal the owning server.** A signal carries no run id and stops all of its runs.
- **Let `run_cancel` reach other servers' runs.** One session's model could then stop another's work.
- **Print every event of a finished run by default.** It changes documented output and can be thousands of lines.
- **Check `allowed_models` against a CLI's list.** The list names no backend, so a Claude model in it would warn under Codex.
- **A byte offset in the events resource.** It is a public line number.
- **An override for a different ladder on import.** The same rung id could then mean another model.

## Risks

- A same-user process, or an unsandboxed child, can ask for a cancel. Its reach grows by nothing it did not have.
- `doctor` now exits 1 on a host where no role names a model. Such a host refuses every run. This is the one existing exit status that changes.
- `runs diff` writes a child's text to the owner's terminal. The escaping is the only guard, so its step is heavy and has its own test.
- `runs list` and `runs show` wait for a full reconcile: about 200 ms at 5000 runs, work they already did in the background.
- Merge order with the lifecycle, server, routing-usage and claude-agy packages: see the plan's Overlaps.

## Verification

- O1: tests with two managers on one state directory, and one with a server that ignores the request
- O2: exit status tests for success, failure, gone, unknown and `--any`
- O3: an import guard for the three entry points
- O4: one table of bad rules against both checks
- O5: a closed pipe, a removed run folder, an interrupted probe, two install targets
- O6: help forms and option mapping in `test/cli.test.ts`
- O7: `test/doctor.test.ts` with fake adapters
- O8: an orphaned record read once; a log longer than one page, with the output it had before; the observe order
- O9: `test/follow.test.ts` and `test/active.test.ts`
- O10: `test/cli.test.ts`, with a diff that applies with `git apply`
- O11: import twice, a stale label, another ladder, hostile fields
- O12: `nix build` of the module check, once with valid and once with invalid settings
