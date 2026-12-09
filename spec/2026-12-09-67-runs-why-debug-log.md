---
status: approved
issue: 67
intent: intent/2026-12-09-67-runs-why-debug-log.md
---

# Spec: `agent-mcp runs why <id>` and an owner-only debug log

## Design

The intent's two open questions were settled by the owner at approval:

- **One log:** a single `debug.log` in the state directory, because a
  `preflight_failed` run has no run directory to hold a per-run file.
- **Scope:** every place in the run lifecycle where an exception is
  dropped, not only the two sites the issue names.

### The log

- **Where:** `<stateDir>/debug.log`, next to `runs/` and outside it. MCP
  resources read only named files inside `runs/<id>/`
  (`src/server.ts:667-692`), so nothing new is reachable through MCP.
- **Format:** one JSON line per entry:
  `{ "t": <ms>, "site": "<fixed name>", "run_id"?: "<id>", "error": "<class>: <message>" }`.
  The message is the exception's `message` only, never a stack, a
  prompt, a child's answer or the request.
- **Writing:** a new `src/debuglog.ts` exports
  `debugLog(stateDir, site, error, run_id?)`.
  - It opens with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW`, mode
    `0600`.
  - It is best effort: it never throws and never delays a reply beyond
    one append.
  - Over 1 MiB, the file is renamed to `debug.log.1`, replacing any
    older one, before the append. At most about 2 MiB is kept.
- **Sites** (`src/runs.ts`):
  | Site name | Line | Today |
  |---|---|---|
  | `admission` | 912–915, a non-`PolicyError` | `preflight_failed`, cause dropped |
  | `refusal_record` | 940 | `preflight_failed`, cause dropped |
  | `meta_write` | 1042, a bookkeeping write | dropped silently |
  | `adapter` | 1093, the adapter throws | already an `error` event; also logged, so `runs why` finds it with the others |
  | `review_chain` | 1253 | `review_failed`, cause dropped |
  | `follow_review` | 1120, `followReview(...).catch(() => {})` | dropped silently |

  A `backend_error` the adapter reports (not throws) is already in the
  run's event log as an `error` event, written by each adapter
  (`codex.ts:293,544`, `claude.ts:258`, `agy.ts:221`,
  `agy-acp.ts:267`). It isn't copied to `debug.log`; `runs why` reads it
  from there.

### The command

`agent-mcp runs why <id>` and `agent-mcp runs why --last [n]` live in
`src/commands.ts`, next to `runs show`. They read the store directly
and need no running server.

- **`runs why <id>`** prints:
  - the run's `state`, `reason`, `error` and `hint` from its record,
    when the record exists;
  - every `error` and `warning` event from its event log, with its time;
  - every `debug.log` and `debug.log.1` entry carrying that `run_id`.

  A refused `preflight_failed` run leaves no record, so its debug
  entries are the only output. An unknown id with no entries prints
  `no record and no debug entries for this run` and exits 1.
- **`runs why --last [n]`** prints the newest `n` debug entries
  (default 10), for a failure whose reply carried no id.
- **Display:** one line per item, with every logged or event text passed
  through `displayText` (`src/project.ts`), which escapes control, C1
  and bidi characters. No JSON mode: this is for a human at a
  terminal.

### Never through MCP

- No tool reply, resource, progress message or `doctor` line reads
  `debug.log`. A test reads every resource template with a run id
  whose debug entry holds a sentinel, and asserts the sentinel is
  absent.
- Tool replies keep their fixed codes, unchanged.

### Plan roles (owner request)

The plan names Codex and agy in `coders:` for steps that qualify under
the team policy, and both in `reviewers:` for the diff.

## Alternatives rejected

- **A `debug.json` in each run directory:** a `preflight_failed` run has
  no directory, and those are the failures the issue is about.
- **Exposing causes through MCP**, even behind a flag: the calling agent
  could read text that names accounts or paths. The issue requires CLI
  only.
- **journald or syslog:** not portable to macOS (#73), and harder for
  the owner to find than a file next to the run store.
- **Logging stack traces:** they add paths and noise. The site name
  says where the error came from.
- **Pruning by `retain_days`:** a size cap is simpler and bounds disk use
  even when nothing is pruned.

## Risks

- **Sensitive text on disk.** Exception messages can name accounts or
  paths. The file is `0600` in the owner's state directory, like the
  event logs that already hold backend error text, and
  `docs/security.md` says so.
- **Concurrent servers** append to the same file. Appends of one short
  line are effectively atomic on Linux. Two servers rotating at the same
  moment can lose a few lines, which is acceptable for a debug aid.
- **A failing log write** must not change a run's outcome. `debugLog`
  swallows its own errors, and a test checks that a run still
  completes when the state directory is read-only for the log.
- **Hosts:** deployed through nixos_config. p510 needs the owner's OK.

## Verification

- **Unit tests:**
  - one per site: an injected failure writes one entry with the fixed
    site name, the run id where there is one, and no prompt text;
  - the file is `0600` and is not followed through a symlink;
  - rotation at 1 MiB keeps one older file;
  - `runs why <id>` prints the record, the error and warning events, and
    the debug entries, with control characters escaped;
  - `runs why --last` prints the newest entries first;
  - an unknown id exits 1;
  - no MCP resource or tool reply carries a debug-log sentinel.
- **Live:** force a `preflight_failed` with the built package, for
  example a run against an unreadable state file, read its cause with
  `runs why --last`, and read a real `backend_error` run's cause with
  `runs why <id>`.
- `npm run check` passes, and `nix build` succeeds.
