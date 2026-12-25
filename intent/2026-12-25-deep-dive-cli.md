---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: the command line does what an owner at a terminal needs

## Problem

The deep dive of 2026-12-25 found 30 items in the command line. They fall into four groups.

- **Gaps.** A run can only be stopped by the session that started it. A script cannot wait for a run by its id and learn how
  it ended. `agent-mcp run` cannot use worktrees, chained review or read folders. The terminal cannot show a run's full
  answer or its stored diff, find unlabelled runs or one project's runs, or carry labels to another host. `doctor` does
  not say how much quota is left, that no role is configured, or that a role names a model the CLI does not list.
- **Faults.** Ctrl-C during `doctor --probe` leaves a temp folder and a `running` record. `runs --follow | head` ends in a
  stack trace. `agent-mcp run` uses a full core for ever when its record disappears. `install --yes` can write one file
  and then fail on the next. `runs show` and `runs list` print a state they are about to correct.
- **Cost.** The status line and the Claude tool gate load JSON-schema libraries they never use. Every other command loads the
  MCP SDK. `runs why` and `runs observe` read more slowly than they need to.
- **Set-up.** `-h`, `help` and `<command> --help` do not work, and Nix users have to write their own Home Manager module.

## Proposed outcome

- **O1.** `agent-mcp runs cancel <id>` stops a run whichever server owns it, and says so when that server does not react.
- **O2.** `agent-mcp runs wait <id>...` returns when the runs end, and its exit status tells success from failure.
- **O3.** The status line loads no JSON-schema library, the tool gate loads neither zod nor Ajv, and no command but `serve` loads the MCP SDK.
- **O4.** The tool gate refuses every rule set the config schema refuses.
- **O5.** A closed pipe, a vanished run record and an interrupted probe each end cleanly, and `install` checks every target before it writes.
- **O6.** Help is found where people look for it, and `agent-mcp run` takes `--worktree`, `--review-by` and `--read-dir`.
- **O7.** `doctor` shows quota windows and warns or fails when the config cannot start a run.
- **O8.** `runs show` and `runs list` print the state after their own reconcile, and `runs why` and `runs observe` read each file once, without waiting for one file at a time.
- **O9.** The live views show progress without flooding: a rate-limited `message` line, `--replay`, and `idle_s`.
- **O10.** The full answer, the stored diff and a filtered run list are available from the shell.
- **O11.** Labels move between hosts with one ladder, and a stale or malformed line changes nothing.
- **O12.** The flake has a Home Manager module for the package, `config.json` and the skill links.

## Affected users and systems

Owners at a terminal; scripts and CI that call `agent-mcp`; the Claude plugin's commands and hook; owners' status lines; Nix
users. No MCP tool changes its input or output.

## Constraints

- JSON output, the `--short` status line and existing exit codes stay compatible. New fields are added, none renamed. Two exceptions: help forms that
  were usage errors now exit 0, and `doctor` exits 1 on a host whose config cannot start any run.
- Cancelling stays with the server that owns the run (intent 37). Another process may only ask.
- `runs --active`, `--follow`, `observe` and `wait` load no config, reconcile nothing and write nothing.
- Seven other packages change the same repository at the same time. New code goes into new functions or files; nothing moves.
- No new npm dependency and no new flake input.

## Open questions

None. The spec records each choice made in place of a question.
