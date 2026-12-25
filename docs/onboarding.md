# Getting started with agent-mcp

![A laptop with a terminal beside a checklist of three ticked rows](images/first-run.webp)

This guide takes you from nothing to everyday use in eleven steps. Each step
has a goal, the command to run, the output it gave us, and what to do if it
goes wrong. Every output here was copied from a real run on 6 December
2026 (agent-mcp 0.1.0, commit 2946650), trimmed with `…`, with ids
shortened and paths replaced by `~/src/app`. Step 10 was captured later, on 14
December 2026 (commit 029226b). Model names are the ones in
use in December 2026; yours may differ.

For a tour of what each feature does, see the [showcase](showcase.md). For
every field and option, see the [tools](tools.md) and
[configuration](config.md) references.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#1e293b', 'primaryTextColor': '#f8fafc', 'primaryBorderColor': '#14b8a6', 'lineColor': '#64748b', 'secondaryColor': '#334155', 'tertiaryColor': '#0f172a', 'textColor': '#64748b', 'edgeLabelBackground': '#334155', 'noteBkgColor': '#334155', 'noteTextColor': '#f8fafc', 'noteBorderColor': '#14b8a6', 'fontFamily': 'ui-sans-serif, system-ui, sans-serif'}}}%%
flowchart LR
  install["1. Install"] --> check["2. Check: doctor"]
  check --> register["3. Register with your client"]
  register --> ask["4. First ask"]
  ask --> handoff["6. Hand off an implementation"]
```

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

Then write a config. There are no default models: copy
`examples/config.example.json` to the config path, replace the placeholder
model names for each role, and enable the backends you use (see
[configuration](config.md)). Or let a session walk you through it with
[guided setup](guided-setup.md).

**If it goes wrong:** `command not found` means the install directory
isn't on `PATH`; see [install](install.md#from-source).

## 2. Check

**Goal:** every backend you plan to use says `ok`.

```bash
agent-mcp doctor
```

```text
ok    codex  binary  version 0.174.0
…
warn  codex  api-key  OPENAI_API_KEY_FILE set in the server environment; stripped from every child
ok    codex  login  subscription login (ChatGPT)
…
ok    codex  version-gate  probe passed for this version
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

A `fail` for `roles` means no role names a model for an enabled backend, so
every run would be refused: start from
[`examples/config.example.json`](../examples/config.example.json). A
`role-models` warning names a configured model the CLI does not list, and
`quota` shows how much of each window is used.

**If it goes wrong:** a `version-gate` that isn't `ok` usually means the CLI
updated itself to a version agent-mcp hasn't verified, or its last probe
failed. Run one probe, which spends one model turn:

```bash
agent-mcp doctor --probe --backend agy
```

After a CLI update, `agent-mcp doctor --probe-if-changed` runs only the
probes the new version is missing and spends nothing when they are all
recorded. Where your system configuration installs a re-probe unit, it runs
this by itself after each update; elsewhere, run it yourself. `agents_list`
says when a probe is missing.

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

**If it goes wrong:** `"stale": true` means `agent-mcp` on your `PATH` now
points to a different build than the running server. Reconnect the client. See step 11 for upgrades.

## 4. Your first `ask`

**Goal:** another agent answers a question about your code, read-only.

From the command line, inside the repository. Name the backend; once you
set `defaults` (step 8) you can leave it out:

```bash
cd ~/src/app
agent-mcp run --backend codex --kind ask --prompt "What does calc.py do, and what happens on an empty list? Answer in two sentences."
```

```json
{"run_id":"6a964255-…","state":"succeeded","verdict":{"status":"succeeded","workspace_unverified":false},"changed_files":[]}
```

Read the answer with `agent-mcp runs result <run-id>`, using the full id:

```json
{"run_id":"6a964255-…","state":"succeeded",
 "final_text":"`calc.py` defines `average(xs)`, which returns the arithmetic mean of the values in `xs`. An empty list causes division by zero (`ZeroDivisionError`).",
 "usage":{"input_tokens":51387,"output_tokens":73,"total_tokens":51460},"tool_calls":1, …}
```

From a session, the same thing is one `run_start` call with `kind: "ask"`,
`prompt` and `cwd`. See [`run_start`](tools.md#run_start).

**If it goes wrong:** check `tool_calls`. An answer with `tool_calls: 0`
never looked at your files. A refusal names its reason, such as
`backend_required` (no backend given and no default) or
`role_backend_missing` (the role has no model for that backend in your
config).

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

To review your uncommitted changes rather than a question, add
`--review-target uncommitted` (or `base:<ref>`, `commit:<sha>`). Codex then
runs its native review, which ignores your prompt; agy and Claude get the
target added to the prompt.

A review that changes files or the index fails its verdict.

**If it goes wrong:** a review that answers without findings may not have
looked; check `tool_calls`. Leave out `--review-target` when the reviewer
must follow your instructions.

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

From a session, on the main checkout. `cwd` must be an absolute path:

```json
{"kind":"implement","cwd":"/path/to/app","worktree":"HEAD","review_by":"codex","wait_s":0,
 "prompt":"In calc.py, make average() raise ValueError(\"average of an empty list\") on an empty input, and use statistics.fmean so large floats don't overflow. Keep the change minimal."}
```

The same from a shell, waiting for both runs:

```bash
agent-mcp run --kind implement --worktree HEAD --review-by codex --prompt "In calc.py, make average() raise ValueError on an empty input."
```

`worktree: "HEAD"` makes agent-mcp create a new branch and a linked
worktree (a second checkout of the same repository, in its own folder) from
`HEAD`. The agent works there, not in your checkout. The first reply comes at once:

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
reviewer agreed. The edits are left **uncommitted** in the worktree. Go
there, fix and test what you want to keep (here: the overflow, and drop the
`__pycache__` file), commit on the `agent/implement-…` branch, then merge
that branch. Run `agent-mcp worktree clean` afterwards (step 11).

**If it goes wrong:** a refusal names its reason. `invalid_base` means
`worktree` isn't a commit; `linked_worktree_required` means you left out
`worktree` on a main checkout. See [Refusals](tools.md#refusals).

## 7. Council review

**Goal:** several providers review the same thing, and you compare.

```json
{"kind":"review","backends":["codex","agy"],"findings":true,"cwd":"/path/to/app","wait_s":50,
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
[`run_batch`](tools.md#run_batch-batch_status-and-batch_cancel).

**If it goes wrong:** each member is an ordinary run with its own verdict.
One failing, for example on quota, doesn't stop the others; read each
member's `state` and `reason`.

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
`config_apply` applies it. Loosening changes, such as `on_finish`, always
need your confirmation. See [guided setup](guided-setup.md).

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

## 10. Route to the cheapest model

**Goal:** repeated work starts on the cheapest model that has already done
it well, and risky work never runs too cheap.

Add a ladder to your config, cheapest rung first. Each rung names one pair
per backend; these two rungs reuse the explorer and reviewer models:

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

Check what a routed run would get. `route` names the kind of work; with no
labels yet, the tier's start rung is used:

```sh
agent-mcp run --dry-run --backend codex --kind ask --route docs --tier light
```

```json
{"dry_run":true,"admitted":true,…,"model":"gpt-6-luna","effort":"low",…,"rung":"r0","reasons":["cold start at r0"]}
```

Run it for real without `--dry-run`, add a `--prompt`, and check the answer
yourself. Then label the attempt, so the next pick can learn from it:

```sh
agent-mcp runs label <run-id> --outcome pass
```

```json
{"run_id":"e238687b-…","label":{"outcome":"pass","at":1797266591499}}
```

The other outcomes are `model-fail` (the model couldn't do it), `brief-fail`
(your prompt or plan was wrong) and `env-fail` (a tool, quota or the machine
failed). See what your labels add up to:

```sh
agent-mcp runs report --since 2026-12-14T00:00:00Z --by route
```

```json
{"backend":"codex","work_class":"docs","start_rung":"r0","pass_rung":"r0","tasks":1,"passes":1,"model_failures":0,"escalations":0,"unlabelled":0,"tokens":{"sum":44138,"observed_attempts":1}}
```

Once a cheaper rung has at least two labelled passes, and more passes than
model failures, the same kind of work starts there. A `docs/security` route is raised to the `r1` floor whatever tier you ask
for; a pair you name below it is refused.

**If it goes wrong:**

- `routing_unconfigured`: your config has no `routing` block.
- `below_floor`: you asked for a pair below the floor; drop `--model` and
  `--effort` and let routing pick.
- `label_missing` from `agent-mcp runs next`: label the last attempt first.

The [feature tour](showcase.md#11-cheapest-first-routing) shows every step,
and the [team workflow](workflow.md) shows how a manager uses it.

The outputs in this step were captured on 14 December 2026 (agent-mcp
029226b).

## 11. Day to day

**Goal:** see what runs are doing, and keep the run store and worktrees
tidy.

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

**Stop a run** from any terminal: `agent-mcp runs cancel <run-id>`, whichever
session started it.

**Usage:** `agent-mcp runs report --since 2026-12-06T00:00:00Z` groups
runs by backend and model, with pass rates and token sums. See
[usage reports](tools.md#usage-reports).

**Housekeeping:**

```bash
agent-mcp runs prune
agent-mcp worktree clean
```

```text
would prune 0 runs, 0 batches, 0 previews
kept ~/.local/share/agent-mcp/worktrees/other-repo/agent/implement-6c3f315e (uncommitted changes)
…
would remove 0 worktrees
```

Both commands only preview. When they list something, they print a token.
Run the printed `--confirm <token>` command within 10 minutes to remove
exactly what was listed. `worktree clean` never removes a worktree with
uncommitted changes. Git-ignored files (build output, a local `.env`) go with
the tree: the preview line names them, as in
`would remove <path> (2 ignored: dist/, notes.db)`, without the files that
`worktrees.copy` and `worktrees.symlink` put there. A copy that the run
changed is named, because it goes with the tree as well.

**Upgrades.** After `agent-mcp` is upgraded, a running server reports
`"stale": true` in `agents_list`. Reconnect your client to load the new
build. `server.waiting_on` shows what a stale server is still busy with: tool
calls in progress, calls waiting for your answer in the client, runs, and
runs being admitted.

> [!WARNING]
> **From real use: sessions keep an old server.** After upgrades, long
> running sessions kept the old binary, config and backend paths until
> they reconnected. Since #28 a stale server says so, and keeps working on
> its old build. Reconnect each session after an upgrade. A stale server
> that exited would not come back: Claude Code 2.1.337 drops an exited
> server's tools until a reconnect, so agent-mcp no longer exits by itself.
> ([#28](https://github.com/olafkfreund/agent-mcp/issues/28),
> [#80](https://github.com/olafkfreund/agent-mcp/issues/80))

## Offline CLI check

- **What it does:** the CI jobs `offline-codex` and `offline-claude` run the pinned Codex and Claude CLIs (versions in `test/offline/pins.json`) against a fake local model provider in a Docker container with no network and no credentials, through a real `agent-mcp` `run_start`. Each checks the answer and that nothing tried to reach the network, including the binary's own `--version` run. The Codex job also checks that Codex's sandbox refused a write; the Claude job checks that Claude read `probe.txt` and was offered no write or MCP tool. Fault runs (stall, wrong port, egress) and a wrong-digest fetch must each fail as expected.
- **Running it locally:** run `npm run offline-e2e` (needs Docker) for Codex, or `sh scripts/offline-e2e.sh --backend claude` for Claude. To run every mode, add `normal stall wrong-port egress`. The container mounts the checkout read-only, so run it only on a checkout without credentials in it.
- **Bumping a pin:** update the tested version and `test/offline/pins.json` together: for Codex, `codexTestedVersion` and the `url` from `npm view @openai/codex@<version>-linux-x64 dist.tarball`; for Claude, `claudeTestedVersion` and the `url` from `npm view @anthropic-ai/claude-code-linux-x64@<version> dist.tarball`. Pin the sha256 of that tarball, and the image digest if it changes. `test/offline-pins.test.ts` fails if they differ.
- **Fake config flags:** the Codex fake config sets `[features] plugins = false` and `[analytics] enabled = false`; without them Codex itself contacts `github.com` and `chatgpt.com`, which the job treats as egress. Claude gets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` for the same reason, and an empty `CLAUDE_CONFIG_DIR`.
- **Claude's credential:** Claude refuses to start a turn without one, so the job passes a fixed fake `CLAUDE_CODE_OAUTH_TOKEN`, with `ANTHROPIC_BASE_URL` pointing at the fake, both named in the test config's `backends.claude.extra_env`. `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are not used: `childEnv` strips them even when `extra_env` names them, and the job doesn't loosen that.
- **Runner requirements:** the Codex job needs `kernel.apparmor_restrict_unprivileged_userns=0` on the runner, and the container needs `seccomp=unconfined` and `apparmor=unconfined`, so Codex's `bwrap` sandbox can start. Without them the run fails closed. The Claude job needs no sysctl.
- **Scope:** `agy` is out of scope until it documents an offline endpoint.
