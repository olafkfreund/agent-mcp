---
status: draft
issue: 30
spec: spec/2026-12-03-30-run-status-polling.md
coders:
  1: codex    # poll loop exit condition and terminal result read: small, tricky logic
  2: coder    # server schema, input and fallback text: routine wiring
  3: coder    # docs, skills and prompt text
tiers:
  1: standard   # local new logic in runs.ts, with regression tests
  2: standard   # schema and handler wiring in server.ts, with server tests
  3: light      # documentation and prompt strings
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - agy       # diff review: implements no step
files:
  - plan/2026-12-03-30-run-status-polling.md
  - src/runs.ts
  - src/server.ts
  - test/runs.test.ts
  - test/server.test.ts
  - docs/tools.md
  - docs/security.md
  - skills/agent-mcp-delegate/SKILL.md
  - skills/agent-mcp-review/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Polling that says something

Approved decisions (spec and intent review):

- `run_status` gains `until?: "event" | "terminal"`, default `"event"`
  (today's behaviour). `"terminal"` ends the wait only on a terminal state
  or when `wait_s` runs out. `wait_s` stays 0–50, default 20, still bounded
  by the tool deadline.
- A terminal `run_status` always carries `result`: the same object
  `run_result` returns, minus `run_id` and `state` (the shape `run_start`
  already uses for `result`). Not present while queued, running or
  cancelling. `run_result` is unchanged.
- `tool_call` and `tool_result` events gain `name` only when it is at most
  64 characters and matches `/^[\w.:@\/-]+$/`; otherwise it is omitted.
  No other event field is added. No child-text summaries.
- Old servers drop the unknown `until` key, so updated skills stay correct
  against them.
- The nixos_config `handoff` skill is a follow-up PR after deploy, not part
  of this plan.

## Steps

1. **`src/runs.ts`: `until`, terminal result, tool names.**
   - `type Status` (`src/runs.ts:74-81`): `events` becomes
     `{ t: number; type: string; name?: string }[]`; add `result?: RunResult`.
   - Add a local `const toolName = /^[\w.:@\/-]{1,64}$/;` near the top.
     Don't import from `server.ts` (it imports `runs.ts`; avoid a cycle).
   - Extract the body of `result()`'s `read` (`src/runs.ts:747-757`) into a
     private `finished(id, meta)` that reads `final.md` (ENOENT → `""`) and
     returns `this.toResult(meta, final_text)`. `result()` calls it after its
     existing meta/terminal check. Behaviour of `result()` is unchanged.
   - `status()` (`:709`) takes `until?: "event" | "terminal"` and passes it to
     `poll()`.
   - `poll()` (`:717-737`):
     - events map: keep `t`, `type`; add `name` only when
       `(type === "tool_call" || type === "tool_result")` and
       `typeof name === "string" && toolName.test(name)`.
     - On a terminal state, set `status.result = await this.finished(id, meta)`
       minus `run_id`/`state` (`toResult` does not include them; check).
     - Exit condition (`:733`): with `until === "terminal"`, return only on
       `terminal(meta.state)` or `performance.now() >= until`. Rename the
       local deadline parameter (currently `until: number`) to `stop` so it
       does not clash with the new option.
     - Events are still read from the cursor on each pass, at most 100; the
       returned slice is from the last pass.
   - Tests in `test/runs.test.ts`, next to the existing `manager.status` tests
     (`:354-386`):
     - `until: "terminal"` on a run that emits events then finishes returns
       once, terminal, with `result.final_text`.
     - `until: "terminal"` with `wait_s: 1` on a still-running run returns
       `running` with no `result`, after about 1 s, not on the first event.
     - Default still returns on the first event.
     - A `tool_call` event with name `Read` shows `name: "Read"`; one with a
       65-character name or a name containing a space has no `name`.
   → verify: `npm test -- test/runs.test.ts` (or the repo's per-file form) and
     `npm run check`.
   Traps: `poll` must not hold past the tool deadline; `within()` already
   bounds it, do not change `within`. Keep the 25 ms sleep. Do not add any
   event field other than `name`. Error text must never echo caller input.

2. **`src/server.ts`: schema, input, fallback text.**
   - Output schema `run_status` (`src/server.ts:73-76`): events item becomes
     `z.strictObject({ t: z.number(), type: text, name: text.optional() })`;
     add `result: z.strictObject(runResult).optional()`.
   - Tool input (`:359-363`): add
     `until: z.enum(["event", "terminal"]).optional()`; pass it to
     `manager.status(run_id, { after_event, wait_s, until, deadlineAt: at })`.
     Update the description to mention `until: "terminal"`.
   - `fallbackText` (`:557`): the `answer` also uses `output.result?.final_text`
     when `name === "run_status"`.
   - Tests in `test/server.test.ts` near `:381-384`:
     - A finished run's `run_status` has `result` deep-equal to `run_result`
       without `run_id` and `state`.
     - `run_status` with `until: "terminal"` validates and returns terminal
       for a quick fake run.
     - The text content of a terminal `run_status` includes the final text.
     - The existing 100-event paging test (`:693-712`) still passes unchanged.
   → verify: `npm run check`.
   Traps: output schemas are strict, so every new field must be declared or
   the call fails validation. Input objects are non-strict on purpose
   (`:98`); do not make them strict here (that is #32).

3. **Docs, skills and built-in prompts.**
   - `docs/tools.md` `### run_status` (`:106-111`): input `until?`; output
     `events` now "time, type and, for tool events, a validated `name`";
     `result?` on a terminal run (same fields as `run_result`). Update the
     long-poll line (`:18`).
   - `docs/security.md` §10 (`:102-106`): one sentence that a validated tool
     name is the only child-supplied value in status events.
   - `skills/agent-mcp-delegate/SKILL.md` §4 (`:74-80`) and
     `skills/agent-mcp-review/SKILL.md` §4 (`:64-66`): poll with
     `until: "terminal"`; a terminal status carries `result`; call
     `run_result` only when `result` is missing (older servers).
   - `src/server.ts` prompt text (`:503`, `:516`): same instruction in one
     line each.
   - `CHANGELOG.md` Unreleased: one entry (#30).
   → verify: `npm run check` (prompt test at `test/server.test.ts:429`
     still matches `run_start…run_status…run_result`).
   Traps: keep the `run_result` mention in the prompts, or update the
   regex at `:429` in the same step.

## Tests

- `npm run check` passes (types, lint, all tests).
- `nix build` succeeds.
- Live, after the manager's build: one read-only review through MCP with
  `until: "terminal"`, counting calls. Target `run_start` plus at most 2
  (today 3–12). Recorded in the PR.

## Rollback

Revert the merge commit. `until` is optional and `result`/`name` are
additive, so callers written for either version keep working.

## Deviations

None yet.
