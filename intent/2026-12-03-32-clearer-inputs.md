---
status: approved
issue: 32
author: olafkfreund
---

# Intent: Clearer inputs

## Problem

Two kinds of caller mistakes pass silently today.

1. **Unknown input keys are dropped without a word.** Tool inputs are
   non-strict on purpose (`src/server.ts:98`), so a key's name is never
   echoed back. The cost: a typo (`wait` for `wait_s`, `timeout` for
   `timeout_s`, `reviewTarget` for `review_target`) is ignored and the run
   uses a default the caller did not ask for. Nothing in the reply says so.
2. **Codex ignores `prompt` when `review_target` is set.** `review_target`
   starts Codex's native review (`src/backends/codex.ts:64-70`), which
   throws the prompt away. The run succeeds, but without the caller's
   instructions or reviewer contract. Claude and agy instead add a
   `Review target:` line and keep the prompt (`claude.ts:214`,
   `agy.ts:196`). Today only the docs (`docs/tools.md:98`) and a prompt
   string warn about this.

## Proposed outcome

- A caller that sends an input key agent-mcp does not know learns that,
  from a fixed code that never contains the key's name or value.
- A Codex request whose prompt would be thrown away is caught, so the
  caller does not believe its instructions were followed.
- Valid requests behave exactly as today.

## Affected users and systems

- agent-mcp: `src/server.ts` (tool input schemas, the `tool()` wrapper),
  possibly `src/runs.ts` and `src/backends/codex.ts`; `docs/tools.md`;
  the bundled skills.
- Every MCP client: Claude Code, Codex, agy, Factory, and the `handoff` and
  `second-opinion` skills in nixos_config.
- p620, razer and p510 after a later deploy.

## Constraints

- Output hygiene (`docs/security.md` §10): no reply may echo a key name,
  value, or other caller input.
- agy tool-declaration limits still hold: no property descriptions, no
  regex patterns with `\0`, no `additionalProperties: {}` (#10, #12, #17).
- **Forward compatibility.** #30 relied on old servers dropping `until`.
  Rejecting unknown keys outright makes every future optional input an
  error against an older server, until every host is upgraded.
- `prompt` is required and non-empty today (`src/runs.ts:29`), so every
  `review_target` request already sends one.

## Open questions

1. **Reject or report unknown keys?**
   - (a) Reject the call: `state: failed`, `reason: unknown_input`. Clearest,
     but it breaks newer-skill-to-older-server calls like `until`.
   - (b) Accept the call and add a fixed `ignored_input: true` (no names)
     to the reply. Keeps forward compatibility; the caller must read it.
   My suggestion: (b), with docs telling callers to treat it as a mistake
   unless they knowingly target an older server.
2. **What to do with `prompt` + `review_target` on Codex?** `prompt` is
   always present, so refusing the pair would refuse every Codex native
   review.
   - (a) Refuse it with `reason: prompt_ignored`. To keep native reviews
     working, `prompt` becomes optional when `review_target` is set.
     Existing callers that send both start failing.
   - (b) Keep running it, and mark the result `prompt_ignored: true`.
   - (c) Send the prompt as Codex's custom review instructions together
     with the target, if Codex's review API allows that (to check in the
     spec).
   My suggestion: (c) if Codex supports it, otherwise (b).
3. **Scope.** Should the same unknown-key handling apply to every tool, or
   only to `run_start`, where a typo changes what a run does? My suggestion:
   every tool, through the shared `tool()` wrapper.
