# Getting started with agent-mcp

This guide takes you from nothing to everyday use in ten steps. Each step
has a goal, the command to run, the output it gave us, and what to do if it
goes wrong. Every output here was copied from a real run on 6 December
2026 (agent-mcp 0.1.0, commit 2946650), trimmed with `…`, with ids
shortened and paths replaced by `~/src/app`. Model names are the ones in
use in December 2026; yours may differ.

For a tour of what each feature does, see the [showcase](showcase.md). For
every field and option, see the [tools](tools.md) and
[configuration](config.md) references.

The examples use a tiny repository, `~/src/app`, holding one file:

```python
# calc.py
def average(xs):
    return sum(xs) / len(xs)
```

## 1. Install

**Goal:** the `agent-mcp` command is on your `PATH`, and each agent CLI
you want to use is logged in.

Install from source or with Nix, as described in
[Installing agent-mcp](install.md#from-source). Then log in to each CLI
with its **subscription** login: `codex login` (ChatGPT), `claude` (your
Claude account) and agy's sign-in. Never set an API key for agent-mcp:
it strips `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and
their `_FILE` forms from every child it starts.

```bash
agent-mcp --version
```

```text
0.1.0
```

**If it goes wrong:** `command not found` means the install directory
isn't on `PATH`; see [install](install.md#from-source).

## 2. Check

**Goal:** every backend you plan to use says `ok`.

```bash
agent-mcp doctor
```

```text
ok    codex  binary  version 0.174.0
ok    codex  login  subscription login (ChatGPT)
ok    codex  version-gate  probe passed for this version
warn  codex  api-key  OPENAI_API_KEY_FILE set in the server environment; stripped from every child
…
ok    agy  binary  version 1.5.24
ok    agy  version-gate  probe passed for this version
…
ok    claude  binary  version 2.1.337
ok    claude  login  subscription login
ok    claude  version-gate  probe passed for this version
warn  claude  interrupt  untested on this version
ok    -  project-policy  no .agent-mcp.json
```

A `warn` for `api-key` is fine: it says the key is in your environment and
is stripped before any child starts.

**If it goes wrong:** a `version-gate` that isn't `ok` means the CLI
updated itself to a version agent-mcp hasn't tested. Run one probe, which
spends one model turn:

```bash
agent-mcp doctor --probe --backend agy
```

> [!WARNING]
> **From real use: agy updated itself, and agy runs were refused.**
> agy auto-updated to 1.5.22. Its guard probe failed, and `doctor` then
> skipped the version probe, so the new version could never be verified
> and even read-only agy runs were blocked. `doctor --probe` now probes the
> version whatever the guard probe says, and a refusal names the installed
> and tested versions.
> ([#29](https://github.com/olafkfreund/agent-mcp/issues/29))

## 3. Register with your client

**Goal:** your Claude Code, Codex or agy session can call agent-mcp's
tools.

Follow [Register with a client](install.md#register-with-a-client) for
your client. Then **reconnect** the client (in Claude Code: `/mcp` →
agent-mcp → Reconnect) so it starts the server.

Check from the session: ask it to call `agents_list`. Each backend shows
`"available": true`, and `server` shows the version and whether it is
stale:

```json
{"server":{"version":"0.1.0","stale":false,"waiting_on":{"calls":1,"held":0,"runs":0,"preparing":0}}}
```

**If it goes wrong:** `"stale": true` means the server is older than the
installed `agent-mcp`. Reconnect the client. See step 10 for upgrades.

## 4. Your first `ask`

**Goal:** another agent answers a question about your code, read-only.

From the command line, inside the repository. Without `--backend`, the
`defaults` in your config choose one (step 8); here it was Codex:

```bash
cd ~/src/app
agent-mcp run --kind ask --prompt "What does calc.py do, and what happens on an empty list? Answer in two sentences."
```

```json
{"run_id":"6a964255-…","state":"succeeded","verdict":{"status":"succeeded","workspace_unverified":false},"changed_files":[]}
```

Read the answer with `agent-mcp runs result 6a964255-…`:

```json
{"run_id":"6a964255-…","state":"succeeded",
 "final_text":"`calc.py` defines `average(xs)`, which returns the arithmetic mean of the values in `xs`. An empty list causes division by zero (`ZeroDivisionError`).",
 "usage":{"input_tokens":51387,"output_tokens":73,"total_tokens":51460},"tool_calls":1, …}
```

From a session, the same thing is one `run_start` call with `kind: "ask"`,
`prompt` and `cwd`. See [`run_start`](tools.md#run_start).

**If it goes wrong:** check `tool_calls`. An answer with `tool_calls: 0`
never looked at your files.

> [!WARNING]
> **From real use: a small model skipped its tools.** The same kind of
> question from a session, to the explorer model `gpt-6-luna` at low
> effort, came back `succeeded` with `tool_calls: 0` and the answer
> "I can't tell without seeing `calc.py`". In #62's measurements, that
> model skipped its tools in some runs at low effort. Ask again, or use a
> stronger model or effort for the explorer role.
> ([#62](https://github.com/olafkfreund/agent-mcp/issues/62))

## 5. A second opinion from another provider

**Goal:** a model from a different vendor reviews your code, read-only.

```bash
agent-mcp run --kind review --backend codex --prompt "Review calc.py for bugs."
```

The result (`agent-mcp runs result <id>`), from Codex `gpt-6.2-astra` at
medium effort:

```text
Direct checks confirmed that ordinary inputs work but two identical finite
floats can produce an infinite average. Empty input raises
`ZeroDivisionError`; …

- [P2] Avoid overflow when the average fits in a float — ~/src/app/calc.py:2-2
  `average([1e308, 1e308])` returns `inf` instead of `1e308`: the sum
  overflows before division. …
```

A review never changes files: the verdict fails if it does.

> [!TIP]
> **From real use: the other provider finds real bugs.** In this project,
> each feature from #50 to #57 got a plan review and a diff review by the
> provider that didn't write the code. Most came back NOT READY with
> findings that were fixed before merge; #57's diff review alone had 6,
> and its plan review 9.
> ([#57](https://github.com/olafkfreund/agent-mcp/pull/57))

## 6. Hand off an implementation

**Goal:** another agent makes a change in its own worktree, and a second
provider reviews the diff.

From a session, on the main checkout:

```json
{"kind":"implement","cwd":"~/src/app","worktree":"HEAD","review_by":"codex","wait_s":0,
 "prompt":"In calc.py, make average() raise ValueError(\"average of an empty list\") on an empty input, and use statistics.fmean so large floats don't overflow. Keep the change minimal."}
```

`worktree: "HEAD"` makes agent-mcp create a new branch and worktree from
`HEAD`, so your checkout is never touched. The first reply comes at once:

```json
{"run_id":"9391e56c-…","state":"running","worktree":{"path":"~/.local/share/agent-mcp/worktrees/app/agent/implement-9391e56c","branch":"agent/implement-9391e56c"}}
```

The worker was Claude `sonnet` (medium). It finished in 49 s; Codex then
reviewed the diff. `run_result` holds both:

```diff
+import statistics
+
+
 def average(xs):
-    return sum(xs) / len(xs)
+    if not xs:
+        raise ValueError("average of an empty list")
+    return statistics.fmean(xs)
```

```text
verdict: succeeded   changed_files: calc.py (M), __pycache__/calc.cpython-314.pyc (A)

review (codex, succeeded):
- [P1] Handle overflow when the mean is representable — calc.py:7
  `average([1e308, 1e308])` raises `OverflowError` instead of returning `1e308`. …
- [P2] Return the requested error for empty iterators — calc.py:5-7 …
- [P3] Remove generated bytecode from the change — __pycache__/calc.cpython-314.pyc …
```

The worker itself said that `fmean` doesn't fix the overflow, and the
reviewer agreed. Read both before you merge. When you're done, merge the
branch, then run `agent-mcp worktree clean` (step 10).

**If it goes wrong:** a refusal names its reason. `invalid_base` means
`worktree` isn't a commit; `protected_branch` means `cwd` is on `main`
without `worktree`. See [Refusals](tools.md#refusals).

## 7. Council review

**Goal:** several providers review the same thing, and you compare.

```json
{"kind":"review","backends":["codex","agy"],"findings":true,"cwd":"~/src/app","wait_s":50,
 "prompt":"Review calc.py for bugs. Report at most three findings."}
```

`run_batch` returned when Codex had finished; one `batch_status` call
waited for agy. With `findings: true`, each member returns the same
structured shape:

| Finding | Codex `gpt-6.2-astra` | agy `gemini-4-neon-medium` |
|---|---|---|
| Overflow on `[1e308, 1e308]` | important | — |
| Iterator input raises `TypeError` | nit | important |
| Empty list raises `ZeroDivisionError` | nit | important |

Read it as: **both** found the iterator and empty-list bugs, they
**disagree** on how much those matter, and only Codex found the overflow.
Each also said what it **couldn't check**: the repository has no tests or
callers that define the intended behaviour. See
[`run_batch`](tools.md#run_batch-and-batch_status).

## 8. Make it yours

**Goal:** fewer arguments per call, and limits that fit your machine.

In your config ([configuration](config.md)):

```json
"defaults": {
  "kinds": { "review": "codex", "ask": "codex" },
  "roles": { "worker": "claude" },
  "wait_s": 20
},
"policy": {
  "max_concurrent_per_backend": { "claude": 2 },
  "max_concurrent_per_role": { "worker": 1 }
},
"notifications": {
  "on_finish": ["notify-send", "agent-mcp", "{backend} {kind} {state}"]
}
```

- [`defaults`](config.md#defaults): `backend` becomes optional.
- [Caps](config.md#max_concurrent_per_backend-and-max_concurrent_per_role):
  a run waits for a free slot instead of failing.
- [`on_finish`](config.md#notifications): a desktop notice when a run
  ends.

From a session, `config_preview` shows a change and its safety class, and
`config_apply` applies it after you confirm. Loosening changes, such as
`on_finish`, always ask you. See [guided setup](guided-setup.md).

## 9. Protect a repository

**Goal:** a repository sets stricter limits for every run inside it.

Add `.agent-mcp.json` at its root. It can only tighten your policy:

```json
{ "max_timeout_s": 900, "max_depth": 1 }
```

```bash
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

An invalid file refuses **every** run in the repository:

```text
$ agent-mcp project check
.agent-mcp.json is invalid; every run in this repository is refused (project_policy_invalid):
  /max_depth: must be a nonnegative integer
exit=1
```

Add `agent-mcp project check` to your pre-commit hooks so a broken file
never lands.

> [!WARNING]
> **From real use: one wrong key refuses everything.** In #57's live
> check, changing `enabled` to `enable` refused every run in that
> repository with `project_policy_invalid`, and `project check` named
> `/backends/codex/enable`. The file is read fresh for each run, so fixing
> it needs no restart. See [troubleshooting](project-policy.md).
> ([#57](https://github.com/olafkfreund/agent-mcp/pull/57))

## 10. Day to day

**Status line.** Add this to your Claude Code status line script:

```sh
agent-mcp runs --active --short 2>/dev/null
```

```text
agent-mcp: 2 running
```

**Follow runs live:**

```bash
agent-mcp runs --follow
```

```text
08:59:21 9391e56c running
08:59:22 9391e56c tool_call Read
08:59:24 9391e56c tool_call Write
…
08:59:39 9391e56c reviewing
08:59:40 967cc49b running
…
09:00:08 9391e56c succeeded in 49s, 193601 tokens, review codex succeeded
```

**Usage:** `agent-mcp runs report --since 2026-12-06T00:00:00Z` groups
runs by backend and model, with pass rates and token sums. See
[usage reports](tools.md#usage-reports).

**Housekeeping:**

```bash
agent-mcp runs prune --dry-run
agent-mcp worktree clean --dry-run
```

```text
would prune 0 runs, 0 batches, 0 previews
kept ~/.local/share/agent-mcp/worktrees/other-repo/agent/implement-6c3f315e (uncommitted changes)
…
would remove 0 worktrees
```

`worktree clean` never removes a worktree with uncommitted changes.

**Upgrades.** After `agent-mcp` is upgraded, a running server reports
`"stale": true` in `agents_list`. Reconnect your client to load the new
build. `server.waiting_on` shows what a stale server is still busy with:
calls, held calls, runs and runs being admitted.

> [!WARNING]
> **From real use: sessions keep an old server.** After upgrades, long
> running sessions kept the old binary, config and backend paths until
> they reconnected. Since #28 a stale server says so. A stale, idle server
> under Claude Code exits so the client starts the new build: Claude Code
> 2.1.336 restarted it in testing, but Codex 0.173.0 answered
> `Transport closed`, so reconnect Codex sessions by hand. Real Claude Code
> sessions have also been seen staying stale; that is being investigated
> in #63, so reconnect if `stale` stays `true`.
> ([#28](https://github.com/olafkfreund/agent-mcp/issues/28),
> [#63](https://github.com/olafkfreund/agent-mcp/issues/63))
