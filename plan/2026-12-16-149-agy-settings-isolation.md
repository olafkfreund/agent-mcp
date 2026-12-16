---
status: draft
issue: 149
spec: spec/2026-12-16-149-agy-settings-isolation.md
coders:
  1: codex   # owner's split: Codex implements agy-side fixes
  2: codex   # owner's split: Codex implements agy-side fixes
  3: codex   # owner's split: Codex implements agy-side fixes
  4: codex   # owner's split: Codex implements agy-side fixes (blocked by open question Q1)
tiers:
  1: "heavy — security: built-in command denial for agy's settings paths, regardless of size"
  2: "heavy — security: settings tamper detection over files that sit next to secrets; content must never be recorded"
  3: "heavy — security gate: the agy mode decides whether agy asks before commands"
  4: "heavy — security defaults for every backend; touches skill trust (open question Q1)"
  5: "light — docs and changelog only, two checks by grep"
reviewers:
  - codex    # plan review (team policy)
  - agy      # diff review: Codex implements; agy knows its own settings
files:
  - src/backends/agy-acp.ts
  - src/backends/agy.ts            # step 2: before/after check around both transports
  - src/policy.ts                  # step 2: verdict reason
  - src/runs.ts                    # step 2: result error code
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

1. **Commands (O1):** for agy implement runs, `answerPermission` always adds `~/.gemini/config` and
   `~/.gemini/antigravity-cli/settings.json` to the credential paths it checks. They are built in, so
   `credential_paths: []` can't turn them off. A command naming them (expanded, `~`, `$HOME`, `${HOME}`, quoted
   forms, as `namesCredential` matches today) is denied with reason `credential_path`. `credentialDefaults`
   (`src/config.ts:105`) also gains both, so Claude and Codex runs protect them too (blocked: open question Q1).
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

Rejected (spec): a fresh `--cli_dir_name` per run (cache and logs only); resetting settings before read-only runs
(changes the owner's agy); `--gemini-dir` per run (loses the login and MCP servers).

Plan decisions where the spec leaves a choice:

- The before/after check wraps the adapter's `start` in `src/backends/agy.ts`, so ACP and print runs both get it,
  and the ACP probe too: "every agy run of any kind".
- The settings paths are taken from the child's `spec.env.HOME` for the fingerprint (agy reads its own HOME) and
  from `answerPermission`'s `home` (default `homedir()`) for commands, the home the `~` forms are matched against.
  A run whose `spec.env.HOME` is unset or not absolute is refused before launch with `unsupported:`; without it
  agy's settings location is unknown.
- The four files are read through symlinks (home-manager links them into the store) and hashed only when the target
  is a regular file of at most 16 MiB; a larger file counts as changed, a non-regular one records its type only,
  so a FIFO can't hang the check. Trees are walked with `lstat` without following symlinks (a symlink records its
  `readlink` text), so a link into the Nix store or a loop can't blow the bound.
- A read error other than `ENOENT`/`ENOTDIR` records its error code, so an entry made unreadable during a run
  counts as changed while one unreadable both times does not.
- The changed labels go out as one `warning` event each, `agy_settings_changed: <label>`; the outcome becomes
  `status: "failed"`, `error: "agy_settings_changed"`. `verdict` maps that error to the reason and `errorCode`
  passes it through as the result's `error`.
- Mode and effort lists are also checked after `session/load`, when present: a resumed session must not skip the
  check. `thought_level` values are `configOptions[].options[].value` strings, one level of
  `{ options: [...] }` groups flattened (ACP's select-option shape); no string values means no list.
- A refusal from the lists is `Error("unsupported: ...")` inside the flow (as `agy-acp.ts:535` does), with fixed
  text: agy's lists never reach an error or event.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 an implement command naming agy's settings is denied as credential_path | agy-acp.test.ts answerPermission and adapter tests, red first, also with credential_paths [] | pre-merge |
| O2 a change to agy's settings during a run fails it with agy_settings_changed | agy-acp.test.ts fake HOME (ACP edit, ask run, created file, over bound) and RunManager reason; agy.test.ts print case | pre-merge |
| O3 effort and mode are checked against session/new, falling back to today's lists | agy-acp.test.ts fake session/new without accept-edits, without an effort value, without lists | pre-merge |
| O4 npm run check passes; live agy review and implement on p620 still work | `npm run check`; lead's live runs in Tests | pre-merge |

## Steps

1. Built-in command denial (decision 1, first half), `src/backends/agy-acp.ts`:
   - Next to `namesCredential` (lines 99-109): export `agySettingsPaths(home: string): string[]` returning
     `join(home, ".gemini", "config")` and `join(home, ".gemini", "antigravity-cli", "settings.json")`.
   - `answerPermission` implement branch (lines 153-157): check `namesCredential(line, [...credentialPaths,
     ...agySettingsPaths(home)], home)`; reason stays `credential_path`. Review and ask still deny every command.
   - `acpDenial` (lines 112-120): its ctx `credentialPaths` (line 116) adds `agySettingsPaths(homedir())`, so the
     denial's `where` is `credential` for these commands too.
   Tests in `test/agy-acp.test.ts`, next to the #88 test at lines 290-307:
   - `answerPermission("implement", ...)` with `home = "/home/u"` and `credentialPaths = []`: `cat
     ~/.gemini/config/hooks.json`, `cat $HOME/.gemini/antigravity-cli/settings.json`, `cat "${HOME}"/.gemini/config/x`
     and `cp x /home/u/.gemini/config/hooks/` → denied, reason `credential_path`; `ls ~/.gemini/antigravity-cli/brain`
     and `cat README.md` → allowed.
   - Adapter: harness implement run with `credential_paths: []` and a permission for `cat ~/.gemini/config/MARKER`
     → `denied_actions` `["run_command"]`, a `permission_denied` event with `reason: "credential_path"` and
     `where: "credential"`, and `MARKER` in no event or outcome.
   - The existing line 306 assertion (`~/.ssh` allowed without credential paths) stays green.
   → verify by `node --test test/agy-acp.test.ts`, then `npm run check`. Red: the new answerPermission cases fail
   on the current src (the command is allowed).
   Deps: none
   Traps: `namesCredential` is a substring match, so `~/.gemini/configX` is denied too (accepted overdenial); do not
   widen the list to `~/.gemini` (that holds `antigravity-cli/brain`, which agy writes in plan mode). The print
   transport has no permission hook: no change there. Never put command text in events (existing #123 rule).
   #152 (not merged) changes credential handling in `src/policy.ts` (`resolveReadDirs`): keep this step inside
   `agy-acp.ts`. oxlint `--deny-warnings`.
   Skills: none

2. Settings fingerprint around every agy run (decision 2):
   - `src/backends/agy-acp.ts`, below `agySettingsPaths`: export `settingsFingerprint(home: string):
     Promise<Map<string, string>>` keyed by the fixed labels `settings.json`, `config.json`, `hooks.json`,
     `mcp_config.json`, `hooks/`, `plugins/`, `skills/`, and `settingsChanges(before, after): string[]` returning the
     labels whose values differ or are the over-bound marker in either. File value: `absent`, `error:<code>`,
     `type:<kind>`, `over`, or `size:mtimeNs:sha256` (plan decisions above). Tree value: sorted
     `relative path, type, size, mtimeNs[, readlink]` lines, `absent` when the folder is missing, `over` past 2,000
     entries (stop walking there). Use `node:crypto` `createHash("sha256")`; keep every value in memory only.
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
   - `test/fixtures/agy/fake-acp.mjs` `runPrompt` (lines 110-155): a turn key `settingsWrite: "<path under
     .gemini>"` writes `SETTINGS_SENTINEL` to `join(process.env.HOME, ".gemini", path)` (mkdir recursive) before
     the chunks (next to `writeImageFiles`, line 148).
   Tests (all with the harness's scratch HOME, `test/agy-acp.test.ts:128-156`, which is the run's cwd):
   - ACP implement, turn `settingsWrite: "config/hooks.json"` with `hooks.json` seeded before start →
     `status: "failed"`, `error: "agy_settings_changed"`, a `warning` `agy_settings_changed: hooks.json`, and
     `SETTINGS_SENTINEL` in no event or outcome (red on the current src: succeeds).
   - Same run without `settingsWrite` → succeeds; no `.gemini` at all → succeeds (missing both times).
   - ACP ask run writing `antigravity-cli/settings.json` (absent before) → failed, label `settings.json`.
   - 2,001 files seeded in `.gemini/config/skills/` → failed, label `skills/`; a symlink loop in `plugins/` →
     the run finishes (no hang).
   - `imageManager` (`test/agy-acp.test.ts:577`) implement with `settingsWrite` → result `reason` and `error` both
     `agy_settings_changed`.
   - `verdict` unit case: an outcome with `status: "failed"`, `exit_code: 0`, `error: "agy_settings_changed"` →
     reason `agy_settings_changed`.
   - `test/agy.test.ts` print transport (harness lines 18-62): the test's event callback writes
     `.gemini/config/hooks.json` under the harness HOME on the first event → failed, `agy_settings_changed`.
   - A spec with `HOME` missing → `start` rejects with `unsupported:`.
   → verify by `node --test test/agy-acp.test.ts test/agy.test.ts`, then `npm run check`. Red: the ACP implement
   and print cases fail on the step-1 src.
   Deps: 1 (same file)
   Traps: never read, log or test against the real `~/.gemini`: the owner's interactive agy shares these files, so
   every test uses the harness's scratch HOME (`HOME: cwd`); `test/server.test.ts` and `test/cli.test.ts` already
   pass scratch HOMEs, keep it so. Never put file contents, hashes or paths in events, errors or the run record:
   labels only. On a stop (cancel, timeout) `src/runs.ts:918-921` and `:996` replace the outcome, so the after-check
   only emits its warnings there (open question Q2). The fake ACP and the print fake (`test/fake-adapter.ts`) must
   keep passing every existing test, whose HOME has no `.gemini`. The ACP probe (`spec.acp_probe`) also goes through
   `start`. oxlint `--deny-warnings` (no unused imports after the rename; no `any`).
   Skills: none

3. Modes and efforts from `session/new` (decision 3), `src/backends/agy-acp.ts`:
   - The pre-launch checks at lines 327-330 stay.
   - In `flow`, type the `session/new`/`session/load` reply (lines 537-538) as `{ sessionId?: unknown; modes?:
     { availableModes?: unknown }; configOptions?: unknown }`. Before `session/set_mode` (line 544): if
     `modes.availableModes` is an array, its string `id`s must include `mode` (and `mode` must still pass
     `ACP_IMPLEMENT_MODES` for implement, so a listed `auto` is still refused), else `throw new Error("unsupported:
     agy acp does not offer the requested mode")`. If `spec.effort` is set and `configOptions` is an array with an
     entry `id === "thought_level"` whose flattened option `value` strings are non-empty, the effort must be one of
     them, else `throw new Error("unsupported: agy acp does not offer the requested effort")`.
   - `test/fixtures/agy/fake-acp.mjs` line 190: scenario keys `sessionModes` (ids → `modes: { currentModeId,
     availableModes: [{ id, name }] }`) and `thoughtLevels` (values → `configOptions: [{ id: "thought_level",
     category: "thought_level", type: "select", currentValue, options: [{ value, name }] }]`), on both `session/new`
     and `session/load`.
   Tests in `test/agy-acp.test.ts`:
   - `sessionModes: ["default", "plan"]`, implement with the default mode `accept-edits` → `status: "failed"`,
     `error` starts `unsupported:`, no `session/set_mode` or `session/prompt` in the transcript (red: today it runs).
   - `sessionModes: ["default", "accept-edits", "auto", "plan"]`, implement `mode: "auto"` → still refused before
     launch (`UnsupportedError`, today's check).
   - `sessionModes` without `plan`, ask run → unsupported.
   - `thoughtLevels: ["low", "high"]`, `effort: "medium"` → unsupported; `effort: "high"` → succeeds and sends
     `set_config_option` with `high`; grouped options (`[{ options: [{ value: "high" }] }]`) → `high` accepted.
   - No `sessionModes`/`thoughtLevels` (every existing test) → today's behaviour.
   - A resumed run (`session/load`) with `sessionModes` lacking the mode → unsupported.
   → verify by `node --test test/agy-acp.test.ts`, then `npm run check`. Red: the first case fails on the step-2 src.
   Deps: 2 (same file)
   Traps: the `unsupported:` prefix is what `verdict` (`src/policy.ts:693`) and `errorCode` (`src/runs.ts:150`)
   read; an `UnsupportedError` thrown inside `flow` would lose it (`flow` keeps only `error.message`). agy's list
   values never go into an error or event. `describe()` in `src/backends/agy.ts:268-270` keeps its static lists.
   The print transport is unchanged. oxlint `--deny-warnings`.
   Skills: none

4. `credentialDefaults` (decision 1, second half). **Blocked by open question Q1**; do not start until the lead
   answers. As the spec reads: `src/config.ts:105-110` gains `"~/.gemini/config"` and
   `"~/.gemini/antigravity-cli/settings.json"`; `test/config.test.ts:118` and `:125` expect 19; a new assertion
   that both expanded paths are in the defaults.
   → verify by `node --test test/config.test.ts`, then `npm run check`. Red: the count assertion fails on the
   step-3 src.
   Deps: none (separate files), but after Q1
   Traps: `resolveSkills` (`src/policy.ts:406-410`) refuses any skill under a credential path, and
   `skillDirectory("agy")` is `~/.gemini/config/skills` (`src/config.ts:14`, searched by `skillFolders`, line 22):
   see Q1. #152 also changes credential defaults or their use in `src/policy.ts`; expect a rebase conflict and keep
   both sets. Adding defaults is a config "safe" change, but existing owner configs that set `credential_paths`
   replace the default and won't get them (the built-in agy list in step 1 still applies to agy).
   Skills: none

5. Docs and changelog (decision 4), manager:
   - `docs/security.md`: lines 212-215 (the `--cli_dir_name` bullet) say the folder isolates cache and logs only,
     and the owner's `settings.json` and `~/.gemini/config` are shared; lines 363-381 (Credential paths): the count
     and the #149 sentence (367) per step 4's outcome, and the agy ACP row (375) names the built-in settings paths;
     a new `## agy settings` section before `## agy image work` (line 383): which files are shared, that commands
     naming them are denied (prevented) while edits and anything else are detected after the run
     (`agy_settings_changed`, check the named file; agent-mcp never restores it), the 2,000-entry bound, that a
     stopped run and a process left after exit are not checked (per Q2), and that plan mode writes
     `implementation_plan.md` under `~/.gemini/antigravity-cli/brain/`, outside the workspace.
   - `docs/config.md` lines 283-297 (`credential_paths`): the count and the #149 sentence (lines 291-293).
   - `docs/tools.md`: `agy_settings_changed` in the verdict list (lines 431-434) and the result `error` list
     (lines 440-443).
   - `CHANGELOG.md` Unreleased (line 3): three Security lines (#149): settings commands denied; settings changes
     fail the run; modes and efforts checked against agy's lists.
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

None yet.

## Evidence

## Review triage

## Open questions for the lead

- **Q1 (spec decision 1 conflicts with skills).** Adding `~/.gemini/config` to `credentialDefaults` makes every
  skill in agy's default skill folder `~/.gemini/config/skills` untrusted: `resolveSkills` refuses a skill path
  inside any credential path (`src/policy.ts:406-410`), and `skillFolders` searches that folder by default
  (`src/config.ts:14`, `:22`). Any role skill found only there would fail with `skill_untrusted`. Options:
  (a) defaults gain only `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/{config.json,hooks.json,
  mcp_config.json}` and `~/.gemini/config/{hooks,plugins}`, leaving `skills/` (step 1's built-in agy list keeps the
  whole folder; the fingerprint still covers `skills/`); (b) as the spec says, accepting that agy-folder skills
  stop working unless also in `~/.agents/skills` or another trusted folder. Step 4 waits for the answer.
- **Q2 (cancelled runs and leftovers).** On a cancel or timeout, `src/runs.ts:918-921` and `:996` replace the
  adapter's outcome, and a process agy leaves in its group is stopped only after `done` (`src/runs.ts:942-946`).
  So a change made by a stopped run, or by a leftover process after the after-check, is not reported in the result,
  and the next run's before-fingerprint already includes it. The plan emits the warnings where it can and documents
  the gap. Closing it would need the after-check in `RunManager` after `stopGroup` (a backend hook), which the spec
  does not describe: accept the gap, or reopen the spec?
