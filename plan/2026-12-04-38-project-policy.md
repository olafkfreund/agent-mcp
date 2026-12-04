---
status: draft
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
   - `open` with `O_RDONLY | O_NOFOLLOW`, then `fstat` on the handle: a
     regular file only, at most 65536 bytes.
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
6. **The order of checks:** `resolveCwd` with the owner's config runs
   first, then the file is loaded, then `resolveCwd` runs again with the
   effective config, then the existing checks follow in their current
   order.
7. **Concurrency:** a run carries `project: { key: <top level>, cap }`
   when the file sets `max_concurrent_runs`. `drain()`'s `free()` checks
   `project:<key>` in `runningBy`. The rule matches the backend and role
   caps: a capped run keeps its place in the queue, and others start ahead
   of it.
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

## Steps

1. **`src/project.ts` (new) and `test/project.test.ts` (new): the
   parser.**
   - Export:
     - `projectSchema(config)`: a zod strict object, with the backend
       keys checked against `config.backends`;
     - `readProjectFile(top)`: returns `undefined | { ok: true, value } |
       { ok: false, problems: string[] }`; the problems are for the CLI
       only;
     - `loadProjectPolicy(cwd, config)`: returns `{ config, project?:
       { key, cap? }, state?: "applied" | "invalid" }`; it throws
       `PolicyError("project_policy_invalid", "the project policy file is
       invalid")` on invalid;
     - `effectiveConfig(config, value, top)`;
     - `renderProjectSchema()`.
   - Find the top level with `git(cwd, ["rev-parse", "--show-toplevel"])`
     from `src/policy.ts:129`. A failure means no project.
   - `src/schema.ts:6`: also write `schema/project.schema.json`.
   - Tests:
     - every row of decision 2's table;
     - every invalid case of decision 3, including a symlink to a readable
       file, a FIFO, 65537 bytes and `enabled: true`;
     - no thrown message contains a byte of the fixture;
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
     - Move `cwd = await resolveCwd(request.cwd, config)` to the top of the
       `try`, before the backend default.
     - Then call `loadProjectPolicy`.
     - Rebind a local `config` to the effective one for every later read:
       timeout, `checkDepth`, the `enabled` checks for `backend` and
       `review_by`, `createWorktree`, `checkWorkspace`, `resolveModel`,
       `childEnv` and `checkGuards`.
     - Call `resolveCwd` again with the effective config.
   - Set `project_policy` on `Meta` (the type at `:100-145`) and on the
     refusal record and return (`:740-760`).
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
     - a chained review runs after the implementer deletes the file;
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
     - `agent-mcp run --backend codex --kind ask` in it is refused with
       `backend_unavailable` and `project_policy: "applied"`.
  2. Change the key to `"enable"`.
     - The run is refused with `project_policy_invalid`.
     - `agent-mcp project check` names `/backends/codex/enable` and exits 1.
  3. Delete the file.
     - The same ask succeeds with no restart.

## Rollback

Revert the PR. The new code only reads `.agent-mcp.json`, so it has no
state to migrate. On the hosts, roll back by bumping nixos_config's
agent-mcp input to the previous commit.

## Deviations

None yet.
