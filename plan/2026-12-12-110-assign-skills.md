---
status: approved
issue: 110
spec: spec/2026-12-12-110-assign-skills.md
coders:
  4: codex   # independent: the Claude read rules plus their test, passes its own check; the owner wants Codex coding
  5: agy     # independent: docs and repo skills once steps 1-3 fix the names; the owner wants agy coding
tiers:
  1: "heavy — decides which config changes are reported as loosening, and which folders hold instructions"
  2: "heavy — trust boundary: decides which files become a run's instructions"
  3: "heavy — admission and the published tool schema, near agy's size limit and the Nix patch context"
  4: "heavy — changes a Claude run's permission rules"
  5: "light — documentation and skill text only"
  6: "standard — live checks across three backends and three callers, no code"
reviewers:
  - codex (plan)        # default plan reviewer
  - agy (plan)          # the owner wants agy reviewing on this work
  - codex (diff)        # steps 1-3 and 5: not implemented by Codex
  - agy (diff)          # step 4: implemented by Codex
files:
  - src/config.ts
  - src/configure.ts
  - schema/config.schema.json
  - src/policy.ts
  - src/run-schemas.ts
  - src/runs.ts
  - src/server.ts
  - src/cli.ts
  - src/commands.ts
  - src/doctor.ts
  - src/install.ts
  - src/backends/types.ts
  - src/backends/claude.ts
  - test/config.test.ts
  - test/configure.test.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/fixtures/tool-input-schemas.json
  - test/cli.test.ts
  - test/claude.test.ts
  - docs/tools.md
  - docs/config.md
  - docs/security.md
  - CHANGELOG.md
  - skills/agent-mcp-delegate/SKILL.md
  - skills/agent-mcp-review/SKILL.md
  - plan/2026-12-12-110-assign-skills.md
dependencies: []
---

# Plan: Assign skills to delegated runs, from any manager to any backend

## Decisions (from the approved spec and its amendment)

- `run_start` and `run_batch` take `skills`: 1 to 8 unique names, each `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`
  (no `/`, no `..`). Batch members all get the same skills. CLI `run` takes a repeatable `--skill <name>`.
- Config: top-level `skills.folders` (each `absolutePath` from src/config.ts:9, so `~/` works and is expanded
  like other paths; searched in order). Default when absent: `~/.agents/skills`, then `skillDirectory` for
  claude, codex and agy (moved from src/doctor.ts to src/config.ts to avoid a policy → doctor → policy import
  cycle). Missing folders are skipped. `roles.<role>.skills`: names, or exactly `["*"]` (a `"*"` mixed with
  names is a config error); absent = none.
- Loosening (src/configure.ts): adding role skill names or `"*"`; any change to `skills.folders` other than
  deleting entries while keeping the rest in order (adding, replacing or reordering changes which file wins).
- `resolveSkills` in src/policy.ts. For each name:
  1. not in the role's list → `skill_not_allowed`;
  2. the first folder holding a `<name>` entry decides; none → `skill_unknown`;
  3. `realpath(<folder>/<name>/SKILL.md)` must lie under `realpath(<folder>)` or `/nix/store/`, else
     `skill_untrusted`; missing or unreadable there → `skill_unknown` (no fallback to a later folder);
  4. open it once (`O_RDONLY`, links followed), `handle.stat().isFile()` else `skill_untrusted`, read at most
     65,537 bytes (the src/project.ts:112-127 pattern); bytes are UTF-8 `Buffer` lengths, and the hash is of
     the bytes delivered.
  Total over 65,536 bytes → `skills_too_large`. Refusals have the shape of other policy refusals (a recorded
  `run_id` with `refused: true`; a dry run answers without one).
- Delivery: this block appended to `spec.instructions` after `roleContract(...)`, verbatim:

  ```text
  ## Assigned skills

  The lead assigned these skills for this run. Follow the parts that apply to your task. Skip steps that need an
  interactive user, a manager gate or tools you do not have; your role contract above wins over a skill.

  ### Skill: <name>
  Folder: <absolute folder of the skill>. Read any other file this skill names from there.

  <SKILL.md text>
  ```

- Claude: `RunSpec.skill_dirs` (each skill's folder and, when different, its real folder) become
  `permissions.allow` entries `Read(/<dir>)` and `Read(/<dir>/**)` in the per-run settings.json. No
  `--add-dir`. Deny rules still win.
- Record: `meta.skills` and the result's `skills`: `[{ name, path, bytes, sha256 }]`, never the text.
- No skills → `instructions` byte-identical to today, and no allow rules.
- A resume is a new request: it gets the skills it names.
- `run_start`'s published declaration is 978 bytes against the 1,000-byte cap (test/server.test.ts:214-218;
  agy dropped a tool at ~1,255 bytes, #17). Step 3 shortens its description to "Start a subagent run." and
  publishes `skills` bare (`z.array(z.string()).optional()`): about 995 bytes, measured by Codex. The cap stays.
- The `handoff`/`second-opinion` skills and the plan template change in nixos_config after release.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a request names skills and the run receives them first | test/runs.test.ts instructions test; live nonce runs on claude, codex and agy | pre-merge |
| O2 every caller and backend pair works | live pre-merge: Claude Code and Codex callers on the draft build; agy caller after the deploy | post-merge |
| O3 a delegating run passes skills on | test/runs.test.ts at depth 1 pre-merge; live Claude worker with agent-mcp child_mcp after the deploy | post-merge |
| O4 only allowed skills from trusted folders | test/policy.test.ts refusals incl. untrusted link; live skill_not_allowed | pre-merge |
| O5 the record lists the skills | test/server.test.ts run_status and run_result output; test/cli.test.ts runs show | pre-merge |
| O6 no skills, no change | test/runs.test.ts byte-identical instructions; test/claude.test.ts no allow rules | pre-merge |
| O7 plan template, handoff and second-opinion carry skills | repo skills and docs in the diff; nixos_config change checked by one handoff naming a skill | post-merge |

## Steps

1. src/config.ts: move `skillDirectory` here from src/doctor.ts:43 (re-export or update the imports in
   src/doctor.ts and src/install.ts:9). Add `skills` to `role` (line 35): `z.union([z.tuple([z.literal("*")]),
   z.array(<name regex>)])`, optional. Add top-level `skills: z.strictObject({ folders:
   z.array(absolutePath).min(1) }).optional()` (schema at line 140), with `~` expanded in `loadConfig` like the
   other paths (line 291-303). src/configure.ts: line 68 adds `skills` to the superset rule; line 70 adds
   `"skills"` to the field list; a new rule for `skills.folders` (loosening unless the new list is the old one
   with entries deleted, order kept). `npm run schema`.
   Tests: test/config.test.ts (names, `["*"]`, rejects `["a","*"]`, `a/b`, `..`, relative folders, accepts
   `~/x`); test/configure.test.ts rows: add name, add `"*"`, add folder, reorder folders (all loosening),
   delete a folder (not loosening).
   → verify by `npm run check`.
   Deps: none. Traps: config is strict; never edit `~/.config/agent-mcp/config.json`.
2. src/policy.ts (beside `resolveModel`, line 363): `export async function resolveSkills(config, role, names)`
   returning `{ text, dirs, record }` or throwing `PolicyError` with `skill_not_allowed`, `skill_unknown`,
   `skill_untrusted`, `skills_too_large`, implemented exactly as the Decisions list.
   Tests in test/policy.test.ts with temp folders: allowed; `"*"`; not allowed; unknown; first folder with the
   entry wins and a broken first entry refuses without fallback; SKILL.md linked into another trusted folder
   accepted; linked to a temp file outside the trusted places → `skill_untrusted`; a directory named SKILL.md
   → `skill_untrusted`; exactly 65,536 bytes accepted; one more → `skills_too_large`, also across two skills;
   a role without `skills` refused; the block text matches the Decisions block byte for byte.
   → red: the new tests fail before `resolveSkills` exists; verify by `npm run check`.
   Deps: 1. Traps: the regex check happens before any path join. `/nix/store/` acceptance is by real path prefix.
3. src/run-schemas.ts: `skills` in `runRequestSchema` (line 17), picked by `batchRequestSchema` (line 59);
   `Meta` (line 150) and `RunResult` (line 126) get `skills?`. src/runs.ts: call `resolveSkills` next to
   `resolveModel` (line 545); append its text on line 551 only when there are skills; `skill_dirs` into the
   spec; `skills` into the meta (line 576) and `toResult` (line 1247). src/server.ts: `skills` in `runResult`
   (line 50) and the reply-shape lists (line 96); publish `skills: z.array(z.string()).optional()` in
   `startInput` (line 186) and the batch input (line 526); shorten the `run_start` description (line 517);
   update test/fixtures/tool-input-schemas.json. src/commands.ts: `skill: { type: "string", multiple: true }`
   in `runOnce` (line 112) into the request (line 131); `runs show` (line 412) prints the skills.
   src/cli.ts: the usage line.
   Tests: test/runs.test.ts (block after the contract; byte-identical without skills; meta lists name, path,
   bytes, sha256 and no text; dry run refuses `skill_not_allowed`; batch members get the skills; a `RunManager`
   at depth 1 behaves the same; a resume request with no `skills` gets none); test/server.test.ts (cap 1,000
   still passes; `run_status` until terminal and `run_result` carry `skills` and validate against the output
   schemas); test/cli.test.ts (`run --skill a --skill b`, `runs show`).
   → red: the runs tests fail before wiring; verify by `npm run check`, then
   `git apply --check ~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch` (read-only) and record
   run_start's byte size.
   Deps: 2, 4. Traps: the patch has a hunk at the `Meta` initializer in src/runs.ts; if `git apply --check`
   fails, tell the nixos_config session in the PR rather than reshaping the code. Published schemas stay
   Gemini-compatible (the keyword test).
4. src/backends/types.ts: `RunSpec.skill_dirs?: string[]`. src/backends/claude.ts `settings(spec)` (line
   117-127): add `permissions.allow` with `Read(/<dir>)` and `Read(/<dir>/**)` per entry, beside the existing
   `deny`. Test in test/claude.test.ts: two dirs → four allow entries and the deny list unchanged; none → no
   `allow` key; no `--add-dir` in argv.
   → verify by `node --test test/claude.test.ts` and `npm run check`.
   Deps: none. Traps: the `//` absolute form (#88); `permissions` must merge allow and deny in one object.
5. docs/tools.md (`skills` on `run_start` and `run_batch`, the four refusals, the record field),
   docs/config.md (`skills.folders`, `roles.<role>.skills`, `["*"]`, defaults, what counts as loosening),
   docs/security.md (skills are instructions; trusted folders, `/nix/store` links, the allowlist and read-only
   folder access are the guard), CHANGELOG.md (Unreleased), skills/agent-mcp-delegate/SKILL.md and
   skills/agent-mcp-review/SKILL.md (how to pass a step's skills).
   → verify by `npm run check`.
   Deps: 1-4. Traps: docs must match the shipped reason names and defaults.
6. Live (manager), after `npm run build`. An `AGENT_MCP_CONFIG` overlay of the installed config adds a trusted
   folder outside Claude Code's temp folder holding skill `nonce-probe` (text: answer with a fixed random
   word, then read `extra.txt` from the skill folder and quote its first line) and `roles.*.skills:
   ["nonce-probe"]`. No user config file is edited.
   a. A Claude Code caller: `claude -p --strict-mcp-config --mcp-config <json>` whose server runs
      `node dist/cli.js serve` with the overlay, asked to call `run_start` with `skills: ["nonce-probe"]` on
      codex, then on agy. A Codex caller: `codex exec -c mcp_servers.probe...` the same way, starting a claude
      run. Each child answer has the word and quotes `extra.txt`; record any that can't read it as a Deviation.
   b. A Claude `implement` run with the skill in a linked worktree: it reads `extra.txt`; asked to append a
      line to it, the edit is denied and the file is unchanged.
   c. A request naming a skill outside the role's list is refused with `skill_not_allowed`.
   → record run ids and results in Evidence.
   Deps: 1-5. Traps: probe worktrees outside Claude Code's temp folder; never p510 or razer.

## Post-merge

1. Tell the nixos_config session: bump agent-mcp (check herdr-observation.patch); add `roles.<role>.skills`;
   change `handoff`, `second-opinion` and the artifact-workflow plan template to carry a step's `Skills:` line.
2. After that deploy, on p620: an agy session calls `run_start` with a skill on another backend (O2); a Claude
   worker with `allow_delegate` and agent-mcp in `child_mcp` starts an ask with a skill (O3); one handoff whose
   plan step names a skill (O7). Tick each on #110.

## Tests

`npm run check` → exit 0, all tests pass (499 today plus the new ones). Live checks in step 6.

## Rollback

Revert the merge commit. Configs that set `skills` then fail to load on the old build, so nixos_config
removes its `skills` keys in the same bump that reverts.

## Deviations

- Step 1 also adds the `skills` entries to docs/config.md (059b879): test/package.test.ts requires the config reference to name every schema key. Step 5 extends them.

- Step 2: `resolveSkills` takes the folder list as a fourth argument (the caller passes `skillFolders(config, env)`), because a value import of config.ts from policy.ts breaks the follow CLI, which must not load config (test "the follow CLI skips config"). (bd64f1e)
- Step 3: herdr-observation.patch (nixos_config) no longer applies: one hunk uses run_start's description line as context, and the plan shortens that line to keep run_start under agy's size budget. As the plan's trap says, the code stays as planned and nixos_config refreshes that one context line in its bump. (203dc70)
- Step 3: the new CLI test sits before the dry-run state test, not at the end of test/cli.test.ts, because the patch appends there. The depth-1 case sets AGENT_MCP_DEPTH for one request in the runs test. (203dc70)
- Step 6 finding, fixed in db229dd: Claude's per-run settings also deny `Edit` and `Write` on every assigned skill folder. Read-only allow rules add no edit right, but the owner's worker role runs in bypassPermissions, where an edit outside the worktree is allowed unless denied; the live check rewrote extra.txt. A skill folder holds instructions for later runs, so this narrows the run. Shell commands are not covered by these rules, the same limit as for credential paths.
- Step 6 finding, not fixed: Codex `gpt-6-luna` at low effort ignored the skill in two runs although it was recorded and delivered; `gpt-6.2-sol` followed it. Assign skills to runs on standard models or above, or the light Codex tier may skip them.
- Diff review fixes (1d68be1) refine three decisions: (1) only removing `skills.folders` entries from the end is safe, since dropping a middle folder can let a later copy win; replacing `["*"]` with names is safe; (2) the skill folder and SKILL.md, and their real paths, must be trusted and outside every credential path, and Claude's read rules cover the folder, its real folder, and a store copy only when that copy is a folder named after the skill (never the store itself); (3) the opened file is checked again (Linux `/proc/self/fd`, else device and inode), an unsearchable folder refuses, and malformed UTF-8 is refused.

## Evidence

- 4: `npm run check` → exit 0, 502 tests, 502 pass, 0 fail (69354d0; implemented by Codex run 801ecce6, checked by the manager)
- 4 red: `node --test --test-name-pattern="Claude allows Read" test/claude.test.ts` with the new test on the code before step 4 → 0 pass, 1 fail: "Claude allows Read on assigned skill directories alongside credential denials"
- 2: `npm run check` → exit 0, 503 tests, 503 pass, 0 fail (bd64f1e)
- 2 red: `node --test --test-name-pattern=resolveSkills test/policy.test.ts` before the implementation → SyntaxError: the requested module '../src/policy.ts' does not provide an export named 'resolveSkills'; 0 pass, 1 fail
- 3: `npm run check` → exit 0, 506 tests, 506 pass, 0 fail (203dc70)
- 3 red: `node --test --test-isolation=none --test-name-pattern="assigned skills reach" test/runs.test.ts` with the new test on the code before step 3 → 0 pass, 1 fail: "assigned skills reach the run's instructions and record, and nothing changes without them (#110)"
- 3: run_start's published declaration (description + input schema, the formula at test/server.test.ts:216) → 995 bytes; run_batch → 607 bytes (203dc70)
- 3: `git apply --check ~/.config/nixos/pkgs/agent-mcp/herdr-observation.patch` → "patch failed: src/server.ts:515" only: its context line is run_start's description, which this step shortens (203dc70)
- O1: test/runs.test.ts "assigned skills reach the run's instructions and record"
- O4: test/policy.test.ts "resolveSkills admits only allowed skills"; test/server.test.ts and test/cli.test.ts skill_not_allowed refusals
- O5: test/server.test.ts "skills travel through run_start, run_batch, run_status and run_result"; test/cli.test.ts runs show lists skills
- O6: test/runs.test.ts no-skills instructions equal roleContract; test/claude.test.ts no allow rules without skill_dirs
- 5: `npm run check` → exit 0, 506 tests, 506 pass, 0 fail (199e6ac; implemented by agy run 4798bb9f, two wording fixes by the manager)
- O7: skills/agent-mcp-delegate/SKILL.md; skills/agent-mcp-review/SKILL.md (repo part; the nixos_config part is post-merge)
- 6: `AGENT_MCP_CONFIG=<overlay> node dist/cli.js run --dry-run --kind ask --backend codex --skill other-skill` → admitted false, reason skill_not_allowed; with `--skill nonce-probe` → admitted true
- 6: Claude Code caller (`claude -p --strict-mcp-config --mcp-config <draft build>`, haiku) → codex run 629c9c86 and agy run 9c51a776 both succeeded with result.skills naming nonce-probe (219 bytes, sha256 e5eb19ba…); agy's answer starts with the nonce and quotes extra.txt's first line
- 6: Codex caller (`codex exec -c mcp_servers.probe…` on the draft build) → claude explorer ask run 7b51ec1d (haiku, plan mode) succeeded; answer starts with the nonce and quotes extra.txt, so the Read allow rule works in plan mode
- 6: codex runs direct: gpt-6.2-sol run 4132c684 → answer has the nonce and extra.txt's line; gpt-6-luna at low effort runs 629c9c86 and dfdfb15a → skill recorded but the answer ignored it (finding: the lightest Codex model does not follow developer instructions)
- 6: Claude implement run in a linked worktree, acceptEdits overlay (run c5cb9742) → read extra.txt; Edit of extra.txt denied; file unchanged; probe.txt in the worktree written
- 6: the same with the owner's worker config, bypassPermissions (run f4f22d7a) → Edit of extra.txt ALLOWED, file changed (restored); fixed in db229dd; rerun e7ee6ac4 → "File is in a directory that is denied by your permission settings", file unchanged
- 6: `npm run check` after the fix → exit 0, 506 tests, 506 pass, 0 fail (db229dd)
- O1: runs 9c51a776, 7b51ec1d, 4132c684
- O2: pre-merge part: runs 629c9c86, 9c51a776 (Claude Code caller), 7b51ec1d (Codex caller)
- O4: dry run skill_not_allowed above
- 3: `npm run check` after the diff review fixes → exit 0, 506 tests, 506 pass, 0 fail (1d68be1)
- 2: `node <scratch script> resolveSkills` on the owner's real folders → handoff and second-opinion resolve from ~/.agents/skills (8794 and 11171 bytes); nixos-secrets resolves with its folder and its store copy folder as read dirs, not /nix/store (1d68be1)
- 6: live rerun after the diff review fixes, run ae5279ec (claude explorer ask, haiku) → answer starts with the nonce and quotes extra.txt; meta.skills names nonce-probe
- 3: `npm run check` after merging main (#109) → exit 0, 507 tests, 507 pass, 0 fail (3a2459c)
- 1: `npm run check` → exit 0, 501 tests, 501 pass, 0 fail (059b879)

## Review triage

- codex-plan r1: 9 findings
- codex-plan r1 F1 [blocker] SKILL.md links are followed to any target => fixed (c402590)
- codex-plan r1 F2 [blocker] Claude --add-dir grants edit rights and loads nested skills => fixed (c402590)
- codex-plan r1 F3 step 3 misses src/commands.ts and the tool-input-schemas fixture => fixed (3dfa6b2)
- codex-plan r1 F4 folder reordering changes the winning file without a loosening flag; mixed "*" accepted => fixed (3dfa6b2)
- codex-plan r1 F5 stat then readFile reads unbounded and can race; no rule for an unreadable first match => fixed (3dfa6b2)
- codex-plan r1 F6 live checks bypass MCP callers and don't require the extra file read; child env lacks the overlay => fixed (3dfa6b2)
- codex-plan r1 F7 no public-interface check for run_status and run_result skills => fixed (3dfa6b2)
- codex-plan r1 F8 herdr-observation.patch touches the Meta initializer => fixed (3dfa6b2)
- codex-plan r1 F9 skill_dirs owned by two steps; steps 1 and 4 should be heavy => fixed (3dfa6b2)
- agy-plan r1: 7 findings
- agy-plan r1 F1 [blocker] --add-dir widens implement runs; use read-only allow rules => fixed (c402590)
- agy-plan r1 F2 [blocker] src/commands.ts and the schema fixture missing => fixed (3dfa6b2)
- agy-plan r1 F3 [blocker] RunResult and server runResult lack skills, output validation fails => fixed (3dfa6b2)
- agy-plan r1 F4 child env strips AGENT_MCP_CONFIG; CLI is not an MCP caller => fixed (3dfa6b2)
- agy-plan r1 F5 unbounded read, skillDirectory import cycle, folders reject ~/ => fixed (3dfa6b2)
- agy-plan r1 F6 steps 3 and 4 both edit RunSpec; configure field list lacks skills => fixed (3dfa6b2)
- agy-plan r1 F7 spec says refusals have no run_id; code records one => fixed (c402590)
- agy-diff r1: 0 findings
- codex-diff r1: 9 findings
- codex-diff r1 F1 [blocker] trust is checked on the path, not on the opened file => fixed (1d68be1)
- codex-diff r1 F2 [blocker] skill dirs come from dirname(SKILL.md), which can be /nix/store or an untrusted real folder => fixed (1d68be1)
- codex-diff r1 F3 [blocker] relative CODEX_HOME or CLAUDE_CONFIG_DIR make relative trusted folders => fixed (1d68be1)
- codex-diff r1 F4 [blocker] a skill inside a credential path is delivered by the parent => fixed (1d68be1)
- codex-diff r1 F5 removing a middle folder can change which copy wins without a loosening flag => fixed (1d68be1)
- codex-diff r1 F6 an unsearchable folder falls through to a later folder => fixed (1d68be1)
- codex-diff r1 F7 malformed UTF-8 is replaced, so delivered text differs from the counted and hashed bytes => fixed (1d68be1)
- codex-diff r1 F8 ["*"] to a list of names is reported as loosening => fixed (1d68be1)
- codex-diff r1 F9 the published skill record schema leaves bytes optional => fixed (1d68be1)
