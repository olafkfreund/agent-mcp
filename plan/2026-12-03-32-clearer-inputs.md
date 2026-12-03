---
status: approved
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
  - test/fixtures/tool-input-schemas.json  # published input schemas, captured before step 1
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
- **Boundary (from plan review):**
  - The flag is on *completed* tool results whose known arguments are
    valid.
  - Intermediate `InputRequiredResult` replies (config elicitation) and SDK
    input-validation errors are unchanged. The final reply after an
    elicitation does carry it.
  - A top-level `__proto__` key is removed by the SDK's request parsing
    before the wrapper runs, so it can't be flagged. It is never flagged and
    never reaches a handler. This narrows the spec's "every unknown key".
- Published tool declarations must not change. In particular, no
  `additionalProperties` may appear (agy hides such tools, #12).
- The Codex review API can't take a target and instructions together
  (`ReviewTarget` is exactly one of `uncommittedChanges`, `baseBranch`,
  `commit` or `custom`), so the result is flagged instead.
- The flag is `prompt_ignored: true` on every **accepted** run with backend
  `codex`, kind `review` and a `review_target`. A refused run never started,
  so nothing was ignored; refusal records carry no flag. It is set from the request in
  `RunManager`, stored in run metadata and returned on every result path
  (`run_result`, `run_start`'s inline `result`, and `run_status`'s `result`).
  The run still starts. Claude and agy are unchanged.
- Docs, the two bundled skills, the second-opinion prompt and the changelog
  explain both flags.

## Steps

1. **`src/server.ts`: `ignored_input` in the `tool()` wrapper.**
   - First, before any code change: write
     `test/fixtures/tool-input-schemas.json`, mapping each tool name to its
     `inputSchema` exactly as `listTools()` publishes it today. Add a test
     that compares every published input schema against that file
     (deep-equal, keyed by tool name). It must pass before and after the
     change.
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
   - `outputSchemas` (`:52-95`): add `ignored_input: z.literal(true).optional()`
     to every tool's strict object. Define it once, e.g.
     `const ignoredInput = { ignored_input: z.literal(true).optional() };`,
     and spread it into each.
   - Fallback text: append `\nwarning: unknown input keys were ignored`
     once, where the wrapper uses `fallbackText(...)` (`:302`). That covers
     all of its return paths.
   - Tests in `test/server.test.ts`:
     - The declaration tests at `:150-180` and the snapshot test above pass
       unchanged.
     - `agents_list` with `{ bogus_key: 1 }` → `ignored_input: true`; the
       text ends with the warning line and does not contain `bogus_key`.
     - `run_start` with a valid request plus `SENTINEL_KEY: "SENTINEL_VALUE"`
       runs normally and carries the flag; neither sentinel appears in the
       text or structured content.
     - A refused `run_start` (for example a protected path, using an
       existing fixture) plus an unknown key keeps its `reason` and gets the
       flag.
     - A call without unknown keys has no `ignored_input`.
     - `__proto__`: send arguments built with
       `JSON.parse('{"run_id":"x","__proto__":{"polluted":1}}')` to
       `run_status`. Expect the normal `not_found` reply, no `ignored_input`,
       and `({}).polluted` still undefined. `constructor: 1` is flagged.
     - The one-line fallback check (`:88-93`) strips the exact warning suffix
       first, then applies its existing check.
     - The owner-confirmation test (`:211-216`) already passes an extra
       `confirm: true` to `config_apply`. Its expected reply becomes
       `{ reason, command, ignored_input: true }` in both protocol modes;
       the text ends with the warning; and the file-unchanged assertion
       stays. This also proves that a tool argument can't grant
       confirmation.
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
     - Extend the parity test (`test/server.test.ts:624`) with a Codex
       `review` plus `review_target: "uncommitted"`. The flag must appear in
       `run_start.result` (when inline), `run_result` and the terminal
       `run_status.result`.
     - Negative cases: a Codex review without a target, and a refused Codex
       review with a target. Neither has the flag.
   Traps: the flag is set only on the accepted path (`:388`), never in
   `refuse()`. Don't change what the adapters receive.

3. **Docs, skills, prompt and changelog.**
   - `docs/tools.md`:
     - Replace "Unknown input keys are ignored." (`:35`) with the flag, the
       warning line, the boundary above, and that it usually means a typo
       unless you are calling an older server.
     - `### run_result` output list (`:119-128`): add `prompt_ignored?`.
     - Point the note at `:98` at the flag.
   - `skills/agent-mcp-review/SKILL.md` (`:31`) and the second-opinion
     prompt (`src/server.ts:526-528`): `prompt_ignored` means the review did
     not follow your instructions.
   - `skills/agent-mcp-delegate/SKILL.md`: one line saying `ignored_input`
     means a misspelled field, unless you know you are calling an older
     server.
   - `CHANGELOG.md` Unreleased: one entry (#32).
   → verify: `npm run check`. Extend the prompt assertion
     (`test/server.test.ts:432`) to require `prompt_ignored` in the
     second-opinion prompt.

## Tests

- `npm run check` passes.
- `nix build .#default` succeeds.
- Live, with the built binary over MCP stdio: `agents_list` with a
  misspelled key shows `ignored_input: true` and the warning line.

## Rollback

Revert the merge commit. Both flags are optional, additive output fields.

## Deviations

- Step 2: the `prompt_ignored` tests live in `test/server.test.ts` only,
  where the plan also listed `test/runs.test.ts`. Through MCP they cover
  every path: a Codex review with a target on `run_start.result`,
  `run_result` (read back from stored `meta.json`) and terminal
  `run_status.result`; a Codex review without a target; a Codex `ask`; a
  Claude review with a target; and a gate-refused Codex review.
  The review requests use `role: "explorer"`, because the test config
  defines no reviewer role.
