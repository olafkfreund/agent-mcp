---
status: draft
issue: 59
spec: spec/2026-12-05-59-review-findings.md
coders:
  1: claude   # independent (own files: codex.ts, config.ts, configure.ts) → a Claude worker in its own created worktree, parallel with 2 and 3
  2: claude   # independent (probes.ts, binary.ts, doctor.ts, one runs.ts region) → a Claude worker, parallel
  3: claude   # independent (runs.ts lifecycle and result fields, server.ts schema) → a Claude worker, parallel
tiers:
  1: heavy    # a security trust boundary (trust_cwd, config_apply loosening) and a provider protocol change
  2: heavy    # the version gate is a trust gate; the probe file is shared across processes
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
   - Results gain `tool_calls`. Doctor gains a `tools` line, which is a
     warning, not a gate failure (the spec narrows intent decision 1; the
     owner approved the spec).
2. **Codex reviews with a schema.** A Codex `review` with an
   `output_schema` and no `review_target` runs as an ordinary read-only
   turn. `review_target` together with a schema stays refused.
3. **Probes.**
   - Probe records are kept per version (`versions`, the 8 newest). The
     top-level fields stay, for older readers.
   - A bare backend binary name is looked up on PATH again at most every
     5 s.
   - The version cache is keyed by the resolved path.
4. **Redaction.** The prompt is redacted only when it is at least 32
   characters, only in `structured_output`, and never in paths or
   `session_id`.
5. **Leftover processes.** After a normal exit the process group is
   stopped, with a 2 000 ms grace, before the final snapshot.
6. **The project cap key** is the real path of `git rev-parse
   --git-common-dir`.
7. **Store and limits.**
   - A failed event write is ignored, but meta writes still fail loudly.
   - `list()` signals a deadline, and `runs_list` replies `reason:
     "deadline_exceeded"`.
   - `seconds` and every `timeout_s` input are at most 2 147 483.
8. **Security hardening.**
   - A role `model` outside its `allowed_models` counts as loosening.
   - The review prompt markers carry a random 16-hex nonce.
   - `changedFiles` and `captureDiff` take `policy.ts`'s hook overrides.
9. **Docs and pruning.**
   - `docs/security.md:272` is fixed.
   - `docs/tools.md` and `docs/config.md` document the new fields.
   - `prune` also removes old `batches/` and `sessions/` files and expired
     `config-previews/`.
10. **Constraints.**
    - Nothing loosens by default.
    - Subscription logins only.
    - No error text echoes input.
    - Every fix has a test that fails on `main` first.
    - The efficiency and simplification work is #60.

## How the parallel steps run

- Steps 1–3 each go to a Claude worker through agent-mcp `handoff`, with
  `worktree: "new"` from this branch's tip, so each has its own linked
  worktree.
- The manager reviews each worktree's diff, reruns `npm run check` there,
  commits it, and cherry-picks it onto `fix/59-review-findings` in the
  order 1, 2, 3, then step 4.
- Steps 2 and 3 both touch `src/runs.ts`, in separate regions. Step 2
  touches only `versions` and `version()` (`:404`, `:815-825`) and the gate
  read (`:700-703`). The manager resolves any conflict.
- **Precondition:** this session's agent-mcp server must run the current
  Claude version (bug 2). The owner reconnects (`/mcp` → agent-mcp →
  Reconnect) before step 1 is dispatched, and the manager checks
  `agents_list` for `claude` `verified`.

## Steps

1. **Codex: reviews with a schema, and `trust_cwd`** (`src/backends/codex.ts`,
   `src/config.ts`, `src/configure.ts`, `test/codex.test.ts`,
   `test/configure.test.ts`, `test/config.test.ts`,
   `schema/config.schema.json`).
   - **`codex.ts:590`.** Throw `UnsupportedError` only for
     `spec.review_target && spec.output_schema`.
   - **`codex.ts:372` (app-server).** `startTurn(spec.prompt, spec.kind
     === "review" && !spec.output_schema)`. The `outputSchema` is already
     in `TurnStartParams` (`:347-350`).
   - **`codex.ts:437` (exec).** Push `review` only when `spec.kind ===
     "review" && !spec.output_schema`. `--output-schema` is already pushed
     at `:439`.
   - **`trust_cwd`.**
     - Add `trust_cwd: z.boolean().default(false)` to the Codex backend
       settings in `src/config.ts`, and regenerate
       `schema/config.schema.json` the way `test/package.test.ts` expects.
     - In `codex.ts` at `:594`, when `settings.trust_cwd`, push `"-c",
       \`projects.${JSON.stringify(spec.cwd)}.trust_level="trusted"\`` to
       `overrides`. Both modes take these at launch (`:163`, `:429`).
   - **`configure.ts` `safeChange` (`:55-75`).**
     - `backends.<id>.trust_cwd` is safe only for `true → false`.
     - A role's `model` leaf is safe only when the new value is in that
       role's `allowed_models` in the after-config, or that role has no
       `allowed_models`.
   - **Tests (red first):**
     - a review with a schema sends `turn/start` with `outputSchema` and
       no `review/start` (fake app-server);
     - the exec argv has no `review` and has `--output-schema`;
     - `review_target` plus a schema is still `unsupported`;
     - the argv carries the trust override only with `trust_cwd: true`;
     - a cwd containing `"` and `.` is quoted (`JSON.stringify`) and
       parses as one TOML key;
     - `config_apply` reports `trust_cwd: true` and a model outside
       `allowed_models` as loosening.
   - **Check:** `npm run check`.
   - **Traps:**
     - never pass an API key;
     - `forced_login_method` stays in `login`;
     - error text never quotes the cwd.
   - **Deps:** none.
2. **Probes per version, fresh binary lookup, doctor `tools`**
   (`src/probes.ts`, `src/binary.ts`, `src/doctor.ts`, `src/runs.ts:404,
   700-703, 815-825`, `test/binary.test.ts`, `test/runs.test.ts`, a new
   `test/probes.test.ts` if none covers `recordProbe`).
   - **`probes.ts`.**
     - Add `versions?: Record<string, { ok?: boolean; at: number;
       guard?: … }>` to `BackendProbe`.
     - `recordProbe` keeps the top level as today, merges
       `versions[version]`, and keeps the 8 newest entries by `at`.
     - `gateState` reads `record.versions?.[version]` first, then the top
       level when the versions match.
     - Every guard read (`grep -n "guard" src/*.ts`) does the same.
   - **`binary.ts` `pinnedBinary`.** For a bare name, re-run
     `resolveOnPath` when 5 s have passed since the last lookup. Return
     the new real path when it changed. An absolute path behaves as now.
     The time source is injectable for the test.
   - **`runs.ts`.** The version cache is keyed per adapter and per
     resolved path: `adapter.binaryPath?()`, added to the adapter type, or
     the version string cache invalidated when the path changes. Pick the
     smaller change and record it as a deviation if it differs.
   - **`doctor.ts:81`, the `tools` line.**
     - The probe writes `probe.txt` with a random hex nonce in its temp
       cwd and asks: "Reply with only the contents of the file probe.txt."
     - The run still passes on `succeeded`.
     - A separate `tools` check is `ok` when `final_text` contains the
       nonce. Otherwise it warns "could not read files in an untrusted
       directory", plus "set backends.codex.trust_cwd (docs/config.md)"
       for codex.
     - Never print the reply.
   - **Tests (red first):**
     - recording 2.1.337 keeps 2.1.336 verified;
     - an old file with only top-level fields still gates;
     - `pinnedBinary` switches after a PATH change and the 5 s step;
     - a `RunManager` sees the new version without waiting
       `VERSION_TTL_MS`;
     - the doctor `tools` line is ok with the nonce and warns without it.
   - **Check:** `npm run check`.
   - **Traps:**
     - `probes.json` is shared across processes; keep the `locked` update;
     - nothing identifying goes into it.
   - **Deps:** none.
3. **Run lifecycle and result fields** (`src/runs.ts` except step 2's
   regions, `src/server.ts` `outputSchemas`, `src/commands.ts` `runs
   list`, `src/policy.ts` export, `test/runs.test.ts`,
   `test/server.test.ts`, `test/cli.test.ts`).
   - **Redaction.** `redactPrompt` (`:373`) is used only when
     `prompt.length >= 32`. Remove the `replaceAll(prompt…)` on paths
     (`:985`) and on `session_id` (`:992`).
   - **Leftover processes.** In `execute()`, after the `outcome` loop and
     before `finish()` (`:912`), when the run did not stop and has a
     `pgid`, `await stopGroup(run.meta.pgid, run.meta.pgid_start_time,
     2_000)`.
   - **Event writes.** In `record()` (`:877`), use `run.writes =
     run.writes.then(() => appendFile(…)).catch(() => {})`. `persist`
     stays loud.
   - **`tool_calls`.**
     - `record()` counts `event.type === "tool_call"` into
       `run.toolCalls`.
     - `finish()` adds `tool_calls` to `ResultFields`.
     - Add `tool_calls: z.int().nonnegative().optional()` to
       `outputSchemas` `runResult` in `server.ts`, and anywhere the result
       shape is mirrored (`grep -n "changed_files" src/server.ts`).
   - **`list()` deadline (`:1351`).** The fallback throws a deadline
     error. The `runs_list` tool's existing fallback (`server.ts:518`)
     gives `reason: "deadline_exceeded"`. The CLI `runs list`
     (`commands.ts`) writes the reason to stderr and exits 1.
   - **Timeouts.** `seconds` in `config.ts:48` gets `.max(2_147_483)`, and
     so does the `timeout_s` input in `runRequestSchema` and the batch
     input. This is step 3's only `config.ts` line; it does not conflict
     with step 1's Codex settings.
   - **git overrides.** Export the hook-disabling `-c` list from
     `policy.ts`, and use it in `changedFiles` (`:332`) and in
     `captureDiff`'s callers' argv.
   - **`prune` (`:1426`).** Also remove `batches/*.json` and
     `sessions/*.json` whose mtime is older than `retain_days`, and
     `config-previews/*.json` past their expiry (read the preview's
     expiry field). `--dry-run` counts them, and the CLI line becomes
     `would prune N runs, M other files`.
   - **Tests (red first):**
     - the prompt `test` keeps `test/runs.test.ts` and the session id;
     - a 40-character prompt in `structured_output` is redacted;
     - a background `sleep` left by a fake child is gone after the run;
     - a failing event append still finishes `succeeded`;
     - `tool_calls` counts;
     - `list` returns `deadline_exceeded`;
     - `timeout_s: 2147484` is refused;
     - the `changedFiles` argv carries `core.hooksPath`;
     - prune removes old batch and session files and an expired preview.
   - **Check:** `npm run check`.
   - **Traps:**
     - `stopGroup` checks the group's identity; never signal a pgid
       without it;
     - keep the abandon path unchanged.
   - **Deps:** none.
4. **Project key and review markers (manager)** (`src/project.ts`,
   `src/roles.ts`, `test/project.test.ts`, `test/roles.test.ts`, a cap
   test in `test/runs.test.ts`).
   - **`inspectProject`** also runs `git rev-parse --git-common-dir`
     (relative to cwd, so resolve it against cwd, then `realpath`).
     `loadProjectPolicy` returns `project.key` as that path. The policy
     file is still read at `top`.
   - **`reviewPrompt`** builds the `block` markers as `----- BEGIN NAME
     <nonce> -----` with `randomBytes(8).toString("hex")`. The head line
     says that only lines carrying that nonce end a block. The byte
     budget accounts for the longer markers.
   - **Tests (red first):**
     - with `max_concurrent_runs: 1`, a run in a linked worktree waits
       while a run in the main checkout is running;
     - a diff containing `----- END DIFF -----` stays inside the block.
   - **Check:** `npm run check`.
   - **Deps:** after steps 1–3 are on the branch, because `runs.test.ts`
     is shared.
5. **Docs (manager)**:
   - `docs/security.md:272`;
   - `docs/tools.md`: `tool_calls`, findings for Codex reviews, the
     `runs_list` reason;
   - `docs/config.md`: `trust_cwd` with its warning, and the `seconds`
     limit;
   - the doctor `tools` line where doctor is documented;
   - `CHANGELOG.md`, under Unreleased.
   - **Check:** the link script from #58 and a grep that every new field
     name appears in the docs.
   - **Deps:** 1–4.
6. **Verify (manager)**:
   - `npm run check`, and `nix build` in the nixos worktree after the bump;
   - the Codex diff review (reviewer contract, this plan and `git diff
     origin/main`);
   - PR, CI and merge, then the deploy to p620, razer and p510 with the
     bus announcements;
   - **live checks (spec §Verification):**
     - a three-provider `run_batch` with findings;
     - a Codex ask in an untrusted repository with `tool_calls: 0`;
     - the same ask with `trust_cwd`, after the owner consents to it
       through `config_apply`, then reverting it;
     - the doctor `tools` line;
     - a new Claude version probed without a reconnect, if one is
       available, else via a PATH-shadow test binary.
   - **Deps:** 1–5.

## Tests

- `npm run check`: all pass. Every new test failed on `main` first; the
  manager reruns each red case before committing.
- `nix build` of the three hosts.
- The live checks in step 6.

## Rollback

Revert the PR and redeploy the previous flake lock. Probe files keep their
top-level fields, so older binaries read them. `trust_cwd` is off unless
set.

## Deviations

None yet.
