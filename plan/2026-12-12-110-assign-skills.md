---
status: draft
issue: 110
spec: spec/2026-12-12-110-assign-skills.md
coders:
  4: codex   # independent: one adapter flag plus its test, passes its own check; the owner wants Codex coding
  5: agy     # independent: docs and repo skills once steps 1-3 fix the names; the owner wants agy coding
tiers:
  1: "standard — new config keys across config, configure and schema, with regression tests"
  2: "heavy — trust boundary: decides which files become a run's instructions"
  3: "heavy — admission and the published tool schema, near agy's size limit and the Nix patch context"
  4: "light — one argv flag and its test in two files"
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
  - src/backends/types.ts
  - src/backends/claude.ts
  - test/config.test.ts
  - test/configure.test.ts
  - test/policy.test.ts
  - test/runs.test.ts
  - test/server.test.ts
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

## Decisions (from the approved spec)

- `run_start` and `run_batch` take `skills`: 1 to 8 unique names, each `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`
  (no `/`, no `..`). Batch members all get the same skills. CLI `run` takes a repeatable `--skill <name>`.
- Config: top-level `skills.folders` (absolute paths, searched in order; default
  `~/.agents/skills`, then `skillDirectory("claude")`, `skillDirectory("codex")`, `skillDirectory("agy")` from
  `src/doctor.ts`; missing folders skipped). `roles.<role>.skills`: names, or `["*"]`; absent = none.
  Adding names, adding `"*"` or adding folders is **loosening**.
- `resolveSkills` in `src/policy.ts`: not in the role's list → `skill_not_allowed`; no
  `<folder>/<name>/SKILL.md` regular file (symlinks followed) in any folder → `skill_unknown`; total over
  65,536 bytes → `skills_too_large`. Same refusal shape as other policy refusals, dry runs included.
- Delivery: an `## Assigned skills` block appended to `spec.instructions` after `roleContract(...)` (text in
  the spec, verbatim). Claude also gets `--add-dir <skill folder>` per skill via `RunSpec.skill_dirs`.
- Record: `meta.skills` and the result's `skills`: `[{ name, path, bytes, sha256 }]`, never the text.
- No skills → `instructions` byte-identical to today.
- A resume is a new request: it gets the skills it names.
- The `handoff`/`second-opinion` skills and the plan template change in nixos_config after release (O7
  post-merge part).

**New finding while planning:** `run_start`'s published declaration is 978 bytes against the 1,000-byte
test cap (`test/server.test.ts:214-218`, agy drops tools above ~1,055 bytes, #17). Step 3 shortens the
`run_start` description from "Start a subagent run; waits up to wait_s for its result." to "Start a
subagent run." (docs/tools.md already explains `wait_s`) and publishes `skills` bare
(`z.array(z.string()).optional()`). The cap stays 1,000.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a request names skills and the run receives them first | test/runs.test.ts instructions test; live nonce runs on claude, codex, agy | pre-merge |
| O2 every caller and backend pair works | live: callers Claude Code, codex exec, agy, each to a different backend and model | pre-merge |
| O3 a delegating run passes skills on | live: Claude worker with allow_delegate and agent-mcp child_mcp starts an ask with the skill | pre-merge |
| O4 only allowed skills from trusted folders | test/policy.test.ts and test/runs.test.ts refusal tests | pre-merge |
| O5 the record lists the skills | test/runs.test.ts meta and result test; test/cli.test.ts runs show | pre-merge |
| O6 no skills, no change | test/runs.test.ts byte-identical instructions test | pre-merge |
| O7 plan template, handoff and second-opinion carry skills | repo skills and docs in the diff now; nixos_config change checked by one handoff naming a skill | post-merge |

## Steps

1. src/config.ts (`role` at line 35, top-level schema at line 140): add `skills: z.array(name).optional()` to
   `role` (each element matching the name regex or `"*"`), and top-level
   `skills: z.strictObject({ folders: z.array(name.refine(isAbsolute)).min(1) }).optional()`.
   src/configure.ts (line 68-76): `skills` per role and `skills.folders` classify like `allowed_models`
   (superset = loosening). Regenerate `schema/config.schema.json` with `npm run schema`.
   Tests: test/config.test.ts (accepts names and `"*"`, rejects `a/b`, `..`, relative folders);
   test/configure.test.ts loosening rows like line 48.
   → verify by `npm run check`.
   Deps: none. Traps: config is strict; an unknown key fails load. Don't touch `~/.config/agent-mcp/config.json`.
2. src/policy.ts (beside `resolveModel`, line 363): `export async function resolveSkills(config, role, names,
   env)` returning `{ text, dirs, record }` or throwing `PolicyError` with the three reasons. Folders: config
   `skills.folders` or the default list. Read each `SKILL.md` with `fs.readFile` after `stat` says regular
   file; sha256 with `node:crypto`. Build the `## Assigned skills` block exactly as the spec shows.
   Tests in test/policy.test.ts with a temp folder: allowed, `"*"`, not allowed, unknown, first folder wins,
   symlinked SKILL.md accepted, directory named SKILL.md refused, over 64 KiB refused, a role without
   `skills` refused.
   → red: the new tests fail before `resolveSkills` exists; verify by `npm run check`.
   Deps: 1. Traps: names never reach a path join without the regex; no `realpath` containment (the owner's
   SKILL.md files are links into the Nix store).
3. src/run-schemas.ts (`runRequestSchema`, line 17; `batchRequestSchema`, line 59): `skills` field, picked
   by batch. `Meta` (line 150) gets `skills?`. src/backends/types.ts: `RunSpec.skill_dirs?: string[]`.
   src/runs.ts: in admission next to `resolveModel` (line 545) call `resolveSkills`; on line 551 append its
   text to `instructions` (unchanged when no skills); add `skill_dirs` to the spec and `skills` to the meta
   (line 576) and to `toResult` (line 1247). src/server.ts: publish `skills: z.array(z.string()).optional()`
   in `startInput` (line 186) and the batch input (line 526); shorten the `run_start` description (line
   517). src/cli.ts: `--skill` repeatable on `run`, printed by `runs show`.
   Tests: test/runs.test.ts (instructions contain the block after the contract; byte-identical without
   skills; meta and result list name/path/bytes/sha256 and never text; dry run refuses `skill_not_allowed`;
   batch members get the skills; a request with `skills` from a `RunManager` at depth 1 behaves the same);
   test/server.test.ts size cap still passes at 1,000; test/cli.test.ts `run --skill` and `runs show`.
   → red: the runs tests fail before wiring; verify by `npm run check`, and record run_start's new byte size.
   Deps: 2. Traps: keep src/runs.ts edits to existing lines or new lines inside admission
   (herdr-observation.patch context near `RunManager.start`); the reply-shape lists at src/server.ts:96 must
   include any new output key; published schemas must stay Gemini-compatible (no `pattern`, no `maxItems`
   beyond what the keyword test allows).
4. src/backends/claude.ts (`start`, near line 143): for each `spec.skill_dirs` entry push `--add-dir <dir>`
   before `--resume`. Add `skill_dirs?: string[]` to `RunSpec` in src/backends/types.ts if step 3 hasn't yet.
   Test in test/claude.test.ts: two dirs → two `--add-dir` pairs; none → no flag.
   → verify by `node --test test/claude.test.ts` and `npm run check`.
   Deps: none (the field is optional). Traps: `--add-dir` takes values; place each pair so no value is
   swallowed by a following flag.
5. docs/tools.md (`skills` on `run_start` and `run_batch`, the three refusals, the record field),
   docs/config.md (`skills.folders`, `roles.<role>.skills`, `"*"`, defaults), docs/security.md (skills are
   instructions; the folder list and allowlist are the guard; `"*"`), CHANGELOG.md (Unreleased entry),
   skills/agent-mcp-delegate/SKILL.md and skills/agent-mcp-review/SKILL.md (how to pass a step's skills).
   → verify by `npm run check`.
   Deps: 1-3 for names. Traps: docs must match the shipped reason names and defaults.
6. Live (manager), after `npm run build`, with an `AGENT_MCP_CONFIG` overlay of the installed config adding a
   temp trusted folder (outside Claude Code's temp folder) with skill `nonce-probe` whose text says to answer
   with a fixed random word and to read `extra.txt` from its folder and quote its first line, and
   `roles.*.skills: ["nonce-probe"]`:
   a. `node dist/cli.js run --skill nonce-probe` on claude, codex and agy (ask, cheap models): each answer
      has the word; note whether each quoted `extra.txt`.
   b. a `codex exec` session and an agy session with this build of agent-mcp as their MCP server each start
      a run on another backend and model with `skills: ["nonce-probe"]`; the child's answer has the word.
   c. a Claude worker with `allow_delegate: true` and agent-mcp in `child_mcp` (overlay) starts an ask with
      the skill; the child's answer has the word.
   d. a request naming a skill outside the role's list is refused with `skill_not_allowed`.
   → record each run id and result in Evidence; if agy can't read `extra.txt`, record a Deviation.
   Deps: 1-5. Traps: probe worktrees outside Claude Code's temp folder; never p510 or razer.

## Post-merge

1. Tell the nixos_config session: bump agent-mcp; add `roles.<role>.skills` to its config; change
   `handoff`, `second-opinion` and the artifact-workflow plan template to carry a step's `Skills:` line.
2. After that deploy, one handoff whose plan step names a skill; tick O7 on #110.

## Tests

`npm run check` → exit 0, all tests pass (499 today plus the new ones). Live checks in step 6.

## Rollback

Revert the merge commit. Configs that set `skills` then fail to load on the old build, so nixos_config
removes its `skills` keys in the same bump that reverts.

## Deviations

None yet.

## Evidence

## Review triage
