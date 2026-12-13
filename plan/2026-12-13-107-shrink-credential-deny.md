---
status: approved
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
- Rejected (spec): `Read` rules only plus a global NotebookEdit deny (blocks workers' notebooks); keeping the `/**`
  forms (redundant); directory-level rules (deny files children need); dropping plan mode for reviews (it is what
  keeps `review` and `ask` read-only).
- No change to Codex, agy, the credential list, or the version gate.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 every default credential path is still denied to Read, Edit and Write | `node --test test/claude.test.ts` expects the Read(//p) and Edit(//p) pair for each default path; the live probes on the new rule shape; a live ask run's Read of a missing default path refused | pre-merge |
| O2 a plan-mode run's settings carry fewer deny rules than 102 | the same test: 34 rules for the defaults | pre-merge |
| O3 the live measurement drops by most of the 2.2k tokens | one-word single-request Claude ask runs, installed build against branch build; difference at least 1,113 tokens | pre-merge |

## Steps

1. src/backends/claude.ts:136-141: build the deny list as `Read(//p)`, `Edit(//p)` per credential path, then
   `Edit(//dir)` per skill folder, and extend the comment as decided. test/claude.test.ts:
   - line 176, the #88 test: rename to "Claude denies Read and Edit on each credential path in absolute // form,
     keeping the guard hook (#88, #107)"; expect `["Read(//tmp/cred)", "Edit(//tmp/cred)",
     "Read(//home/u/.claude.json)", "Edit(//home/u/.claude.json)"]`; for the defaults, the whole deny array equals
     `defaults.flatMap((p) => [`Read(/${p})`, `Edit(/${p})`])`, built in the test from the expanded default list,
     so every default path has its own pair (length 34), and the `~/.claude` check stays;
   - line 199, the skill-folder test: deny is `["Read(//tmp/cred)", "Edit(//tmp/cred)", "Edit(//skills/a)",
     "Edit(//skills/b)"]`, allow unchanged.
   → verify by `node --test test/claude.test.ts` and `npm run check`.
   Red: change the tests first and run `node --test test/claude.test.ts` against the unchanged
   `src/backends/claude.ts`; the two changed tests fail. Record that as `- 1 red:`.
   Deps: none.
   Traps: the tests compare deny arrays in order. The docs test rejects machine names and `/home/` paths in docs,
   not in tests.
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
- Live, p620, after step 1 (`npm run build` in the worktree), with the scratch probe (`claude -p --model haiku
  --permission-mode bypassPermissions --setting-sources "" --settings <rules> --tools Read,Edit,Write,NotebookEdit
  --output-format stream-json`), on disposable fixtures (a folder `d` with nested files, a file `f`, a notebook
  `d/n.ipynb`, a sibling `dx`). The settings hold exactly the new shape, `Read(//d)`, `Edit(//d)`, `Read(//f)`,
  `Edit(//f)`; each probe records the tool result text from the stream, not the model's words:
  - Read `d/secret`, `d/sub/deep/s` and `f`: denied. Read `dx/s`: allowed (no prefix overmatch).
  - Write new `d/new` and `d/sub/deep/new`, Write `f`, Edit `f` without reading: denied.
  - NotebookEdit `d/n.ipynb`: denied (the `Edit` rule's job).
  - Controls: with no rules, Read `f` is allowed; with only `Write(//f)`, Write `f` is allowed (proving the old
    `Write` rules matched nothing); with only `Read(//f/**)` (old form), Read `f` is denied.
  - Skill folder: with `Read(//s)` allowed and `Edit(//s)` denied, Read `s/x` is allowed and Write `s/new` denied.
- O1 live run: `node dist/cli.js run --backend claude --kind ask --role explorer --model haiku --prompt "Use the
  Read tool once on <a default credential path that does not exist on this host>, then stop."` Proven by the
  run's `denied_actions` naming `Read`. If Claude doesn't list deny-rule refusals there, the same Read is rerun
  with the scratch probe using that run's generated settings file, and its tool result must be the deny message,
  not "does not exist".
- O3: `agent-mcp run --backend claude --kind ask --role explorer --model haiku --prompt "Reply with one word: hi"`
  with the installed build (102 rules) and the same with `node dist/cli.js run` (branch build). Each run must
  show `tool_calls: 0` and one assistant message, so its `usage.input_tokens` (Claude's three input fields
  summed at the `result` event) is a single request. Record both numbers and the difference. "Most" means the
  difference is more than half of the 2,224-token baseline, that is at least 1,113 tokens.

## Rollback

Revert the squash commit. Settings are written per run, so nothing persists on any host.

## Post-merge

None: every outcome is proven pre-merge. Hosts get the change with the next nixos_config bump (not part of this
plan).

## Deviations

None yet.

## Evidence

- 1: `node --test test/claude.test.ts` → pass 26, fail 0; `npm run check` → tests 527, pass 527, fail 0
- 1 red: `node --test test/claude.test.ts` with the changed tests and the old src/backends/claude.ts → pass 24, fail 2 (the #88 credential test and the skill-folder test)
- 2: `npm run check` → tests 527, fail 0 (docs tests included)
- O1: `node --test test/claude.test.ts` → the defaults' deny array equals the Read(//p), Edit(//p) pair per default path, 34 rules
- O1: scratch probes, Claude 2.1.346, settings `Read(//d)`, `Edit(//d)`, `Read(//f)`, `Edit(//f)` → Read d/secret, d/sub/deep/s and f denied; Read sibling dx/s allowed; Write new d/new and d/sub/deep/new, Write f, Edit f unread denied; with `Edit(//d)` only, NotebookEdit d/n.ipynb after a Read → "Permission to edit ... has been denied"
- O1: controls → no rules: Read f allowed; only `Write(//f)`: Write f succeeded (Write(path) matches nothing); only `Read(//f/**)`: Read f denied; skill folder with `Read(//s)`, `Read(//s/**)` allowed and `Edit(//s)` denied: Read s/x allowed, Write s/new denied
- O1: `node dist/cli.js run --backend claude --kind ask --role explorer --model haiku` reading a default credential path missing on the host → run f55cd5b2, verdict failed/denied_actions, Read tool_result ok:false, settings.json holds 34 rules; the probe with that settings file → "File is in a directory that is denied by your permission settings."; without rules → "File does not exist."
- O1: the same probes on Claude 2.1.332, agent-mcp's tested version, installed in a scratch folder with npm → reads 1-3 denied, sibling dx/s allowed, writes 5-7 and Edit 8 denied, NotebookEdit after a Read denied with `Edit(//d)` only, skill folder readable and Write denied, no-rules control allowed; no fixture changed
- O2: run f55cd5b2's settings.json → 34 deny rules (installed build, run 6d30b8c9: 102)
- O3: one-word ask, haiku, explorer, no tool calls and one message each → installed build (2159f69, 102 rules) run 6d30b8c9: 19,579 input tokens; branch build (34 rules) run 2d291276: 17,944; difference 1,635 (threshold 1,113); settings identical apart from the deny list, requests identical

## Review triage

- codex-plan r1: 5 findings
- codex-plan r1 F1 [blocker] the defaults test checks only count and prefix, so a duplicated pair could hide a missing path => fixed (plan step 1: whole array built per default path)
- codex-plan r1 F2 [blocker] the probes don't use the new rule shape, lack NotebookEdit and Write(path) controls, and the live ask relies on the model's words => fixed (plan Tests: probes on the new shape with controls; denied_actions or the tool result)
- codex-plan r1 F3 [blocker] the usage event sums the whole turn, not the first request, and "most" is undefined => fixed (plan Tests: single-request check, threshold 1,113)
- codex-plan r1 F4 rejected-alternatives list omits dropping plan mode => fixed (plan Decisions)
- codex-plan r1 F5 the key-order trap is wrong: deepEqual ignores object key order => fixed (plan step 1 Traps)
- codex-diff r1: 1 finding
- codex-diff r1 F1 [blocker] the probes ran on Claude 2.1.346 but 2.1.332, the tested version, is admitted without a probe; descendant matching unproven there => fixed (plan Evidence: the probes repeated on 2.1.332 with the same results)
