---
status: approved
issue: 30
spec: spec/2026-12-03-30-run-status-polling.md
coders:
  1: codex    # poll loop exit condition and log-read skip: small, tricky logic
  2: coder    # result mapping, schema, deadline case and fallback text
  3: coder    # docs, skills and prompt text
tiers:
  1: standard   # local new logic in runs.ts, with regression tests
  2: standard   # handler and schema wiring in server.ts, with server tests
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
- A terminal `run_status` carries `result`: the same payload
  `run_result` returns on the wire, minus `run_id` and `state`; omitted
  only if the read hits the tool deadline (the shape `run_start`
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

1. **`src/runs.ts`: `until` and tool names.** (`result` is built in step 2.)
   - `type Status` (`src/runs.ts:74-81`): `events` becomes
     `{ t: number; type: string; name?: string }[]`.
   - Add a local `const toolName = /^[\w.:@\/-]{1,64}$/;` near the top.
     Don't import from `server.ts` (it imports `runs.ts`; avoid a cycle).
   - `status()` (`:709`) takes `until?: "event" | "terminal"` and passes it to
     `poll()`.
   - `poll()` (`:717-737`): rename the `until: number` parameter to `stop`
     and add `mode: "event" | "terminal"`.
     - In terminal mode, while the state is not terminal and
       `performance.now() < stop`, read only `meta` and sleep; do not read
       the event log (avoids re-reading the whole transcript every 25 ms).
       Publish a snapshot via `update` on each pass so a deadline still
       returns the latest state.
     - When returning (either mode), read the page from the cursor, at most
       100, as today.
     - Exit condition:
       `terminal(meta.state) || performance.now() >= stop ||
        (mode === "event" && (events.length || (initial && initial !== meta.state)))`.
       Use `stop` in the sleep calculation (`:735`).
     - Events map: keep `t`, `type`; add `name` only when
       `(type === "tool_call" || type === "tool_result")` and
       `typeof name === "string" && toolName.test(name)`. No other field.
   - Tests in `test/runs.test.ts`, next to the existing `manager.status` tests
     (`:354-386`):
     - `until: "terminal"` on a run that emits events then finishes returns
       once, terminal, with all events from the cursor.
     - `until: "terminal"` with `wait_s: 1` on a still-running run returns
       `running` after about 1 s, not on the first event; a queued→running
       change during the hold also does not end it.
     - Default mode still returns on the first event.
     - Names: `tool_call` `Read` and `tool_result` `Read` keep `name`; a
       64-character name is kept; a 65-character name and a name with a space
       are dropped; a non-tool event (`status`) carrying `name` gets none;
       assert the exact event object (`{t, type, name}` only, no `input`,
       `output`, `ok`, `id`).
     - The existing hygiene assertion at `:620`
       (`!JSON.stringify(status).includes(prompt)`) must still pass: status
       from `runs.ts` carries no result.
   → verify: `npm run check`.
   Traps: do not change `within()` or `deadline()`. Keep the 25 ms sleep.
   Error text must never echo caller input.

2. **`src/server.ts`: `until` input, terminal `result`, schema, fallback.**
   - Extract the `run_result` mapping (`src/server.ts:381-385`) into a small
     local function, e.g. `wire(run, result)` returning
     `{ run_id, state: verdict?.status ?? run.state, verdict,
        reason: verdict ? verdict.reason : reason ?? run.reason, ...fields }`.
     `run_result` uses it unchanged.
   - `run_status` handler (`:359-369`): accept
     `until: z.enum(["event", "terminal"]).optional()` and pass it to
     `manager.status`. If the returned state is terminal, call
     `manager.result(run_id, { deadlineAt: at })`; if it returns a value, add
     `result` = `wire(...)` without `run_id` and `state`. If it returns
     `undefined` (deadline), omit `result`: the caller falls back to
     `run_result`. Never add `result` to a non-terminal status. Update the
     description to mention `until: "terminal"` and `result`.
   - Output schema `run_status` (`:73-76`): events item becomes
     `z.strictObject({ t: z.number(), type: text, name: text.optional() })`;
     add `result: z.strictObject({ reason: maybe, refused, gate, ...runResult }).optional()`
     (the same keys `run_result` declares at `:77`, minus `run_id`/`state`).
   - `fallbackText` (`:557`): for `run_status`, `answer` is
     `output.result?.final_text`.
   - Tests in `test/server.test.ts`:
     - The one-line fallback check (`:88-91`) allows multiline text for a
       `run_status` whose output has `result`; ordinary polls stay one line.
     - A finished run's `run_status` `result` deep-equals `run_result`
       without `run_id` and `state`, for: a succeeded run; a failed run with
       a verdict reason; a persisted refusal with `refused` and `gate`
       (reuse the fixture at `:612-616`).
     - `until: "terminal"` returns terminal with `result` for a quick fake
       run, and its text content includes the final text.
     - A deadline that expires during the terminal result read returns the
       terminal state without `result` and passes schema validation.
     - The 100-event paging test (`:693-712`) still passes.
   → verify: `npm run check`.
   Traps: output schemas are strict, so every key must be declared. Input
   objects stay non-strict (`:98`); strictness is #32.

3. **Docs, skills and built-in prompts.**
   - `docs/tools.md` `### run_status` (`:106-111`): input `until?`; `events`
     are time, type and, for tool events, a validated `name`; `result?` on a
     terminal run (same fields as `run_result` minus `run_id`/`state`;
     missing if the read hit the deadline). Update the long-poll line (`:18`)
     and the Text fallback section (`:241-246`): a terminal `run_status`
     prints the final text like `run_result`.
   - `docs/security.md` §10 (`:102-106`): one sentence that a validated tool
     name is the only child-supplied value in status events.
   - `skills/agent-mcp-delegate/SKILL.md` §4 (`:74-80`) and §6 (`:95-99`),
     and `skills/agent-mcp-review/SKILL.md` §4 (`:64-66`): poll with
     `until: "terminal"`; a terminal status carries `result`; call
     `run_result` only when `result` is missing.
   - `src/server.ts` prompt text (`:503`, `:516`): same instruction, one line
     each. Tighten the regex at `test/server.test.ts:429` to also match
     `until`.
   - `CHANGELOG.md` Unreleased: one entry (#30).
   → verify: `npm run check`.
   Traps: none beyond keeping prompts one instruction per line.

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

- Step 1: `npm run check` cannot pass on its own. Real tool names now reach
  `run_status`, and its strict output schema rejects `name` until step 2
  declares it (`test/server.test.ts` "no tool result or progress message…":
  `events.3: Unrecognized key: "name"`). Step 1 is committed with that one
  known failure; step 2 must bring the suite back to green.
