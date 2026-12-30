---
status: approved
issue: 264
author: olafkfreund
---

# Intent: a harmless refused read no longer fails a finished Claude run

## Problem

A Claude run fails with `denied_actions` as soon as one tool call was refused, whatever refused it. On the owner's
machine a hook refuses to read a large file in one go and names another way. Claude follows the hint and finishes, and
the run is still marked failed.

Between 2026-12-03 and 2026-12-30, 72 Claude `implement` runs ended this way:

- 59 had such a refused read; 58 of those had changed files. They used 92 million tokens and 6.9 hours. Whether each
  result was usable was not checked.
- In 53 of the 72, every refusal found was a hook refusing a `Read` or `Grep`.
- The other 19 were mostly blocked shell commands, such as `git stash` and `git commit`. Failing those is right.

The false failures also make Claude look unfit in the routing history: heavy steps show 30% succeeded.

## Proposed outcome

- **O1.** A finished Claude `implement` run whose only refusals are reads that were positively identified as harmless is
  judged on its result, by the checks that already exist.
- **O2.** A run still fails with `denied_actions` when a credential path, an MCP tool rule, a command or an edit was
  refused, or when it is unclear what refused a call.
- **O3.** Every refusal stays visible in the run's log and result, also when it does not fail the run.
- **O4.** Codex and agy runs, and the `doctor` probes, are judged as before.

## Affected users and systems

Everyone who runs Claude through agent-mcp with their own Claude Code hooks. The owner's machines p620 and razer.

## Constraints

- Must not weaken the credential deny list (#88) or the MCP tool rules (#114). agent-mcp's own MCP guard also refuses
  through a hook, so "a hook refused it" is not enough to call a refusal harmless.
- The text of a refusal can come from a hook in the checkout itself, so it must not be the only evidence.
- No path or input text is added to the log (#123).

## Open questions

Decided by the owner on 2026-12-30: option A, including the test run of question 2.

1. **Where to fix it?**
   - **A (recommended): in agent-mcp,** as described above. It helps with any hook and every user.
   - **B: on the owner's machines only,** by switching context-mode's read hook off in runs that agent-mcp starts. It is
     smaller and leaves the verdict alone, but those runs lose the saving on large files, it fixes only this one hook,
     and it changes which sessions the context-mode trial measures (nixos_config #3975).
   - **C: wait for that trial.** Since 2026-12-28 it switches the hooks off in about half of the sessions, and it may
     remove them in January. Until then, up to about half of the runs keep the fault.
2. **Does Claude report who refused a call?** Its own transcript does; whether the stream that agent-mcp reads does too is
   not checked. The design starts by capturing a real run, which costs a small model turn. If the stream does not say,
   A may not be safe, and the design will recommend B.
