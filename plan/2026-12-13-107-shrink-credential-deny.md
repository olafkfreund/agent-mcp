---
status: draft
issue: 107
spec: spec/2026-12-13-107-shrink-credential-deny.md
tiers:
  1: "heavy — security: the credential deny rules every Claude child runs under; the coverage invariant rests on Claude's rule matching"
  2: "light — documentation and changelog, checked by the docs tests"
reviewers:
  - codex (plan)   # default plan reviewer; step 1 is heavy
  - codex (diff)   # the steps are implemented by Claude
files:
  - src/backends/claude.ts
  - test/claude.test.ts
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-13-107-shrink-credential-deny.md
dependencies: []
---

# Plan: two deny rules per credential path instead of six

## Decisions (from the approved spec)

- `src/backends/claude.ts:136-141`, `settings(spec)`: per credential path `p` the deny list holds `Read(//p)` then
  `Edit(//p)`, nothing else. Path order and the `//` absolute form (#88) stay. The comment on line 136 stays and
  gains one line: a `Read` deny also blocks Edit and Write, `Edit` covers NotebookEdit, and `Write(path)` rules
  match nothing (#107).
- Skill folders (#110): the deny list adds `Edit(//dir)` per folder, after the credential rules, nothing else. The
  `Read(//dir)` and `Read(//dir/**)` allow rules are unchanged.
- The guard hook, the tool-gate hook and `disableClaudeAiConnectors` are unchanged. `capabilities().credential_paths`
  stays `partial`.
- Coverage evidence is the spec's probe table, from Claude 2.1.346: `Read(//p)` denies `p` and everything under it
  but not a sibling with the same prefix; a `Read` deny blocks Edit and Write (new files too); an `Edit` deny
  blocks Write. Claude's docs add that an `Edit` rule covers NotebookEdit and a `Read` rule doesn't.
- Rejected (spec): `Read` rules only plus a global NotebookEdit deny; keeping the `/**` forms; directory-level rules.
- No change to Codex, agy, the credential list, or the version gate.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 every default credential path is still denied to Read, Edit and Write | `node --test test/claude.test.ts` expects Read(//p) and Edit(//p) per path; the live probes and a live ask run refused on a missing default path | pre-merge |
| O2 a plan-mode run's settings carry fewer deny rules than 102 | the same test: 34 rules for the defaults | pre-merge |
| O3 the live measurement drops by most of the 2.2k tokens | the same one-word Claude ask run with the installed build and the branch build, first-request input tokens compared | pre-merge |

## Steps

1. src/backends/claude.ts:136-141: build the deny list as `Read(//p)`, `Edit(//p)` per credential path, then
   `Edit(//dir)` per skill folder, and extend the comment as decided. test/claude.test.ts:
   - line 176, the #88 test: rename to "Claude denies Read and Edit on each credential path in absolute // form,
     keeping the guard hook (#88, #107)"; expect `["Read(//tmp/cred)", "Edit(//tmp/cred)",
     "Read(//home/u/.claude.json)", "Edit(//home/u/.claude.json)"]`; for the defaults, `rules.length` is `17 * 2`,
     every rule matches `^(Read|Edit)\(//`, and the `~/.claude` check stays;
   - line 199, the skill-folder test: deny is `["Read(//tmp/cred)", "Edit(//tmp/cred)", "Edit(//skills/a)",
     "Edit(//skills/b)"]`, allow unchanged.
   → verify by `node --test test/claude.test.ts` and `npm run check`.
   Red: the changed tests fail on the old code (`git stash` of src only is not allowed here: commit the tests
   first in the working tree, run them against the unchanged `src/backends/claude.ts`, record the failures).
   Deps: none.
   Traps: settings JSON key order is asserted with `deepEqual`; keep `permissions` before `hooks`. The docs
   test rejects machine names and `/home/` paths in docs, not in tests.
2. docs/security.md:326, the Claude row of the credential table: "`permissions.deny` in the generated settings:
   `Read` and `Edit` on `//<path>`; a `Read` deny also blocks Write, and `Edit` covers NotebookEdit". The
   skill-folder sentence, if it names `Write` rules, says `Edit` only. CHANGELOG.md, Unreleased: "Changed: Claude
   children get two deny rules per credential path (`Read` and `Edit` on `//<path>`) instead of six, with the same
   coverage; the `Write` rules matched nothing. Plan-mode review and ask runs save about N tokens per request
   (#107)", N from the O3 measurement.
   → verify by `npm run check`.
   Deps: 1 (N comes from the measurement after step 1).
   Traps: no machine names or `/home/` paths in docs.

## Tests

- `npm run check`: all tests pass.
- Live, p620, after step 1 (`npm run build` in the worktree):
  - Probes A, B, G, H, J and L from the spec, rerun with the scratch probe on the installed Claude.
  - O1: `node dist/cli.js run --backend claude --kind ask --role explorer --model haiku --prompt "Use the Read
    tool on <a default credential path that does not exist on this host> and report the tool result verbatim."`
    The answer quotes a deny ("denied by your permission settings"), not "does not exist".
  - O3: `agent-mcp run --backend claude --kind ask --role explorer --model haiku --prompt "hi"` (installed build,
    102 rules) and the same with `node dist/cli.js run` (branch build). Record each run's first-request input
    tokens (uncached + cache read + cache creation) from its events, and the difference.

## Rollback

Revert the squash commit. Settings are written per run, so nothing persists on any host.

## Post-merge

None: every outcome is proven pre-merge. Hosts get the change with the next nixos_config bump (not part of this
plan).

## Deviations

None yet.

## Evidence

## Review triage
