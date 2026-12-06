# agent-mcp feature tour

agent-mcp is an MCP server and a command line that lets one coding agent hand
work to another. Your Claude Code, Codex or agy session can ask a second agent
a question, get a read-only review from a different provider, or give it a
change to implement in its own git worktree. API keys are stripped, so each
CLI runs on its own subscription login, and every run that starts ends with a
verdict that checks what really changed.
Each section below says when to use a feature, shows one example and its real
output, and links to the reference.

```mermaid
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

Output below comes from agent-mcp 0.1.0 (commit 2946650, 6 December 2026), run in a
small scratch repository at `~/src/app` that holds one file, `calc.py`. Long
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

Reference: [`run_batch` and `batch_status`](tools.md#run_batch-and-batch_status).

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
review. The review has its own run id.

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
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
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

## 11. Upgrades

**Use it when** you update agent-mcp while a session is open.

The server notices when `agent-mcp` on its `PATH` now points to a different build.
It is then **stale**. It keeps its runs going and never refuses a run for
being stale. `run_start` replies carry `stale_server: true`, and
`agents_list` shows `"stale": true`, each with a hint to reconnect.

`agents_list` shows what the server is waiting on before it can exit:

Example shape:

```json
{"server":{"version":"0.1.0","stale":true,"waiting_on":{"calls":1,"held":0,"runs":1,"preparing":0}}}
```

What happens next depends on the client. This is stated as tested with these
versions:

- **Claude Code 2.1.336** restarts an exited stdio server. A stale server
  exits once it is idle, and the next call starts the new build. Real
  sessions have also been seen staying stale; `waiting_on` was added to
  find out why ([#63](https://github.com/olafkfreund/agent-mcp/issues/63)).
  Until that is fixed, reconnect if `stale` stays `true`.
- **Codex 0.173.0** does not restart an exited server. The stale server keeps
  serving until you reconnect or restart the client.
- agy is untested.

To reconnect in Claude Code, use `/mcp` → agent-mcp → Reconnect. Finished
runs are kept on disk, so the new server still reads them.

Reference: [`agents_list`](tools.md#agents_list),
[reloads and upgrades](security.md#reloads-and-upgrades),
[version gate](security.md#version-gate), [install](install.md).
