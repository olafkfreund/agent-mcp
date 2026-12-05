---
status: approved
issue: 59
spec: spec/2026-12-05-59-review-findings.md
coders:
  1: claude   # independent (codex.ts, config.ts, configure.ts, config docs) → a Claude worker in its own created worktree, parallel with 3
  2: claude   # heavy and long (adapter API across all three adapters, probes, doctor) → a Claude worker, after step 1 lands
  3: claude   # independent (runs.ts lifecycle and result fields, server.ts, commands.ts) → a Claude worker, parallel with 1
tiers:
  1: heavy    # a security trust boundary (trust_cwd, config_apply loosening) and a provider protocol change
  2: heavy    # the version gate is a trust gate; the probe file is shared across processes; an adapter API change
  3: heavy    # process-group killing, redaction and run-store writes; concurrency in execute()
  4: standard # small local logic (project key, nonce markers) with regression tests
  5: light    # docs and changelog
  6: light    # run the checks and the live verification
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementers (Claude)
files:
  - plan/2026-12-05-59-review-findings.md
  - src/backends/codex.ts
  - src/backends/claude.ts
  - src/backends/agy.ts
  - src/backends/types.ts
  - src/config.ts
  - src/configure.ts
  - src/probes.ts
  - src/binary.ts
  - src/doctor.ts
  - src/runs.ts
  - src/server.ts
  - src/commands.ts
  - src/project.ts
  - src/roles.ts
  - src/policy.ts
  - schema/config.schema.json
  - test/*.test.ts
  - test/fake-adapter.ts
  - test/fake-backend.ts
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Fix the review findings

## Approved decisions (from the intent and spec)

1. **Codex trust.**
   - `backends.codex.trust_cwd` is off by default. When it is `true`,
     Codex runs pass `projects."<cwd>".trust_level="trusted"`.
   - `config_apply` treats `false → true` as loosening.
   - Results gain `tool_calls`.
   - Doctor gains a `tools` line, which is a warning, not a gate failure.
     The spec narrows intent decision 1 here, and the owner approved the
     spec.
2. **Codex reviews with a schema.** A Codex `review` with an
   `output_schema` and no `review_target` runs as an ordinary read-only
   turn. `review_target` together with a schema stays refused.
3. **Probes.**
   - Probe records are kept per version (`versions`, the 8 newest). The
     top-level fields stay, for older readers.
   - A bare backend binary name is looked up on PATH again at most every
     5 s.
   - The version that is checked is the program that runs.
4. **Redaction.** The prompt is redacted only when it is at least 32
   characters, only in `structured_output`, and never in paths or
   `session_id`.
5. **Leftover processes.** After a normal exit the process group is
   stopped before the final snapshot.
6. **The project cap key** is the real path of `git rev-parse
   --git-common-dir`.
7. **Store and limits.**
   - A failed event write is ignored, but meta writes still fail loudly.
   - `runs_list` replies `reason: "deadline_exceeded"` on deadline.
   - Timeouts are at most 2 147 483 s.
8. **Security hardening.**
   - A role `model` change is safe only when the new model is in that
     role's resulting `allowed_models`.
   - The review prompt markers carry a random nonce.
   - `changedFiles` and `captureDiff` take the hook overrides.
9. **Docs and pruning:** security.md is fixed, the new fields are
   documented, and `prune` removes stale side files.
10. **Constraints.**
    - Nothing loosens by default.
    - Subscription logins only.
    - No error text echoes input.
    - Every changed behaviour has a test that fails on `main` first.
      Unchanged behaviour keeps a compatibility assertion.
    - The efficiency and simplification work is #60.

## Plan review (Codex gpt-6.2-astra, NOT READY, 12 findings, all confirmed and folded in)

1. **Gate and launch could use different binaries.** Each run is now bound
   to the executable whose version passed the gate (`spec.binary`), and
   every adapter launches that path (step 2).
2. **Codex discovery ignored the trust setting.** The trust override is
   also passed to `codex mcp list`. Before handoff, a manager spike
   checks the real Codex parser with a quoted path (step 1).
3. **A deadline fallback that throws could kill the server.** `list` uses
   `bounded()`, which already turns a deadline into a
   `PolicyError("deadline_exceeded")` (step 3).
4. **Process-group cleanup was promised beyond what `stopGroup` can do.**
   It is now best effort, with the limits stated (deviation A). It is
   placed after `clearTimeout` (`:916`). Codex's `done` waits for
   `close`, so a descendant holding stdio still ends at the timeout.
5. **The event `.catch` could swallow a meta failure.** Only the append
   inside the continuation is caught (step 3).
6. **`tool_calls` would read 0 in Codex exec mode.** Exec mode now emits
   `tool_call` and `tool_result` events for command items (step 1). Step 3
   counts them.
7. **The first upgraded probe write lost the legacy version.** The legacy
   top-level record is seeded into `versions` before it is replaced.
   `ok` and `guard` are preserved separately. The guard readers at
   `src/runs.ts:730` and `src/doctor.ts:165-175` move to the per-version
   entry (step 2).
8. **Parallel steps couldn't pass their checks.**
   - Step 1 owns `src/config.ts`, the generated schema and the
     `docs/config.md` text for the keys it adds (the timeout limit moves
     to step 1).
   - Step 2 runs after step 1.
   - The manager regenerates and checks the schema after each
     cherry-pick.
9. **Prune ignored live references and a missing field.** `sessions/` is
   not pruned (deviation B).
   - Batches are pruned only when every member run is gone or finished,
     and the batch is older than `retain_days`.
   - Previews older than their one-hour limit (`created_at`,
     `src/configure.ts:160-172`) are pruned even when `retain_days` is 0.
10. **An absent `allowed_models` was treated as safe.** That exception is
    removed, as the spec says: with no list, a model change is loosening.
11. **Weak tests.**
    - Red cases are now specific: 31/32-code-point prompts, long prompts
      in paths, renames and session ids;
    - the batch and single timeout schemas;
    - the project cap with a free global slot;
    - nonce uniqueness;
    - both hook overrides on both git calls.
    - Already-working behaviour stays as compatibility assertions.
12. **Doctor and live checks had no pass condition.** The `tools` line
    appears only when the model probe runs, and both outcomes are tested
    through a fake adapter. The step 6 checks have explicit conditions,
    and step 5 documents the daemon notice and the idle exit.

### Deviations from the approved spec

- **A. Process-group cleanup after a normal exit is best effort (spec
  §5).**
  - On Linux it runs only when the leader's start time was captured, so a
    reused pgid is never signalled.
  - Elsewhere it is skipped, as `stopGroup` already does.
  - Waiting is bounded at 2 000 ms after SIGTERM plus the existing SIGKILL
    grace.
  - A group that can't be verified is left alone and recorded in the
    events (`type: "error"`, text `cleanup_unverified`). The verdict is
    unchanged.
- **B. `sessions/` files are not pruned (spec §9).** They are
  notification cursors for `runs news`. Deleting one replays or hides
  notices, and they are a few bytes each.

## How the steps run

```
step 1 (worker) ─┐
                 ├─> manager cherry-picks 1, 3 ─> step 2 (worker) ─> step 4 ─> step 5 ─> step 6
step 3 (worker) ─┘
```

- Workers go through agent-mcp `handoff` with `worktree: "new"` from the
  current tip of `fix/59-review-findings`.
- The manager reviews each worktree's diff and reruns `npm run check`
  there. It reruns each red case against the base commit, commits, and
  cherry-picks.
- After each cherry-pick: `npm run check`, and the schema regenerated and
  compared.
- **Precondition:** this session's server runs the current Claude version
  (bug 2). The owner reconnects (`/mcp` → agent-mcp → Reconnect), and the
  manager checks `agents_list` for `claude` `verified` before dispatch.

## Steps

1. **Codex: reviews with a schema, trust, exec tool events, timeout limit**
   (`src/backends/codex.ts`, `src/config.ts`, `src/configure.ts`,
   `schema/config.schema.json`, `docs/config.md` (only the keys added
   here), `test/codex.test.ts`, `test/configure.test.ts`,
   `test/config.test.ts`, `test/fake-backend.ts` if exec events need it).
   - **Spike (manager, before handoff).** Run one real `codex exec` (a
     subscription login, keys stripped, `forced_login_method=chatgpt`) in
     a scratch git repository whose path contains `.` and `"`, with `-c
     projects.<JSON.stringify(path)>.trust_level="trusted"`. Run the
     same `codex mcp list --json` with the override. Pass: the file is
     read and `mcp list` exits 0. Record the result in Deviations. If it
     fails, stop and return to the owner.
   - **Dispatch.**
     - `codex.ts:590`: throw `UnsupportedError` only for
       `spec.review_target && spec.output_schema`.
     - `:373`: `startTurn(spec.prompt, spec.kind === "review" &&
       !spec.output_schema)`.
     - `:436`: push `review` only under the same condition.
       `--output-schema` stays.
   - **Trust.**
     - Add `trust_cwd: z.boolean().default(false)` to the Codex backend
       settings (`src/config.ts:43` area).
     - In `codex.ts`, build `trust = settings.trust_cwd ? ["-c",
       \`projects.${JSON.stringify(spec.cwd)}.trust_level="trusted"\`] :
       []`.
     - Put it in the `mcp list` argv (`:506`) and in the launch overrides
       (`:594`), so discovery and execution see the same config.
   - **Exec tool events (`:455`).** For `item.started` and
     `item.completed` with `item.type === "command_execution"`, emit `{
     type: "tool_call" | "tool_result", name: "commandExecution" }`. Use
     the same names and shape as the app-server events (`:309`).
   - **Timeout limit.** `seconds` (`src/config.ts:48`) gets
     `.max(2_147_483)`. Regenerate `schema/config.schema.json`.
   - **`configure.ts` `safeChange`.**
     - `backends.<id>.trust_cwd` is safe only for `true → false`.
     - A role `model` leaf is safe only when the new value is in that
       role's resulting `allowed_models`. With no list it is not safe.
       Check where `configChange` compares raw and effective config
       (`:40`, `:230`), and apply the rule to the effective after-config.
   - **`docs/config.md`.** Document `trust_cwd`, with the warning that it
     loads the repository's `.codex/config.toml`, and the timeout limit,
     so `test/package.test.ts:130` passes.
   - **Tests.**
     - Red:
       - a review with a schema sends `turn/start` with `outputSchema` and
         no `review/start`;
       - the exec argv has no `review`;
       - the trust override is on both the `mcp list` and launch argv
         only with `trust_cwd: true`;
       - a cwd containing `.`, `"` and `\` is quoted as `JSON.stringify`
         gives;
       - exec emits `tool_call` for a command item;
       - `config_apply` reports `trust_cwd: true` as loosening;
       - for models: an absent list, an empty list, an included model, an
         excluded model, and a patch that changes the list and the model
         together;
       - `seconds` 2 147 484 is refused and 2 147 483 accepted, for both
         timeout fields.
     - Compatibility: `review_target` plus a schema is still
       `unsupported`.
   - **Check:** `npm run check`.
   - **Traps:**
     - never pass an API key;
     - `login` keeps `forced_login_method`;
     - error text never quotes the cwd.
   - **Deps:** none.
2. **Bind runs to the checked binary, probes per version, doctor `tools`**
   (`src/backends/types.ts`, `claude.ts`, `agy.ts`, `codex.ts` (binary
   lines only), `src/binary.ts`, `src/probes.ts`, `src/doctor.ts`,
   `src/runs.ts` (`:404`, `:697-711`, `:730`, `:815-825`, `:880-885`),
   `test/binary.test.ts`, `test/runs.test.ts`, `test/doctor` coverage in
   `test/cli.test.ts` or a new `test/probes.test.ts`, `test/fake-adapter.ts`).
   - **The adapter API (`types.ts:12`).**
     - Add `binary(): string`, which returns the current resolution.
     - `version(binary?: string)`.
     - `RunSpec.binary?: string`.
     - Every adapter launches, discovers and versions with `spec.binary
       ?? binary()`. Codex `mcp list` is at `:506` and launch at `:596`.
   - **`runs.ts` admission.**
     - `const path = adapter.binary()`.
     - `installed = version(adapter, path)`, with the cache keyed by
       adapter and path.
     - `spec.binary = path`.
     - The implement recheck in `execute()` (`:883`) checks
       `version(spec.binary)`.
   - **`binary.ts` `pinnedBinary`.** For a bare name, re-run
     `resolveOnPath` once 5 s have passed since the last lookup, using
     an injectable clock. An absolute path behaves as now.
   - **`probes.ts`.**
     - `versions?: Record<string, { ok?: boolean; at: number; guard?:
       { passed: boolean } }>`.
     - `recordProbe` first seeds `versions[previous.version]` from a
       legacy top level that has no `versions`.
     - It then merges the change into `versions[version]`. A guard-only
       update keeps `ok`, and an `ok` update keeps `guard`.
     - It writes the top level for the newest version.
     - It evicts beyond 8 by oldest `at`.
     - Add `probeFor(record, version)`. `gateState` and every guard reader
       use it: `runs.ts:730` and `doctor.ts:165-175`.
   - **Doctor `tools`.**
     - `modelProbe` (`doctor.ts:70-95`) writes `probe.txt` with a random
       hex nonce in its temp cwd, and prompts "Reply with only the
       contents of the file probe.txt."
     - It returns `{ passed, reason, read: boolean }`, where `read` means
       the run result's `final_text` contains the nonce. The text is read
       through `manager.result`, never printed.
     - The `tools` line is added only when the model probe ran, which
       needs `--probe` on an untested version: `ok`, or `warn` "could not
       read files in an untrusted directory". For codex it adds "set
       backends.codex.trust_cwd (docs/config.md)".
   - **Tests.**
     - Red:
       - a PATH switch after admission and before launch: the old binary
         is still present and the new one unverified, and the run
         launches the admitted path;
       - legacy A → failed B → guard-only update for A: A is still
         verified, the guard is kept, and the top level shows B for old
         readers;
       - nine versions evict the oldest;
       - `pinnedBinary` switches after a PATH change and the 5 s step;
       - the doctor `tools` line is ok when the fake reply carries the
         nonce and warns when it doesn't.
     - Compatibility: a top-level-only file gates as before.
   - **Check:** `npm run check`.
   - **Traps:**
     - keep the `locked` update in `probes.ts`;
     - nothing identifying goes into the probe file;
     - `herdr` wrapping still receives the bound binary.
   - **Deps:** 1, which must be on the branch because both touch
     `codex.ts`.
3. **Run lifecycle and result fields** (`src/runs.ts`, except step 2's
   regions, `src/server.ts` `outputSchemas`, `src/commands.ts`,
   `src/policy.ts` (one export), `test/runs.test.ts`,
   `test/server.test.ts`, `test/cli.test.ts`).
   - **Redaction.**
     - `redactPrompt` (`:373`) applies only when
       `[...prompt].length >= 32`, counting Unicode code points.
     - Remove the redaction of `changed_files` paths and `from`
       (`:985`), and of `session_id` (`:992`).
     - The existing test's 30-character sentinel (`test/runs.test.ts:659`)
       becomes 32 or more.
   - **Leftover processes.** After `clearTimeout(timer)` at `:916`, and
     before `finish()`:
     - when `!run.stop && run.meta.pgid`, on Linux with
       `pgid_start_time` set, `await stopGroup(pgid, start, 2_000)`;
     - when it can't be verified, `record({ type: "error", text:
       "cleanup_unverified" })` (deviation A).
   - **Event writes (`:877`).** `run.writes = run.writes.then(() =>
     appendFile(…).catch(() => {}))`, catching only the append. A rejected
     meta write still rejects the chain.
   - **`tool_calls`.**
     - `record()` counts `tool_call` events into `run.toolCalls`.
     - `finish()` puts `tool_calls` in `ResultFields`.
     - `outputSchemas` `runResult` gains `tool_calls:
       z.int().nonnegative().optional()`, and so does each mirror of the
       result shape (`grep -n "changed_files" src/server.ts`).
   - **`list` deadline (`:1351`).** Use `bounded()` (`:1207`) instead of
     `within(…, () => [])`. The CLI `runs list` writes the reason to
     stderr and exits 1.
   - **Timeouts.** `runRequestSchema`'s `timeout_s` (`runs.ts:47`; batch
     inherits it at `:63`) gets `.max(2_147_483)`.
   - **git overrides.** Export the hook-disabling options from
     `policy.ts:130-140`, and use them in `changedFiles` (`:332`) and in
     the git argv given to `captureDiff` (`:970`).
   - **`prune` (`:1426`).**
     - Remove `batches/<id>.json` older than `retain_days` whose member
       runs are all finished or gone.
     - Remove `config-previews/*.json` whose `created_at` is older than
       one hour, even when `retain_days` is 0.
     - Don't touch `sessions/` (deviation B).
     - The dry-run and CLI line reads `would prune N runs, M batches, K
       previews`.
   - **Tests.**
     - Red:
       - 31 and 32 code-point prompts in structured keys and nested
         values;
       - a 40-character prompt that also appears in a changed path, a
         rename source and the session id is kept in all three;
       - a real child that leaves a background process: the group is gone
         after the run, and a file it writes after exit is not in the
         final snapshot;
       - a failing append still finishes `succeeded`, and a failing meta
         write followed by an event still surfaces `run_store_failed`;
       - `tool_calls` counts, including a genuine 0;
       - a `list` read that starts in time and then stalls gives the
         exact `runs_list` reply, the next request on the same server
         succeeds, and the CLI prints to stderr and exits 1;
       - `timeout_s` 2 147 484 is refused in single and batch input,
         with the exact public reasons, and 2 147 483 is accepted;
       - `core.hooksPath` and `core.fsmonitor` are on both git argvs;
       - prune removes an old finished batch and an expired preview,
         keeps an active batch and a fresh preview, and counts them in
         dry-run;
       - a preview expires when `retain_days` is 0.
     - Compatibility: abandon and stop paths are unchanged.
   - **Check:** `npm run check`.
   - **Traps:**
     - never signal a pgid without `stopGroup`'s identity check;
     - keep the abandon path unchanged.
   - **Deps:** none.
4. **Project key and review markers (manager)** (`src/project.ts`,
   `src/roles.ts`, `test/project.test.ts`, `test/roles.test.ts`,
   `test/runs.test.ts`).
   - **`inspectProject`** also runs `git rev-parse --git-common-dir`,
     resolves it against cwd and takes its `realpath`. `project.key` is
     that path. The policy file is still read at `top`.
   - **`reviewPrompt` markers** are `----- BEGIN NAME <nonce> -----`,
     with `randomBytes(8).toString("hex")` drawn once per render. The head
     line names the nonce. The byte budget counts the longer markers.
   - **Tests.**
     - Red:
       - with global `max_concurrent_runs: 4` and project
         `max_concurrent_runs: 1`, a run in a linked worktree waits while
         the main checkout's run is running, and a run in another
         repository starts;
       - a forged `----- END DIFF -----` doesn't close the block, only the
         nonce line does;
       - the head names the nonce;
       - two renders use different nonces.
   - **Check:** `npm run check`.
   - **Deps:** 1–3 on the branch.
5. **Docs (manager).**
   - **`docs/security.md:272`:** the idle exit under Claude Code.
   - **`docs/tools.md`:**
     - `tool_calls`;
     - findings for Codex reviews;
     - the `runs_list` reason;
     - the binding of a run to its checked binary.
   - **The doctor `tools` line**, where doctor is documented.
   - **Daemons:** a notice that leftover processes are stopped after a
     normal exit (best effort, Linux; deviation A).
   - **`docs/config.md`:** the preview and batch pruning.
   - **`CHANGELOG.md`:** an entry under Unreleased.
   - **Check:** the link script, then a read-through of each changed
     section against the code by the manager.
   - **Deps:** 1–4.
6. **Verify (manager).**
   - `npm run check`, and `nix build` of the three hosts after the bump.
   - The Codex diff review: the reviewer contract, this plan, and `git
     diff origin/main`.
   - PR, CI and merge, then the deploy to p620, razer and p510, with the
     bus announcements.
   - **Live checks, each with its pass condition:**
     - **Batch:** `run_batch` (Codex, agy and Claude, `kind: review`,
       `findings: true`) gives every member `succeeded` with a
       `structured_output.findings` array.
     - **Untrusted ask:** a Codex `ask` in an untrusted scratch
       repository gives `tool_calls: 0`.
     - **Trusted ask:** after the owner consents to `trust_cwd: true`
       through `config_apply`, the same ask returns the file's line and
       `tool_calls ≥ 1`. Then revert the setting.
     - **Doctor:** `doctor --probe --backend codex`, on an untested
       version if one exists, shows a `tools` line. Otherwise this is
       covered by the step 2 test only, and the PR says so.
     - **Binary switch:** a server that is already running uses a newly
       probed executable without a reconnect. Shadow the PATH with a
       wrapper script whose version is probed. If that can't be done
       live, the step 2 test is the evidence, and the PR says so.
   - **Deps:** 1–5.

## Tests

- `npm run check`: all pass. Every red case failed against the base
  commit; the manager reruns each one before committing.
- `nix build` of the three hosts.
- The live checks in step 6.

## Rollback

Revert the PR and redeploy the previous flake lock. Probe files keep their
top-level fields, so older binaries read them. `trust_cwd` is off unless
set.

## Deviations

- **C. Trust is skipped for a cwd containing `"`, `\\` or a control
  character.** The step 1 spike on 2026-12-05 (codex-cli 0.174.0) used
  `-c projects.<JSON.stringify(cwd)>.trust_level="trusted"`:
  - a path with `.` read the file;
  - a plain path read the file;
  - a path with `"` had no tools, so Codex doesn't match that key;
  - `codex mcp list` with the override exited 0.

  agent-mcp therefore passes the override only for paths without those
  characters. Other paths stay untrusted, which is the default, and
  `tool_calls` shows it. This narrows the feature and loosens nothing.
- **Dispatch route.** This session's MCP server is pinned to Claude
  2.1.336, which is unverified (bug 2 itself), and no reconnect had
  happened. So the workers run through the agent-mcp CLI (`agent-mcp run
  --backend claude --kind implement --role worker --tier heavy`). The CLI
  resolves the probed 2.1.337. Each worker gets a linked worktree the
  manager created with `git worktree add`, instead of `worktree: "new"`.
- **Step 1 (Claude worker, opus, heavy; run 0831ab7f).**
  - The quoting test follows deviation C:
    - a path with `.` gets the override;
    - paths with `"`, `\` or a tab get none.
  - Removing a role `model` (a value replaced by nothing) is now
    loosening, per the model rule. Real configs require `model`.
  - The `docs/config.md` sentence that called a binding's model change
    "safe" is corrected.
  - The `config_preview` loosening test runs in-process through
    `previewConfig`, which is the path `config_apply` shares.
  - Manager check: 10 new tests fail on 04a0079 and pass here; `npm run
    check` gives 318/318.
- **Step 3 (Claude worker, opus, heavy; run 17ca4597).**
  - `cleanup_unverified` is recorded on every platform where the group
    can't be verified, including all non-Linux runs, not only on Linux
    without a start time.
  - `GIT_SAFE` is exported from `policy.ts` and replaces the inline
    switches in `git()`.
  - `prune` returns `{runs, batches, previews}` through private
    `pruneRuns` and `pruneFiles` helpers.
  - The tool schema fixture was regenerated (the two `timeout_s` maxima
    only).
  - The CLI deadline test mocks `list`; a real stall is tested through
    the server with a FIFO.
  - Manager check: 10 `#59` tests fail on 04a0079 and pass here; `npm run
    check` gives 320/320.
- **Step 4 (manager).** The existing discovery test in
  `test/project.test.ts` now expects the key `<top>/.git`. The existing
  roles tests now expect nonce markers. Red evidence: the new cap test
  failed with "a linked worktree shares its repository's cap" and the
  nonce test failed before the change. `npm run check` gives 330/330.
- **Step 2 (Claude worker, opus, heavy; run in `step2-run.json`).**
  - The verdict was `failed` with `denied_actions`: one Bash call was
    blocked by the guard, which the worker reports as a `git stash` for a
    red run. The manager checked that HEAD, the index and the stash are
    unchanged, reviewed the diff, and reran the checks. Under the handoff
    rules a failed verdict returns to the manager, who finished the step.
  - The probe top level moves to the version just written only when that
    version is new or already the top level. This satisfies both the
    plan's case (a guard update for A still shows B at the top) and
    `test/cli.test.ts:193`.
  - The binding test ends `empty_diff`, because the fake changes nothing.
    It asserts that the run launched the admitted path rather than being
    refused.
  - An extra test checks that an ask after a binary switch is refused at
    once, because the cache is keyed by path.
  - Doctor's `login` check still resolves its own binary.
  - Manager check: 4 `#59` tests fail on 9350fdb, and `probes.test.ts`
    fails there at import (`probeFor`); `npm run check` gives 334/334.
- **Diff review (Codex gpt-6.2-astra, NOT READY, 10 findings; fixed by the
  manager).**
  1. **Strict schema (confirmed live).** `FINDINGS_SCHEMA` is now
     strict-mode compatible: closed objects, every property required, and
     the optional fields nullable. Codex had rejected the old one with
     `invalid_json_schema` (run db916412).
  2. **Doctor binding.** Doctor binds its probe to the file whose version
     it read, and records nothing when that file changes (`binary_changed`).
  3. **File identity.** Runs are bound to file identity (dev, ino, size,
     mtime), not only the path. A file replaced in place is refused at
     launch for every kind, and an admission without a binary path checks
     no version.
  4. **Prune boundaries.** Prune reads only real directories and deletes
     only previews that parse with the preview schema.
  5. **Cleanup errors.** An error in the cleanup becomes
     `cleanup_unverified` and the verdict is kept. The identity concern is
     refuted: Linux never reuses a pid that is still a live group or
     session id. The security doc no longer claims that no daemon can
     survive.
  6. **Project key failure.** Failing to name a repository that git found
     is `project_policy_invalid` (fail closed).
  7. **All tool items.** Exec and app-server count MCP, file-change and
     web-search items as tool calls.
  8. **Whole reply.** The doctor probe compares the whole reply.
  9. **`=` in a cwd.** A cwd containing `=` is not trusted (Codex splits
     `-c` at the first `=`).
  10. **Docs.** `docs/security.md` covers redaction and pruning.
  - **Files outside `files:`.** `docs/install.md` and `README.md` are
    step 5 docs edits.
  - **Untested fixes.** Two fixes have no test, because the failure can't
    be produced in a test: a common-dir failure after `--show-toplevel`
    succeeds, and an exception inside `stopGroup`.
- **Correction (#62, 2026-12-05).** The trust hypothesis (decision 1) and
  deviation C rested on one run each. They are refuted by a measurement on
  codex-cli 0.174.0 (`codex exec`, read-only, `gpt-6-luna` low, same prompt,
  6 runs each): untrusted 4/6 used the shell, trusted 1/6. Medium effort
  used it 6/6. Tool-less asks are flaky tool use by a low-effort model.
  #62 removed `backends.codex.trust_cwd` and its doctor hint, and kept
  `tool_calls`.
