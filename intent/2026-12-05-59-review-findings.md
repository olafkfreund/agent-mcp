---
status: approved
issue: 59
author: olafkfreund
---

# Intent: Fix the review findings (council review with Codex, probes per version, silent failures)

## Problem

Capturing real examples for #58 hit three bugs. A deep code review on
2026-12-05 traced them and found more:

**Broken features**

1. **Council review fails with Codex.** `run_batch` with `kind: review`
   and `findings: true` always fails the Codex member with `unsupported`.
   Every member gets the findings output schema (`src/runs.ts:526`), and
   Codex's native review path refuses a schema (`src/backends/codex.ts:590`).
   The #36 tests used a fake adapter, so they never saw it. In the live run
   only agy answered.
2. **A backend auto-update blocks every run.**
   - The probe record keeps one version per backend (`src/probes.ts`).
   - Claude updated from 2.1.336 to 2.1.337, and a `doctor` probe recorded
     2.1.337.
   - The running server is still pinned to the 2.1.336 binary
     (`src/binary.ts:33` re-resolves only when the file is gone), so every
     Claude run is refused with `backend_unverified`.
   - `doctor --probe` reports the gate ok, so the documented fix does
     nothing; only a reconnect clears it.
3. **A Codex `ask` in an untrusted directory gets no tools.** In a
   directory not listed as trusted in the Codex config, a Codex `ask`
   answers "I can't read files". The verdict says `succeeded`. Confirmed
   by hand on codex-cli 0.174.0: the same `codex exec` with
   `-c projects."<cwd>".trust_level="trusted"` runs `sed` and reads the
   file. Codex `review` runs are unaffected.

**Silent failures**

4. **Prompt redaction mangles results.** The whole prompt text is
   replaced inside changed file paths, `session_id` and structured output
   (`src/runs.ts:373-381, 978-992`). A prompt of `test` turns
   `test/runs.test.ts` into `[redacted]/runs.[redacted].ts`. A short
   prompt can break `resume_session`.
5. **Leftover child processes.** Processes a child leaves behind are not
   stopped after a normal exit (`src/runs.ts:899-917`). They can keep
   writing after the final snapshot.
6. **The project cap is per worktree.** The per-project concurrency cap
   counts each linked worktree separately (`src/project.ts:146`). Two
   worktrees of one repository both run under `max_concurrent_runs: 1`.
7. **Small store and limit errors.**
   - One failed event write turns a finished run into `run_store_failed`.
   - `runs_list` returns an empty list on deadline, with no reason.
   - A `max_timeout_s` above about 24.8 days overflows `setTimeout`, and
     the run times out at once.

**Security hardening (low)**

- `config_apply` does not treat a role model outside `allowed_models` as
  loosening. On a client without form elicitation, an agent can change it
  without the owner's confirmation.
- A diff can forge the chained-review prompt's fixed `----- END DIFF -----`
  marker and speak to the reviewer.
- `changedFiles` and `captureDiff` call git without the hook overrides that
  `docs/security.md` promises for every git command.

**Docs drift**

- `docs/security.md:272` says a stale server never exits by itself; under
  Claude Code it does.
- `batches/`, `sessions/` and expired `config-previews/` files are never
  pruned.

## Proposed outcome

- A council review with `findings: true` returns structured findings from
  Codex, agy and Claude alike, and a test runs the real Codex adapter that
  way.
- After a backend auto-updates:
  - a running server keeps working with the version it runs, or moves to
    the new one once that version is probed;
  - `doctor` never un-verifies a version a live server still uses.
- A Codex `ask` that couldn't use any tools is visible to the caller. The
  owner can opt in to letting Codex runs work in untrusted directories.
- Results keep real file paths and session ids, while a prompt still never
  appears in a record.
- Leftover child processes are stopped when a run ends.
- The project cap counts the whole repository.
- The small errors above are fixed. The security items are closed, and the
  docs match the code.

## Affected users and systems

- Everyone who uses council review, Claude or Codex backends, or project
  caps.
- Files: `src/runs.ts`, `src/backends/codex.ts`, `src/probes.ts`,
  `src/binary.ts`, `src/doctor.ts`, `src/project.ts`, `src/configure.ts`,
  `src/roles.ts`, `src/policy.ts`, the matching tests, `docs/*.md` and
  `CHANGELOG.md`.
- Hosts: p620, razer and p510 after the deploy (p510's owner approved
  agent-mcp bumps).

## Constraints

- Nothing loosens by default. Subscription logins only. Error text never
  echoes the caller's input. Existing refusal reasons keep their meaning.
- The efficiency and simplification work is #60, after this merges. This
  PR changes only what the fixes need.
- Every fix gets a regression test that fails before it.

## Open questions

1. **Codex trust (item 3).** Trusting the cwd also makes Codex load the
   repository's own `.codex/config.toml`, which can add hooks or MCP
   servers: repository content that runs code. Options:
   - (a) A per-backend owner setting, `backends.codex.trust_cwd`, off by
     default, plus detection: results carry `tool_calls`, and the doctor
     probe reads a file so a tool-less backend fails the gate.
   - (b) Always pass the trust override.
   - (c) Detection only.

   Suggested: (a).
2. **Council review with Codex (item 1).** Run a Codex review that has a
   schema as an ordinary read-only turn under the reviewer contract, or
   refuse `findings` for Codex up front? Suggested: the ordinary turn,
   because refusing leaves council review half-working.
3. **Probes (item 2).** Keep a probe record per version, and re-resolve
   a backend binary when its PATH lookup changes? Or mark the server stale
   instead? Suggested: per version plus re-resolve. Only Claude Code
   restarts a stale server, and a backend update shouldn't need a
   reconnect.
4. **Redaction (item 4).** Redact the prompt only in free text (final text
   and string values in structured output), only when it is at least 32
   characters, and never in paths or session ids. Suggested: yes.

## Decisions

Approved by the owner on 2026-12-05 as suggested:

1. Codex trust: (a) an owner setting `backends.codex.trust_cwd`, off by
   default, plus detection (`tool_calls` in results; a doctor probe that
   reads a file).
2. A Codex review with an output schema runs as an ordinary read-only turn
   under the reviewer contract.
3. Probe records per version, and re-resolve a backend binary when its PATH
   lookup changes.
4. Redact the prompt only in free text, only when it is at least 32
   characters, never in paths or session ids.
