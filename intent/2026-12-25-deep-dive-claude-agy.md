---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
author: olafkfreund
---

# Intent: Claude and agy backends report what really happened, and never stall or waste a run

## Problem

A review of the Claude and agy adapters found 23 items. Most are small on their own. Together they make results
misleading and cost turns:

- A Claude run that is cancelled or times out reports 0 tokens, although Claude states the real figure.
- A cancel right after a signed-out reply returns the reply text that the docs say is never returned.
- A transient pattern seen once on stderr hides the real failure, so a failure that cannot succeed is retried.
- Claude's own API failures can never match a transient pattern, because they are not on stderr.
- agy's command guard can block the whole server for seconds on one long word.
- An agy run whose settings folder is too large to verify is paid for in full and then always fails.
- Smaller faults: a stale answer after a failed follow-up, misleading warnings, a mode that is offered and then refused,
  a large schema that fails with `spawn E2BIG`, and a config value that is accepted and never works.

## Proposed outcome

- **O1.** An interrupted Claude turn reports the tokens Claude states for it, or no usage at all, never a false zero.
- **O2.** Results and `runs report` show how much of the input came from the prompt cache.
- **O3.** A classified Claude reply is never returned, also when the run is cancelled or times out.
- **O4.** A fixed refusal or a named turn limit is never relabelled or retried because of an earlier stderr line, and a
  Claude API failure can be matched by a configured pattern.
- **O5.** Cancelling a Claude run that waits for a steer's echo ends an idle CLI at once.
- **O6.** A Claude run that cannot start because its schema is too large says so, and an MCP server outside the allowlist
  is named in the log.
- **O7.** `agents_list` shows Claude's quota windows after a recent run, and a used-up quota refuses the next run.
- **O8.** An unusable `binary` value is refused when the config loads, and an explicit doctor probe that could not run
  does not mark the version as failed.
- **O9.** agy's command guard answers in well under a second for any command line of up to 1 MB with one long word.
- **O10.** An agy run reports the answer, the reason and the warnings of its own turn, and accepts the modes it offers.
- **O11.** An agy settings folder that cannot be verified refuses the run before anything is launched.
- **O12.** On the agy print transport a late or missing result does not change an answer or usage already reported.

## Affected users and systems

Callers of `run_start` and `run_result`, readers of `runs report`, and owners who run `doctor`. Code: the Claude and agy
adapters, the shared usage fields, the report, the config schema and doctor. No host or service change.

## Constraints

- No live provider run in this work. What needs one is deferred with the exact check.
- No existing protection gets weaker: the agy guard, the settings check and the version gate stay fail-closed.
- Provider text never reaches a result; only fixed text, checked tokens and numbers do.
- Seven other packages change neighbouring code, so changes stay local and nothing is moved or reformatted.

## Open questions

None. Each was settled with the conservative choice; the spec lists them under Decisions.
