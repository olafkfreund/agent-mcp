---
status: approved
issue: 38
spec: spec/2026-12-04-38-control-knobs.md
# coders: none. The manager implements part a in order (config → request → queue); steps share src/runs.ts.
tiers:
  1: standard   # config section and loosening rules, with tests
  2: standard   # optional backend and wait_s through the request path and schema budget
  3: heavy      # concurrency: the queue scheduler; a mistake starves or over-runs a backend
  4: light      # docs and skill
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-04-38-control-knobs.md
  - src/config.ts
  - src/configure.ts
  - schema/config.schema.json   # regenerated with npm run schema
  - src/runs.ts
  - src/server.ts
  - src/commands.ts             # agent-mcp run: --backend optional
  - test/config.test.ts
  - test/configure.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/fixtures/tool-input-schemas.json   # regenerated with UPDATE_TOOL_SCHEMAS=1
  - docs/config.md
  - docs/tools.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Control knobs, part a (defaults and concurrency)

Approved decisions: two PRs under #38, this is part a; default backend
lookup is the request, then `defaults.roles.<role>`, then
`defaults.kinds.<kind>`, else `backend_required`; part b (per-project
policy: added protected paths and branches, lowered `max_timeout_s`,
`max_concurrent_runs`, `max_depth`, `backends.<id>.enabled: false`, read at
the git top level of the run's `cwd` or a created worktree's source, fresh
per run) gets its own spec and plan after this merges.

## Plan review

Codex (gpt-6.2-astra) reviewed this draft: NOT READY, 4 findings, all
confirmed against the code. The rules below are part of the plan and
override the steps where they differ.

1. **`backend_required` is a recorded refusal.** The default is resolved
   inside `prepare()`'s existing `try`, so the refusal goes through the
   normal policy-error path and writes a refusal record. With no backend to
   name, the record stores `request.backend: ""` (a string, so `Meta` and
   the `runs_list` schema are unchanged) and nothing from the caller. Test
   through MCP: `run_start` without `backend` and no defaults, then
   `runs_list` shows the same refusal id, reason `backend_required`, an
   empty backend, and no spawn.
2. **The CLI.** `agent-mcp run` without `--backend` uses the same
   resolution. The `doctor --probe` hint after `backend_unverified` names
   `--backend <id>` only when an id that passes the existing pattern is known
   (given or resolved), never `undefined`; otherwise it prints the hint
   without `--backend`. `src/cli.ts` help shows `[--backend X]`. Test a
   default-selected backend failing its version gate. `src/cli.ts` joins the
   file list.
3. **Role caps have closed keys.** `max_concurrent_per_role` is a strict
   object with the four optional role keys (`manager`, `reviewer`,
   `worker`, `explorer`); an unknown key fails validation. Loosening tests
   include adding the first cap (safe) and one patch that lowers one cap and
   removes another (the removal is reported).
4. **Verification restored.** The live check is on p620. If #36 merges
   first, a test checks that each `run_batch` member uses its explicit
   backend and is not affected by the defaults.

## Steps

1. **Config** (`src/config.ts`, `src/configure.ts`, schema, docs/config.md).
   - `defaults`: strict, `prefault({})`: `kinds` (keys `implement`,
     `review`, `ask`) and `roles` (keys `manager`, `reviewer`, `worker`,
     `explorer`) mapping to a backend id; `wait_s` 0-50, default 20. A
     `superRefine` on the whole config rejects a default naming a backend
     not in `backends` (fixed message).
   - `policy.max_concurrent_per_backend` and `policy.max_concurrent_per_role`:
     records of positive integers, default `{}`.
   - `src/configure.ts` `safeChange`: adding a per-backend or per-role cap,
     or lowering one, is safe; raising or removing one is loosening;
     `defaults.*` changes are safe (they choose among already-allowed
     backends).
   - `npm run schema`; `docs/config.md` sections.
   - Tests: parsing, the unknown-backend refusal, loosening rows in
     `test/configure.test.ts`.
   - Check: `npm run check`.
2. **Optional `backend` and `wait_s`** (`src/runs.ts:28`, `:415`, `:433`;
   `src/server.ts` `startInput`; `src/commands.ts` run command).
   - `runRequestSchema`: `backend: name.optional()`, `wait_s:
     waitSeconds.optional()`.
   - `prepare`: first, `const backend = request.backend ??
     config.defaults.roles[role] ?? config.defaults.kinds[kind]`; none →
     `PolicyError("backend_required", "no backend given and no default
     configured")`. Use this `backend` for everything after (records,
     `review_by`'s same-backend check, adapters). The role must be computed
     before (it already is).
   - `start()`: `wait_s = request.wait_s ?? this.setup.config.defaults.wait_s`.
   - `startInput`: `wait_s: waitSeconds.optional()` (no published default);
     `backend` stays `z.string().min(1)` but optional. Regenerate the
     fixture; the 1000-byte test must still pass (it shrinks).
   - `agent-mcp run`: `--backend` optional; the same resolution.
   - Tests: request wins; role default; kind default; none →
     `backend_required` with nothing spawned (capture dir) and the refusal
     record naming no backend; resolved backend in `runs_list`; `wait_s`
     default from config; the CLI without `--backend`.
   - Check: `npm run check`.
   - Traps: the refusal for `backend_required` must not record caller
     text; `meta.request.backend` is the resolved id.
3. **Per-backend and per-role caps** (`src/runs.ts:603` `drain`).
   - Keep `runningBy = { backend: Map<string, number>, role: Map<string,
     number> }` next to `running`; increment where `running++` happens and
     decrement in the same `finally`.
   - `drain()`: while `running < max_concurrent_runs`, find the first queued
     run (skipping stopped ones, which are removed) whose backend count is
     below `max_concurrent_per_backend[backend]` (if set) and role count
     below `max_concurrent_per_role[role]` (if set); splice it out and start
     it; stop when none qualifies.
   - Config reloads (`useConfig`) call `drain()` already; caps apply from
     the next pass.
   - Tests: `{ codex: 1 }` with a slow Codex run, a second Codex run and a
     Claude run queued in that order: Claude starts, the second Codex run
     waits, then starts when the first ends; a role cap likewise; global cap
     still wins; a chained review (#35) obeys a backend cap.
   - Check: `npm run check`.
   - Traps: the queue order for eligible runs stays FIFO; never start two
     runs past a cap when `drain` is re-entered (it is synchronous; keep it
     so).
4. **Docs and skill** (`docs/config.md`, `docs/tools.md`,
   `skills/agent-mcp-delegate/SKILL.md`, `CHANGELOG.md`): defaults, caps,
   `backend_required`, `backend` optional when defaults exist.
   - Check: `npm run check`.

## Tests

`npm run check`, `nix build`; live after deploy with defaults in nixos_config
(`run_start` without `backend`).

## Rollback

Revert the merge commit; configs that set the new keys must drop them (they
would fail strict validation on the old build).

## Deviations

- Step 3 keeps one map, `runningBy`, keyed `backend:<id>` and `role:<role>`,
  instead of two maps; same counts, one increment and decrement path.
- `test/cli.test.ts` holds the CLI check of the plan review's rule 2; it was
  not in the file list.
- Diff review (Codex gpt-6.2-astra, NOT READY, 5 findings, all confirmed and
  fixed): `agent-mcp run` without `--wait-s` now leaves it to
  `defaults.wait_s` instead of 50 s; the wait test uses a zero default that
  the old hard-coded 20 s would fail; the backend-resolution and MCP refusal
  tests read through `runs_list` and check the reason; the chained-review
  cap test holds its blocker with an explicit release instead of a timing
  margin.
