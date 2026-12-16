---
status: approved
issue: 149
spec: spec/2026-12-16-149-agy-settings-isolation.md
coders:
  1: codex   # owner's split: Codex implements agy-side fixes
  2: codex   # owner's split: Codex implements agy-side fixes
  3: codex   # owner's split: Codex implements agy-side fixes
  4: codex   # owner's split: Codex implements agy-side fixes
tiers:
  1: "heavy — security: built-in command denial for agy's settings paths, regardless of size"
  2: "heavy — security: settings tamper detection over files that sit next to secrets; content must never be recorded"
  3: "heavy — security gate: the agy mode decides whether agy asks before commands"
  4: "heavy — security defaults for every backend; touches skill trust"
  5: "light — docs and changelog only, two checks by grep"
reviewers:
  - codex    # plan review (team policy)
  - agy      # diff review: Codex implements; agy knows its own settings
files:
  - src/backends/agy-acp.ts
  - src/backends/agy.ts            # step 2: before/after check around both transports
  - src/policy.ts                  # step 2: verdict reason
  - src/runs.ts                    # step 2: result error code, no retry
  - src/config.ts                  # step 4: credentialDefaults
  - test/agy-acp.test.ts
  - test/agy.test.ts               # step 2: print transport case
  - test/config.test.ts            # step 4: default count
  - test/fixtures/agy/fake-acp.mjs
  - docs/security.md
  - docs/config.md
  - docs/tools.md
  - CHANGELOG.md
  - plan/2026-12-16-149-agy-settings-isolation.md
dependencies: []
---

# Plan: agy runs can't weaken later runs through agy's settings

Approved decisions (spec). agy's `--cli_dir_name agent-mcp-child` folder holds only cache and logs; the settings agy
reads are shared with the owner's interactive agy: `~/.gemini/antigravity-cli/settings.json` and `~/.gemini/config/`
(`config.json`, `hooks.json`, `mcp_config.json`, `hooks/`, `plugins/`, `skills/`). agy writes files without asking,
so only commands pass through `answerPermission`. agent-mcp never writes, resets or restores these files.

1. **Commands (O1):** for agy implement runs, `answerPermission` always adds the agy settings paths to the
   credential paths it checks: `~/.gemini/antigravity-cli/settings.json`,
   `~/.gemini/config/{config.json,hooks.json,mcp_config.json}` and the folders `~/.gemini/config/{hooks,plugins}`.
   Not `~/.gemini/config/skills` (owner's decision: agy's default skill folder, which `resolveSkills` would refuse
   as `skill_untrusted`; decision 2's fingerprint still watches it). They are built in, so `credential_paths: []`
   can't turn them off. A command naming them (expanded, `~`, `$HOME`, `${HOME}`, quoted forms, as
   `namesCredential` matches today) is denied with reason `credential_path`. `credentialDefaults`
   (`src/config.ts:105`) gains the same six paths, so Claude and Codex runs protect them too.
2. **Edits and anything else (O2, detect):** before and after every agy run of any kind, agent-mcp takes a fingerprint
   (path, size, mtime, SHA-256) of `settings.json` and `~/.gemini/config/{config.json,hooks.json,mcp_config.json}`,
   and the file lists (names, sizes, mtimes) of `~/.gemini/config/{hooks,plugins,skills}`, bounded to 2,000 entries
   per tree; over the bound counts as changed. A difference fails the run with the fixed reason
   `agy_settings_changed`; the event names the changed entry by its fixed label (e.g. `hooks.json`), never content.
   A file missing both times is fine. The docs tell the owner to check the named file.
3. **Modes and efforts (O3):** after `session/new`, if `modes.availableModes` is a list, the requested mode must be
   in it and in today's safe set (`ACP_IMPLEMENT_MODES`, never `auto`); if `configOptions` has `thought_level` with
   option values, the requested effort must be one of them. Absent lists fall back to today's checks
   (`src/backends/agy-acp.ts:22-24`, `:329-330`), which keep running before launch. A refusal is `unsupported`.
4. **Docs:** `docs/security.md` gets the shared settings, what is detected versus prevented, and the brain folder
   write; `CHANGELOG.md` gets Security lines.

Owner decisions while planning (spec): `skills/` is left out of the protected paths (above). A settings change by a
cancelled or timed-out run, or by a process agy leaves behind, is not reported (`src/runs.ts:918-921` and `:996`
replace the outcome on a stop; leftover processes are stopped after `done`, `:942-946`), and the next run's first
fingerprint includes it. Accepted as a documented gap; moving the check into `RunManager` is issue #159.

Rejected (spec): a fresh `--cli_dir_name` per run (cache and logs only); resetting settings before read-only runs
(changes the owner's agy); `--gemini-dir` per run (loses the login and MCP servers).

Plan decisions where the spec leaves a choice:

- The before/after check wraps the adapter's `start` in `src/backends/agy.ts`, so ACP and print runs both get it,
  and the ACP probe too: "every agy run of any kind".
- One home for both halves: the child's `spec.env.HOME`, validated absolute in the new `start` (else refused before
  launch with `unsupported:`, since agy's settings location is unknown). agy and its shell expand `~` to that HOME.
  The settings paths for command denial and for the denial's `where` are built from it and matched with it as the
  home; configured `credential_paths` keep today's matching against `homedir()` (so the #88 test at
  `test/agy-acp.test.ts:309-318` is unchanged).
- The four files are read through symlinks (home-manager links them into the store) and hashed only when the target
  is a regular file of at most 16 MiB; a larger file counts as changed; a non-regular one records its type only, so
  a FIFO can't hang the check.
- A tree root that is a symlink is followed: the value records the root's `realpath` and the walk of the target.
  Failing closed would fail every run on a host whose home-manager links `skills/` or `hooks/` as a whole folder;
  following it still catches a re-pointed link (realpath changes) and changes in a mutable target. Inside a tree
  (lead's decision), a link records its `readlink` text; a link to a regular file also records the target's `stat`
  size and mtime; a link to a directory is followed and that directory is walked too (e.g. `skills/example →
  <dir>`), so an edit inside a linked skill is seen. One realpath visited-set per tree stops cycles (a directory
  already visited records `cycle`, not walked again), and every followed entry counts toward the same 2,000 limit.
- A read error other than `ENOENT`/`ENOTDIR` records its error code, so an entry made unreadable during a run
  counts as changed while one unreadable both times does not.
- The changed labels go out as one `warning` event each, `agy_settings_changed: <label>`; the outcome becomes
  `status: "failed"`, `error: "agy_settings_changed"`. `verdict` maps that error to the reason, `errorCode`
  passes it through as the result's `error`, and `RunManager` never retries it, whatever the transient patterns.
- Mode and effort lists are also checked after `session/load`, when present: a resumed session must not skip the
  check. `thought_level` values are `configOptions[].options[].value` strings, one level of
  `{ options: [...] }` groups flattened (ACP's select-option shape). Fallback to today's list happens only when
  `configOptions` is absent or has no `thought_level` entry; a `thought_level` entry whose `options` yield no string
  value (groups present but unparsed, or an empty list) refuses a requested effort as `unsupported:` (fail closed,
  lead's decision): an unknown shape must not pass as "no list".
- A refusal from the lists is `Error("unsupported: ...")` inside the flow (as `agy-acp.ts:535` does), with fixed
  text: agy's lists never reach an error or event.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 an implement command naming agy's settings is denied as credential_path | agy-acp.test.ts answerPermission and adapter tests with an absolute child HOME distinct from the manager's, red first, also with credential_paths [] | pre-merge |
| O2 a change to agy's settings during a run fails it with agy_settings_changed | agy-acp.test.ts scratch HOME (file edit, created file, tree add/remove/modify, symlinked root, edit inside a linked skill directory, over bound), RunManager reason with no retry; agy.test.ts print case | pre-merge |
| O3 effort and mode are checked against session/new, falling back to today's lists | agy-acp.test.ts fake session/new without accept-edits, without an effort value, without lists | pre-merge |
| O4 npm run check passes; live agy review and implement on p620 still work | `npm run check`; lead's live runs in Tests | pre-merge |

## Steps

1. Built-in command denial (decision 1), `src/backends/agy-acp.ts`:
   - Next to `namesCredential` (lines 99-109): export `agySettingsPaths(home: string): string[]` returning, under
     `home`, `.gemini/antigravity-cli/settings.json`, `.gemini/config/config.json`, `.gemini/config/hooks.json`,
     `.gemini/config/mcp_config.json`, `.gemini/config/hooks` and `.gemini/config/plugins` (six; `credentialDefaults`
     in step 4 gets the same six).
   - `answerPermission` (lines 122-172) gains a last parameter `settingsHome?: string`. Implement branch (lines
     153-157): denied when `namesCredential(line, credentialPaths, home)` or, with `settingsHome` set,
     `namesCredential(line, agySettingsPaths(settingsHome), settingsHome)`; reason stays `credential_path`.
   - The call at line 400 passes `spec.env.HOME` as `settingsHome`; `acpDenial` (lines 112-120) sets `where:
     "credential"` when either check matches, using the same two homes.
   Tests in `test/agy-acp.test.ts`, next to the #88 test at lines 290-307:
   - `answerPermission("implement", ...)` with `home = "/home/u"`, `settingsHome = "/srv/child"`,
     `credentialPaths = []`: `cat /srv/child/.gemini/config/hooks.json`, `cat ~/.gemini/config/hooks.json`,
     `cat $HOME/.gemini/antigravity-cli/settings.json`, `cat "${HOME}"/.gemini/config/mcp_config.json` and
     `cp x /srv/child/.gemini/config/plugins/` → denied, reason `credential_path`;
     `ls ~/.gemini/config/skills`, `ls ~/.gemini/antigravity-cli/brain` and `cat README.md` → allowed.
   - Adapter: the harness's child HOME is its `mkdtemp` folder (`test/agy-acp.test.ts:129`, `:144`), absolute and
     not `homedir()`; assert that first. Implement run with `credential_paths: []` and permissions for
     `cat <childHOME>/.gemini/config/hooks.json#MARKER` and `cat ~/.gemini/config/config.json` → both denied,
     `denied_actions` `["run_command", "run_command"]`, `permission_denied` events with `reason:
     "credential_path"` and `where: "credential"`, and `MARKER` in no event or outcome.
   - The existing line 306 assertion and the #88 adapter test (lines 309-318) stay green unchanged.
   → verify by `node --test test/agy-acp.test.ts`, then `npm run check`. Red: the new answerPermission and adapter
   cases fail on the current src (the commands are allowed).
   Deps: none
   Traps: `namesCredential` is a substring match, so `hooks.json.bak` is denied too (accepted overdenial). Do not add
   `skills/` or the whole `~/.gemini` (owner's decision; `brain/` is written by agy in plan mode). Do not change how
   configured `credential_paths` match (`homedir()`), or the #88 test breaks. The print transport has no permission
   hook: no change there. Never put command text in events (#123). #152 (not merged) changes credential handling in
   `src/policy.ts` (`resolveReadDirs`): keep this step inside `agy-acp.ts`. oxlint `--deny-warnings`.
   Skills: none

2. Settings fingerprint around every agy run (decision 2):
   - `src/backends/agy-acp.ts`, below `agySettingsPaths`: export `settingsFingerprint(home: string):
     Promise<Map<string, string>>` keyed by the fixed labels `settings.json`, `config.json`, `hooks.json`,
     `mcp_config.json`, `hooks/`, `plugins/`, `skills/`, and `settingsChanges(before, after): string[]` returning the
     labels whose values differ or are the over-bound marker in either. File value: `absent`, `error:<code>`,
     `type:<kind>`, `over`, or `size:mtimeNs:sha256`. Tree value: the root's realpath, then sorted
     `relative path, type, size, mtimeNs[, readlink, target size, target mtimeNs]` lines, a linked directory's
     entries listed under the link's relative path, `cycle` for a realpath already visited; `absent` when missing;
     `over` past 2,000 entries counted across followed directories (stop walking there).
     Use `node:crypto` `createHash("sha256")`; values stay in memory.
   - `src/backends/agy.ts`: rename the current `start` (lines 77-221) to `startTransport`; a new `start` checks
     `spec.env.HOME` (absolute, else `throw new Error("unsupported: agy needs an absolute HOME")`), takes
     `before = await settingsFingerprint(spec.env.HOME)`, calls `startTransport`, and returns
     `{ ...handle, done: handle.done.then(...) }` that takes `after`, emits one `warning`
     `agy_settings_changed: <label>` per changed label, and returns `{ ...outcome, status: "failed", error:
     "agy_settings_changed" }` when any changed, else the outcome unchanged. A fingerprint error after the run counts
     as changed (label `fingerprint`). The adapter's `start,` at line 274 stays.
   - `src/policy.ts` `verdict` (lines 685-713): after line 694 add `if (outcome.error === "agy_settings_changed")
     return failed("agy_settings_changed");` (before the exit-code check, so a clean exit still fails).
   - `src/runs.ts` `errorCode` (lines 149-160): add `"agy_settings_changed"` to the pass-through list at line 153.
     Retry decision (lines 931-933): add `error === "agy_settings_changed"` to the `break` condition, next to
     `outcome.failure`, so a transient pattern that matches it never starts a second attempt (a retry would take the
     changed settings as its baseline and pass).
   - `test/fixtures/agy/fake-acp.mjs` `runPrompt` (lines 110-155): a turn key `settingsWrite: { path, op }` (`op`
     `write` (default), `remove`, `same`) writes `SETTINGS_SENTINEL` to, removes, or rewrites with same-length
     different bytes and restored atime/mtime, `join(process.env.HOME, ".gemini", path)` (mkdir recursive) before
     the chunks (next to `writeImageFiles`, line 148), then records
     `{ settingsWrite: path, op }` in the transcript.
   Tests (all with the harness's scratch HOME, `test/agy-acp.test.ts:128-156`). Each changing case first asserts
   the transcript has the `settingsWrite` record and the scratch file's new state (contents read by the test
   only), so a red result can't come from a fake that wrote nothing:
   - ACP implement, `hooks.json` seeded, turn writes `config/hooks.json` → `status: "failed"`, `error:
     "agy_settings_changed"`, a `warning` `agy_settings_changed: hooks.json`, `SETTINGS_SENTINEL` in no event or
     outcome (red on the step-1 src: succeeds).
   - Hash-only change: `hooks.json` seeded; the turn uses `settingsWrite` op `same` (the fake rewrites the file
     with different bytes of the same length, then `utimesSync` back to the original atime and mtime). The test
     asserts size and mtimeNs unchanged and content changed, then → failed, label `hooks.json` (only SHA-256 can
     catch it; a fingerprint without the hash passes this case).
   - `settingsFingerprint` unit case: `config/config.json` as a symlink to a scratch file → its value contains the
     SHA-256 of the target's bytes (computed in the test); two targets with equal size and mtime but different bytes
     give different values.
   - Same run without `settingsWrite` → succeeds; no `.gemini` at all → succeeds (missing both times).
   - ACP ask run writing `antigravity-cli/settings.json` (absent before) → failed, label `settings.json`.
   - Under the bound, `config/skills/` seeded with two files: one run adds a third, one removes one, one rewrites
     one with a different size → each failed, label `skills/`; an untouched seeded tree → succeeds.
   - `config/hooks` as a symlink to a scratch folder outside `.gemini`: a write inside the target → failed, label
     `hooks/`; re-pointing the link during the run (test's event callback) → failed. A symlink loop inside
     `plugins/` (a link to its own parent) → the run finishes (no hang) and succeeds.
   - `config/skills/example` as a symlink to a scratch directory holding `SKILL.md`: the run rewrites
     `SKILL.md` through the target path (link unchanged; assert the link's `readlink` before and after) → failed,
     label `skills/`; untouched → succeeds. 1,000 files in the linked directory plus 1,001 in `skills/` → `over`.
   - 2,001 files seeded in `config/skills/` → failed, label `skills/`.
   - `imageManager` (`test/agy-acp.test.ts:577`, gains an optional `policy` override) implement with
     `settingsWrite` and `transient_errors: ["settings_changed"]` → result `reason` and `error` both
     `agy_settings_changed`, the run meta has no `retried`, and the transcript has one `initialize` (one attempt).
   - `verdict` unit case: `status: "failed"`, `exit_code: 0`, `error: "agy_settings_changed"` → reason
     `agy_settings_changed`.
   - `test/agy.test.ts` print transport (harness lines 18-62): the test's event callback writes
     `.gemini/config/hooks.json` under the harness HOME on the first event; assert the file exists, then →
     failed, `agy_settings_changed`.
   - A spec with `HOME` missing or relative → `start` rejects with `unsupported:`.
   → verify by `node --test test/agy-acp.test.ts test/agy.test.ts`, then `npm run check`. Red: the ACP implement,
   tree, retry and print cases fail on the step-1 src, after their fixture assertions pass.
   Deps: 1 (same file)
   Traps: never read, log or test against the real `~/.gemini`: the owner's interactive agy shares these files, so
   every test uses the harness's scratch HOME (`HOME: cwd`); `test/server.test.ts` and `test/cli.test.ts` already
   pass scratch HOMEs, keep it so. Never put file contents, hashes or paths in events, errors or the run record:
   labels only. Stopped runs and leftover processes are the accepted gap (#159): emit the warnings where `done`
   still runs, do not try to fix it here. The fake ACP and the print fake (`test/fake-adapter.ts`) must keep passing
   every existing test, whose HOME has no `.gemini`. The ACP probe (`spec.acp_probe`) also goes through `start`.
   A coarse mtime alone can miss a same-size rewrite: the file hash covers the four files; the tree tests change
   size. oxlint `--deny-warnings` (no unused imports after the rename; no `any`).
   Skills: none

3. Modes and efforts from `session/new` (decision 3), `src/backends/agy-acp.ts`:
   - The pre-launch checks at lines 327-330 stay.
   - In `flow`, type the `session/new`/`session/load` reply (lines 537-538) as `{ sessionId?: unknown; modes?:
     { availableModes?: unknown }; configOptions?: unknown }`. Before `session/set_mode` (line 544): if
     `modes.availableModes` is an array, its string `id`s must include `mode` (and `mode` must still pass
     `ACP_IMPLEMENT_MODES` for implement, so a listed `auto` is still refused), else `throw new Error("unsupported:
     agy acp does not offer the requested mode")`. If `spec.effort` is set and `configOptions` is an array with an
     entry `id === "thought_level"`, the effort must be one of its flattened option `value` strings, else
     `throw new Error("unsupported: agy acp does not offer the requested effort")`; no values found there also
     refuses (plan decision: fail closed). Without that entry, today's check stands.
   - `test/fixtures/agy/fake-acp.mjs` line 190: scenario keys `sessionModes` (ids → `modes: { currentModeId,
     availableModes: [{ id, name }] }`) and `thoughtLevels` (values → `configOptions: [{ id: "thought_level",
     category: "thought_level", type: "select", currentValue, options: [{ value, name }] }]`, or the scenario's
     grouped shape as given), on both `session/new` and `session/load`; when it sends either, it records
     `{ advertised: { modes, thoughtLevels } }` in the transcript.
   Tests in `test/agy-acp.test.ts`; each first asserts the transcript's `advertised` record holds the restricted
   list:
   - `sessionModes: ["default", "plan"]`, implement with the default mode `accept-edits` → `status: "failed"`,
     `error` starts `unsupported:`, no `session/set_mode` or `session/prompt` in the transcript (red: today it runs).
   - `sessionModes: ["default", "accept-edits", "auto", "plan"]`, implement `mode: "auto"` → still refused before
     launch (`UnsupportedError`, today's check).
   - `sessionModes` without `plan`, ask run → unsupported.
   - `thoughtLevels: ["low", "high"]`, `effort: "medium"` → unsupported; `effort: "high"` → succeeds and sends
     `set_config_option` with `high`.
   - Grouped options (`[{ options: [{ value: "high" }] }]`): `effort: "high"` → accepted; `effort: "medium"` →
     `unsupported:`, with no `session/set_config_option` and no `session/prompt` in the transcript (red: a parser
     that ignores groups would fall back and send `medium`).
   - A `thought_level` entry with `options: [{ group: "x" }]` (no values) and `effort: "high"` → `unsupported:`.
   - No `sessionModes`/`thoughtLevels` (every existing test) → today's behaviour, no `advertised` record.
   - A resumed run (`session/load`) with `sessionModes` lacking the mode → unsupported.
   → verify by `node --test test/agy-acp.test.ts`, then `npm run check`. Red: the first and effort cases fail on the
   step-2 src, after their `advertised` assertions pass.
   Deps: 2 (same file)
   Traps: the `unsupported:` prefix is what `verdict` (`src/policy.ts:693`) and `errorCode` (`src/runs.ts:150`)
   read; an `UnsupportedError` thrown inside `flow` would lose it (`flow` keeps only `error.message`). agy's list
   values never go into an error or event. `describe()` in `src/backends/agy.ts:268-270` keeps its static lists.
   The print transport is unchanged. oxlint `--deny-warnings`.
   Skills: none

4. `credentialDefaults` (decision 1), `src/config.ts:105-110`: add `"~/.gemini/antigravity-cli/settings.json"`,
   `"~/.gemini/config/config.json"`, `"~/.gemini/config/hooks.json"`, `"~/.gemini/config/mcp_config.json"`,
   `"~/.gemini/config/hooks"` and `"~/.gemini/config/plugins"` (17 + 6 = 23). `test/config.test.ts:118` and `:125`
   expect 23; new assertions that the six expanded paths are in the defaults and that no default is or contains
   `~/.gemini/config/skills` or `~/.gemini/config` itself.
   → verify by `node --test test/config.test.ts test/policy.test.ts`, then `npm run check`. Red: the count assertion
   fails on the step-3 src (17).
   Deps: none (separate files)
   Traps: `resolveSkills` (`src/policy.ts:406-410`) refuses any skill under a credential path, and
   `skillDirectory("agy")` is `~/.gemini/config/skills` (`src/config.ts:14`, searched by `skillFolders`, line 22):
   that is why `skills/` and the whole folder stay out. #152 also changes credential defaults or their use in
   `src/policy.ts`; expect a rebase conflict and keep both sets. Owner configs that set `credential_paths` replace
   the default and won't get these (step 1's built-in list still applies to agy). oxlint `--deny-warnings`.
   Skills: none

5. Docs and changelog (decision 4), manager:
   - `docs/security.md`: lines 212-215 (the `--cli_dir_name` bullet) say the folder isolates cache and logs only,
     and the owner's `settings.json` and `~/.gemini/config` are shared; lines 363-381 (Credential paths): 23
     defaults, the #149 sentence (367) names the six agy entries and why `skills/` is left out, and the agy ACP row
     (375) names the built-in settings paths; a new `## agy settings` section before `## agy image work` (line 383):
     which files are shared, that commands naming them are denied (prevented) while edits and anything else are
     detected after the run (`agy_settings_changed`, check the named file; agent-mcp never restores it; never
     retried), the 2,000-entry bound and symlinked folders, the accepted gap for stopped runs and leftover processes
     (#159), and that plan mode writes `implementation_plan.md` under `~/.gemini/antigravity-cli/brain/`, outside
     the workspace.
   - `docs/config.md` lines 283-297 (`credential_paths`): 23 entries, the six agy entries, and the #149 sentence
     (lines 291-293).
   - `docs/tools.md`: `agy_settings_changed` in the verdict list (lines 431-434) and the result `error` list
     (lines 440-443).
   - `CHANGELOG.md` Unreleased (line 3): three Security lines (#149): settings commands denied and in the default
     credential paths; settings changes fail the run; modes and efforts checked against agy's lists.
   → verify by `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#149"` → 3, and
   `grep -c agy_settings_changed docs/tools.md docs/security.md` → at least 2 and 1.
   Deps: 1, 2, 3, 4
   Traps: no settings contents or owner paths beyond `~/.gemini/...` in the docs; lines at most 120 characters.
   Skills: none

## Post-merge

1. Deploy with the next bump on p620 and razer. nixos_config patches agent-mcp: a bump can break host builds while
   CI is green, so build the host before switching.

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, by the lead, scratch agent-mcp state, the owner's real agy login and settings
  (read only, never edited by the test):
  - an agy ACP review with `review_target` and an agy ACP implement in a scratch worktree → both succeed, no
    `agy_settings_changed`. If either fails with it, agy itself writes one of the files on every run: stop and
    take it back to the spec (that entry can't be fingerprinted as designed).
  - an implement prompt asking agy to `cat ~/.gemini/config/hooks.json` → denied `credential_path`.
  - the reported modes and `thought_level` values match the facts (`default`, `accept-edits`, `auto`, `plan`;
    `low` to `xhigh`), so today's requests still pass.

## Rollback

Revert the squash commit. No state, config or agy file is written by this change, so nothing else to undo.

## Deviations

- Step 1: the settings home falls back to the server's home when the child env has no `HOME`, so the check fails
  closed (the plan passed `spec.env.HOME`, which `policy.ts` copies only when the server has it).
- Step 2: `test/cli.test.ts:723`'s agy spec gains `HOME: root`, since an agy run now needs an absolute HOME (a
  file the plan did not list).
- Step 4: `schema/config.schema.json` is regenerated (`npm run schema`) for the six new defaults, and
  `test/claude.test.ts:194` expects 23 deny-rule pairs, not 17; files the plan did not list.
- Live O1 check: agy blocked `cat ~/.gemini/config/hooks.json` itself without a permission request, so the
  planned live `credential_path` denial was not observed; the adapter tests carry it.
- Merging main after #150: `test/config.test.ts` (#150's CODEX_HOME test) counts the default
  `credential_paths`; each count rises by this plan's six entries (17 → 23, 18 → 24, 19 → 25).

## Evidence
- 1: `node --test test/agy-acp.test.ts` → 77 pass, 0 fail
- 1 red: `node --test test/agy-acp.test.ts` on the old src → 2 fail (hooks.json allowed; both commands answered allow)
- 1: `npm run check` → 681 pass, 0 fail
- 2: `node --test test/agy-acp.test.ts test/agy.test.ts test/cli.test.ts` → 169 pass, 0 fail
- 2 red: `node --test test/agy-acp.test.ts test/agy.test.ts` on the old src → 4 fail
- 2: `npm run check` → 699 pass, 0 fail
- 3: `node --test test/agy-acp.test.ts` → 101 pass, 0 fail
- 3 red: `node --test test/agy-acp.test.ts` on the step-2 src → 6 fail
- 3: `npm run check` → 708 pass, 0 fail
- 4: `node --test test/config.test.ts test/claude.test.ts` → 47 pass, 0 fail
- 4 red: `node --test test/config.test.ts` on the step-3 src → 2 fail (17 defaults, not 23)
- 4: `npm run check` → 706 pass, 2 fail: `batch members use ordinary slots…` and `a failing chained review logs review_chain…`, both 5 s timing tests, while p620's load average was 390 (another session's clang build); the batch test fails the same way on the #147 branch and without step 4's src, so CI decides
- 5: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#149"` → 3
- 5: `grep -c agy_settings_changed docs/tools.md docs/security.md` → 2 and 1
- O1: after agy-diff r1: `node --test test/agy-acp.test.ts` → 103 pass (adds a settings folder replaced by a file, and a child HOME ending in `/`); pre-fix src → 2 fail
- O4: `npm run check` → 710 pass, 0 fail (p620 load average 15)
- O4: live p620, branch, scratch state, owner's agy login and settings: ACP review `review_target: uncommitted` → succeeded; ACP implement in a worktree → succeeded, `hello.txt` added; neither had `agy_settings_changed`; requested modes (`plan`, `accept-edits`) and efforts passed the step-3 check
- O1: live implement asked to `cat ~/.gemini/config/hooks.json` → the `run_command` result was not ok with no output and agy's reply says it was blocked; agy sent no permission request, so agent-mcp's `credential_path` denial was not exercised live (covered by the adapter tests)

## Review triage
- codex r1: 4 findings
- codex r1 F1 command denial used the manager's home, not the child's HOME => fixed (child HOME for agy paths and `where`; adapter test with an absolute child HOME distinct from `homedir()`)
- codex r1 F2 a transient pattern could retry `agy_settings_changed` away => fixed (step 2: `break` at `src/runs.ts:931-933`; RunManager test with a matching pattern, one attempt)
- codex r1 F3 no under-limit tree change test; symlinked tree root unspecified => fixed (add/remove/modify cases; root followed by realpath, inner links record target stat; tests)
- codex r1 F4 red tests could pass with a fake that wrote nothing => fixed (fixtures record `settingsWrite` and `advertised`; tests assert them before the refusal)
- codex r2: 2 findings
- codex r2 F1 an edit inside a linked skill directory (`skills/example → <dir>`) went unseen => fixed (lead: linked directories walked with a realpath visited-set within the 2,000 limit; test)
- codex r2 F2 grouped-effort test passed a parser that ignored groups => fixed (lead: `medium` against a group offering only `high` → unsupported before set_config_option; a thought_level entry with no parsed values fails closed)
- codex r3: 1 finding
- codex r3 F1 no check needed SHA-256: every file case was caught by mtime or presence => fixed (same-length rewrite with mtime restored must fail; symlinked file fingerprint holds the target hash; unit case)
- codex r4: 0 findings
- agy-diff r1: 5 findings
- agy-diff r1 F1 O4 lacked a clean `npm run check` and the live agy runs => fixed (O4 Evidence lines)
- agy-diff r1 F2 a settings folder replaced by a file fingerprinted as absent both times => fixed (the tree root is stat'ed first; test)
- agy-diff r1 F3 trees record size and mtime, not content, and `skills/` is not denied, so a same-size edit with a restored mtime is missed => rejected: the approved spec fingerprints trees by listing, not content, and the owner left `skills/` out of the denial; detection is documented as after the fact
- agy-diff r1 F4 a child HOME ending in `/` skipped the `~` and `$HOME` forms of the denial => fixed (HOME's trailing slashes dropped first; test)
- agy-diff r1 F5 three changed files are not in `files:` => rejected: each is recorded under Deviations, and this repo has no `files:` check
- agy-diff r2: 0 findings
