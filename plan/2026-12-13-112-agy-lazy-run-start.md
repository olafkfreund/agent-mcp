---
status: approved
issue: 112
spec: spec/2026-12-13-112-agy-lazy-run-start.md
tiers:
  1: "standard — new merge logic in install that rewrites a user's agy config, with a regression test"
  2: "light — documentation and changelog, checked by the docs output test"
reviewers:
  - codex (plan)   # default plan reviewer
  - codex (diff)   # the steps are implemented by Claude
  - agy (diff)     # the owner wants agy reviewing on agent-mcp; this change is about agy
files:
  - src/install.ts
  - test/cli.test.ts
  - docs/install.md
  - CHANGELOG.md
  - plan/2026-12-13-112-agy-lazy-run-start.md
dependencies: []
---

# Plan: agy sessions can start agent-mcp runs again

## Decisions (from the approved spec)

- `src/install.ts:16` splits into `agyTools` (all six, today's order: agents_list, run_start, run_status,
  run_result, run_send, run_cancel) and `eagerTools` (the same without `run_start`), with a one-line comment
  saying why: agy 1.5.29 drops an eager `run_start` and reaches a lazy one through `call_mcp_tool` (#112).
- `agyEntry.tools` (line 27) is built from `eagerTools`: a new entry has five tools and no `run_start` key.
- `--allow-tools` (line 218) builds its rules from `agyTools`: `mcp(agent-mcp/run_start)` stays.
- The merge (line 214) keeps the user's other tool entries and removes only `eager` from `run_start`, in place:
  - an entry that held only `eager` disappears;
  - `{ eager: true, note: "x" }` becomes `{ note: "x" }` at the same key position, because the value is
    replaced, not deleted and re-added;
  - a `run_start` entry without `eager` is not touched at all.
  Key order is kept everywhere, so a config already in the new shape serializes identically and is never
  rewritten. (Codex plan review: the spec's first snippet moved the key; corrected in the spec too.)
- A `run_start` value that is not an object is refused by the shape check (`expect(servers, …)`) before any
  file is written, like the other shapes.
- A config already in the new shape is "already up to date".
- docs/install.md: the `agy --allow-tools` output block is regenerated; one sentence after it says `run_start`
  is left lazy because agy drops it when eager, and agy loads it on first use.
- CHANGELOG.md, Unreleased: "Fixed: `agent-mcp install agy` no longer marks `run_start` eager, and removes that
  setting from an existing entry; agy dropped the tool when it was eager (#112)."
- nixos_config is not changed here; its session mirrors the entry after the release.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 install no longer marks run_start eager and a re-run removes the setting | `node --test test/cli.test.ts` new and changed install agy tests | pre-merge |
| O2 the agy allow rule for run_start stays | the same test: seven rules including mcp(agent-mcp/run_start) | pre-merge |
| O3 docs/install.md shows the new entry and why | `node --test test/package.test.ts` docs output test; the paragraph in the diff | pre-merge |
| O4 an agy session on p620 starts a run after the release | agy session calls run_start for an ask run and gets its result | post-merge |

## Steps

1. src/install.ts lines 16, 25-28, 211-214, 218: the two lists, the entry from `eagerTools`, the merge that
   drops `eager` from `run_start`, the shape check for a non-object `run_start`, the allow rules from
   `agyTools`. test/cli.test.ts:
   - line 904, the refusal list: add `{ "agent-mcp": { tools: { run_start: 1 } } }`;
   - lines 933-936: the written keys are the five eager tools in order, and `tools.run_start` is undefined;
   - a new test, three cases on a temp HOME:
     a. today's generated six-tool entry (`run_start: { eager: true }`): after `install agy --yes` the
        `run_start` key is gone and the other five are unchanged;
     b. `run_start: { eager: true, note: "x" }` plus `custom: { eager: true }`: `run_start` becomes
        `{ note: "x" }` at its original key position, `custom` is kept;
     c. an already-clean entry with `run_start: { note: "x" }` between `agents_list` and `run_status`: the
        FIRST `install agy --yes` prints "already up to date", and the file's bytes are unchanged and no
        backup is written.
   - the `--allow-tools` assertions (seven rules, `mcp(agent-mcp/run_start)`) stay as they are.
   → red: the new test fails before the change; verify by `node --test test/cli.test.ts`.
   Deps: none. Traps:
   - the nixos_config patch `~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch` has a hunk in
     test/cli.test.ts. After the step, run `git apply --check` on it (read-only) and report any failure in the
     PR; don't reshape the code for it.
   - Never touch the real `~/.gemini` files; the tests use a temp HOME.
2. docs/install.md lines 135-246: replace the `<!-- output: agy --allow-tools -->` block with the exact
   output of `node src/cli.ts install agy --allow-tools --print` run with `HOME` set to an empty temp folder.
   Replace the folder with `$HOME`, as the test does. Add the sentence after "Add it only if you want that."
   Add the CHANGELOG.md entry under Unreleased.
   → verify by `node --test test/package.test.ts`, then `npm run check`.
   Deps: 1. Traps: the docs must not name the owner's machines (the docs test rejects p510 and p620).

## Post-merge

1. Tell the nixos_config session (`nixos-97`) the merged commit and the new entry shape: five eager tools and
   no `run_start` key, with the allow rule kept. It bumps agent-mcp and mirrors the entry for p620 and razer.
2. After that deploy, on p620: start an agy session and have it call `run_start` for a small claude `ask`
   run. It gets the run's result. Tick O4 on #112 with the run id and the returned answer.

## Tests

`npm run check` → exit 0, all tests pass (507 today, plus one new).

## Rollback

Revert the merge commit. Configs written by the new install still load on the old build; its next install
re-adds `run_start: { eager: true }`, which brings the bug back.

## Deviations

None yet.

## Evidence

- 1: `node --test test/cli.test.ts` → 46 pass, 0 fail (new test "install agy removes eager from run_start in place and leaves a clean entry alone (#112)")
- 1 red: `node --test --test-name-pattern="install agy" test/cli.test.ts` on the unfixed src/install.ts with the new tests → 3 fail
- 1: `git apply --check ~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch` → applies
- 2: `node --test test/package.test.ts` → 7 pass, 0 fail (docs output equals install output)
- 2: `npm run check` → exit 0, 508 tests, 508 pass, 0 fail
- 1: `npm run check` after the diff-review test fixes → exit 0, 508 tests, 508 pass, 0 fail
- O1: `node --test test/cli.test.ts` → the fresh entry has no run_start; cases a, b and c of the #112 test pass, c on the first run with no backup
- O2: `node --test test/cli.test.ts` → "install agy merges its entry…" passes: seven allow rules including mcp(agent-mcp/run_start)
- O3: `node --test test/package.test.ts` → the documented agy output matches; docs/install.md states why run_start is lazy

## Review triage

- codex r1: 3 findings
- codex r1 F1 [blocker] the merge deletes and re-adds run_start, moving the key, so an already-clean config is rewritten => fixed (plan Decisions and step 1 case c; spec snippet corrected)
- codex r1 F2 no test for the ordinary upgrade from run_start {eager:true} leaving an empty object => fixed (step 1 case a)
- codex r1 F3 O4 evidence omits the returned answer => fixed (Post-merge 2)
- codex-diff r1: 2 findings
- codex-diff r1 F1 cases a and b can collide on the millisecond backup name (COPYFILE_EXCL) and flake => fixed (test/cli.test.ts: fixed distinct `now` per install)
- codex-diff r1 F2 case a checks only the surviving keys, not their eager values => fixed (test/cli.test.ts: deepEqual of the five surviving values)
- agy-diff r1: 1 finding
- agy-diff r1 F1 cases a and b can collide on the millisecond backup name and flake => fixed (same change as codex-diff r1 F1)
