---
status: approved
issue: 32
intent: intent/2026-12-03-32-clearer-inputs.md
---

# Spec: Clearer inputs

Decisions from intent review:

- Unknown keys are reported, not rejected (question 1b).
- A Codex prompt that would be dropped goes to Codex as review instructions
  if the API allows it, otherwise the result is flagged (question 2c, then
  2b).
- Unknown-key handling covers every tool through the shared wrapper
  (question 3).

## Design

### 1. `ignored_input: true` on every tool reply

**Detecting.** Tool inputs stay accepting, but the wrapper must see the
keys it would drop. In `tool()` (`src/server.ts:265-303`), the schema handed
to `registerTool` becomes
`inputSchema.loose().meta({ additionalProperties: undefined })`, the same
trick already used for `output_schema` (`src/server.ts:108-109`, #12). The
published declaration stays the same: no `additionalProperties`.

The handler compares the parsed input's keys with `inputSchema.shape`,
then passes on only the known keys. Handlers therefore see exactly what
they see today.

**Reporting.** When at least one key was unknown, the reply's structured
content gets `ignored_input: true`. It is a fixed flag: never the key names,
values or count.

- Every output schema in `outputSchemas` (`src/server.ts:58-95`) gains
  `ignored_input: z.literal(true).optional()`. They are strict, so this is
  required.
- It is added after `handle` or `failure` returns, so refusals and failures
  carry it too.
- `fallbackText` appends one fixed line:
  `warning: unknown input keys were ignored`.
- `isError` is unchanged: the call itself succeeded or failed on its own
  terms.

**Prompts.** `registerPrompt` arguments (`src/server.ts:509-534`) are out of
scope. They are not tool inputs, and the SDK handles them separately.

### 2. Codex `review_target` with a prompt: `prompt_ignored: true`

**Checked: the Codex API cannot take both.** `ReviewStartParams.target` is
exactly one of `uncommittedChanges`, `baseBranch`, `commit` or
`custom { instructions }`
(`src/backends/codex-protocol/0.172/v2/ReviewTarget.ts`). Only `custom`
carries text, and it has no target. `codex exec review --uncommitted /
--base / --commit` also refuses a prompt (exit 2; the second-opinion skill's
trap 1). So decision 2c is not possible, and 2b applies.

- A Codex run whose request has `kind: "review"` and a `review_target` gets
  `prompt_ignored: true` in its result. This covers both the app-server and
  exec paths: `codex.ts:351` and `:441`.
- It is set in `RunManager` from the request (backend `codex`, kind
  `review`, `review_target` present), not from the adapter. It is stored in
  run metadata like `tier`, so `run_result`, `run_start`'s inline `result`
  and `run_status`'s `result` (#30) all carry it.
- `runResult` in `src/server.ts:37-48` gains
  `prompt_ignored: z.literal(true).optional()`.
- Claude and agy are unchanged: they already put `Review target:` before the
  prompt (`claude.ts:214`, `agy.ts:196`).
- The run still starts. A native review with an unused prompt is a valid
  request; the flag only stops the caller from assuming its instructions
  were followed.

### 3. Docs and skills

- `docs/tools.md`:
  - a short "Ignored input" paragraph in the shared conventions;
  - `prompt_ignored` in the `run_result` output list;
  - the existing note at `:98` points at the flag.
- The `agent-mcp-review` skill (`skills/agent-mcp-review/SKILL.md:31`) and
  the second-opinion prompt (`src/server.ts:526-528`): when the result has
  `prompt_ignored`, the review did not follow your instructions.
- The `agent-mcp-delegate` skill: `ignored_input` means a misspelled field,
  unless you know you are calling an older server.
- `CHANGELOG.md` Unreleased: one entry (#32).

## Alternatives rejected

- **Rejecting unknown keys** (intent 1a). It breaks newer-client,
  older-server calls such as #30's `until`.
- **Listing the ignored key names, or their count.** Names echo caller
  input (`docs/security.md` §10). A count adds nothing a caller can act on.
- **Making `prompt` optional with `review_target` and refusing the pair**
  (intent 2a). It breaks every existing caller that sends both.
- **Replacing the native review with a `custom` review that embeds the
  target in the instructions.** It silently changes what "native review"
  means and loses Codex's own diff selection. A caller who wants their
  instructions followed can already leave `review_target` out.
- **Flagging `review_target` on a non-review kind.** Claude and agy ignore
  it outside `kind: review`, too. It's a separate silent drop and could be a
  follow-up issue; it isn't in #32's text.

## Risks

- **Published tool declarations change unexpectedly.** If `.loose()` leaks
  `additionalProperties: {}` into `tools/list`, agy hides the tool (#12). A
  test compares the published input schemas before and after.
- **Handlers see unknown keys.** If stripping is missed, a key such as
  `__proto__` reaches handler code. The wrapper rebuilds the input from
  known keys only, and a test sends one.
- **Older clients reject the new fields.** Output fields are additive and
  optional; MCP clients ignore unknown structured fields.
- **Noise.** `prompt_ignored` is set on every Codex native review, because
  `prompt` is required. That is accurate: the prompt really is ignored.
- Hosts: none until deploy.

## Verification

- Unit tests (`test/server.test.ts`):
  - a `run_start` with an unknown key gets `ignored_input: true` and works
    otherwise;
  - a call without unknown keys has no flag;
  - a refusal with an unknown key keeps its reason and gets the flag;
  - the text fallback has the warning line, with no key name in it;
  - the handler never sees the unknown key (`__proto__` / sentinel);
  - the published `tools/list` input schemas are unchanged: no
    `additionalProperties` anywhere.
- `test/runs.test.ts`: a Codex review with `review_target` stores and
  returns `prompt_ignored: true`; a Codex `ask`, and a Claude review with a
  target, do not.
- `npm run check` and `nix build` pass.
- Live: one `agents_list` call with a misspelled key through MCP shows the
  flag and the warning line.
