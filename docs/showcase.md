# agent-mcp feature tour

![Five small stations on one platform joined by a teal path: a speech bubble, a magnifying glass, a branching tree, three figures at a round table and a signpost](images/tour.webp)

agent-mcp is an MCP server and a command line that lets one coding agent hand
work to another. Your Claude Code, Codex or agy session can ask a second agent
a question, get a read-only review from a different provider, or give it a
change to implement in its own git worktree. API keys are stripped, so each
CLI runs on its own subscription login, and every run that starts ends with a
verdict that checks what really changed.

[Watch the 80-second video](video/showcase.mp4) (silent, with captions), or read on.
Each section below says when to use a feature, shows one example and its real
output, and links to the reference.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
flowchart LR
  M["Manager session<br/>(Claude Code, Codex or agy)"] -->|MCP over stdio| S["agent-mcp server"]
  U["You, in a terminal"] -->|agent-mcp run| K["agent-mcp CLI"]
  S --> P["Policy, caps and<br/>version gate"]
  K --> P
  P --> C["codex"]
  P --> A["agy"]
  P --> L["claude"]
  S --> R[("Run store<br/>~/.local/state/agent-mcp")]
  K --> R
  U -->|agent-mcp runs| R
```

The pictures, "After the run" in section 6 and section 15 come from agent-mcp 0.4.3
(30 December 2026). The other output comes from 0.1.0 (commit 2946650, 6 December
2026). Both were run in a small scratch repository at `~/src/app` that holds one file, `calc.py`. Long
output is trimmed with `…`. Run ids are shortened to 8 characters. The models
are the ones configured in December 2026: Codex `gpt-6-luna` for explorers and
`gpt-6.2-astra` for reviewers.

Blocks marked "example shape" were not captured from a run. They show the
documented form.

## 1. Ask a question

**Use it when** you want an answer about code and nothing changed. An `ask` is
meant to be read-only: the verdict fails the run if a file or the index
(git's staging area) changed.

```sh
agent-mcp run --kind ask --prompt "…"
agent-mcp runs result <run-id>
```

With no `--backend`, the `defaults` in your config choose one (see section 8).
`run` prints a short summary; `runs result` with the full run id prints the
answer:

```json
{"run_id":"6a964255-…","state":"succeeded","verdict":{"status":"succeeded","workspace_unverified":false},"final_text":"`calc.py` defines `average(xs)`, which returns the arithmetic mean of the values in `xs`. An empty list causes division by zero (`ZeroDivisionError`).","changed_files":[],"usage":{"input_tokens":51387,"output_tokens":73,"total_tokens":51460},"tool_calls":1,"log":"agent-mcp://runs/6a964255-…/events"}
```

Check `tool_calls`. A small explorer model sometimes answers without opening
any file. This reply came over MCP, with `tool_calls: 0`:

```json
{"run_id":"9159334c-…","state":"succeeded","result":{"final_text":"I can’t tell without seeing `calc.py`; it isn’t available in the provided context.","verdict":{"status":"succeeded","workspace_unverified":false},"changed_files":[],"usage":{"input_tokens":25653,"output_tokens":23,"total_tokens":25676},"tool_calls":0}}
```

The run succeeded, but the model skipped its tools. Ask again, or name the
file in the prompt.

Reference: [`run_start`](tools.md#run_start) and the
[command line](tools.md#command-line).

## 2. Review by another provider

**Use it when** you want a second opinion on a change from an agent that did
not write it. A `review` that changes files or the index fails its verdict. Every reviewer is told to follow the
reviewer contract: it is a subagent, it does only the review, and it edits
nothing ([the role contract](security.md#the-role-contract)).

```sh
agent-mcp run --backend codex --kind review --prompt "…"
agent-mcp runs result <run-id>
```

To review your uncommitted changes instead of a prompt, pass
`--review-target uncommitted` (or `base:<ref>`, `commit:<sha>`); Codex
then runs its native review, which ignores the prompt.

```json
{"run_id":"13ec1ad9-…","state":"succeeded","verdict":{"status":"succeeded","workspace_unverified":false},"final_text":"Direct checks confirmed that ordinary inputs work but two identical finite floats can produce an infinite average. Empty input raises `ZeroDivisionError`; there are no repository callers or tests specifying a different empty-input contract.\n\nReview comment:\n\n- [P2] Avoid overflow when the average fits in a float — ~/src/app/calc.py:2-2\n  `average([1e308, 1e308])` returns `inf` instead of `1e308`: the sum overflows before division. Use `statistics.mean` to compute the finite result, and keep this two-value case as a regression test.","changed_files":[],"tool_calls":2,"log":"agent-mcp://runs/13ec1ad9-…/events"}
```

The reviewer ran its own checks and found a real bug. The answer is advice.
You decide what to do with it.

Reference: [`run_start`](tools.md#run_start),
[the role contract](security.md#the-role-contract).

## 3. Implement in a worktree

**Use it when** you want another agent to change code without touching your
checkout. With `worktree`, agent-mcp creates a new linked worktree and branch
(`agent/implement-<id>`) from a base commit. The value is a base such as
`"HEAD"`, a branch or a commit.

Example shape (the call that produced the capture below):

```json
{"kind":"implement","worktree":"HEAD","review_by":"codex","wait_s":0,
 "cwd":"/path/to/app",
 "prompt":"In calc.py, make average() raise ValueError(\"average of an empty list\") on an empty input, and use statistics.fmean so large floats don't overflow. Keep the change minimal."}
```

The first reply came back at once, with the worktree already named:

```json
{"run_id":"9391e56c-…","state":"running","worktree":{"path":"<worktrees.root>/app/agent/implement-9391e56c","branch":"agent/implement-9391e56c"}}
```

When the run ends, the verdict decides whether it succeeded. For `implement`
it checks that:

- the process exited 0 and nothing was denied;
- the branch and HEAD did not move;
- the content changed;
- nothing is staged.

An agent that commits, switches branch or stages files fails its run.

```diff
diff --git a/calc.py b/calc.py
index 2bcc789..af86edc 100644
--- a/calc.py
+++ b/calc.py
@@ -1,2 +1,7 @@
+import statistics
+
+
 def average(xs):
-    return sum(xs) / len(xs)
+    if not xs:
+        raise ValueError("average of an empty list")
+    return statistics.fmean(xs)
```

The result shows the verdict, the changed files, the usage and a pointer to
the diff. The edits are left **uncommitted** in the worktree; nothing is
merged. Inspect them there, fix and test what you want to keep, commit it on
the `agent/implement-…` branch, then merge that branch. Run
`agent-mcp worktree clean` afterwards.

Reference: [`run_start`](tools.md#run_start) (the `worktree` field),
[created worktrees](security.md#created-worktrees-34),
[the verdict](security.md#8-verdict), [`worktrees` config](config.md#worktrees).

## 4. Review chains

**Use it when** every change should get a review from another provider
without a second call. Add `review_by` to an `implement` run. When the run
succeeds with a diff, it moves to `reviewing` and agent-mcp starts a read-only
review on that backend. Its prompt holds the task, the changed files and the
diff, not the implementer's answer.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
sequenceDiagram
  participant M as Manager session
  participant S as agent-mcp
  participant W as Worker (claude)
  participant R as Reviewer (codex)
  M->>S: run_start implement, worktree HEAD, review_by codex
  S->>W: start in new worktree
  W-->>S: diff, exit 0
  Note over S: state: reviewing
  S->>R: review prompt, changed files, diff
  R-->>S: review text
  S-->>M: result with own verdict and review
```

The run keeps its own verdict. The review never changes it. The result adds a
`review` field with the reviewer's run id, backend, state and text. This is
the same run as in section 3, cut to the review:

```json
{"run_id":"9391e56c-…","state":"succeeded","verdict":{"status":"succeeded","workspace_unverified":false},"changed_files":[{"status":"A","path":"__pycache__/calc.cpython-314.pyc"},{"status":"M","path":"calc.py"}],"tool_calls":5,
 "review":{"run_id":"967cc49b-…","backend":"codex","state":"succeeded","final_text":"Direct checks confirmed the exact error for an empty list … reproduced overflow for large floats and the wrong message for an empty iterator.\n\n- [P1] Handle overflow when the mean is representable — …/calc.py:7-7\n  Important: `average([1e308, 1e308])` raises `OverflowError` instead of returning `1e308`. `statistics.fmean` sums the values before dividing … \n\n- [P2] Return the requested error for empty iterators — …/calc.py:5-7\n  Important: `average(iter([]))` bypasses the truthiness check and raises `StatisticsError` … \n\n- [P3] Remove generated bytecode from the change — …/__pycache__/calc.cpython-314.pyc:1-1\n  Nit: … an interpreter-generated cache, not part of the fix."}}
```

The worker said that `fmean` did not fix the overflow. The reviewer found the
same thing on its own, plus two more. A wrong `review_by` is refused before
anything starts: the same backend gives `review_same_backend`, and an unknown
or disabled one gives `review_backend_unavailable`.

Reference: [`run_start`](tools.md#run_start) (`review_by`),
[chained reviews](security.md#chained-reviews-35).

## 5. Council review

**Use it when** the change matters and one opinion is not enough. `run_batch`
sends the same review to two to five providers at once. With `findings: true`
each one answers in the same shape, so you can compare them. Each provider uses
its own quota.

Example shape of the call (from the capture):

```json
{"backends":["codex","agy"],"kind":"review","findings":true,
 "prompt":"Review calc.py for bugs. Report at most three findings.",
 "cwd":"/path/to/app","wait_s":50}
```

The first reply showed codex done (3 findings) and agy still running. A call
to `batch_status` with `wait_s: 50` then returned `state: done`:

```json
{"run_id":"a92b0646","state":"succeeded","structured_output":{"findings":[
  {"file":"calc.py","line":2,"severity":"important","summary":"`average([1e308, 1e308])` returns infinity even though the mean is `1e308`. The sum overflows before division. …"},
  {"file":"calc.py","line":2,"severity":"nit","summary":"`average(iter([2, 4]))` consumes the iterator and then raises `TypeError` because `len(xs)` is unavailable. …"},
  {"file":"calc.py","line":2,"severity":"nit","summary":"`average([])` raises `ZeroDivisionError`. An empty input has no mean … "}],
 "not_checked":"The repository has no callers or tests to establish the intended iterator and empty-input behavior."}}
{"run_id":"9b4aca59","state":"succeeded","structured_output":{"findings":[
  {"file":"calc.py","line":2,"severity":"important","summary":"Raises ZeroDivisionError when xs is empty because len(xs) is 0 without an empty-input guard."},
  {"file":"calc.py","line":2,"severity":"important","summary":"Raises TypeError when passed a generator or other non-sized iterable because len(xs) requires a Sized object."}],
 "not_checked":"No test suite or callers exist in the repository to verify the intended contract for empty inputs or accepted iterable/numeric types."}}
```

How to read it:

- **Agreement.** Both providers flagged the empty list and the iterator. Two
  independent finds of the same fault is the strongest signal.
- **Disagreement.** They rated both at different severities: codex said `nit`,
  agy said `important`. You decide which weight is right for your code.
- **Unique.** Only codex found the overflow of `[1e308, 1e308]`. A finding
  from one provider is worth checking, not ignoring.
- **`not_checked`.** Each provider says what it could not verify. Here both
  had no tests or callers to show the intended behaviour. Treat that as a gap
  in the review, not as a pass.

Reference: [`run_batch` and `batch_status`](tools.md#run_batch-batch_status-and-batch_cancel).

## 6. Watching runs

**Use it when** a run takes a while and you want to see it move. Keep this
open in a terminal or a herdr pane:

```sh
agent-mcp runs --follow
```

It shows state changes and event types only. It never shows prompts, answers
or tool inputs. This is the chained run from section 4:

```text
08:59:21 9391e56c running
08:59:22 9391e56c tool_call Read
08:59:23 9391e56c tool_result Read
08:59:24 9391e56c tool_call Write
…
08:59:38 9391e56c usage
08:59:39 9391e56c reviewing
08:59:40 967cc49b running
08:59:48 967cc49b tool_call commandExecution
…
09:00:08 9391e56c succeeded in 49s, 193601 tokens, review codex succeeded
09:00:08 967cc49b succeeded in 29s
```

The `reviewing` line is the point where the implement run waits for its
review. The review has its own run id. The same kind of run on 0.4.3, with Claude
as the worker and Codex as the reviewer:

![Terminal: agent-mcp runs --follow shows a Claude run reading and editing a file, then a Codex review of it, and both succeed](images/terminal-follow.webp)

**After the run.** These work from any terminal, whichever session started the
run, and need the full run id:

| Command | What it does |
| --- | --- |
| `agent-mcp runs wait <id>...` | waits until the runs end; exit status 0 means that all succeeded |
| `agent-mcp runs why <id>` | says why a run ended as it did, with its errors and warnings |
| `agent-mcp runs diff <id>` | prints the stored change, for example for `git apply`. It is cut at 1 MiB: when `diff_size.cut` is set in the result, use the worktree |
| `agent-mcp runs cancel <id>` | stops a run and waits for its end |
| `agent-mcp runs observe [<id>]` | prints run metadata as JSON for a viewer of your own, without prompts, paths or answers |

Here one run had succeeded and one was given only three seconds:

![Terminal: runs wait lists one succeeded and one timed out run, runs why gives the reason timed_out, and runs diff shows the added check for an empty list](images/terminal-inspect.webp)

**Status line.** Plugins can't set Claude Code's status line. Add this to your
status line script to show active runs:

```sh
agent-mcp runs --active --short 2>/dev/null
```

```text
agent-mcp: 2 running
```

**Claude Code plugin.** At session start, a hook lists up to five runs in this
project that finished since the last session began here: run id, backend,
kind and state. The first session only sets the starting point. The plugin
also adds commands:

| Command | What it does |
| --- | --- |
| `/agent-mcp:runs` | recent runs |
| `/agent-mcp:status <run id>` | one run's state and verdict |
| `/agent-mcp:result <run id>` | the answer, its verdict and any chained review |
| `/agent-mcp:cancel <run id>` | cancel a run this session started |

The run lifecycle, with the state names the server uses:

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'transitionLabelColor': '#f8fafc', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
  queued --> timed_out: queue_timeout_s
  queued --> failed: refused right before launch
  running --> succeeded
  running --> failed
  running --> cancelling
  running --> reviewing: implement with review_by
  reviewing --> succeeded
  cancelling --> cancelled
  cancelling --> timed_out
```

Reference: [command line](tools.md#command-line),
[plugin and status line](install.md#claude-code),
[plugin security](security.md#plugin-hook-commands-and-status-line-37).

## 7. Finished-run notices

**Use it when** you start a run and move on. There are two notices.

**In the reply.** Every tool reply may carry `finished`: the runs this server
finished since the previous reply. Each entry holds only `run_id`, `backend`,
`kind` and `state`. A run appears once, and at most 20 wait for the next reply.

Example shape:

```json
{"finished":[{"run_id":"9391e56c-…","backend":"claude","kind":"implement","state":"succeeded"}]}
```

The text reply has one line per run:

```text
agent-mcp: run 9391e56c-… succeeded (claude implement)
```

**On your desktop.** `notifications.on_finish` runs a command of your choice
when a run finishes. A chained review is announced through its `implement`
run, and a refused run is not announced. The command runs without a shell
and sees only fixed values. It is off until you set it.

Example shape (config):

```json
"notifications": {
  "on_finish": ["notify-send", "agent-mcp", "{backend} {kind} {state}"],
  "timeout_s": 10
}
```

Setting `on_finish` runs a program, so it counts as a loosening change and
needs your confirmation.

Reference: [finished runs in replies](tools.md#finished-runs-in-replies),
[`notifications`](config.md#notifications),
[notifications security](security.md#notifications-40).

## 8. Defaults and caps

**Use it when** you want calls to pick the right backend on their own and
want to limit how many run at once.

`defaults` choose a backend when a call leaves it out: first by role, then by
kind. A call with no match is refused with `backend_required`.

Example shape (config):

```json
"defaults": {
  "kinds": { "review": "codex", "ask": "codex" },
  "roles": { "worker": "claude" },
  "wait_s": 20
}
```

With this, reviews and asks go to Codex and implement work goes to Claude.
That is how the `ask` in section 1 and the worker in section 4 chose their
backends.

Caps work at three levels:

- `max_concurrent_runs`: all runs of one server or one `agent-mcp run`
  process (default 4).
- `max_concurrent_per_backend` and `max_concurrent_per_role`: extra caps. A run
  waits for a free slot, and runs for other backends start meanwhile.
- A repository's own `max_concurrent_runs` in `.agent-mcp.json` (section 9).

Example shape (config):

```json
"policy": {
  "max_concurrent_runs": 4,
  "max_concurrent_per_backend": { "claude": 2 },
  "max_concurrent_per_role": { "reviewer": 2 }
}
```

Adding or lowering a cap is a safe change. Raising or removing one is
loosening.

Reference: [`defaults`](config.md#defaults),
[caps](config.md#max_concurrent_per_backend-and-max_concurrent_per_role),
[`config_preview`](tools.md#config_preview).

## 9. Per-project policy

**Use it when** one repository needs stricter rules than your global ones. Put
a `.agent-mcp.json` at the git top level. It can only tighten: it adds
protected paths and branches, lowers the timeout, depth and concurrency, and
turns a backend off. It is read fresh for every run.

```sh
agent-mcp project check
```

```text
.agent-mcp.json is valid; in force for runs in this repository:
  max_timeout_s 900 (default 900)
  max_depth 1
  max_concurrent_runs - for this project, 4 overall
  protected_branches main, master
  protected_paths ~/infra
  disabled backends -
```

A broken file fails closed. Here `max_depth` is `-1`:

```text
.agent-mcp.json is invalid; every run in this repository is refused (project_policy_invalid):
  /max_depth: must be a nonnegative integer
```

Every run in that repository is then refused, and the reply tells you what to
run:

```text
failed, reason: project_policy_invalid, run_id: 755ba577-…
hint: project policy invalid: run `agent-mcp project check` in this repository
```

Run `project check` in pre-commit to catch this before it blocks anyone.

Reference: [per-project policy](config.md#per-project-policy-agent-mcpjson),
[troubleshooting](project-policy.md), [security](security.md#per-project-policy-38).

## 10. Guard rails

**Use it when** you want to know what agent-mcp will not let a child do. The
full list is in [security.md](security.md). The main points:

- **Subscription logins only.** `doctor` reports the login method. Keys such
  as `*_API_KEY` and `*_API_KEY_FILE` are stripped from every child.
- **Environment stripping.** A child gets a short list of variables, not your
  whole environment.
- **Protected paths and branches.** Runs are refused in paths you protect, and
  `implement` is refused on a protected branch (`main` and `master` by default).
- **Delegation depth.** Each child is one level deeper. At `max_depth`
  (default 2), `run_start` is refused, so agents cannot hand off forever.
- **The version gate.** A run is refused on a CLI version that has not been
  tested or probed, unless the owner set `allow_unverified`. `doctor --probe`
  tests one.
- **A checkout's own commands.** agy would start the MCP servers, hooks and
  plugins a checkout names. Such a run is refused with `workspace_commands`
  until you list the folder in
  [`trusted_folders`](config.md#trusted_folders).
- **No echo of input.** Refusals and errors carry fixed codes. They never
  repeat your input, environment values, config or stderr.

`doctor` shows several of these at once (trimmed):

```text
ok    codex  binary  version 0.174.0
warn  codex  api-key  OPENAI_API_KEY_FILE set in the server environment; stripped from every child
ok    codex  login  subscription login (ChatGPT)
ok    codex  version-gate  probe passed for this version
ok    agy  binary  version 1.5.24
warn  agy  login  login method cannot be checked: the CLI has no status command
ok    claude  binary  version 2.1.337
warn  claude  api-key  ANTHROPIC_API_KEY_FILE set in the server environment; stripped from every child
ok    claude  login  subscription login
warn  claude  terms  subscription use by other agents is unclear under Anthropic's terms; see README#vendor-terms
warn  claude  interrupt  untested on this version
ok    -  project-policy  no .agent-mcp.json
exit=0
```

Warnings are information, not failures. Here the key variables are set for the
server, and each child gets them stripped.

Reference: [security](security.md), [`policy`](config.md#policy),
[install: check the backends](install.md#check-the-backends).

## 11. Cheapest-first routing

**Use it when** you hand out the same kind of work again and again, and want it
to start on the cheapest model that has already done it well. Add a ladder of
rungs, cheapest first, then pass `route` instead of a model. agent-mcp picks the
rung from the labels you gave earlier attempts.

The config used below, trimmed to Codex. Each rung holds one pair per backend;
the full fields are in the [reference](config.md#routing):

```json
"routing": {
  "ladder": [
    { "id": "r0", "codex": { "model": "gpt-6-luna", "effort": "low" } },
    { "id": "r1", "codex": { "model": "gpt-6.2-astra", "effort": "medium" } }
  ],
  "start": { "light": "r0", "standard": "r1", "heavy": "r1" },
  "floors": { "domains": { "security": "r1" } }
}
```

With no labels yet, a light step starts on the tier's start rung:

```sh
agent-mcp run --dry-run --backend codex --kind ask --route docs --tier light
```

```json
{"dry_run":true,"admitted":true,"backend":"codex","kind":"ask","role":"explorer","model":"gpt-6-luna","effort":"low",…,"rung":"r0","reasons":["cold start at r0"]}
```

The same request without `--dry-run` runs on that rung. `agent-mcp runs result`
shows it, trimmed:

```json
{"run_id":"e238687b-…","state":"succeeded","verdict":{"status":"succeeded","workspace_unverified":false},"final_text":"`calc.py` defines `average(xs)`: it divides the sum of the items by the number of items. With an empty list, `len(xs)` is zero, so it raises a `ZeroDivisionError`.","usage":{"input_tokens":44042,"output_tokens":96,"total_tokens":44138},"tool_calls":1,"rung":"r0","picked":"r0","work_class":"docs"}
```

A succeeded run teaches nothing until you check it and label it. Asking for the
next rung first says so:

```sh
agent-mcp runs next e238687b-…
```

```json
{"reason":"label_missing"}
```

Label the attempt once, after your own check:

```sh
agent-mcp runs label e238687b-… --outcome pass
```

```json
{"run_id":"e238687b-…","label":{"outcome":"pass","at":1797266591499}}
```

The report groups routed tasks by backend and work class:

```sh
agent-mcp runs report --since 2026-12-14T00:00:00Z --by route
```

```json
{"backend":"codex","work_class":"docs","start_rung":"r0","pass_rung":"r0","tasks":1,"passes":1,"model_failures":0,"escalations":0,"unlabelled":0,"tokens":{"sum":44138,"observed_attempts":1}}
```

Risky work gets a floor. A route with the `security` domain starts on the
light rung, then is raised:

```sh
agent-mcp run --dry-run --backend codex --kind ask --route docs/security --tier light
```

```json
{"dry_run":true,"admitted":true,…,"model":"gpt-6.2-astra","effort":"medium",…,"rung":"r1","floor":{"rung":"r1","reasons":["domain:security requires r1"]},"reasons":["cold start at r0","raised to floor r1"]}
```

Asking for a cheaper pair by name doesn't get round it:

```sh
agent-mcp run --dry-run --backend codex --kind ask --route docs/security --tier light --model gpt-6-luna --effort low
```

```json
{"dry_run":true,"admitted":false,"reason":"below_floor","floor":{"rung":"r1","reasons":["domain:security requires r1"]}}
```

The pick is the cheapest rung with at least two passes and more passes than
model failures, one rung lower if that is untested, else the tier's start rung,
always raised to the floor. It goes above the start rung only when a rung in
between is too weak on model failures. A model failure moves the retry
(`agent-mcp runs next`) up to the next different pair.

Without `route` there is no automatic pick. The given pair is still checked
against any role, kind or tier floor that applies, and can be refused
(`below_floor`, `off_ladder`). Only a run that no floor covers is left as it
was.

Captured at agent-mcp 029226b, 14 December 2026, under a scratch config and a
scratch state directory.

Reference: [routing](tools.md#routing), [`routing` config](config.md#routing).

## 12. Per-tool rules for child MCP servers

**Use it when** a role's child needs an MCP server but only some of its tools,
such as search without reindex. `child_mcp` chooses the servers;
`child_mcp_tools` narrows each one to an `allow` or a `block` list:

```json
"manager": {
  "child_mcp": ["llm-index"],
  "child_mcp_tools": { "llm-index": { "allow": ["search", "get"] } }
}
```

`agent-mcp doctor` prints each role's rules:

```text
ok    -  tool-rules  roles.manager: llm-index allow search, get
```

A dry run shows the servers and the effective rules:

```sh
agent-mcp run --dry-run --backend agy --kind ask --role manager
```

```json
{"dry_run":true,"admitted":true,"backend":"agy","kind":"ask","role":"manager","model":"gemini-4-neon-high",…,"child_mcp":["llm-index"],"child_mcp_tools":{"llm-index":{"allow":["search","get"]}}}
```

Rules need a verified backend version, whatever `allow_unverified` says. A
version is verified when it is the tested one, or when `agent-mcp doctor --probe`
has passed for it on this machine. This capture ran with an empty state
directory, so the newer Codex had no probe result and the run was refused rather
than started without its rules:

```json
{"dry_run":true,"admitted":false,"reason":"tool_rules_unverified","gate":{"installed_version":"0.177.4","tested_version":"0.172.0","state":"unverified"}}
```

After `agent-mcp doctor --probe` passes for that version, the same request is
admitted with its rules. A backend that can't enforce rules at all (Codex in exec mode, agy with
`transport: "print"`) refuses the run with `tool_rules_unenforced`.

Captured at agent-mcp 029226b, 14 December 2026.

Reference: [`child_mcp_tools`](config.md#child_mcp_tools),
[child MCP allowlist](security.md#5-child-mcp-allowlist).

## 13. A team workflow

**Use it when** one manager session runs a task and hands its steps out. The
manager writes a plan with small steps, each with a check. A worker implements
one step through `run_start` with `kind: implement`, `tier` and `route`. The
manager reruns the check, labels the attempt, and has the diff reviewed by
another provider before it commits.

This page was made that way. Its workflow page was step 1 of a plan, handed to
a Claude worker with `route: "docs"` and `tier: "standard"`. The run's result,
trimmed:

```json
{"run_id":"61f201d0-…","state":"failed","verdict":{"status":"failed","reason":"denied_actions","workspace_unverified":false},"changed_files":[{"status":"A","path":"docs/workflow.md"}],"rung":"r1","picked":"r1","work_class":"docs","tier":"standard"}
```

The verdict failed because a permission rule denied one of the worker's tool
calls. The file itself was complete. The verdict reports what the run did; it
doesn't decide whether you accept it. The manager reviewed the page, added one
missing sentence, reran the step's checks and labelled the attempt:

```json
{"run_id":"61f201d0-…","label":{"outcome":"pass","at":1797266683053}}
```

Roles, tiers, labels, retries, reviews and gates are in the
[team workflow](workflow.md).

Reference: [team workflow](workflow.md), [routing](tools.md#routing).

## 14. Upgrades

**Use it when** you update agent-mcp while a session is open.

The server notices when `agent-mcp` on its `PATH` now points to a different build.
It is then **stale**. It keeps its runs going and never refuses a run for
being stale. `run_start` replies carry `stale_server: true`, and
`agents_list` shows `"stale": true`, each with a hint to reconnect.

`agents_list` shows what the server is still busy with, which a reconnect
would interrupt:

Example shape:

```json
{"server":{"version":"0.1.0","stale":true,"waiting_on":{"calls":1,"held":0,"runs":1,"preparing":0}}}
```

A stale server keeps serving until you reconnect (`/mcp` → agent-mcp →
Reconnect in Claude Code) or restart the client. It never exits by itself:
Claude Code 2.1.337 and Codex 0.173.0 don't restart an exited stdio server,
so the session would lose agent-mcp instead
([#80](https://github.com/olafkfreund/agent-mcp/issues/80)).

To reconnect in Claude Code, use `/mcp` → agent-mcp → Reconnect. Finished
runs are kept on disk, so the new server still reads them.

`agent-mcp doctor` shows whether each installed CLI version has passed its
checks. This is a part of its output:

![Terminal: agent-mcp doctor lists the versions, logins and passed probes of codex, agy and claude, with one warning that agy's login cannot be checked](images/terminal-doctor.webp)

Reference: [`agents_list`](tools.md#agents_list),
[reloads and upgrades](security.md#reloads-and-upgrades),
[version gate](security.md#version-gate), [install](install.md).

## 15. Continue a run

**Use it when** the other agent already knows the code and you want more from
it, or it is going the wrong way.

**While it runs,** `run_send` takes a message from the session that started the
run. `steer` changes the turn in progress; `follow_up` waits for the next turn:

```json
{"run_id":"81594ee7-…","how":"steer","message":"Answer in one short sentence instead."}
{"run_id":"81594ee7-…","how":"follow_up","message":"Which input makes it fail? One sentence."}
```

Both came back with `"state":"running"` and no `error`. The run then ended with
the answer to the follow-up:

```json
{"run_id":"81594ee7-…","state":"succeeded","result":{"final_text":"An empty input such as `[]` fails with `ZeroDivisionError`.","session_id":"01a2c8b8-…","tool_calls":3, …}}
```

`"error":"unsupported"` can mean that the turn has not started yet: try again
after the next event. With `"error":"run_finished"` the run is over: resume its
session instead.

**After it has ended,** start a new run with its `session_id` as
`resume_session`. Add `fork: true` to work in a copy, so that the first session
stays as it was, and `compact: true` to shorten a long history first. `cwd` is
the absolute path of your checkout:

```json
{"kind":"ask","backend":"codex","cwd":"/path/to/app","resume_session":"01a2c8b7-8932-…","fork":true,"prompt":"Name one test you would add. One sentence."}
```

```json
{"run_id":"6ac25a73-…","state":"succeeded","result":{"final_text":"Add a test asserting that `average([])` raises `ZeroDivisionError`.","session_id":"01a2c8b7-c2cd-…", …}}
```

The answer uses what the first session had read, and the copy has its own
`session_id`.

What each backend can do:

| | Codex | Claude | agy |
| --- | --- | --- | --- |
| `steer` | yes, not in `exec` mode or a native review | yes, at the next tool result | no |
| `follow_up` | yes, not in `exec` mode | yes | yes |
| `fork` | yes, not in `exec` mode | yes | yes, not in `print` mode |
| `compact` | yes, not in `exec` mode | no | yes, not in `print` mode |

`agents_list` shows these `capabilities` for your configuration. For agy, `fork`
and `compact` also need a CLI version that offers them; otherwise the run fails
before the prompt. Start a
reviewer fresh instead of forking the implementer's session, so that it doesn't
share its view.

Reference: [`run_send`](tools.md#run_send) and
[`run_start`](tools.md#run_start).
