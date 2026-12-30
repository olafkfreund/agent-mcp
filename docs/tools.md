# Tools, resources and prompts

The server is `agent-mcp serve` (also the default command), speaking MCP over
stdio. Only protocol messages go to stdout.

## Run lifecycle

```text
queued → running → succeeded | failed | cancelled | timed_out
                ├→ cancelling (while a stop is in progress)
                └→ reviewing → succeeded (an implement run with review_by)
```

- `run_start` checks the request, applies policy and starts the backend, or
  queues the run when `max_concurrent_runs` are active.
- `wait_s` bounds how long `run_start` waits **after** those checks (default
  20 s, at most 50). A run that finishes in that time returns its result
  inline.
- `run_status` is a long poll: it returns as soon as there are new events or
  the state changes, or after `wait_s`. With `until: "terminal"` it returns
  only when the run is final, or after `wait_s`; without `after_event` it
  returns no events.
- Every tool call has a budget of 45 s from the start of its handler, so it
  answers within 50 s of the request. A read that runs out of time reports
  `deadline_exceeded`. A `run_status` poll ends 300 ms before that budget, so a
  long `wait_s` still answers with the run's state and `progress`.
- When the client sends a progress token, any tool that is still working sends
  a progress notification every 8 s. It carries no prompt or output. Most
  tools say `<tool>: waiting`. `run_status`, and `run_start` once the run is
  admitted, say what the run is doing (#66): `<tool>: <state>`, plus
  `, waiting on <limit>` for a queued run or `, <n> tool calls, last <tool>`
  for a running one, such as `run_status: running, 12 tool calls, last
  Bash`. Each message reports what the previous tick read.
- Runs are stored under `$XDG_STATE_HOME/agent-mcp/runs/<id>/`, so results
  survive a client restart. Runs themselves don't: when the client goes away,
  the server cancels them and kills whatever hasn't stopped within 1.5 s. That
  includes a broken pipe and a request over 10 MiB: both close the connection.
  A server that is killed outright leaves its runs to the next start, which
  marks them `failed: server_exited` and ends their processes (Linux).
- Cancelling a tool call (not `run_cancel`) does not cancel its run: a
  cancelled `run_start` keeps the run going, and its finish notice still
  arrives ([Finished runs in replies](#finished-runs-in-replies)).

## Tools

Every tool returns `structuredContent` that matches its output schema, and a
text for clients that only read text. Unknown input keys are ignored, and a
completed reply then carries `ignored_input: true` and ends its text with
`warning: unknown input keys were ignored`. The flag never names the keys.
It usually means a misspelled field, unless you are knowingly calling an
older server with a newer option. Intermediate config-approval replies and
MCP validation errors don't carry it, and a top-level `__proto__` key is
removed before agent-mcp sees it.
Other invalid input gives an MCP error result that names the field and the
rule, not the value, or a `run_start` refusal with `field`
([Tool errors](#tool-errors)).

| Tool | readOnly | destructive | idempotent | openWorld |
| --- | --- | --- | --- | --- |
| `agents_list` | yes | no | yes | yes |
| `run_start` | no | yes | no | yes |
| `run_batch` | no | no | no | yes |
| `batch_status` | yes | no | yes | no |
| `batch_cancel` | no | yes | yes | no |
| `run_status` | yes | no | yes | no |
| `run_result` | yes | no | yes | no |
| `run_send` | no | yes | no | yes |
| `run_cancel` | no | yes | yes | no |
| `runs_list` | yes | no | yes | no |
| `config_preview` | yes | no | yes | no |
| `config_apply` | no | yes | no | no |

### agents_list

Input: `backend` (optional).

Output: `depth`, `max_depth`, `reason?`, and per backend: `id`, `available`,
`version?`, `problems`, `models`, `efforts`, `model_efforts` (each model's
`supported` efforts and `default?`), `model_tiers` (service tier IDs by Codex model), `quota?` (one entry per quota window: `name`,
`used_percent`, `resets_at?` in Unix milliseconds, and `models?`, the model name
prefixes it covers; absent when the backend cannot tell) (#201; `agent-mcp doctor`
shows the same windows for Codex and agy; Claude's are known only to the server
that ran it), `modes`, `agents`,
`capabilities` (`steer`, `follow_up`, `resume`, `fork`, `images`, `compact`, `native_review`,
`output_schema`, `interrupt`, `mcp_allowlist`), `mcp_allowlist`,
`delegation_allowed`, `doctor` (`verified`, `unverified` or `failed`) and
`probes`. `probes` gives the recorded probe results for the installed
version: `model`, `guard` and, for agy on ACP, `acp`, each `ok`, `failed`,
`missing` or `not_needed` (a tested version, an ACP backend's model, or no
guard command) (#124).

`models`, `efforts`, `model_efforts`, `model_tiers`, `modes` and `agents` can be
up to a minute old; a failed listing, or one without models, is asked again.
`available`, `version` and `problems` are read at each call.

`server` has `version`, `stale`, `config_error?`, `notice?` and `waiting_on`.
`notice` names each enabled backend with a `missing` or `failed` probe and the
command that fixes it: `agent-mcp doctor --probe-if-changed`, or
`agent-mcp doctor --probe --backend <name>` for a failure. The text answer
carries it as its own line. `stale` is
true once the `agent-mcp` on the server's `PATH` has been replaced by another
file (an upgrade); reconnect the client to use the new version. `config_error`
is `invalid_config` while the last change to the config files does not load.
`waiting_on` says what the server is still busy with, which a reconnect would
interrupt (#63): `calls` (tool calls and resource reads in progress, this
`agents_list` included), `held` (calls waiting for the client to come back,
such as a pending confirmation, until it is answered or times out; the newer
protocol's guided setup form is not counted), `runs` (runs active) and `preparing` (runs
being admitted).

A stale server never exits by itself, under any client (#80). It keeps
serving on its build and keeps its runs; `agents_list` and `run_start`
replies carry the reconnect hint. Reconnect (`/mcp` → agent-mcp → Reconnect in Claude Code) to load the
new build. Claude Code 2.1.337 and Codex 0.173.0 don't restart an exited
stdio server: Claude Code marks it failed and drops its tools until a
reconnect, so a server that exited would leave the session with none.

Listing entries that aren't plain names are dropped.

### run_start

| Field | Required | Notes |
| --- | --- | --- |
| `backend` | no | `codex`, `agy` or `claude`; without it, `defaults` in the config by role, then kind, else `backend_required` |
| `kind` | yes | `implement`, `review` or `ask` |
| `prompt` | yes, unless `dry_run` | goes to the child on stdin or in the protocol |
| `cwd` | yes | absolute path; `implement` needs a linked git worktree, unless `worktree` is set |
| `role` | no | `manager`, `reviewer`, `worker`, `explorer`; default `worker`, `reviewer` or `explorer` by kind |
| `model`, `effort` | no | override the role; `model` must be in `allowed_models` when that is set |
| `service_tier` | no | Codex only. `default` or `priority` overrides the role's tier. If neither the run nor the role sets a tier, Codex uses its configured tier |
| `tier` | no | reporting label of 1–64 letters, digits, dots, underscores or hyphens |
| `route` | no | `"<work_class>"` or `"<work_class>/<domain>"`, each part like `tier`. Without `model` and `effort` it asks for the [automatic pick](#routing); with either it only labels the run and sets its floors |
| `escalated_from` | no | run ID of an earlier attempt, even if it is no longer retained; with routing, the run joins that attempt's task (its `root`), whichever attempt it names. A run with a `route` names the attempt itself, never a refused run (`escalated_from_refused`) |
| `mode` | no | can only lower the role's permissions. On agy ACP, `plan` works for `implement` too and is read-only there: a shell command or a delegation is denied, and a denied request fails the run. agent-mcp does not block workspace edits in that mode, and an `implement` run that changes nothing still ends `failed` with `empty_diff`, with its text in `final_text`; use `ask` for a read-only answer |
| `agent` | no | a named agent of the backend |
| `output_schema` | no | JSON Schema for `structured_output`; Claude takes at most 128 KiB of it as JSON and refuses a larger one before the run starts |
| `resume_session` | no | the `session_id` of an earlier run; it must match `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`; any other value fails input validation of the tool call (`agent-mcp run` and other direct callers get `invalid_request`) (#140). When available, a repository note with the current branch, short HEAD, and changed-file counts starts the resumed prompt, except for Codex reviews with `review_target` (#176). One run at a time: while an unfinished run of the same backend uses the session, another gets `session_busy`; use `run_send` for that run, or `fork` |
| `fork` | no | with `resume_session` (`--fork` with `--resume-session` on the command line): work in a copy of that session. The source stays as it was, and the result has a new `session_id`. Works from another worktree. An agy CLI that cannot fork fails the run before any prompt; a dry run cannot see that. Start reviewers fresh instead, so they do not share the implementer's view (#202) |
| `compact` | no | with `resume_session`: compact the session before the prompt runs, so this and later follow-ups send less history. Worth it on a long session with much tool output (measured: about half the tokens on Codex and agy); a short one, or one that is mostly your own text, hardly shrinks, and the next turn loses most of its prompt cache. It drops detail for good; with `fork`, only in the copy. If compaction fails, the run fails before the prompt, and such a run is never retried. An agent that cannot gives `compact_unsupported` (Claude, Codex `exec`, agy `print`) (#209) |
| `images` | no | 1–8 absolute paths of PNG, JPEG, GIF or WebP files to show with the prompt (CLI `--image`, repeatable), at most 5 MB each and 10 MB together. They go to the provider, so a file at a protected path or credential location, or with a second hard link, is refused. An agent that cannot take them gives `images_unsupported`: Claude (it can open image files itself), Codex `exec`, a Codex review without `output_schema`, and agy `print`. Follow-ups and a chained review do not get them. `images_busy`: unfinished runs hold 40 MB of images; try again when one ends (#207) |
| `read_dirs` | no | 1–8 absolute folders an agy ACP `ask` or `review` may also read (#152); see [Reading other repositories](#reading-other-repositories). `implement` refuses it; Codex, Claude and agy print accept and ignore it |
| `review_target` | no | `uncommitted`, `base:<ref>` or `commit:<sha>`; the ref may not start with `-`. For agy over ACP, untracked files are named, without content, for `uncommitted` and `base:` |
| `timeout_s` | no | default `default_timeout_s`, at most `max_timeout_s` |
| `wait_s` | no | 0 to 50, default `defaults.wait_s` (20) |
| `worktree` | no | `implement` only: create a worktree from this base (`"HEAD"`, a branch or a commit) |
| `review_by` | no | `implement` only: another backend that reviews the run's diff when it succeeds |
| `dry_run` | no | `true`: check admission and answer, without starting anything (below) |
| `skills` | no | 1 to 8 unique skill names (`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`), resolved from trusted folders |

Output: `run_id?`, `state`, `reason?`, `worktree?`, `review?`, `result?` (as `run_result`),
`stale_server?` (`true` when the server is stale, refusals included) and, for
a refusal, `refused`, `gate?` and `floor?`. See [refusals](#refusals). A dry run
also returns `rung?`, `floor?` and `reasons?` when routing is configured.

A refused request has `state: failed`, a `reason`, a `run_id` and `refused:
true`. A failure before a run exists has `state: failed` and no `run_id`.
The text fallback then adds `hint: agent-mcp was upgraded; reconnect this
client to use it (Claude Code: /mcp → agent-mcp → Reconnect)` when the server
is stale.

`output_schema` is checked (#64): the run succeeds only when its
`structured_output` exists and matches the schema (JSON Schema 2020-12,
checked with ajv; `format` isn't checked). The check sees the backend's
output before prompt redaction, so a returned value can read `[redacted]`.
An earlier verdict reason, such as `unsupported` or `modified_workspace`,
takes precedence. Otherwise a mismatch is `failed` / `schema_mismatch`, and
`final_text` and any parsed `structured_output` are kept. A schema that
doesn't compile, uses `$async`, names a `__proto__` property or names
another draft in `$schema` is refused as `invalid_request`. The check runs in
a worker thread with a 5 s limit, so a slow `pattern` regex can't block the
server; a check that doesn't finish in time is `failed` / `schema_timeout`,
and the output is kept (#82).

`review_target` on Codex starts its native review, which ignores `prompt` and
doesn't accept `output_schema` (refused as `output_schema_unsupported`); its result says `prompt_ignored: true`. Leave it out when the reviewer must follow your
instructions. On agy and Claude the target is added to the prompt. On agy (ACP), `review_target` makes agent-mcp
put the target's diff in the prompt, which agy follows (#139).

**agy images (#104).** On agy `implement` runs over `acp` (the default transport), a completed `image-generator`
subagent call copies each new JPEG or PNG from the session's folder into `agy-images/` in the worktree. `print` runs,
`review` and `ask` never copy. Copy rules: [security.md](security.md#agy-image-work).

- Prompt with no save location, since agy cannot choose one: `Use your image-generator subagent to make <subject>,
  aspect ratio <one of 7>, references <worktree paths>.`
- Check `changed_files` for `agy-images/`. A worktree that git-ignores `agy-images/` gets a warning and no
  `changed_files` entry.
- When agy ends the turn normally, a run that copies nothing and changes nothing else ends `empty_diff` with agy's
  text; one that changed other files can succeed without an image. Session-level failures (sign-in, quota, ACP errors,
  timeouts) keep their usual failed verdicts.
- Follow-up edits: a new `implement` run with `resume_session` in the same worktree, naming the `agy-images/` file as
  the reference.
- Limits: 7 aspect ratios (`1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16`, `16:9`); no size, transparency or format
  control; the owner's agy subscription quota. A busy image service that agy reports as text in a normal turn ends
  `empty_diff` with that text.
- If agy renames its image tools, the guard denies the call or no image arrives.

### Reading other repositories

An agy run can read only its `cwd` (and `/tmp`): a read anywhere else is denied, and the denial fails the run
(#152). To let a review or question read another repository, keep `cwd` at the repository under work and name
the other folder in `read_dirs`. Name the narrowest folder, and never widen `cwd` to a parent of many
repositories: that widens what the run may write and what agent-mcp checks for changes.

agent-mcp refuses, before any process starts:

- a relative, missing or non-directory entry (`invalid_request`);
- an entry at, under or containing a protected path (`protected_path`);
- an entry that is, contains, or lies under a credential path, the filesystem root or the home folder
  (`invalid_request`), after the project policy is applied;
- `/proc`, `/sys`, anything below them, and a folder on one of those file systems under another path
  (`invalid_request`): they show the environment of your other processes;
- `read_dirs` on an `implement` run (`invalid_request`): agy writes to a granted folder without asking.

agy is told which folders it may read. A symlink inside a granted folder that points elsewhere is not checked,
as for `cwd`.

`worktree` makes agent-mcp create a linked worktree for the run (#34), so
`cwd` may be the main checkout. It branches `agent/implement-<id>` from the
base, at `<worktrees.root>/<repo>/agent/implement-<id>`, with the repository's
hooks off, copies and links the files `worktrees.copy` and
`worktrees.symlink` name, then applies every usual `implement` check there.
The reply names it as `worktree: { path, branch }`, also while the run is
still running. If the run is refused after creation, the worktree and branch
are removed again. Refusals: `worktree_unsupported` (not `implement`),
`invalid_base` (not a commit) and `worktree_create_failed` (the name exists,
or git, a copy or a link failed). Run `agent-mcp worktree clean` after
merging.

`review_by` chains a read-only review to an `implement` run (#35). When the
run succeeds with a diff, it stays `reviewing` while agent-mcp starts a
`review` run as `reviewer` on that backend, in the same `cwd`, with the
policy's default timeout. The reviewer gets fixed review instructions, the
`implement` prompt, the changed files and the diff (at most 120 KiB in all,
cut with a note); its prompt never holds the implementer's answer. The review goes through
the usual version gate and queue, and adds no delegation level. The
worktree lock is held until it ends. Then the run ends with its own verdict,
which the review never changes, and the result has `review`: `run_id?`,
`backend?`, `state`, `reason?`, `final_text?` (cut at
`policy.max_result_chars`, with `truncated?` and `final?`). A failed
`implement` or one with no diff gets `review: { state: "skipped", reason:
"implement_not_succeeded" | "no_diff" | "diff_unavailable" }`. The last one
means the change could not be compared or saved, so look at the worktree
yourself. Refusals, before anything starts:
`review_unsupported` (not `implement`), `review_same_backend` and
`review_backend_unavailable` (unknown or disabled). A refused or failed
review shows in `review.state` and `review.reason`.

`dry_run: true` runs the admission checks and answers without starting a run
(#65). It needs no prompt, and ignores `wait_s`. It starts no agent and spends
no model turn, and writes no run record, creates no worktree and takes no
worktree lock. The answer has no `run_id` and no `state`, and isn't a tool
error:

- admitted: `{dry_run: true, admitted: true, backend, kind, role, model,
  effort?, service_tier?, timeout_s, caps, would_queue, project_policy?, worktree?: "new",
  review_by?}`, the settings the run would get;
- refused: `{dry_run: true, admitted: false, reason, gate?,
  project_policy?, workspace_file?}`, with the reason a real run would be refused with.

`deadline_exceeded`, `server_exiting`, `invalid_request` (with `field`) and
`preflight_failed` stay `{state: "failed", reason}`: the check didn't finish.

While the config files don't load, every `run_start` answer carries
`config_error: "invalid_config"` and the text adds a hint: the previous policy
is in force.

What the answer can't promise:

- It is a moment in time. Another run can take the worktree lock or a slot
  right after.
- `would_queue` counts this server's runs only, not other sessions' servers.
  It is also true whenever other runs are waiting in this server's queue,
  even when this run would fit a free slot and start ahead of them.
- In a partial clone it never fetches, so a `worktree` base that isn't local
  yet is refused as `invalid_base`, where a real run would fetch it.
- An empty or unreadable `.reap` directory counts as held.
- With `worktree`, it checks the base and where the worktree would go. A
  real run can still fail as `worktree_create_failed` on a name collision,
  a `git worktree add` failure, or a `worktrees.copy` or `worktrees.symlink`
  entry that git doesn't ignore or that isn't a regular file or link.
- Like every `run_start` and `agents_list` call, it first reloads a changed
  config, and a raised cap can then start runs that were already queued.
  The dry run never starts one of its own.

The text fallback leaves out the model, which can be caller text.

A run still `queued` when `run_start` answers carries `waiting_on`, as in
`run_status` (#66).

Send a dry run **without** a prompt. A server older than #65 drops the
unknown `dry_run` key, and with a prompt it would start a real run; without
one it refuses the request as `invalid_request`. A server that supports it
lists `dry_run` in `run_start`'s input schema.

Use routing names such as `economy` or `premium` for tiers. Keep account names,
task data and other private details out of labels. Both labels are optional
for older callers and records. They leave model selection, permissions and
verdicts as before.

### run_batch, batch_status and batch_cancel

Call `run_batch` with two to five distinct IDs in `backends`, a shared
`kind` (`review` or `ask`), `prompt` and absolute `cwd`. Optional fields
are `role`, `skills`, `timeout_s`, `wait_s`, `findings`, `tier` and `route`. Batch members all get the same skills.
A `route` is an automatic pick for every member; a `tier` alone keeps the role's pair and is checked against the
tier floor. A member refused by a floor carries `floor` in its `result`, once
the batch is `done`. Name the diff or plan
in the prompt. Each provider runs independently and uses its own quota.

The reply includes a `batch_id`, a state of `running` or `done`, and
`members` in input order. Each member has a backend, state, and, when
available, a run ID and a reason. Once the batch is `done`, each run carries
its full `run_result` in `result`; while it is `running`, no member does (use
`run_result` to read one answer earlier). A refused member leaves its peers
running.
An unknown backend appears as `?` with reason `backend_unavailable`.

Poll `batch_status` with `batch_id` and optional `wait_s`. Both tools
wait for all members, for up to 20 seconds by default (maximum 50),
within the tool deadline. A member still awaiting admission is `pending`.
Members left unadmitted at the deadline fail with `deadline_exceeded`.
An unknown batch ID returns `not_found`.

`batch_cancel` with `batch_id` cancels every unfinished member at once and
answers like `batch_status`. Finished members keep their results. A member
owned by another server keeps running and carries the reason `run_not_owned`.
A member may still be `cancelling`; poll `batch_status` for the end state.

If the batch's record cannot be written, the server that started the batch
answers both tools from memory and tries the write again, as for
[`run_store_failed`](#reasons-and-error-codes). Other servers see the old record until then.

Whole-batch refusals have `state: failed` and a `reason`. Invalid backend
counts, empty names and duplicates give `batch_backends_invalid`. An
unsupported kind gives `batch_kind_unsupported`. Supplying `review_target`
gives `review_target_unsupported`.

While the config files don't load, `run_batch` answers carry
`config_error: "invalid_config"` and the same hint as `run_start`.

With `findings: true`, each provider receives an output schema requiring a
`findings` array and a `not_checked` field (a string recording gaps, or
`null`). Each finding has `severity` (`important` or `nit`), a string
`summary`, `file` (a string or `null`) and `line` (an integer or `null`).
Every field is required and no other field is allowed, because Codex
enforces structured output strictly (#59). Compare the
providers' `result.structured_output` values to identify agreement. A Codex
member runs such a review as an ordinary read-only turn under the reviewer
contract, because Codex's native review takes no output schema (#59).

### run_status

Input: `run_id`, `after_event?` (cursor), `wait_s?` (0 to 50, default 20),
`until?` (`event`, the default, `terminal` or `any`). A waiting call may see a
state change up to 250 ms after it happens.

Output: `run_id`, `state`, `reason?`, `after_event` (pass it back),
`events` (time and type, from at most 100 log lines per call; tool events add a
validated `name` of at most 64 characters, and consecutive `message_delta`
entries are one entry with their number in `n`), `elapsed_s`, `review?` (`run_id` of a
chained review, once it exists), `service_tier?` (the requested Codex tier),
`waiting_on?`, `progress?` and `result?`.

With `until: "terminal"` and no `after_event`, `events` is empty and
`after_event` is the number of lines in the log. Pass `after_event: 0` to read
from the start.

`until: "any"` waits as `terminal` does, and also answers when another run
finishes or its notice is already waiting: `finished` names that run
([Finished runs in replies](#finished-runs-in-replies)) and the rest describes
the run you asked for, which may still be running. It covers runs of this
server only. Any other reply sent at the same moment may take the notice, for
example a `run_start` waiting for the run that finished. The wait then answers
early without `finished`: call again, or use `runs_list`.

- `waiting_on` (#66), on a `queued` run only, names the limit it waits on,
  the first that applies in this order: `global` (the server is at
  `max_concurrent_runs`), then its own `backend`, `role` or `project` cap
  (`max_concurrent_per_backend`, `max_concurrent_per_role`, a project's
  `max_concurrent_runs`). It is kept in the run's record, so any session can
  read it. It is unrelated to `agents_list`'s `server.waiting_on`, which
  counts what the server itself is busy with.
- `progress` (#66), on a `running`, `cancelling` or `reviewing` run, is read
  from the events log: `{tool_calls, last_event_at?, last_event?,
  last_tool?, files_changed?}`. `last_event` is the type of the last event (`?` when it
  isn't a valid type) and `last_event_at` its time in epoch ms;
  `last_tool` is the newest tool name that passes the name check. Codex
  app-server runs can also show the current turn's `files_changed`. This
  counts files edited with Codex's edit tool and excludes files written by
  shell commands. A run with
  no events yet has `{tool_calls: 0}`. With `until: "terminal"` it comes with
  the final read. A terminal run carries
`result`: the same fields as `run_result` minus `run_id` and `state`. It is
missing while the run is queued, running, cancelling or reviewing, and when the
read hits the deadline; then call `run_result`.

### run_result

Input: `run_id`.

Output: `run_id`, `state`, `reason?`, `final_text`, `structured_output?`,
`verdict` (`status`, `reason?`, `workspace_unverified`), `error?`, `usage?`,
`session_id?`, `model_used?` (Claude only: the model that answered the last turn, which differs from the
requested `model` after a fallback, #208), `tier?`, `escalated_from?`, `truncated?` and `final?` (the answer
was cut at `policy.max_result_chars`; `final` is the resource with all of it),
`diff?` (the resource with the run's diff), `diff_size?` (`added` and `deleted`
lines of the whole change, `bytes` of the stored diff, and `cut: true` when the
stored diff was cut at 1 MiB; absent without a diff, on older runs and when the
size could not be read), `worktree?` (`path` and `branch`
of the worktree agent-mcp created), `review?` (the chained review), `prompt_ignored?` (a Codex native
review, whose target replaced the prompt), `changed_files` (`status`, `path`,
`from?`), `skills?` (`[{ name, path, bytes, sha256 }]`, never the skill text), `tool_calls?` (how many tool calls the backend reported; `0` means
the child used none: a run that had to read files and reports `0` didn't
look, so rerun it or use a higher effort), `denials?` (the first 20 refused
calls; a succeeded Claude `implement` run can have them too, see
[the verdict](security.md#8-verdict)) and `log` (the
events resource). `usage` includes the attempt before a transient retry; a
run stopped without an answer from the backend keeps what it last reported. The prompt is redacted from `structured_output` when it is
at least 32 characters; paths and `session_id` are never redacted. A run that hasn't finished gives
`reason: not_finished`. A refusal has `refused: true` and its `gate?`. Without
a verdict, `reason` is the stored reason, so a run that failed before it
started still says why.

`denials` lists the run's first 20 denied calls, in order, once each one's
`permission_denied` event is in the log; a run with none has no key. Each holds
fixed values and checked tokens only, never the call's input text:

- `name`: the tool name the run already logged for that call (Claude), the
  approval method (Codex) or agy's tool name; `unknown` when there is none.
- `kind`: `command`, `path`, `url`, `mcp`, `patch`, `permissions`,
  `elicitation` or `other`.
- `where?`: `workspace`, `credential`, `secret`, `home`, `tmp` or `other`.
- `program?`: a command's first word, kept only if it matches
  `^[a-z][a-z0-9_.+-]{0,23}$`.
- `path?`: a workspace-relative path, only when `where` is `workspace`.
- `reason?` (agy over ACP only): `credential_path`, `server_not_allowed`,
  `tool_rule`, `read_only`, `no_option` or `delegation`.

`run_status` events show a denial's `name` only.

### run_send

Input: `run_id`, `message`, `how` (`steer` or `follow_up`).

Output: `run_id`, `state`, `error?`, `reason?`. `error` is one of
`unsupported`, `run_finished`, `not_running`, `run_not_owned`,
`not_accepting_input` or `deadline_exceeded`.

`steer` works on Codex (app-server mode) and on Claude. Codex takes it into the
turn at once. Claude takes it at the turn's next tool result; a steer that
arrives after the last tool call runs as a turn of its own, before any queued
`follow_up`, and the run waits for it. If Claude Code does not confirm the steer
within 30 s of the turn's result, the run ends with that result and a
`warning` event; a `follow_up` still queued then does not run, and the run is
`failed`. A run that ends for any other reason except a cancel, with a steer
unconfirmed, gets the same warning. A steer is `unsupported` when no turn is active, or when the
installed Claude Code does not echo input messages. agy and Claude queue a
`follow_up` as the next turn. Codex in exec mode supports neither. A Codex native review (a `review` without
`output_schema`) takes no steer: it is `unsupported` for the whole run, including its later follow-up turns.

### run_cancel

Input: `run_id`. Output: `run_id`, `state` (final, `cancelling`, or
`reviewing` while a chained review is still stopping), `reason?`. `run_not_owned` means another server process started the run;
`agent-mcp runs cancel <id>` in your own terminal stops it (see [Command line](#command-line)).
On a `reviewing` run it cancels the review; the run then ends with its own
verdict and `review.state: "cancelled"`. `run_send` on a `reviewing` run
answers `run_finished`.
A cancel that arrives after the backend has ended on its own, while the run
is still cleaning up, answers the current `state` with
`reason: "run_finished"` and the run keeps its outcome (#63).
A run ends even when its processes could not be stopped. Its event log then
says `cleanup_unverified`: a process may still be alive, and the worktree is
free for the next run again.

### runs_list

Input: `state?`, `limit?` (at most 200, default 50), `cwd?`, `backend?`,
`kind?`. `state` is one run state, or `active` for every run that is not
final (`queued`, `running`, `reviewing`, `cancelling`). `cwd` is an absolute
path: it lists the runs started in that directory or below it, and, when it is
a repository's top folder, every run in a worktree agent-mcp created from it,
chained reviews and resumed runs included. Runs in worktrees you made
yourself, or whose worktree record is gone, are found by the worktree's own
path only.
The filters apply before `limit`. Output: `runs`, newest
first, each with `run_id`, `state`, `reason?`, `model`, `effort?`, `request`
(`backend`, `kind`, `cwd`, `role`, `timeout_s`, `review_by?`), the times,
`review_of?` (on a chained review: its `implement` run), `review_run?` (on an
`implement` run: its review), `waiting_on?` (on a queued run, as in
`run_status`), `tier?`,
`escalated_from?` and `retried?`. The retry flag refers to an internal
backend retry. A refusal is listed with `refused: true`. A read that runs past
the tool deadline replies `runs: []` with `reason: "deadline_exceeded"`
rather than an empty list that looks like no runs. Records this version cannot
show (a state it does not know, a missing field) are left out and do not
count towards `limit`; the server log gives the number skipped.

### config_preview

Pass `patch` as a string containing a JSON merge patch for the base config.
Omit it to open the settings form on a client that advertises form support
or receive `questions` to ask in chat.

A successful preview returns `preview_id`, `target`, `managed`, the
redacted effective `config`, a redacted base `diff`, the `loosening` list
and `next`. `overlay_overrides` lists any paths where the overlay overrides
the merged base. An invalid patch returns `invalid_patch`. An unreadable or
invalid config file returns `invalid_config` with the file as `target`; for
the base file, before any settings form is shown. An unanswered, declined or cancelled
settings form may return `declined`.

### config_apply

Pass only the `preview_id` from a successful preview. On form-capable clients,
the owner confirms the write in the form. Without form support, the tool can
apply a preview whose loosening list is empty. For a loosening change
without form support, or when form confirmation fails, `owner_action` comes
with the terminal `command` for the owner to run.

Success returns `backup` if an existing file was replaced. `managed`
returns redacted base settings as JSON text in `config`. `delegated`
refuses a child run, `preview_expired` means the preview is missing or older
than one hour, `target_changed` requires a fresh preview,
`invalid_config` means the base or overlay file cannot be read or parsed, and
`invalid_patch` means the resulting configuration failed validation.
See [guided setup](guided-setup.md) for confirmation and the CLI fallback.

## Reasons and error codes

**Refused before starting** (`reason` on `run_start`):
`invalid_request`, `invalid_timeout`, `invalid_depth`, `max_depth`,
`backend_unavailable`, `backend_unverified`, `acp_probe_failed`, `binary_not_found`, `invalid_cwd`, `protected_path`,
`protected_path_unresolved`, `linked_worktree_required`, `detached_head`,
`protected_branch`, `staged_changes`, `worktree_locked`,
`worktree_unsupported`, `invalid_base`, `worktree_create_failed`,
`review_unsupported`, `review_same_backend`, `review_backend_unavailable`, `backend_required`, `service_tier_unsupported`, `fork_unsupported`, `images_unsupported`, `images_busy`, `compact_unsupported`,
`output_schema_unsupported`, `resume_unsupported` (a Codex exec review without `output_schema` cannot resume),
`session_busy`, `queue_full` (see [`max_queued_runs`](config.md#max_queued_runs)), `project_policy_invalid`,
`role_backend_missing`, `model_not_allowed`, `quota_exhausted` (the backend reports its quota as used up, see
[`quota_check`](config.md#quota_check)), `delegation_unenforced`,
`mcp_allowlist_unenforced`, `invalid_permissions`, `guard_missing`,
`guard_unprobed`, `deadline_exceeded`, `server_exiting`, `preflight_failed`, `git_timeout`, `workspace_commands`,
`skill_not_allowed`, `skill_unknown`, `skill_untrusted`, `skills_too_large`, `below_floor`, `off_ladder`,
`no_rung`, `routing_blocked`, `label_missing`, `escalated_from_refused`, `escalated_from_not_started`, `retry_in_progress`, `routing_history_unreadable`, `routing_unconfigured` (see [routing](#routing)).

`workspace_commands` means that agy would run commands that the checkout names (MCP servers, hooks or plugins).
`workspace_file` in the reply is the first such file. Remove it, or list the folder in
[`trusted_folders`](config.md#trusted_folders) if you trust it. A dry run with `worktree` looks at the folder the worktree
would be made from, so the real run can answer differently. See
[security](security.md#agy-and-a-checkouts-own-commands).

`invalid_cwd` means that `cwd` is not an absolute path to an existing directory, or that it lies inside a bare git
repository or a folder shaped like one (see [security](security.md#1-workspace)). Use a worktree of that repository.

`invalid_input` is the command line's answer to a wrong option or value of `agent-mcp run`.

`review_failed` is the `reason` of a chained review that failed without a more exact one.

`binary_changed` comes from `doctor --probe`: the CLI was replaced while the probe ran. Run the probe again.

`not_denied` comes from `doctor --probe` for agy: the probe saw no denied shell command, because agy ran it without asking
or never tried it. Runs on that version are refused with `acp_probe_failed` until a probe passes.

`git_timeout` means that one git command did not answer in time. The limit is 60 seconds for a read or a diff, and 10
minutes for `git worktree add` and for each of the snapshot's `git add` and `git write-tree`. The limits are fixed. A diff that takes longer is not stored, and `worktree clean`
keeps a worktree it could not check in time.

`session_busy` covers queued runs too, but only runs of the same server: a run of another server on the same session is
not seen. A dry run does not check it. A run whose backend has ended no longer counts, so a follow-up can start at
once. If another run takes the session before the ended run is retried, that run keeps its failure and is not retried.

An implement run's branch and index are checked again right before the backend starts, also before a retry. A run
that waited while someone switched the worktree to a protected branch, detached its `HEAD` or staged changes ends
as `failed` with `protected_branch`, `detached_head` or `staged_changes`, or with `git_timeout` or
`preflight_failed` if the check itself failed.

Every run, a chained review too, is checked again at the same moment for a disabled backend and a protected folder, by
the newest config the server has loaded. It then ends as `failed` with `backend_unavailable`, `protected_path` or
`protected_path_unresolved`. For a run in a worktree that agent-mcp created for it, the folder the worktree was made
from is checked as well. A backend that already runs is not stopped. An agy run whose checkout has got commands of its own
by then ends with `workspace_commands`, and its events name the file.

`worktree_locked` is also the answer when agent-mcp cannot tell that the old holder is gone: `/proc` hides other
processes (`hidepid`), the processes of a dead server's run cannot be stopped, or the record of the run that held the
lock, or of its review, cannot be read. `agent-mcp doctor`
warns about unreadable records and names their folder. Repair or remove the record once no agent works there.

It is the answer too when the lock was taken in another container (PID namespace) or on another machine, because a
process id means nothing there. A server that died in a container therefore keeps its lock after the container restarts.
Once no server and no agent uses the worktree, run this from the worktree. It prints the lock, whose `run_id` names the
run, and removes it.

```sh
git_dir=$(git rev-parse --absolute-git-dir) && cat -- "$git_dir/agent-mcp.lock" && rm -- "$git_dir/agent-mcp.lock"
```

Then remove that run's folder, `runs/<run_id>` in the state directory, with its log and answer: its record would stay
`running` otherwise. The next recovery pass removes its marker in `active/`.

**Leftovers of a crash.** The next run replaces a lock file that a power loss left empty. The files below name no owner,
so agent-mcp never removes them itself. First confirm that no agent-mcp server and no agent is running.

- A damaged `agent-mcp.lock` keeps the answer `worktree_locked`. From the affected worktree, print and remove it:

  ```sh
  git_dir=$(git rev-parse --absolute-git-dir) && cat -- "$git_dir/agent-mcp.lock" && rm -- "$git_dir/agent-mcp.lock"
  ```

- An empty `agent-mcp.lock.reap` folder does too. From the affected worktree:

  ```sh
  git_dir=$(git rev-parse --absolute-git-dir) && rmdir -- "$git_dir/agent-mcp.lock.reap"
  ```

- An unreadable `meta.json` can keep a reviewed run's worktree locked, and its run is never pruned. `agent-mcp doctor`
  counts these records and writes their run ids to the debug log. This prints the entries; then repair the record or
  remove `runs/<run_id>`, which also removes the run's answer:

  ```sh
  grep -h '"meta_read"' "${XDG_STATE_HOME:-$HOME/.local/state}"/agent-mcp/debug.log
  ```

- A run folder without a `meta.json` belongs to a run that never started, or whose record a power loss took. It is not
  listed or pruned. This lists them; add `-exec rm -r -- {} +` to remove them:

  ```sh
  find "${XDG_STATE_HOME:-$HOME/.local/state}/agent-mcp/runs" -mindepth 1 -maxdepth 1 -type d ! -name '.*' ! -exec test -e '{}/meta.json' \; -print
  ```

- `.tmp` files in `batches/` are records that were never finished:

  ```sh
  find "${XDG_STATE_HOME:-$HOME/.local/state}/agent-mcp/batches" -maxdepth 1 -type f -name '*.tmp' -print -delete
  ```

**Verdict** (`reason` on a finished run): `exit_nonzero`, `backend_failed`,
`backend_unverified`, `unsupported`, `denied_actions`, `empty_response`,
`modified_workspace`, `branch_changed`, `head_moved`, `staged_changes`, `git_timeout`,
`empty_diff`, `schema_mismatch`, `schema_timeout`, `cancelled`, `timed_out`, `server_exited`,
`run_store_failed`, `agy_settings_changed`.

`run_store_failed` means that the server could not write the run's record or
its answer. If it cannot write this verdict either, it answers `run_status`,
`run_result` and `run_cancel` from memory and tries the write again every 30
seconds and once when it stops. Until a write succeeds, `runs_list`, the
`final` and `diff` resources, other servers and the `agent-mcp runs` commands
(`runs cancel` too) still see the run as not finished.

**Tool calls**: `not_found`, `not_finished`, `deadline_exceeded`,
`internal_error`.

**`error` on a result** is always a code, never free text:
`unsupported`, `backend_unverified`, `approval_unanswered`, `cleanup_failed`,
`owner_action`, `interrupted`, `agent_selection`, `effective_settings_mismatch`,
`agy_settings_changed`, `backend_event_unhandled` (agent-mcp could not handle a record of the backend; never retried),
`backend_start_timeout` (Codex did not answer its first requests in time and no
turn ran; retried only when listed in `transient_errors`),
`mcp_inventory_unexpected`, `auth_required`,
`quota_exhausted`, a configured transient pattern, or `backend_error`. The
backend's own words are only in the event log.

`auth_required` (signed out) and `quota_exhausted` (out of quota or usage
limit) are read from the backend's structured error fields only: Codex
`codexErrorInfo`, the final `turn.failed` 401 of `codex exec`, and Claude's
assistant `error`. agy is not classified. Such a run is never retried,
returns no `final_text` or `structured_output` (for Claude, also when it was
cancelled or timed out), and carries a fixed `hint`:
`log in to <backend> again: …` or `the <backend> subscription is out of
quota; try later or use another backend`.

## Refusals

A refused `run_start` has `refused: true`, a `reason` and a `run_id`. For
`backend_unverified`, `gate` says why:

- `installed_version?` and `tested_version?`, each kept only when it looks like
  a version (letters, digits, `.`, `+`, `_` or `-`, at most 64 characters);
- `state`: `unverified` (not tested, not probed) or `failed` (the probe failed).

The hint names `agent-mcp doctor --probe --backend <id>`. For
`project_policy_invalid` it names `agent-mcp project check`, and for `workspace_commands` the `trusted_folders` setting.

`acp_probe_failed` means agy's ACP permission probe failed for the installed
agy version: every agy run on the ACP transport is refused, and
`allow_unverified` does not lift it. `gate.state` is `failed`, and the hint
names `agent-mcp doctor --probe --backend agy`; a passing probe clears it. A
version with no probe yet is admitted, and the run's events start with a
`warning` event `acp_unprobed` (#126).

`binary_not_found` means the configured binary (`backends.<id>.binary`, or
the name on `PATH`) was not found when the run was admitted.
`allow_unverified` does not cover it: it admits an unchecked version, never
a run with no binary.

Each run is bound to the backend executable whose version passed the gate,
so the program that runs is the one that was checked. A bare `binary` name
is looked up on the server's `PATH` again at most every 5 seconds, so after a
backend updates itself a running server uses the new executable once its
version is probed, without a reconnect (#59).

A run in a repository with `.agent-mcp.json` carries `project_policy`:
`applied` when the file was valid (also on refusals it caused, such as
`protected_branch`), `invalid` when the file refused the run. It appears on
`run_start`, `run_status`, `run_result`, `runs_list` and batch members.

Run
`agent-mcp runs show <id>` to see the record.

A refusal keeps a metadata-only run record: `state: failed`, `reason`,
`refused`, `gate` and the request's backend, kind, role and timeout. `cwd`
is the resolved path, or `""` when the request was refused before its
`cwd` was resolved. No prompt, environment or config is written.

## Routing

With a [`routing`](config.md#routing) block (#118), every run's model and effort are checked against a floor:
the highest of its role's floor, the reviewer floor for `kind: review`, its tier's floor and its domain's floor.
A pair below it is refused with `below_floor`; a pair not on the ladder, when a floor applies, with `off_ladder`.
A pair is on the ladder only when its effort matches the rung's exactly, so an effort the rung does not name, or
none where the rung names one, is `off_ladder` too.
The refusal carries `floor: { rung, reasons }`, and so does `run_result` for the refused run. A chained review
keeps its reviewer pair and inherits the parent's `tier` and domain; its refusal is in the parent's `review`
(`reason` and `run_id`), and `run_result` on that `run_id` gives the floor.

A `route` without `model` and `effort` picks a rung from route memory: the cheapest rung with at least two
passes and more passes than model failures, one rung lower if that is untested. Without one it climbs above
the highest rung that is too weak (two or more model failures and no more passes than failures), else it takes
the tier's start rung, always raised to the floor. History goes below the start rung freely, but above it (or
above a higher floor) only when a rung in between is too weak. When the top rung is too weak the pick stays
there if it is the start rung (or a higher floor), or if a rung from there up is too weak as well, else it takes
the start rung (raised to the floor); model failures never make it `no_rung`,
which means only that no rung from there up has a pair for this backend that the role allows. Only a rung's ten newest `pass` and `model-fail` labels of its current pair count;
a label without a stored model, from an earlier version, always counts. A retry with `escalated_from` follows its task's attempts: a model failure climbs to
the next different pair, a brief or environment failure stays, and the task stops (`routing_blocked`) after
three failures or two model failures. Rungs whose model the role's `allowed_models` leaves out are skipped, and
a dry run lists them in `reasons`; when only those are left, the refusal is `no_rung`. An unlabelled newest attempt is
`label_missing`. A retry is refused with `routing_history_unreadable` while an unreadable run record without a label may
be one of its attempts. A refused run is no attempt:
a retry with a `route` that names one in `escalated_from` is refused with `escalated_from_refused`, so name the
attempt itself; `runs next` on one is `run_refused`. A run that ended in the queue, without a `started_at`, is no attempt either and needs
no label: such a retry is refused with `escalated_from_not_started` while its record is kept, and `runs next` and `runs label` on it are
`run_not_started`. Name the attempt before it, or start without `escalated_from`. One automatic retry of a task is admitted at a time: a second
one meanwhile is refused at once with `retry_in_progress`, so wait for the first and label it. This holds within one
server only; two servers on one state directory can still both start a retry. A run without a `route` is in no task and keeps the plain
link. Without a routing block
the pick is `routing_unconfigured`.

Route memory holds only the manager's labels: `agent-mcp runs label <id> --outcome pass|model-fail|brief-fail|env-fail [--cause <text>]`.
`--cause` keeps a short reason with the label. Only a finished run (`run_not_finished`) that was routed (`not_routed`) can be labelled.
`model-fail` is refused with
`label_conflicts_with_failure` on a run that ended with `quota_exhausted` or `auth_required`;
label such a run `env-fail`. A run that merely succeeded teaches nothing. Picked runs record `work_class`, `domain`, `root`, `rung` and
`picked`, and a labelled run its `label`, on `run_result` and `runs_list`.

To teach this host's pick what another host learned, move the labels over:

```bash
ssh other agent-mcp runs labels export | agent-mcp runs labels import -
```

Both hosts need the same `ladder` in their routing block, because the same rung id could otherwise mean another
model. Any other ladder is refused with `ladder_mismatch`, input without the export's header with
`not_a_label_export`, and a host without a routing block with `routing_unconfigured`: exit 1, and nothing is
written. `import` also takes a file. It prints `{"imported":N,"skipped":N,"invalid":N}`. A label is `skipped` when
this host already has one for that run with the same or a later date, so importing twice is harmless. A line is
`invalid` when a field is not what `runs label` writes, it is dated more than a day ahead, or it is
4 KiB or longer; such lines are only counted. `runs report --by route` counts imported attempts, but `runs next` and `runs show` do not know the
imported run ids: those runs are on the other host. Keep a copy of `route-memory.ndjson` before a first import
if you may want to undo it.

## Tool errors

`isError: true` is set on:

- `run_start` when it refuses, or fails before a run exists;
- `run_batch`, `batch_status` and `batch_cancel` when `state` is `failed`;
- `run_status`, `run_result`, `run_send` and `run_cancel` on `not_found`, and
  when the tool itself fails (`internal_error`, `deadline_exceeded` before the
  run could be read, `server_exiting`). `state: failed` then describes the
  call, not the run.

It is never set for a started run that failed. Read its `reason` and `state`
instead.

A `run_start` refused as `invalid_request` carries `field`, the input that was
refused (never its value), and the text adds `field: <name>`. It is absent when
the refusal isn't about one input.

## Resources

- `agent-mcp://runs/{id}`: metadata, applied permissions, verdict and session
  id. Never the prompt.
- `agent-mcp://runs/{id}/events`: the event log, 100 events per read, as
  `{events, total, next?}`. Read `agent-mcp://runs/{id}/events?after=<next>`
  for the next page. This is where transcript text is.
- `agent-mcp://runs/{id}/final`: a finished run's whole answer, as
  `text/markdown`. Results link it as `final` when they cut the answer.
- `agent-mcp://runs/{id}/diff`: the unified diff a finished run made in its
  worktree, as `text/x-diff`: at most 1 MiB of diff, and a longer one is cut
  there and ends with the line `# agent-mcp: diff truncated at 1 MiB`. Results link it as `diff` when it
  exists. It can hold anything in the worktree, secrets included, and never
  appears in a tool reply.

## Prompts

- `handoff` (`task`): how to hand a task to another agent and check it.
- `second-opinion` (`target`): how to get a read-only review and verify it.
- `configure` guides the owner through previewing and applying configuration.

The server also sends instructions at connect time (at most 700 characters): what it does, the order of the main tools and
the rule to check a run's verdict yourself. Clients that show server instructions to the model get them without a prompt.

## Finished runs in replies

Every tool reply may carry `finished`: the runs this server finished since
its previous reply, each `{ run_id, backend, kind, state }` (fixed values;
anything else is `?`), with one text line per run:
`agent-mcp: run <id> <state> (<backend> <kind>)`. A run appears once, never
on the reply that already reports it as final, and at most 20 wait for the
next reply. A reply that asks for input (`config_apply` waiting for the
owner) leaves them for the next one (#40). So does a call the client
cancelled, whose reply is never delivered: its notices, including one for the
run it was waiting on, go out with the next delivered reply.

## Text fallback

`run_result`, `run_start` when it returns a result, and a terminal `run_status`
put the state, reason, run id and then `final_text` in the text content,
followed by `review <state>[: <reason>]` and the review's text when there is a
chained review. `agents_list` lists each
backend's availability and delegation; `runs_list` gives a count; the others
in the run lifecycle give state, reason, error and run id on one line. A
queued run adds `waiting on <limit>`, and a running one `<n> tool calls,
last <tool>` (#66).
The configuration tools include the diff, loosening list, questions or
follow-up command when applicable.

## Command line

Every command and option. `agent-mcp --help` prints the same list, and
`agent-mcp --version` the version. The notes below and
[install](install.md#check-the-backends) say how they behave.

| Command | Options | Does |
| --- | --- | --- |
| `agent-mcp serve` | none | runs the MCP server on stdio; the default without a command |
| `agent-mcp doctor` | `--backend`, `--json`, `--probe`, `--probe-if-changed` | checks CLIs, logins, guards and versions |
| `agent-mcp install <claude\|codex\|agy>` | `--print`, `--yes`, `--allow-tools` (agy) | registers a client |
| `agent-mcp config show` | none | prints the effective config, redacted |
| `agent-mcp config preview <patch.json>` | none | shows what a patch would change |
| `agent-mcp config apply <preview_id>` | `--yes` (safe changes only) | writes a previewed change |
| `agent-mcp run` | `--kind`, `--prompt`, `--prompt-file`, `--backend`, `--cwd`, `--role`, `--model`, `--effort`, `--mode`, `--agent`, `--service-tier`, `--tier`, `--route`, `--escalated-from`, `--skill`, `--review-target`, `--resume-session`, `--fork`, `--output-schema`, `--timeout-s`, `--wait-s`, `--worktree`, `--review-by`, `--read-dir`, `--image`, `--compact`, `--dry-run` | starts one run; see the [`run_start`](#run_start) fields. `--prompt-file` reads the prompt and `--output-schema` the JSON schema from a file; `--skill`, `--image` and `--read-dir` can be repeated and fill `skills`, `images` and `read_dirs` |
| `agent-mcp runs list` | `--state`, `--limit`, `--backend`, `--kind`, `--project`, `--since`, `--unlabelled` | lists runs |
| `agent-mcp runs show <id>` | none | prints one run's record |
| `agent-mcp runs result <id>` | `--full` | prints the answer and verdict |
| `agent-mcp runs diff <id>` | none | prints the stored diff |
| `agent-mcp runs why <id>` | `--last [n]` instead of an ID | explains how a run ended |
| `agent-mcp runs --active` | `--short` | lists active runs, for a status line |
| `agent-mcp runs --follow [<id>]` | `--replay` | shows runs live |
| `agent-mcp runs wait <id>...` | `--any` | waits for runs to end |
| `agent-mcp runs cancel <id>` | none | stops a run |
| `agent-mcp runs news` | `--project` | names runs that finished since the last call |
| `agent-mcp runs observe [<id>]` | `--limit`, `--after-event` | prints run metadata for a viewer |
| `agent-mcp runs report` | `--since`, `--until`, `--by route` | sums usage |
| `agent-mcp runs prune` | `--dry-run`, `--confirm` | removes old records |
| `agent-mcp runs label <id>` | `--outcome`, `--cause` | records how a routed run went |
| `agent-mcp runs labels export`, `agent-mcp runs labels import <file>` | none | moves labels between hosts |
| `agent-mcp runs pick` | `--backend`, `--work-class`, `--domain`, `--tier`, `--role`, `--kind` | shows which rung routing would pick |
| `agent-mcp runs next <id>` | none | shows the rung for a retry |
| `agent-mcp worktree clean` | `--dry-run`, `--include-dirty`, `--json`, `--confirm` | removes worktrees agent-mcp made |
| `agent-mcp project check [dir]` | none | checks a `.agent-mcp.json` |


```sh
agent-mcp runs
agent-mcp runs list --state failed --limit 5
agent-mcp runs list --project . --since 24h --unlabelled
agent-mcp runs report --since 2026-11-01T00:00:00Z --until 2026-12-01T00:00:00Z
agent-mcp runs report --since 7d
agent-mcp runs prune
agent-mcp runs prune --confirm <token>
agent-mcp runs --active --short
agent-mcp runs --follow [<id> [--replay]]
agent-mcp runs observe [--limit N | <id> [--after-event N]]
agent-mcp runs cancel <run id>
agent-mcp runs result <run id> [--full]
agent-mcp runs diff <run id> | git apply --check
agent-mcp runs news --project "$PWD"
agent-mcp runs labels export
agent-mcp runs labels import <file|->
agent-mcp worktree clean [--include-dirty] [--json]
agent-mcp worktree clean --confirm <token>
```

- `agent-mcp runs list` prints one JSON line per run, newest first: 50 by
  default, at most 200 with `--limit`. Filters look at every run in the store
  before the limit applies, and combine: `--state`, `--backend`, `--kind`,
  `--since` (created at or after a UTC timestamp, or an age such as `30m`,
  `24h` or `7d`), `--project <dir>` (its `cwd` is in that folder, or it ran in
  a worktree agent-mcp created from that repository, for this run or another)
  and `--unlabelled`
  (finished, routed runs that `runs label` accepts and that have no label yet).
  With `--project`, a run whose own worktree record cannot be read, and that
  matches in no other way, is left out and named on stderr.
- `agent-mcp runs --active` prints the active runs (queued, running,
  reviewing, cancelling) as `runs list` does, plus `idle_s`, the whole seconds
  since the run's event log last changed (not for a queued run, or without a
  regular log file); `--short` prints one line for a
  status line, such as `agent-mcp: 2 running, 1 reviewing`, or nothing. It
  reads only the index of active runs (`$XDG_STATE_HOME/agent-mcp/active/`),
  skips runs whose server is gone, and never loads the configuration,
  reconciles or writes.
- `agent-mcp runs --follow [<id> [--replay]]` shows live state changes and event types,
  with valid tool names and a final summary of elapsed time, recorded tokens
  and any chained review. A queued run's line ends with `, waiting on
  <limit>`, and a new line is printed when the limit changes (#66). It never
  shows prompts, event text, tool inputs or outputs, or answers. Give an ID to follow a single run or see its summary
  if it has finished; add `--replay` to print a finished run's events before
  that summary (`--replay` needs an ID). A stream of message deltas prints one
  `message` line per 10 s of event time. Omit the ID to follow all live runs, including new
  runs that appear while the command is running. It exits when no runs are
  left, or on Ctrl-C. The read-only view works well in a herdr pane.
- `agent-mcp runs observe` prints every run in the store, newest first, as one
  JSON array for a viewer (#234): `run_id`, `backend`, `kind`, `role`,
  `state`, `created_at` and `elapsed_s`. `--limit <n>` (1 or more, not with an
  ID) keeps only the newest `n`. With an ID it prints only that run,
  with `events` (the time `t` and the `type` of each) and `after_event`. A
  page covers at most 100 lines of the log; pass `after_event` back as
  `--after-event` for the next one. An unknown ID prints `[]`. It never
  loads the configuration, reconciles or writes, and passes over damaged
  records. It never shows prompts, paths, event text or answers.
- `agent-mcp runs wait <id>...` waits until every run named has ended and
  prints one final line per run, in the follow view's format. With `--any` it
  returns after the first run or runs that end. It only reads the store and
  never loads the configuration or reconciles. Its exit status:

  | Status | Meaning |
  |---|---|
  | 0 | every awaited run succeeded |
  | 1 | a run ended otherwise (failed, cancelled or timed out) |
  | 2 | usage error |
  | 3 | a run has no record, an unknown state, or its server died; wins over 1 |

- `agent-mcp runs cancel <id>` stops a run from any terminal, whichever server
  started it. It leaves a request in the store; the server that owns the run
  looks for one every second and cancels the run as `run_cancel` does. The
  command waits for the end, prints `{"run_id", "state"}` and exits 0. The
  state is the real one: a run whose backend had already ended keeps its
  result. A finished run prints its state, and a run whose server died is
  recovered first. Otherwise it exits 1:

  | Answer | Meaning |
  |---|---|
  | `reason: "not_picked_up"` | after 10 s the server had not taken the request (an older version, it hangs, or the run has ended but its record cannot be written yet, see `run_store_failed`: try again later); the request is withdrawn |
  | `reason: "still_stopping"` | the request was taken, but the run had not ended after 50 s |
  | `reason: "request_failed"` | the request could not be written |
  | `reason: "not_recovered"` | the run's server died and its record could not be finished, for example a run under review while another record in the store is unreadable |
  | `no such run` on stderr | the store has no such run |
  | `delegated` on stderr | `AGENT_MCP_DEPTH` is set and not `0`: a delegated agent may not ask |

- `agent-mcp runs result <id>` prints a finished run's result as one JSON
  object, the same as the `run_result` tool, answer included. An unfinished
  run prints `reason: not_finished`. When `policy.max_result_chars` cut the
  answer, `--full` puts the whole of it in `final_text` and leaves out
  `truncated` and `final`.
- `agent-mcp runs diff <id>` prints the diff stored for a finished run, as it
  is, so it can go to `git apply`. On a terminal, control and bidirectional
  characters are escaped, because the text comes from the child; in a pipe or
  a file it is raw. A stored diff is cut at 1 MiB, and then ends with a line
  that says so. It names a changed binary file but does not hold its content,
  and bytes that are not UTF-8 are replaced. Do not apply a cut diff, which is
  incomplete; `git apply` refuses one with a binary change. Like the diff
  resource, it can hold secrets. Without a stored diff it prints
  `agent-mcp runs: no stored diff` on stderr and exits 1.
- `agent-mcp runs why <id>` says why a run failed, for the owner only
  (#67). It prints the run's state, reason, error and hint, then every
  `error` and `warning` event with its time, then the run's entries from
  the debug log. `agent-mcp runs why --last [n]` prints the newest `n`
  debug entries (default 10), for a failure whose reply carried no run id,
  such as `preflight_failed`. Text is printed with control characters
  escaped. It reads the store without creating it, and exits 1 for an id
  with no record and no entries.
- `agent-mcp runs news --project <dir>` lists, at most five, the runs in
  that project (by `cwd`, or a worktree agent-mcp created from it, for this
  run or another) that
  finished since the previous call for the same project, with their id,
  backend, kind, state and any chained review's state. The first call only
  records the time. It prints only those fixed values and never fails: on any
  error, such as a damaged worktree record of a run it would check, it prints
  nothing, exits 0 and reports those runs once the error is gone. When two sessions start in the same
  project at once, only one of them prints. The Claude plugin's SessionStart
  hook runs it.

- **Preview, then confirm (#178).** `runs prune` and `worktree clean` never
  delete on their own. Run without options (or with `--dry-run`, the same
  thing), each one lists every item it would remove and prints a token:

  ```text
  token 3f0c…  (valid 10 minutes)
  agent-mcp runs prune --confirm 3f0c…
  ```

  `--confirm <token>` then removes exactly the items that preview listed, and
  nothing that became eligible since. Before it removes anything, it checks every
  listed item again. If any item changed, has gone, or (for prune) became too new
  for `policy.retain_days`, it removes nothing and names the item. A token works
  once, for 10 minutes, and only for the command that printed it. A refused
  confirm has used its token too: preview again. Tokens are files in
  `$XDG_STATE_HOME/agent-mcp/cleanup-previews/`. A preview with nothing to remove
  writes none.

- `agent-mcp worktree clean` lists the worktrees agent-mcp created that are
  merged into their base (at least one commit), or older than
  `worktrees.retain_days` with no commits. When the base was a commit, or its
  branch is gone, a worktree with commits counts as merged if another local or
  remote-tracking branch contains them; `agent/` branches do not count. A squash
  merge is not detected. It prints one line per worktree
  (`would remove`, `kept (<why>)`, `would drop` for a record whose worktree is
  gone) and a total. It keeps a worktree that holds agent-mcp's state directory
  (`state directory inside a worktree`), and any worktree with uncommitted or untracked work,
  edits hidden by index flags (`assume-unchanged`, or `skip-worktree` on a file
  that exists), a live lock, or no longer matching its record. A stale lock (its process is
  gone) does not keep it. It also keeps a worktree whose path cannot be read
  (`path unreadable`), and one git would refuse to remove: locked with
  `git worktree lock` (`locked`) or holding a populated submodule (`submodules`).
  A worktree that holds another worktree of the same repository, for example in an
  ignored `.claude/worktrees/`, is kept too (`nested repository`). A link that
  agent-mcp placed there (`worktrees.symlink`) is not untracked work, even when git
  does not ignore it, as long as it still has its target and the worktree's record
  lists it. Taking such a link out safely needs Linux: on macOS the worktree is kept (`links git shows as untracked`), so
  ignore the links in git, or remove them by hand and run `worktree clean` again. It also lists a worktree at `<root>/<repo>/agent/<name>` that no
  record names, as `kept (no record; check it and remove it by hand)`; a run that
  is being created right now can show up this way, so check first. Where a
  stopped cleanup left the record set aside with no journal, the line names that
  file and says to move it back. Neither is ever removed by `--confirm`. With
  `--confirm <token>`, it:
  - takes the listed worktrees' locks;
  - checks each one's identity, `HEAD` and clean state again, and moves its
    record aside;
  - right before each removal, checks its identity, `HEAD` and clean state once
    more, that it holds no other worktree, and that no other process is using it,
    such as a shell or an editor;
  - deletes the placed links git does not ignore, never what they point to. Each is first moved to a private folder beside
    the worktree and checked there; if it is something else, it goes back and the worktree stays;
  - runs `git worktree remove` and `git branch -d`, never with force. If git
    refuses to remove the worktree, it puts those links back; the failure names
    any it cannot.

  It prints `removed`, `dropped` and a total. If one removal fails, the others
  still run, and it exits 1 with `removed <n> of <total>` and each failure. When
  `git worktree remove` refuses, the failure ends with the first line of git's
  message.
  agent-mcp's lock does not stop other programs: a file saved, or a worktree
  moved with plain `git`, in the moment between the last check and the removal
  is not caught. Close your editors first.

- `agent-mcp worktree clean --json` prints the same preview as one line,
  `{"entries":[…],"token":<id or null>}`, and the token works with `--confirm`
  as usual (`--json` with `--confirm` is a usage error). Each entry has `path`,
  `outcome` and, when there is one, `why`; a worktree with a record also has
  `run_id`, `branch` and `created_at` (milliseconds). Control and format
  characters and line separators are written as `\uXXXX`. `token` is `null`
  when there is nothing to confirm.
- `agent-mcp worktree clean --include-dirty` is a preview-only flag (passing it
  with `--confirm` is a usage error). It also previews dirty worktrees that
  are eligible for removal, printing
  `would remove (dirty) <path> (n staged, m unstaged, k untracked)`. A dirty
  worktree is kept instead if it has `unmerged entries`, `index flags`,
  `submodules`, a `nested repository`, a `special file`, `ignored files`, is
  `too large to save` (64 MiB per patch), `work can't be saved exactly`, is
  `in use by a process`, `cannot check processes`, or has the
  `state directory inside a worktree`. The preview looks for such processes once,
  for all worktrees together; the confirm looks again right before each removal.
  The copies and links that agent-mcp placed
  there do not count as `ignored files` while they are unchanged, if the
  worktree's record lists them: they are not in the patches, and go with the
  worktree. An edited copy or a replaced link keeps it.
  On `--confirm <token>`, it writes patches under
  `<stateDir>/worktree-patches/confirm-<uuid>/<run_id>/` (`staged.patch`,
  `worktree.patch`, and `restore.md`; 0600 files in 0700 folders, kept until
  you delete them) before removing the worktree. To restore, `restore.md`
  gives `git worktree add --detach` at the recorded HEAD, then
  `git apply --index staged.patch`, then `git apply worktree.patch`.
  A worktree that changed after its patches were written is moved back and
  reported, and the others still run.
- Every confirm with something to remove or drop first writes a journal under
  `<stateDir>/worktree-patches/`. Without dirty worktrees, the journal is
  deleted at the end. Any unfinished cleanup, with or without
  `--include-dirty`, leaves its journal open. The next preview lists each of
  its worktrees as `would recover` with what will happen, and for a dirty one
  also the folder it was moved to and its original path; other worktrees are
  offered as usual, and one `--confirm` does both. Recovery puts back the
  record of each worktree that is still there, and of each record that was to be
  dropped, which the next preview offers again. Before that it puts back the placed links the cleanup took out. It replaces
  nothing, and a link's folder that was moved or replaced is not followed: the line then says `links not put back`, with
  the path of any file that was set aside in a `.agent-mcp-links-…` folder beside the worktree. Put the link back by
  hand or repair the folder, then run `worktree clean` again; the journal stays until every link is back. If anything it would put back changes after
  the preview, the confirm answers `journal changed`. It removes a moved folder only when its
  `HEAD` is the saved one and every file still in it matches the saved patches,
  or is an unchanged copy or link that agent-mcp placed.
  A changed one, or one where such a copy or link has a folder of its own, goes
  back to its original path. If that path is taken, or the
  folder lost its `.git` file, it is `kept` and the line says what to do. Once
  you have dealt with such a folder and deleted it, the next preview offers to
  drop its registration, unless git's index there holds staged work that is not
  in the patches. The patches always stay.

- `agent-mcp runs prune` lists finished runs older than `policy.retain_days`,
  old batch records and expired config previews, then `would prune <n> runs,
  <m> batches, <k> previews` and the token. With `--confirm <token>` it moves
  each listed item aside in its own folder (`.pruning-<id>-<uuid>`), checks it
  again, and only then deletes. If any check fails, it puts every item back and
  removes nothing. It never moves an item back over anything at its path. A run
  folder goes back only when its path is free; an empty folder made in the
  instant between that look and the move is the one thing it can replace. An
  item that can't go back stays at the path it prints (`<id>: left at <path>`).
  A failed delete exits 1 with `pruned <n> of <total>`. A running server also
  prunes at start and once a day, with no token, and removes expired tokens;
  a nested server never does.
- Every claim (`.pruning-<id>-<uuid>`) has an owner record in
  `prune-owners/<uuid>/`: the pruning process, by pid and start time, and a
  `committed` marker written only after every check passed (#183). The next
  prune finishes a claim only when its owner is proven gone or has given the
  claim up: a committed claim is deleted, and an uncommitted run folder or
  batch is put back. A config preview or cleanup token is never put back,
  because it may have been used since. A claim whose owner is alive is left
  alone. `runs prune` lists the claims it leaves in place, with the reason,
  under `left in place:` before the token. Claims from versions before #183
  have no owner record: they are listed, never deleted. Inspect each one, then
  rename it back or remove it by hand.

- `agent-mcp runs show <id>` prints one run as a JSON line, without the answer
  or structured output. Both `runs list` and `runs show` include saved labels
  when present.
- `agent-mcp run --backend codex --kind ask --prompt "…"` starts a run,
  waits for it and prints exactly one JSON line. It exits 0 only for
  `succeeded`; Ctrl-C cancels. It spends model turns. Other options:
  `--prompt-file`, `--cwd`, `--role`, `--model`, `--effort`, `--tier`,
  `--escalated-from`, `--mode`, `--agent`, `--review-target`,
  `--resume-session`, `--output-schema` (a file), `--skill` (repeatable), `--timeout-s` and `--wait-s`,
  `--image` (repeatable), `--compact`, `--worktree <base>`, `--review-by <backend>`
  and `--read-dir` (repeatable). A relative `--image` or `--read-dir` path is
  resolved against the current directory, not `--cwd`.
  With `--worktree` the line has `worktree` (`path` and `branch`). With
  `--review-by` it has `review`: the reviewer's `run_id`, `backend`, `state`,
  `reason` and `error`, never its text (read it with `runs result`). The exit
  status follows the implement run's own state, not the review's.
  `-h` or `--help` prints the usage only as the first argument after `run`;
  anywhere else it is a failure like any other bad input.
  If the run's record disappears while it waits, the backend is stopped and
  the line is `{"run_id":"…","state":"failed","reason":"run_not_found"}`. If
  the run had already ended by then, the line has its final state from memory,
  with the reason `run_store_failed`.
- `agent-mcp run --dry-run --kind ask --backend codex` checks admission only
  (#65): no prompt needed, no model turn, nothing written. It prints the
  answer as one JSON line and exits 0 when admitted, 1 when refused and 2 on
  a usage error.

### Usage reports

`runs report` reads retained metadata, including runs outside the recent-list
limit. Both bounds use ISO 8601 UTC timestamps ending in `Z`, with whole
seconds or up to three fractional digits, or an age counted back from now in
minutes, hours or days, such as `30m`, `24h` or `7d`. `--since` must precede `--until`,
which defaults to the time the command runs. The report includes succeeded,
failed, cancelled and timed-out runs that finished at or after `--since`
and before `--until`. Records that cannot be read
are left out; `agent-mcp doctor` counts them.

The command prints one JSON object with normalized `since` and `until` and
a `groups` array sorted by `backend`, `model` and `tier`. Unlabelled runs
have a `null` tier, sorted first within their backend and model. In each
group, `runs` counts all included outcomes, `passed` counts successes and
`escalations` counts runs with an `escalated_from` link. `pass_rate` and
`escalation_rate` are fractions of `runs`.

Under `tokens`, each of `input_tokens`, `output_tokens`, `total_tokens` and
`cached_input_tokens` has a `sum` and an `observed_runs` count.
`cached_input_tokens` is the part of `input_tokens` read from the provider's
cache, not an addition to it, and is absent from a run that gave no figure.
agy `print` runs never have it: agy counts their cache reads outside
`input_tokens`, so agent-mcp leaves them out of every column.
Each field counts finite nonnegative integers separately, including recorded
zeroes. A field with no observations has a `null` sum.
A native Codex review records no usage (one recording, Codex 0.172), so it is not counted here unless
it took a follow-up, which is an ordinary turn with usage. Usage reported on a Codex sub-agent's own thread is not added
to the run; whether the parent's total includes it was not checked against a live Codex.

A run's figures include the attempt before a transient
retry, and a run stopped without an answer from the backend counts with what it
last reported, also when its server closed or died before it ended. For Claude
and agy that is their last finished turn. After a transient retry, a dead
server's run has only the figures of the last attempt that reported any.

A group's `model` is the requested one. `models_used` counts its runs by the
model that answered, for runs that recorded one; a group with none has no such
field. A group's tokens are not split by answering model. An empty window returns `groups: []`. A scan error or
deadline exits nonzero with an error on stderr and no totals on stdout.

`runs report --by route` groups routed tasks instead, by `backend`, `work_class`, `start_rung` and `pass_rung`
(#118). A task is one `root` and is in the window when its newest attempt is. Its start rung is the root
attempt's own, or `unknown` once that attempt is neither retained nor labelled. Columns: `tasks`, `passes`,
`model_failures`, `escalations`, `unlabelled` (attempts with no label; a run that never started is no attempt) and `tokens` (`sum`, `observed_attempts`).
`tokens` covers unlabelled attempts too, chained reviews included, while their run is retained.
`runs pick --backend B --work-class C [--domain D] [--tier T] [--role R] [--kind K]` prints the pick with its
floor and reasons; `runs next <id>` prints the rung a retry of that run's task would get, or why it stops.
