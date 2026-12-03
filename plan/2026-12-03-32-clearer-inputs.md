---
status: draft
issue: 32
spec: spec/2026-12-03-32-clearer-inputs.md
# coders: none. The steps are sequential (steps 1 and 2 both edit src/server.ts), so the manager implements them.
tiers:
  1: standard   # new logic in the shared tool wrapper, with regression and declaration tests
  2: light      # one stored flag through runs.ts and one schema key, existing tests to extend
  3: light      # documentation and prompt strings
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: a provider other than the implementer (Claude)
files:
  - plan/2026-12-03-32-clearer-inputs.md
  - src/server.ts
  - src/runs.ts
  - test/server.test.ts
  - test/runs.test.ts
  - docs/tools.md
  - skills/agent-mcp-review/SKILL.md
  - skills/agent-mcp-delegate/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Clearer inputs

Approved decisions (intent and spec):

- Unknown tool-input keys are **reported, not rejected**. Every tool reply
  gets `ignored_input: true` when at least one key was unknown. It is a fixed
  flag: never names, values or a count. The text fallback gets the fixed line
  `warning: unknown input keys were ignored`. `isError` is unchanged.
  Handlers receive only known keys, as today. Prompts (`registerPrompt`) are
  out of scope.
- Published tool declarations must not change. In particular, no
  `additionalProperties` may appear (agy hides such tools, #12).
- The Codex review API can't take a target and instructions together
  (`ReviewTarget` is exactly one of `uncommittedChanges`, `baseBranch`,
  `commit` or `custom`), so the result is flagged instead.
- The flag is `prompt_ignored: true` on every run with backend `codex`,
  kind `review` and a `review_target`. It is set from the request in
  `RunManager`, stored in run metadata and returned on every result path
  (`run_result`, `run_start`'s inline `result`, and `run_status`'s `result`).
  The run still starts. Claude and agy are unchanged.
- Docs, the two bundled skills, the second-opinion prompt and the changelog
  explain both flags.

## Steps

1. **`src/server.ts`: `ignored_input` in the `tool()` wrapper.**
   - In `tool()` (`src/server.ts:265-303`), register with
     `inputSchema.loose().meta({ additionalProperties: undefined })` instead of
     `inputSchema` (same trick as `output_schema`, `:108-109`).
   - In the registered callback, before `handle`:
     `const known = Object.keys(inputSchema.shape);`
     `const ignored = Object.keys(input).some((key) => !known.includes(key));`
     and rebuild the input as an object holding only the known keys that are
     present, e.g. `Object.fromEntries(known.filter((k) => Object.hasOwn(input, k)).map((k) => [k, input[k]]))`.
     Pass that object to `handle` and to `failure`. Never pass the raw input.
   - After `structuredContent` is built (`:296`), add
     `if (ignored) structuredContent.ignored_input = true;` before `isError`
     and the fallback text. A refusal or failure keeps its reason.
   - `outputSchemas` (`:58-95`): add `ignored_input: z.literal(true).optional()`
     to every tool's strict object. Define it once, e.g.
     `const ignoredInput = { ignored_input: z.literal(true).optional() };`,
     and spread it into each.
   - `fallbackText`: when `output.ignored_input`, append
     `\nwarning: unknown input keys were ignored` to whatever it returns,
     on every branch: `agents_list`, `runs_list`, config and the
     lifecycle tools.
   - Tests in `test/server.test.ts`:
     - The declaration tests at `:150-180` must pass unchanged. Add one that
       `JSON.stringify(tool.inputSchema)` contains no `additionalProperties`
       for every tool.
     - `agents_list` with `{ bogus_key: 1 }` → `ignored_input: true`; the
       text ends with the warning line and does not contain `bogus_key`.
     - `run_start` with a valid request plus `SENTINEL_KEY: "SENTINEL_VALUE"`
       runs normally and carries the flag; neither sentinel appears in the
       text or structured content.
     - A refused `run_start` (for example a protected path, using an
       existing fixture) plus an unknown key keeps its `reason` and gets the
       flag.
     - A call without unknown keys has no `ignored_input`.
     - `__proto__` as an input key does not reach the handler (for example,
       `run_status` with `{ run_id, "__proto__": { polluted: 1 } }` behaves
       as without it, and `({}).polluted` stays undefined).
     - The one-line fallback check (`:88-93`) allows the extra warning line
       when `ignored_input` is set.
   → verify: `npm run check`.
   Traps: output schemas are strict. Error text must never echo caller
   input. Don't change the non-strict behaviour of known keys (zod
   defaults such as `wait_s` still apply).

2. **`src/runs.ts` + `src/server.ts`: `prompt_ignored`.**
   - `Meta` (`src/runs.ts` near `:82`) and `RunResult` (`:71-73`): add
     `prompt_ignored?: true`.
   - When the run record is created (`src/runs.ts:388`, next to
     `tier`/`escalated_from`): set
     `...(request.backend === "codex" && request.kind === "review" && request.review_target && { prompt_ignored: true as const })`.
   - `toResult` (`:752-758`): destructure `prompt_ignored` and add
     `...(prompt_ignored && { prompt_ignored })`.
   - `src/server.ts` `runResult` (`:37-48`): add
     `prompt_ignored: z.literal(true).optional()`. This covers `run_result`,
     `run_start.result` and `run_status.result`.
   - Tests in `test/runs.test.ts` (fake adapter registered as `codex`, or the
     existing Codex fixture setup):
     - Codex, `kind: review`, `review_target: "uncommitted"` →
       `manager.result()` has `prompt_ignored: true`, and `meta.json` stores
       it.
     - Codex `ask`, and a Claude review with a target → no `prompt_ignored`.
   - In `test/server.test.ts`: one `run_result` that carries the flag passes
     schema validation.
   → verify: `npm run check`.
   Traps: a refusal record created through `refuse()` doesn't need the flag.
   Don't change what the adapters receive.

3. **Docs, skills, prompt and changelog.**
   - `docs/tools.md`:
     - In the shared conventions near the top (`:12-30`), add an
       "Ignored input" paragraph: the flag, the warning line, and that it
       usually means a typo unless you are calling an older server.
     - `### run_result` output list (`:119-128`): add `prompt_ignored?`.
     - Point the note at `:98` at the flag.
   - `skills/agent-mcp-review/SKILL.md` (`:31`) and the second-opinion
     prompt (`src/server.ts:526-528`): `prompt_ignored` means the review did
     not follow your instructions.
   - `skills/agent-mcp-delegate/SKILL.md`: one line on `ignored_input`.
   - `CHANGELOG.md` Unreleased: one entry (#32).
   → verify: `npm run check` (the prompt test at `test/server.test.ts:429`
     and the review_target test after it still match).

## Tests

- `npm run check` passes.
- `nix build .#default` succeeds.
- Live, with the built binary over MCP stdio: `agents_list` with a
  misspelled key shows `ignored_input: true` and the warning line.

## Rollback

Revert the merge commit. Both flags are optional, additive output fields.

## Deviations

None yet.
