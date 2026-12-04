---
status: draft
issue: 36
author: olafkfreund
---

# Intent: Council review across providers

## Problem

A review by several providers is the consensus path of the `second-opinion`
skill and a default in agent-team mode for some gates. Through agent-mcp it
is three `run_start` calls, three polling loops, and a merge by hand. The
roadmap metric is "3-provider review: 1 call, merged findings". Two models
agreeing is weak evidence, so the disagreements matter as much as the
agreements, and today they get lost in prose.

## Proposed outcome

- One call starts the same read-only `review` or `ask` on several backends
  and returns every member's result together, one wait for all.
- With a fixed findings schema, each member answers in the same structured
  shape (file, line, severity, summary), so the caller can compare them
  directly.
- The `second-opinion` consensus path and the review skill use it instead of
  separate runs.

## Affected users and systems

- agent-mcp: `src/runs.ts` (start several prepared runs as one batch, as
  #35's `followReview` reuses `prepare`), `src/server.ts` (a new tool with
  its own input and output schemas, inside agy's 1000-byte budget), docs and
  the review skill.
- nixos_config: the `second-opinion` skill, in the deploy PR.
- Quota: each member is a full run on its provider.

## Constraints

- **Read-only kinds only:** `review` and `ask`, never `implement`.
- **Every member is a normal run:** its own version gate, guards, verdict,
  record and concurrency slot. One member's refusal or failure doesn't stop
  the others.
- **Output is advice:** results are untrusted child output; agreement
  approves nothing.
- **Deadlines:** a tool call has 45 s, so the batch reply must say clearly
  which members are still running.
- **Error text** never echoes input (security §10).

## Open questions

Each has a suggested answer; approving the intent as written accepts them.

1. **Admission.** *Suggested:* each member is admitted on its own; the reply
   lists accepted members with run ids and refused ones with their reasons.
2. **`join`.** The issue sketches `all | first`. *Suggested:* `all` only,
   waiting up to `wait_s` like `run_start`; `first` adds cancelling the rest
   and doesn't fit a review whose point is several opinions.
3. **Grouping into agree / disagree / unique.** *Suggested:* not in the
   server. The tool returns the members' structured findings side by side,
   and the skill does the matching, where judgment belongs. Matching by
   file and line in code would call two different bugs on one line
   "agreement".
4. **Codex native review (`review_target`).** It drops the prompt and the
   schema (#32). *Suggested:* refused in a batch with a fixed reason.
