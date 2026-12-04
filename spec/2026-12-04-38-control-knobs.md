---
status: approved
issue: 38
intent: intent/2026-12-04-38-control-knobs.md
---

# Spec: Control knobs, part 1 (defaults and concurrency)

Decisions from intent review (all suggestions accepted):

1. Two PRs under this issue: (a) defaults and concurrency, this spec;
   (b) per-project policy, its own spec and plan afterwards.
2. Default backend lookup: request, then `defaults.roles.<role>`, then
   `defaults.kinds.<kind>`; none → `backend_required`.
3. Per-project fields (for part b): added `protected_paths` and
   `protected_branches`; lowered `max_timeout_s`, `max_concurrent_runs`,
   `max_depth`; `backends.<id>.enabled: false`. Nothing else.
4. The per-project file (part b) is read only at the git top level of the
   run's `cwd` (or a created worktree's source), fresh per run.

Decisions 3 and 4 belong to part b and are carried into its spec unchanged.

## Design (part a)

### 1. Config

A new strict section in `src/config.ts` (`prefault({})`):

```json
"defaults": {
  "kinds": { "review": "codex", "ask": "codex" },
  "roles": { "worker": "claude" },
  "wait_s": 20
}
```

- `kinds` keys `implement`, `review`, `ask`; `roles` keys the four roles;
  values are backend ids. A value naming no configured backend fails config
  validation.
- `wait_s`: 0 to 50, default 20 (today's value).

`policy` gains:

- `max_concurrent_per_backend`: map of backend id → positive integer;
- `max_concurrent_per_role`: map of role → positive integer.

Both default to `{}` (no extra cap; the global `max_concurrent_runs` still
applies). Raising or removing a cap, and changing `defaults`, are
loosening changes in `src/configure.ts` only where they widen what runs:
a new cap or a lower one is safe; defaults are not policy and are safe.
`schema/config.schema.json` and `docs/config.md` follow.

### 2. `backend` and `wait_s` become optional

- `runRequestSchema` (`src/runs.ts:28`): `backend: name.optional()`,
  `wait_s: waitSeconds.optional()` (the default moves to `start()`).
- `prepare` (`src/runs.ts`), before anything else that reads `backend`:
  resolve it by decision 2. None → `PolicyError("backend_required", …)`,
  fixed text. The resolved id is used everywhere after, so `meta.request`,
  `runs_list`, usage reports and `review_by`'s same-backend check see the
  real backend.
- `start()`: `wait_s = request.wait_s ?? config.defaults.wait_s`.
- `src/server.ts`: `startInput` follows; `backend` leaves `required` and
  `wait_s` loses its published default. That shortens `run_start`'s
  schema (today 990 of agy's 1000 bytes); the budget test and the fixture
  are updated.
- `agent-mcp run`: `--backend` becomes optional the same way.
- `run_batch` (#36), if merged first, resolves each member explicitly and is
  unaffected.

### 3. Concurrency per backend and per role

`drain()` (`src/runs.ts:603`) today shifts the queue head while
`running < max_concurrent_runs`. It becomes: while under the global cap,
start the first queued run (FIFO order) whose backend and role are both
under their caps; stop when none is eligible. Counts per backend and per
role are kept next to `running`, incremented on start and decremented with
it. A capped run keeps its queue position, so it starts as soon as its
backend frees, and never blocks runs for other backends.

A chained review (#35) is queued like any run and obeys the caps.

### 4. Docs and skills

`docs/config.md` (`defaults`, the two caps), `docs/tools.md` (`backend`
optional, `backend_required`), the delegate skill (backend may be left out
when defaults are configured), `CHANGELOG.md`.

## Alternatives rejected

- **A single default backend.** Reviews and work usually go to different
  providers (the team policy), so per kind and role is the useful level.
- **Strict FIFO with per-backend caps.** A capped Codex run at the head
  would hold up Claude runs behind it.
- **Defaults in the request schema.** They belong to the owner's config, not
  the published tool schema, and would cost agy budget bytes.

## Risks

- **Callers that relied on `backend` being required** to catch mistakes now
  get the default instead of `invalid_request`. Without configured defaults,
  they get `backend_required`, so nothing changes until the owner opts in.
- **A cap of 0** is not allowed (positive integers), so no backend can be
  starved by config.
- **Hosts:** p620, razer and p510 after deploy; nothing changes until the
  config sets defaults or caps.

## Verification

- `npm run check` with new tests:
  - lookup order: request wins; role default; kind default; none →
    `backend_required` with nothing started; the record names the resolved
    backend;
  - `wait_s` default from config;
  - concurrency: with `max_concurrent_per_backend: { codex: 1 }`, a second
    Codex run waits while a Claude run queued after it starts; it starts as
    soon as the first Codex run ends; role caps likewise;
  - loosening classification for the new keys; config validation for an
    unknown backend in `defaults`;
  - the schema budget test and the regenerated fixture.
- `nix build`.
- Live after deploy: `run_start` without `backend` on p620 with defaults set
  in nixos_config.
