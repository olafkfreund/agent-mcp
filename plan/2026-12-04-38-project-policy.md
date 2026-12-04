---
status: approved
issue: 38
spec: spec/2026-12-04-38-project-policy.md
coders:
  1: codex    # independent (own new file and test, no Deps) and small tricky security logic → Codex by default routing
tiers:
  1: heavy    # trust boundary: parsing repository content, symlink and size limits, no echo
  2: heavy    # policy enforcement and the queue scheduler in prepareRun and drain
  3: standard # output schemas, text hint, fixture regeneration
  4: standard # new CLI command and doctor line, with tests
  5: light    # docs, skill and changelog
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review of steps 2-5 (implemented by Claude, the manager)
  - claude    # diff review of step 1 (implemented by Codex); a fresh Opus reviewer, only step 1's files
files:
  - plan/2026-12-04-38-project-policy.md
  - src/project.ts
  - test/project.test.ts
  - test/fixtures/project/**          # parser fixtures shared by the zod and JSON-schema parity test
  - src/schema.ts
  - schema/project.schema.json        # generated with npm run schema
  - src/runs.ts
  - test/runs.test.ts
  - src/server.ts
  - test/server.test.ts
  - test/fixtures/tool-input-schemas.json   # regenerated only if the check proves it unchanged; inputs must not change
  - src/cli.ts
  - src/commands.ts
  - src/doctor.ts
  - test/cli.test.ts
  - docs/config.md
  - docs/security.md
  - docs/tools.md
  - docs/project-policy.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Control knobs, part b (per-project policy)

Self-contained summary of the approved spec
(`spec/2026-12-04-38-project-policy.md`, intent
`intent/2026-12-04-38-control-knobs.md`).

## Approved decisions

1. **The file** is `<git top level of cwd>/.agent-mcp.json`. It is read
   fresh for every run and ignored outside a git work tree (when
   `git rev-parse --show-toplevel` fails). For a created worktree it is
   read at the source checkout, before `createWorktree`. A chained review
   (#35) gets the parent's effective config through `link` and does not
   read the file again.
2. **Keys**, nothing else, in a strict schema:

   | Key | Rule |
   |---|---|
   | `$schema` | A string; ignored. |
   | `protected_paths` | Up to 64 entries. An absolute entry is used as written; a relative one is resolved against the top level. Appended to the owner's list. |
   | `protected_branches` | Up to 64 branch names (the config's `name` rule). Appended to the owner's list. |
   | `max_timeout_s` | A positive integer. The effective limit is the minimum of this value and the owner's. |
   | `max_concurrent_runs` | A positive integer. Unlike the other limits, it is a per-project cap in `drain`. |
   | `max_depth` | A nonnegative integer. The effective limit is the minimum of this value and the owner's. |
   | `backends` | Keys must be configured backend ids. Each value is exactly `{ "enabled": false }`. |

   A limit above the owner's is accepted, and the owner's value applies.
3. **Reading the file:**
   - `open` with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, so a FIFO can't
     hang the call. This is the same pattern as `src/policy.ts:63`.
   - `fstat` on that handle accepts a regular file only.
   - The file is read through the same handle, at most 65,537 bytes; a
     65,537th byte means "too large". The handle is closed on every exit.
     The read itself is the size limit, so a file that grows after the
     `fstat` is still caught.
   - `ENOENT` means no project policy.
   - Every other failure is `project_policy_invalid`: `ELOOP`, a
     non-regular file, too large, not JSON, not a plain object, an unknown
     key, a wrong type, `enabled: true` or an unknown backend.
   - The reason text is fixed and never quotes the file, a key or a value.
4. **The effective config** is a copy of the owner's config:
   - the two lists are appended;
   - `max_timeout_s` and `max_depth` are lowered;
   - `default_timeout_s` is clamped to the effective `max_timeout_s`;
   - disabled backends get `enabled: false`.

   Every later check in `prepareRun` reads the effective config. The
   refusal reasons are unchanged; a default backend the project disables is
   refused and does not fall through to another default.
5. **The record:** `project_policy` is `"applied"` (a valid file was found)
   or `"invalid"`, on the run record and on the refusal. It is absent when
   there is no file.
6. **The order of checks:**
   1. The `server_exiting` fast path, as today.
   2. `resolveCwd` with the owner's config.
   3. The file is loaded from the **resolved** cwd. Git's top level is
      passed through `realpath` and must be the cwd or an ancestor of it;
      otherwise the run is refused with `project_policy_invalid`.
   4. `checkProtected(resolvedCwd, effective)` runs on the same resolved
      path. `request.cwd` is never resolved twice, so a second resolution
      can't land on a different checkout.
   5. The existing checks follow in their current order.

   A race that replaces directories mid-call is the same race the
   workspace checks already accept: whoever can do that can already write
   to the checkout. It is out of scope and documented in `docs/security.md`.
7. **Concurrency:**
   - Every run in a git work tree carries `project: { key: <real top
     level>, cap?: number }`, whether or not the file exists and whether
     or not it sets a cap. Otherwise a cap added while a run is going would
     count zero for that run.
   - `drain()` counts `project:<key>` for every such run, using the keys
     captured at start for both the increment and the release.
   - `free()` applies the queued run's own cap.
   - A count that reaches zero is deleted from `runningBy`, so a
     long-lived server doesn't keep every checkout path.
   - Spec §4 attached the key only to runs with a cap. This clarifies it;
     the rule a caller sees is unchanged.
   - As with the backend and role caps, the count is per server: two
     sessions each running their own agent-mcp don't share it. This is
     documented.
8. **Diagnosis:**
   - `agent-mcp project check [dir]` exits 0 when the file is valid or
     absent and 1 when it is invalid.
     - It prints one line per problem, as a JSON path and a fixed rule.
     - It then prints the effective limits.
     - Unknown key names are printed with control characters escaped,
       cut to 64 characters.
     - It prints to the terminal only.
   - The text fallback for a reply with `project_policy: "invalid"` adds
     `project policy invalid: run agent-mcp project check in this
     repository`.
   - `agent-mcp doctor` adds a `project-policy` check (absent, valid or
     invalid) when the current directory is in a git work tree.
   - `schema/project.schema.json` is generated by `npm run schema`.
9. **Unchanged:**
   - the tool input schemas (the agy 1000-byte budget);
   - `agents_list`;
   - `config_preview` and `config_apply`.

## Plan review (Codex gpt-6.2-astra, NOT READY, 9 findings)

All nine were verified against the code. Every one except #2 is confirmed
and folded in above; #2 is confirmed in part:

1. A FIFO could hang the open → decision 3 (`O_NONBLOCK`, the read through
   the handle is the limit).
2. The checkout could change between the checks → decision 6 (the resolved
   cwd is used once, and the top level must be an ancestor). A full
   defence against directory replacement is out of scope, as for the
   existing workspace checks.
3. `project_policy` would not reach callers → the projections are listed
   in step 2.
4. A cap added mid-run undercounted → decision 7 (every git run has a key;
   zero counts are deleted). This clarifies spec §4.
5. The chained-review test was too weak → it now asserts the clamped
   timeout and `"applied"`, plus the extra cases.
6. The parser interfaces didn't fit → one `inspectProject` path, a
   structural published schema, and `Object.hasOwn`.
7. The trust-boundary tests were missing → marker tests on every output,
   merge survival, an unresolved path, and the 64-character limit.
8. `timeout_s` is computed before the `try` → step 2 recomputes it.
9. The live command lacked `--prompt` → fixed.

## Steps

1. **`src/project.ts` (new) and `test/project.test.ts` (new): the
   parser.**
   - Export:
     - `projectSchema(config)`: a zod strict object, with the backend
       keys checked against `config.backends`;
     - `inspectProject(cwd, config)`: the one validation path for runs,
       `project check` and `doctor`. From any subdirectory, it finds the
       top level, reads the file (decision 3), validates it structurally,
       then checks the backend ids against
       `Object.hasOwn(config.backends, id)`. That means `toString` or
       `__proto__` is never a configured backend. It returns
       `{ top, state: "absent" } | { top, state: "applied", value,
       effective } | { top, state: "invalid", problems }`. `problems` are
       JSON paths with fixed rules, for the CLI only;
     - `loadProjectPolicy(cwd, config)`: wraps `inspectProject` for
       `prepareRun`. It throws `PolicyError("project_policy_invalid",
       "the project policy file is invalid")` and drops the problems;
     - `effectiveConfig(config, value, top)`;
     - `renderProjectSchema()`: the static, structural schema only. It
       has `backends` as a map of any `name` to `{ enabled: false }`,
       because the configured ids are local to each owner.
   - Find the top level with `git(cwd, ["rev-parse", "--show-toplevel"])`
     from `src/policy.ts:129`. A failure means no project.
   - `src/schema.ts:6`: also write `schema/project.schema.json`.
   - Tests:
     - every row of decision 2's table;
     - every invalid case of decision 3, including a symlink to a readable
       file, a FIFO, 65537 bytes and `enabled: true`;
     - no reply contains the file: fixtures carry a unique marker inside
       malformed JSON and as an unknown key. The test asserts the exact
       fixed reason, and that the marker appears nowhere in the MCP text,
       the structured reply, the persisted refusal or the doctor output
       (step 3 and step 4 tests);
     - the owner's paths, branches and backend settings survive the merge
       and are unchanged for a later run in another project;
     - an added path that doesn't exist gives `protected_path_unresolved`;
     - an inherited name: `backends.toString` is refused;
     - parity: `test/fixtures/project/` holds structural fixtures, run
       through both the zod parser (with the backends `codex`, `claude`
       and `agy`) and the JSON schema; owner-dependent membership is
       tested separately;
     - a missing file, and a directory outside git;
     - the effective-config merge, including the default-timeout clamp and
       relative path resolution;
     - zod/JSON-schema parity over `test/fixtures/project/*.json`.
   - Check: `npm run check`.
   - Red run: the new test file fails before `src/project.ts` exists.
   - Traps:
     - The node test runner and TypeScript strip types: no enums or
       parameter properties.
     - Use `node:fs/promises` `open` with `constants.O_NOFOLLOW`.
     - Never put file content into an Error.
   - Deps: none.
2. **`src/runs.ts`: enforcement.**
   - `prepareRun` (`:613-760`), decision 6:
     - `timeout_s` is computed before the `try` today (`:624`). Make it a
       `let`, set to `request.timeout_s ?? owner default`, so an early
       refusal records the owner default as now. Recompute it with the
       effective `default_timeout_s` once the policy has loaded.
     - Keep the `server_exiting` check (`:639`) first, then move
       `cwd = await resolveCwd(request.cwd, config)` ahead of the backend
       default.
     - Then call `loadProjectPolicy`.
     - Rebind a local `config` to the effective one for every later read:
       timeout, `checkDepth`, the `enabled` checks for `backend` and
       `review_by`, `createWorktree`, `checkWorkspace`, `resolveModel`,
       `childEnv` and `checkGuards`.
     - Call `resolveCwd` again with the effective config.
   - Set `project_policy` on `Meta` (the type at `:135-162`) and on the
     refusal record and return (`:740-760`).
   - Carry it through every projection that leaves the store:
     - `summary()` (`:350`, for `runs_list` and `runs --active`);
     - the accepted `start` reply (`:478`);
     - live `poll` status (`:1191`);
     - `toResult` (`:1220`, for `run_result` and a completed `run_start`);
     - batch member entries (`:513-521`).
     - Catch `project_policy_invalid` like any `PolicyError`, so it is a
       recorded refusal with `project_policy: "invalid"` and the resolved
       cwd.
   - `link` gains `config?` and `project?`. When `link.config` is set,
     `prepareRun` skips `loadProjectPolicy` and uses it. `followReview`
     (`:962`) passes the parent run's effective config and project.
     - Store both on `Run`: `spec` already carries `cwd`; add
       `run.config` and `run.project`.
   - `drain()` (`:788-818`): add the `project:<key>` cap check and count it
     with the other keys (decision 7). Its `policy` stays the owner's for
     `max_concurrent_runs`; the project cap comes from `run.project.cap`.
   - Tests in `test/runs.test.ts`, every merging, record, chained-review,
     concurrency and fresh-per-run case from the spec's Verification
     section:
     - an added protected path refuses;
     - an added branch refuses an implement run;
     - a lower `max_depth` refuses;
     - an explicit timeout above the cap gets `invalid_timeout`, and the
       default is clamped;
     - a disabled default backend gets `backend_unavailable`;
     - `project_policy` is `"applied"`, `"invalid"` or absent;
     - a chained review inherits the parent's policy: the project sets
       `max_timeout_s` below the owner's default, and the implementer
       deletes the worktree's copy of the file. The review's recorded
       `timeout_s` is the clamped value and its `project_policy` is
       `"applied"`. A valid empty `{}` file still gives `"applied"`;
     - a `review_by` backend that the project disables gets
       `review_backend_unavailable` at the parent's admission;
     - a chained review completes under a project cap of 1 (the parent has
       released its slot);
     - a cap added mid-run: start an A run with no cap, write a cap of 1,
       and a second A run waits until the first is released (deferred
       release);
     - `runningBy` has no `project:` entry after all runs finish;
     - each batch member reads the file fresh;
     - project A capped at 1 lets project B start;
     - editing the file between two runs changes the second.
   - Update any test that asserts the old order of refusals (decision 6).
   - Check: `npm run check`.
   - Red run: the new runs tests fail on main.
   - Traps:
     - `prepareRun`'s `finally` rollback order must not change.
     - The refusal record still sets `cwd` only once it has resolved.
     - Deferred releases in timing tests, not sleeps.
   - Deps: 1.
3. **`src/server.ts`: outputs and the hint.**
   - Add `project_policy: z.enum(["applied", "invalid"]).optional()` to
     the output schemas that carry `refused` or `gate` (`:76`, `:106`,
     `:113`, `:122`) and to the `runs_list` item.
   - Add the fixed hint line in `fallbackText` when it is `"invalid"`.
   - Assert in `test/server.test.ts` that the `run_start` input schema
     bytes are unchanged and that the hint appears; also assert a refusal
     with `project_policy`.
   - Check: `npm run check`. The fixture
     `test/fixtures/tool-input-schemas.json` must not change; a diff there
     is a bug.
   - Deps: 2.
4. **`src/cli.ts`, `src/commands.ts` and `src/doctor.ts`: diagnosis.**
   - `cli.ts:39-65`: a `project` case, with `check [dir]` in the help text
     at `:9-16`.
   - `commands.ts`: `projectCheck(dir)` loads the owner config the way
     `doctor` does, then calls `readProjectFile`. It prints the problems or
     `ok`, then the effective limits, and exits 0 or 1. It exits 2 on a
     usage error.
   - `doctor.ts:108`: a `project-policy` check with `backend: "-"`, only
     when `process.cwd()` is in a git work tree; `fail` when invalid.
   - Tests in `test/cli.test.ts`:
     - the exit codes;
     - one line per problem;
     - an escaped control-character key;
     - the effective limits;
     - unknown keys cut to 64 characters;
     - a run from a subdirectory finds the top-level file;
     - the doctor line present inside a repository and absent outside one.
   - Check: `npm run check`.
   - Deps: 1.
5. **Docs, skill and changelog.**
   - `docs/config.md`: a "Per-project policy" section.
   - `docs/security.md`: §"Per-project policy (#38)", as in the spec.
   - `docs/tools.md`: the `project_policy` field and the reason.
   - `docs/project-policy.md` (new troubleshooting page): the symptom, then
     `agent-mcp project check`, then edit or delete the file; no restart is
     needed.
   - `skills/agent-mcp-delegate/SKILL.md`: on `project_policy_invalid`,
     tell the owner to run `agent-mcp project check`, and never edit the
     file for them.
   - `CHANGELOG.md`: an Unreleased entry.
   - Check: `npm run check`, then `nix build`.
   - Deps: 2, 3, 4.

## Tests

- `npm run check`: all green, with the new tests in `test/project.test.ts`,
  `test/runs.test.ts`, `test/server.test.ts` and `test/cli.test.ts`.
- `nix build`.
- Live after the deploy, on p620:
  1. A scratch git repository with `.agent-mcp.json` set to
     `{"backends":{"codex":{"enabled":false}}}`.
     - `agent-mcp run --backend codex --kind ask --prompt ping --cwd
       <scratch>` is refused with
       `backend_unavailable` and `project_policy: "applied"`.
  2. Change the key to `"enable"`.
     - The run is refused with `project_policy_invalid`.
     - `agent-mcp project check` names `/backends/codex/enable` and exits 1.
  3. Delete the file.
     - The same command succeeds with no restart.

## Rollback

Revert the PR. The new code only reads `.agent-mcp.json`, so it has no
state to migrate. On the hosts, roll back by bumping nixos_config's
agent-mcp input to the previous commit.

## Deviations

- **Step 1 exports (Codex).** The zod schema stays private. `projectSchema`
  is not exported; the CLI and `doctor` use `inspectProject`, as decided.
- **Step 4 `doctor`.** The "unknown backend" early return now fires only
  when `--backend` names one, so the `project-policy` line also shows with
  no adapters. `doctor` passes `realpath(process.cwd())`, because the
  parser requires the top level to contain the cwd.
- **Step 2 tests.** The order change (decision 6) updated two existing
  tests:
  - a refused record now has the resolved `cwd`;
  - the CLI timeout refusal creates its relative `cwd` first.

  That CLI fix landed in the step 4 commit. In the mid-run cap test, the
  first run may end `failed`: writing the file changes its workspace.
  Only its slot is asserted.
- **Diff review fixes (Codex, NOT READY, 6 findings, all fixed):**
  - A chained review keeps the parent's project *value* and applies it to
    the owner's current config. Before, it inherited the parent's whole
    effective config, so a backend the owner disabled afterwards stayed
    usable. This refines decision 1: `Run.policy` replaces `Run.config`.
  - `project check` escapes repository values (`displayText`) and refuses
    a file path.
  - Batch members carry `project_policy`.
  - The cap test uses a deferred release.
  - The tests now cover `{}` → `applied`, `doctor` valid, and an owner
    disabling the reviewer mid-run.
  - The troubleshooting page qualifies the hint as MCP text.
- **Step 1 review fixes (Claude, READY, low findings only):**
  - escape all `\p{Cc}\p{Cf}`;
  - cut keys by code points before escaping;
  - accept a UTF-8 BOM;
  - document that `~` is not expanded and that a cwd inside `.git` has no
    project policy.
  - Not taken: more parity fixtures; the FIFO test's cwd-relative import
    (it runs from the repo root under `npm run check`).
- **Hint text.** The hint is keyed on `reason: project_policy_invalid`
  (the same signal as `project_policy: "invalid"`), so a batch member, which
  has no `project_policy` field, also gets it.
