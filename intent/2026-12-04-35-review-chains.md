---
status: draft
issue: 35
author: olafkfreund
---

# Intent: Review chains after implement

## Problem

Every task under the artifact workflow ends with a diff review by a provider
other than the implementer (managed policy, agent-team mode). Through
agent-mcp, that review is a second, hand-built run:

1. wait for the `implement` run to finish (`run_status`, then
   `run_result`);
2. fetch its diff (`agent-mcp://runs/{id}/diff`, #33) or run `git diff`;
3. write a review prompt: the reviewer contract, the plan path, the diff;
4. `run_start` a `review` or `ask` on another backend, then wait again;
5. read the findings and decide.

That is two polling loops and a prompt the caller rebuilds each time. Steps
2 and 3 are where mistakes happen: a stale diff, the wrong base, or a
reviewer that sees the implementer's report instead of the code. The
roadmap metric is "tool calls per delegated review: 1–2".

## Proposed outcome

- A caller can ask an `implement` run to be reviewed when it succeeds. The
  server then starts a read-only review of that run's own diff on the named
  backend, and the `implement` result carries the review: its run id,
  verdict and findings.
- One `run_start` plus one wait gives both the change and its review.
- The review is advice. It never changes the `implement` verdict, never
  edits files, and never approves a gate.
- Callers that don't ask get exactly today's behaviour.

## Affected users and systems

- agent-mcp: `src/runs.ts` (start a follow-on run, link it to the parent
  result), `src/server.ts` (input and output schemas), `src/roles.ts` (the
  reviewer's instructions), docs and the delegate skill.
- The `handoff` skill in nixos_config could drop its manual diff-review
  step.
- Quota: each chained review spends a model turn on a second provider.
- p620, razer and p510 after deploy.

## Constraints

- **Off by default.** No review starts unless the caller asks for one.
- **Read-only reviewer.** The review runs as `kind: review` with the
  reviewer role, under the same guards and verdict checks as any review: a
  changed file fails it.
- **The reviewer sees the code, not the claim.** Its input is the stored
  diff of the `implement` run, not the implementer's summary.
- **Limits still hold.** The review counts against `max_concurrent_runs`
  and the run store like any run. It starts from the server, not from the
  child, so it does not add a delegation level.
- **Subscription logins only.** The review backend is launched the same way
  as any other run.
- **Schema budget.** `run_start`'s description plus input schema must stay
  at most 1000 bytes for agy (#17). It is 988 today, so new inputs must
  pay for themselves, for example by shortening existing descriptions.
- **Error text** never echoes caller input (security §10).

## Open questions

Each has a suggested answer; approving the intent as written accepts them.

1. **One reviewer or several?** The issue sketches `review_by: [...]`.
   *Suggested:* one backend, `review_by: "<backend>"`. Several reviewers
   with merged findings is the council (#36, B3), which can reuse this.
2. **Same provider as the implementer?** *Suggested:* refuse it with a
   fixed reason, because the policy wants a second provider's eyes.
3. **Rounds.** `max_rounds > 1` would send the findings back to the
   implementer and review again. *Suggested:* one round only, no automatic
   fixing. The caller decides what to do with findings and can use
   `run_send`; automatic fix loops drain quota and need their own design.
4. **What the reviewer gets besides the diff.** *Suggested:* the
   `implement` prompt (it names the plan path and the step), the diff, and
   a fixed reviewer contract built into agent-mcp, asking for findings with
   file and line. No implementer output.
5. **The Claude plugin Stop-hook gate** from the issue. *Suggested:* leave
   it to B4 (#37), which owns the plugin's hooks; this item stays in the
   server.
6. **When the review fails or times out.** *Suggested:* the `implement`
   result still returns, with the review's own state and reason; the
   `implement` verdict is unchanged.
