# Changelog

## Unreleased

- Added: `agent-mcp runs observe [<id> [--after-event N]]` prints all runs, or one run's event times and types in pages, as
  JSON for a viewer. It reads the store only (#234).
- Changed: the tested Claude Code version is 2.1.357. Its interrupt was checked live, during a command and during a file
  write (#236).

## 0.2.0 — 2026-12-23

- Fixed: backend output holding U+2028 or U+2029 is read whole. Such a message was dropped, so a run could end `succeeded`
  with an older answer, or wait for its timeout (#221).
- Fixed: a Codex exec run that reconnects and then succeeds no longer reports `error`, and Codex's four spend-limit errors
  end a run as `quota_exhausted` (#221).
- Fixed: a change whose file list is over 1 MiB, or cannot be read, still gets its diff and its `review_by` review. When the
  diff cannot be saved, the review is skipped as the new `diff_unavailable`, never as `no_diff`, and the run's events
  carry a warning (#222).
- Fixed: `changed_files` and the diff cover the whole repository, submodules included, whatever `diff.relative` or
  `diff.ignoreSubmodules` say (#222).
- Fixed: a damaged line in a run's event log is skipped by `run_status`, the events resource and `runs --follow` (#222).
- **After updating:** with a `guard_probe`, run `agent-mcp doctor --probe` once. Guard results now belong to the exact
  command, so guarded `implement` runs return `guard_unprobed` until then. With herdr only, `agent-mcp doctor` is enough:
  older herdr results no longer count, and children are spawned directly until then.
- Fixed: `doctor --probe` can verify a new backend version when `explorer` has `child_mcp_tools`. The probe runs without
  those rules, so it does not test that the new version enforces them.
- Fixed: confirming a changed `guard_probe` or `coder_markers` shows you the new command. Before, only the setting's name was
  shown. A config object with a `__proto__` key is refused.
- Fixed: `read_dirs` refuses `/proc`, `/sys` and folders on those file systems.
- Fixed: on agy's ACP transport, an `implement` command that names a credential path by a relative path or a symlink, or
  runs in one, is denied. Paths a command builds itself are still not seen; see `docs/security.md`.
- Fixed: a herdr wrapper that `doctor` sees dropping `AGENT_MCP_DEPTH` is not used, so the delegation limit holds.
- Fixed: routing skips models the role does not allow, and a run whose effort does not match its rung no longer counts as
  that rung: with a floor it is now `off_ladder`.
- Fixed: event logs mask values of prefixed names such as `DB_PASSWORD`, and secrets split over the pieces of one message.
- Fixed: a changed config applies to the very next run, also when the new file has the same modification time, as every file
  in the Nix store has. Before, a stricter policy could stay without effect until the server restarted.
- Fixed: `install codex` leaves `config.toml` alone when it sets `mcp_servers` in one inline value, and shows what to add.
  It appended a table there, which made the file invalid. `install agy` keeps a tool's other settings (#223).
- Fixed: `runs list` refuses an unknown `--state` and a `--limit` outside 1 to 200, and `config preview` says
  `invalid_config`, with the file, when the existing configuration is the problem (#223).
- Fixed: agy's agent names are read at each start, so one added or removed while the server runs is noticed (#223).
- Fixed: a run that waited in the queue is judged from the moment it starts. Changes made by others while it waited are no
  longer blamed on it, and an implement run checks its branch and index again right before each launch (#224).
- Fixed: a server that stops keeps the result of a run whose backend had already finished, instead of recording it as
  cancelled (#224).
- Fixed: only one server at a time recovers a stale worktree lock, and a lock whose owner `/proc` hides is left alone (#224).
- Fixed: a backend record that agent-mcp cannot handle fails that run with `backend_event_unhandled`; it could end the
  server and every run in it. One unreadable run record no longer stops lists, reports or new runs elsewhere (#224).
- Fixed: `worktree clean` could delete work it had not checked. It now checks each worktree again right before removing it,
  also for edits hidden by index flags and for processes using it. Recovering an interrupted `--include-dirty` cleanup puts a
  changed worktree back instead of deleting it, says what it will do, and no longer blocks other worktrees (#225).
- Fixed: a read-only Claude run asked for `haiku` is answered by Haiku. Claude Code answers that alias with Sonnet in plan
  mode, so agent-mcp now passes Haiku's full name there (#210).
- Added: `compact: true` with `resume_session` (CLI `--compact`) compacts a Codex (app server) or agy (ACP) session
  before the prompt runs. On long sessions with much tool output it cut the input tokens of a follow-up by a third to a half (#209).
- Added: `images` (CLI `--image`) shows PNG, JPEG, GIF or WebP files to Codex (app server) and agy (ACP) with the prompt.
  `run_start` no longer publishes the role names or the limits of `timeout_s` and `wait_s`; they still hold (#207).
- Added: `roles.<role>.claude.web` and `roles.<role>.codex.web` turn the provider's own web tools on or off. Left out,
  your existing tool and permission settings still decide (#204).
- Added: `run_status` shows the current Codex app-server turn's changed-file count (#206).
- Added: `run_send` with `how: "steer"` works on Claude. The steer is taken at the turn's next tool result; one that
  arrives later runs as the next turn, before queued follow-ups. `agents_list` reports `steer: true` for Claude (#205).
- Added: `fork: true` with `resume_session` (CLI `--fork`) starts a run from a copy of an earlier session, also in another
  worktree. `agents_list` shows `fork` per backend (#202).
- Added: `agents_list` shows each Codex and agy quota window, and a run whose quota is used up is refused with
  `quota_exhausted` before it starts. `policy.quota_check: false` turns the refusal off (#201).
- Added: `roles.<role>.claude.fallback_models` lists up to 3 models Claude Code tries when the role's model is
  overloaded. Only unrouted runs pass them: a run with a `route`, a `tier`, a routing floor or a chained review's
  labels never does. A Claude run's result now has `model_used`, the model that answered (#208).
- Added: Codex runs accept `service_tier` (`default` or `priority`) per run or role. `run_status` reports the requested tier, and `agents_list` reports the tiers each Codex model offers (#203).

- Added: `worktree clean --include-dirty` previews dirty agent worktrees and, on `--confirm`, saves their staged, unstaged and untracked work as patches before removing them; after an interrupted confirm, the next preview offers only its recovery, which `--confirm` then runs (#182). Ignored-only trees are unchanged ([#190](https://github.com/olafkfreund/agent-mcp/issues/190)).

- Added: an offline CI job runs the pinned Codex CLI against a fake local provider with no network (#177).
- Documented: the active-run index assumes run ids are never reused. Its check-then-unlink window is accepted, not
  locked (#185).
- **Breaking:** `agent-mcp runs prune` and `agent-mcp worktree clean` only preview now. They list what they
  would remove and print a token. `--confirm <token>` removes exactly those items, after checking each one
  again, and removes nothing if any of them changed. A token works once, for 10 minutes. `--dry-run` is the
  same as the preview. Scripts that ran either command to delete must now confirm (#178).
- Changed: `worktree clean` no longer reads a stale lock as in use. A confirmed prune moves items aside and
  checks them again before it deletes, and puts them back on a failure (#178).
- Fixed: a prune no longer deletes another pass's claim. Each claim has an owner record, and a claim is deleted
  only after its own pass committed, or once its owner is proven gone. Putting an item back never replaces a
  file or a non-empty folder. The server's prune claims and rechecks batch and preview files too, and keeps a
  batch while one of its runs is under another pass's claim. Pruning a run no longer removes a live run's
  active marker (#183).
- Changed: `.pruning-*` folders left by older versions are no longer deleted. `runs prune` lists them under
  `left in place:`. Inspect and remove them by hand (#183).

- Security: secret patterns (private keys, common API tokens, JWTs, `Bearer` values, `api_key=`-style assignments)
  are masked in `events.ndjson` and in a result's denials; a match in the answer is flagged, not changed (#174).
- Added: resumed prompts start with a repository note when available, except for Codex reviews with `review_target` (#176).
- Security: agy settings changes made by a cancelled or timed-out run, by a process agy left behind in its group,
  or by agy's agent or MCP server discovery during a failed start, are reported as `agy_settings_changed` (#159).
- Security: Codex credential deny targets follow symlinks the way the OS does, so a link whose target holds `..`
  after another link is denied at its real location (#162).
- Fixed: a finished agy or Claude turn is no longer failed when the child, stopped by agent-mcp's SIGTERM after
  the turn, exits with code 143 (#158).
- Changed: Codex's tested version is now 0.178.0; any other version needs `agent-mcp doctor --probe` (#148).
- Changed: Codex exec passes the sandbox as `--sandbox`, and Codex Apps is disabled with `--disable apps`,
  instead of `-c` overrides (#148).
- Added: `agents_list` reports each model's supported and default efforts as `model_efforts` (#148).
- Security: a restricted Codex app-server run reads the thread's whole MCP inventory before the prompt and fails
  with `mcp_inventory_unexpected` on any server outside the role's list; exec mode checks the configured list
  only (#146).
- Security: a role without `allow_delegate` keeps native sub-agents out: Codex
  runs disable its multi-agent features, and agy ACP runs fail on a delegation
  tool call (detected, not prevented) (#145).
- Security: agy implement runs deny commands naming agy's settings files, and
  those six paths are default credential paths for every backend (#149).
- Security: a run that changes agy's settings fails with `agy_settings_changed`
  and a warning naming the file (#149).
- Security: agy ACP runs check the requested mode and effort against the lists
  agy offers and refuse one it does not (#149).
- Security: the default credential paths also protect `auth.json` under the
  `CODEX_HOME` the server and its Codex children use (#150).
- Fixed: doctor checks the Codex login before starting Codex with a forced
  ChatGPT login, and skips the probe and model listing for any other login
  (#150).
- Security: Codex app-server runs fail before the first turn when Codex reports a
  cwd, approval policy or sandbox other than the one asked for; the effective
  model and provider are recorded in the run's `init` event (#147).
- Added: `read_dirs` lets an agy ask or review read named folders outside `cwd`; credential, protected, root and
  home folders are refused, and implement runs refuse it (#152).
- Fixed: a Codex native review's `final_text` is the review itself, even when
  Codex sends a closing message after it (#141).
- Fixed: a resumed Codex run reports only its own tokens, not the thread's
  running total (#141).
- Security: agy on ACP fails a run that reads MCP resources from a server not on
  the role's list; agy doesn't ask before such reads, so they are detected, not
  prevented (#144).
- Fixed: agy's eager MCP tools (`mcp_<server>_<tool>`) on an allowed server are no
  longer denied; the server is identified from `agy mcp list` (#144).
- Fixed: an agy follow-up message that starts with `/` is sent as text, not run as
  a slash command (#144).
- Security: `resume_session` must look like a session id, and Codex exec passes it
  after `--`, so an id can never be read as an option (#140).
- Fixed: agy on ACP records only its own turn: history agy replays on resume,
  updates for other sessions, repeated tool results and permission requests after
  a cancel no longer reach the run's log or result; a resume against an agy that
  can't resume fails as `unsupported` (#142).
- Changed: agy token counts now include cached input and thinking tokens, so
  they compare with Codex's; expect higher agy figures from this release (#142).
- Docs: agy's ACP effort and mode lists, `permission_mode` per transport, when the
  handshake runs, the Codex inventory check's scope and agy's unlisted settings
  folders now match the code (#143).
- Added: an agy review on ACP with `review_target` gets the target's diff in its
  prompt, produced by agent-mcp with its git safety flags and cut at 200,000
  characters; a target git can't resolve fails with `review_diff_failed` (#139).
- Fixed: agy review and ask prompts on ACP now tell agy up front that shell
  commands are denied and to work from file reads (#136).
- Fixed: tool names that fail the `run_status` name rule are now stored as
  `unknown` in the run log and `run_result.denials` (#133).
- Fixed: a Codex native review now runs on the run's model, not Codex's
  `review_model`, and on app-server also at the run's effort (#119).
- Fixed: an agy ACP run whose replies carry no token figures no longer
  reports 0 tokens; it reports no usage (#120).
- Added: `run_result.denials` lists a run's first 20 denied calls (tool name,
  kind, and where checked: program, place, workspace path, agy's reason),
  never the call's input text (#123).
- Added: `agent-mcp doctor --probe-if-changed` runs only the probes the
  installed version has no result for, at most one caller per backend at a
  time, and records nothing when a probe could not run. `agents_list` gains
  per-backend `probes` and a `server.notice` naming the command that fixes a
  missing or failed probe (#124).
- Security: agy runs on the ACP transport no longer read the owner's
  interactive agy CLI settings: `agy acp` gets its own settings directory
  (`--cli_dir_name agent-mcp-child`). They are refused with `acp_probe_failed`
  when `doctor --probe` failed for the installed agy version, whatever
  `allow_unverified` says; a version not yet probed runs with an
  `acp_unprobed` warning. `doctor` reports the recorded result without
  `--probe` (#126).
- Added: cheapest-first routing (#118). An optional `routing` config holds a
  ladder of model and effort rungs per backend, cold-start rungs per tier and
  floors per role, tier and domain. `run_start` and `run_batch` take `route`
  (`work_class[/domain]`), and `run_batch` takes `tier`. Every run is checked
  against its floor (`below_floor`, `off_ladder`, with `floor` in the reply);
  a `route` without a model picks a rung from route memory, and a retry
  follows its task by `root`. The manager labels attempts with
  `agent-mcp runs label`, kept in an append-only `route-memory.ndjson` that
  pruning never touches. `runs pick`, `runs next`, `run --route` and
  `runs report --by route` explain and measure it. Tool input schemas no
  longer carry `$schema`. Packagers: `src/routing.ts` and
  `src/route-memory.ts` are new; `src/runs.ts`, `src/server.ts`,
  `src/run-schemas.ts`, `src/config.ts`, `src/commands.ts` and `src/cli.ts`
  changed.
- Changed: Claude children get two deny rules per credential path (`Read`
  and `Edit` on `//<path>`) instead of six, with the same coverage: a rule
  covers everything under its path, a `Read` deny also blocks Write, and the
  `Write` rules matched nothing. Skill folders get one `Edit` deny. Plan-mode
  review and ask runs save about 1,600 tokens per request (#107).
- Added: `roles.<role>.child_mcp_tools` narrows a role's child MCP servers
  to some of their tools, with one `allow` or `block` list of patterns per
  server (#114). Claude enforces it with a `PreToolUse` hook (2.1.295 or
  later), Codex with a discovered `enabled_tools` list checked against the
  thread, and agy over ACP per permission request. A backend that can't
  enforce the rules refuses the run (`tool_rules_unenforced`, including agy
  print and Codex exec mode), and an unverified version is refused
  (`tool_rules_unverified`) whatever `allow_unverified` says. Dry runs
  return `child_mcp` and the effective `child_mcp_tools`; `doctor` prints
  each role's rules. Packagers: `src/runs.ts`, `src/server.ts`,
  `src/run-schemas.ts` and `src/cli.ts` changed.

- Fixed: `agent-mcp install agy` no longer marks `run_start` eager, and
  removes that setting from an existing entry; agy dropped the tool when it
  was eager (#112).

- Added: `run_start`, `run_batch` and `agent-mcp run --skill` now accept
  `skills` (1 to 8 unique names), resolved from `skills.folders` and
  gated by `roles.<role>.skills` (#110).

- Changed: Claude runs now start lean by default, cutting worker prompt
  overhead from 39.7k to about 16k tokens per request (#106). The tool list
  is an allowlist: workers keep `Bash`, `Read`, `Edit`, `Write`, `Glob`,
  `Grep`, `ToolSearch` and `LSP`, and lose the rest, notably `Task`
  (subagents), `Skill` and `WebSearch`, plus the scheduling, messaging and
  worktree tools. A role opts a tool back in with
  `roles.<role>.claude.lean.tools`; for example, add `WebSearch` to an ask
  role for web research. Pass a skill to a worker as a file path in its
  prompt. No Claude run gets `Task` or `Agent` unless its role sets
  `allow_delegate: true`, and `review` and `ask` runs never do. Packagers:
  `src/runs.ts` changed near `RunManager.start`, so downstream patches there
  may need a refresh.

- Added: `agy` `implement` runs on ACP copy images produced by the
  `image-generator` subagent into `agy-images/` in the worktree (#104).

- Changed: `npm run check` now lints with oxlint (type-aware), including
  `no-floating-promises` (#101).

- Changed: waits (`run_status` and `agent-mcp run`) read only new events and
  back off to 250 ms while nothing changes. Event lines are written
  in batches while a write is in flight. An `implement` start checks only the
  active-runs index for abandoned runs, while the full scan stays at server
  start. `runs list`, `runs report` and `runs news` read run metadata 16 at a
  time (#60).

- Fixed: `runs --active` JSON lines now carry `waiting_on` and
  `project_policy`, like `runs list` (#60).

- Added: Herdr mode now also starts when the server runs in a Herdr app
  terminal (`HC_TERMINAL_ID` non-empty), across all backends (Codex, agy,
  Claude). `HC_TERMINAL_ID` is passed on to the wrapper only, and one
  `agent-mcp doctor --probe` record covers both herdr and the Herdr app. The
  wrapper probe now checks that the child ends when the wrapper's process
  group is killed, not that it shares that group, so `herdr-run`'s separate
  pane or terminal can pass (#98).

- Fix: Codex runs no longer fail at sandbox setup with `bwrap: Can't mount on
  symlink destination` when a credential path is a symlink, such as a Home
  Manager `~/.npmrc`. Each path is denied at its real location: an absent
  path under its resolved ancestors, and a dangling symlink at its target, so
  a target created mid-run stays unreadable. A path this user can't reach (a
  symlink loop, `EACCES`) or one that resolves to a device such as `/dev/null`
  is left out, and a list with nothing left keeps the plain sandbox mode. A
  credential symlink repointed during a run is not followed (#96).

- Added: `agent-mcp runs why <id>` and `runs why --last [n]` show the owner
  why a run failed. They read the run's record, its error and warning
  events, and a new private debug log (`debug.log` in the state directory)
  that records the cause of every exception a run used to drop, such as
  the one behind `preflight_failed`. The log never reaches an MCP reply or
  resource (#67).

- Added: children are kept from credential files by default
  (`policy.credential_paths`, 17 entries such as `~/.ssh`, `~/.aws` and the
  agents' own logins), with `policy.extra_credential_paths` and a project
  `credential_paths` to add more. Claude gets `permissions.deny` rules,
  Codex a permission profile that denies the paths, and agy on ACP denies
  outside reads and implement commands that name them. Each is `partial`,
  reported in `agents_list` and `doctor`; the gaps are in
  `docs/security.md#credential-paths` (#88).

- Changed: agy runs over the Agent Client Protocol (`agy acp`) by default.
  agent-mcp answers each of agy's permission requests by the run's policy:
  `review` and `ask` runs have every shell command denied and may call MCP
  tools only from servers on their `child_mcp` list; `implement` runs may
  run commands. ACP runs are gated by the protocol handshake (`acp-1`)
  instead of the CLI version, and a mismatch is refused even with
  `allow_unverified`. `doctor` reports `acp-handshake`, and `doctor --probe`
  checks that an ask's shell command is denied. Because agy reviewers can no
  longer run `git diff`, pass the diff in the prompt. Set
  `backends.agy.transport: "print"` for the old behaviour (#87).

- A run that fails because its backend is signed out or out of quota says
  so: `error: auth_required` or `error: quota_exhausted`, with a fixed
  `hint`. They are read from Codex's and Claude's structured error fields,
  never retried, and the run returns no answer text (#89).
- Fix: the `output_schema` check runs in a worker thread with a 5 s limit,
  so a slow `pattern` regex no longer blocks the server, its other requests
  and its timers. A check that doesn't finish in time fails the run as
  `schema_timeout` and keeps its output (#82).
- `run_status`, `runs_list` and a queued `run_start` reply say why a queued
  run waits (`waiting_on`: `global`, `backend`, `role` or `project`), and
  `run_status` says what a running run does (`progress`: tool calls, last
  event and last tool, from its log). Progress notifications for
  `run_status` and `run_start` carry the same, and `agent-mcp runs --follow`
  shows `waiting on <limit>` (#66).
- `run_start` takes `dry_run: true`, and the CLI `agent-mcp run --dry-run`:
  the admission checks run and answer, admitted with the settings the run
  would get or refused with the reason a real run would get, without a
  prompt, a model turn, a record, a worktree or a lock (#65).
- A run with `output_schema`, and each `run_batch` member with
  `findings: true`, succeeds only when its structured output matches the
  schema (JSON Schema 2020-12, checked with ajv); otherwise it fails as
  `schema_mismatch`. A schema that doesn't compile is refused as
  `invalid_request` (#64).
- A stale server no longer exits under Claude Code, which doesn't restart it
  (Claude Code 2.1.337). It keeps serving with `stale: true`; reconnect after
  an upgrade (#80).
- A run whose backend binary is missing is refused as `binary_not_found`,
  even with `allow_unverified`, so every run uses the binary checked when it
  was admitted (#77).
- New docs: [Getting started](docs/onboarding.md) and a
  [feature tour](docs/showcase.md), with output from real runs; the README
  lists every feature and starts with both (#58).
- `agent-mcp project check` prints `required` for a missing key instead of
  the rule for its value (#58).

- `agents_list` reports `server.waiting_on`: the counts (calls, held calls,
  runs, runs being admitted) that a reconnect would interrupt (#63, PR A;
  the stderr log of them went with the idle exit in #80).
- Lifecycle fixes (#63, PR B):
  - A run whose backend leaves a process holding its output ends 2 s after
    the backend exits, with an `output_held_open` warning, instead of at its
    timeout.
  - A cancel during the cleanup after a backend ended on its own answers
    `run_finished` and no longer turns the run into `cancelled`.
  - A configured absolute backend path that is a symlink is followed when
    the link is repointed, checked every 5 s like a bare name.

- Corrections and small fixes (#62):
  - `backends.codex.trust_cwd` is removed. Codex project trust did not cause
    tool-less asks: measured on codex-cli 0.174.0, `gpt-6-luna` low used the
    shell in 4 of 6 untrusted runs and 1 of 6 trusted ones (medium effort:
    6 of 6). **Delete the key from your config or overlay if you set it**;
    a config that sets it no longer loads. The doctor `tools` warning now
    names the cause, and `tool_calls` shows a run that didn't look.
  - `doctor --probe` asks within `policy.max_timeout_s`, and a probe the
    policy refuses (depth, timeout, protected path) is reported and never
    recorded as a failure.
  - A damaged `probes.json` no longer fails every run as
    `preflight_failed`: it reads as empty, `doctor` names it, and `doctor
    --probe` rewrites it. A file that can't be read (permissions) is never
    overwritten. Malformed entries inside a valid file are ignored.
  - A Codex exec review with an output schema can resume a session.

- Fixes from a review of the code (#59):
  - Council review with `findings` now works with Codex: a Codex review
    with an output schema runs as an ordinary read-only turn.
  - A run is bound to the binary whose version passed the gate. Probes are
    kept per version, so `doctor` probing a new backend version no longer
    refuses runs of the old one, and a server picks up a new binary without
    a reconnect.
  - Results carry `tool_calls`, and `doctor --probe` adds a `tools` line.
    (#59 also added `backends.codex.trust_cwd`; #62 removed it.)
  - The prompt is no longer redacted from file paths and session ids, and
    only from structured output when it is at least 32 characters.
  - A child's leftover processes are stopped when its run ends (best
    effort, Linux).
  - The project cap counts every linked worktree of a repository.
  - A failed event write no longer fails a run. `runs_list` reports
    `deadline_exceeded`. Timeouts are capped at 2 147 483 s.
  - A role model outside `allowed_models` is loosening. Chained-review
    markers carry a nonce. The run's git diffs disable hooks and fsmonitor.
  - `runs prune` also removes old batch records and expired config
    previews.

- Per-project policy: a repository's `.agent-mcp.json` can add protected
  paths and branches, lower `max_timeout_s`, `max_depth` and its own
  `max_concurrent_runs`, and disable backends; it can never loosen. A broken
  file refuses runs with `project_policy_invalid`; `agent-mcp project check`
  says why, and `doctor` shows its state (#38).

- `run_batch` sends one review or question to several providers.
  Poll `batch_status` for individual results, including structured findings
  when requested (#36).

- Notifications: `notifications.on_finish` runs the owner's command once for
  every finished run, without a shell, with only the run id, backend, kind
  and state (placeholders `{run_id}`, `{backend}`, `{kind}`, `{state}` and
  `AGENT_MCP_*` variables), under a timeout that outlives the server. Every
  tool reply carries `finished`, the runs this server finished since its last
  reply, once each (#40).
- `agent-mcp runs --follow [<id>]` shows live states, event types and final
  summaries for one run or all active runs. It fits in a herdr pane and
  keeps prompts, event text and answers out of the display (#39).
- `backend` and `wait_s` are optional on `run_start` and `agent-mcp run`: the config's new `defaults` picks a backend by role, then kind (none: `backend_required`, a recorded refusal) and the wait. `policy.max_concurrent_per_backend` and `policy.max_concurrent_per_role` cap active runs per backend and per role under `max_concurrent_runs`; a capped run waits without blocking the runs behind it (#38, part a).
- A stale server (agent-mcp was upgraded under it) says so: `stale` in
  `agents_list`, `stale_server` on `run_start`, each with a reconnect hint
  (#28). The idle exit added here was removed in #80.
- The Claude plugin brings `/agent-mcp:runs`, `:status`, `:result` and
  `:cancel`, and a SessionStart hook that lists the runs in this project that
  finished since the last session (fixed fields only). New commands:
  `agent-mcp runs --active [--short]` for a status line (reads only a new
  index of active runs), `agent-mcp runs result <id>` and
  `agent-mcp runs news --project <dir>` (#37).
- An `implement` run can be reviewed by another backend: with
  `review_by: "<backend>"`, a succeeded run stays `reviewing` while a
  read-only review of its diff runs, then ends with its own verdict and a
  `review` field holding the findings. The reviewer sees the task and the
  diff, never the implementer's answer; refusals are `review_unsupported`,
  `review_same_backend` and `review_backend_unavailable` (#35).
- `run_start` can create the worktree for an `implement` run:
  `worktree: "<base>"` branches `agent/implement-<id>` under
  `worktrees.root`, with hooks off, copies the git-ignored files in
  `worktrees.copy` and links `worktrees.symlink`, and names the worktree in
  the reply and result. `agent-mcp worktree clean [--dry-run]` removes created
  worktrees once merged, or old with no commits (#34).
- Old runs are pruned: finished runs older than `policy.retain_days` (default
  30, `0` keeps all) go at server start, once a day, and on
  `agent-mcp runs prune [--dry-run]`. A result's `final_text` is cut at
  `policy.max_result_chars` (default 20000) with `truncated: true` and a
  `final` resource holding all of it. A run that changes files stores its diff
  (up to 1 MiB), served as `agent-mcp://runs/{id}/diff` (#33).
- A tool call with input keys the tool doesn't declare still works, but its
  reply now says `ignored_input: true` and the text ends with a warning; the
  keys are never named. A Codex native review (`review_target`) says
  `prompt_ignored: true`, because Codex drops the prompt (#32).
- `run_status` takes `until: "terminal"` to wait for the final state, and a
  terminal status carries `result`, so a review needs one poll fewer. Tool
  events carry a validated `name` (#30).
- agy `review` and `ask` runs skip permission prompts, so a reviewer can run
  shell commands such as `find` instead of failing with `denied_actions`.
  They stay in plan mode. The workspace checks still fail a run that leaves
  net changes to tracked or non-ignored files in a Git worktree; other writes
  go unnoticed (see docs/security.md) (#23).
- A server left running after an upgrade of `agent-mcp` reports
  `server.stale` in `agents_list` and `stale_server` in `run_start`, with a
  reconnect hint (#29).
- Config changes apply without a restart, on the next `agents_list`,
  `run_start` or config tool call. An invalid file keeps the old config and
  is reported as `server.config_error` (#29).
- A pinned backend binary that was deleted, for example by an upgrade, is
  looked up again (#29).
- Refusals are tool errors (`isError`) and keep a metadata-only run record
  with `refused` and `gate` (#29).
- `doctor --probe` reaches the model probe when only a guard check fails (#29).
- `agent-mcp run` prints a refusal at once, with its `gate` (#29).

## 0.1.0 — 2026-12-02

- Guided configuration through MCP and `agent-mcp config`, with a configure
  skill, redacted previews and owner confirmation for loosening changes (#5).
- Fix: `agent-mcp run` no longer exits before printing the verdict when a
  long run finishes during a status wait (#7).
- Fix: agy hid `run_start` because `output_schema` was an object with no
  properties, which Gemini rejects. It now declares `type` (#8).
- Fix: `review_target` publishes no regex pattern. agy compiles patterns
  as Go RE2, which rejects `\0`, and hid `run_start` (#10).
- Fix: `output_schema` no longer publishes `additionalProperties: {}`, which
  agy also rejects; extra keys are still accepted (#12).
- Fix: no `exclusiveMinimum` in input schemas (agy rejects it); a test
  allow-lists the JSON Schema keywords Gemini supports (#15).
- Fix: `run_start` publishes no property descriptions (docs/tools.md has
  them). agy 1.5.20 drops a tool whose declaration passes a size budget; a
  test keeps each declaration at 1000 bytes or less (#17).
- Children never get `NIX_CONFIG`, which can carry a GitHub token (#3).

Phase 1.

- MCP server over stdio with seven tools (`agents_list`, `run_start`,
  `run_status`, `run_result`, `run_send`, `run_cancel`, `runs_list`), run
  resources and the `handoff` and `second-opinion` prompts.
- Backends: Codex (app-server, with an exec fallback for profiles), agy and
  Claude Code.
- Kinds `implement`, `review` and `ask`, with per-role models and permissions.
- Policy: workspace checks, environment allow-list, child MCP allowlist,
  delegation depth, guards, version gate, retry, limits and a verdict based on
  what changed.
- Run store with queueing, timeouts, cancellation and orphan reaping.
- Command line: `serve`, `doctor`, `install`, `run` and `runs`.
- Optional spawning through herdr.
- agy is on by default. Existing users with agy installed get it after
  upgrading. Without agy installed, an unfiltered `agent-mcp doctor` now
  reports a `fail` for its binary and exits 1, so set
  `backends.agy.enabled: false` if you do not use agy.
- Vendor terms rewritten with verified quotes. `doctor` prints a `terms` line
  per backend.
- Two Agent Skills, a Claude Code plugin, registry metadata and a Nix flake.
