---
status: approved
issue: 150
spec: spec/2026-12-16-150-codex-home-login.md
coders:
  1: agy     # another provider named: owner's split, agy implements Codex-side fixes
  2: agy     # another provider named: owner's split, agy implements Codex-side fixes
tiers:
  1: "heavy — credential protection (security) in config, admission and skill trust, with config and manager tests"
  2: "standard — doctor-only reorder for Codex, no secret read or written, fake-CLI regression test"
  3: "light — changelog and one docs sentence"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implemented steps 1 and 2, so another provider reviews
files:
  - src/config.ts
  - src/runs.ts
  - src/doctor.ts
  - test/config.test.ts
  - test/runs.test.ts
  - test/cli.test.ts
  - docs/config.md        # step 3: the default list now names the CODEX_HOME login
  - CHANGELOG.md
  - plan/2026-12-16-150-codex-home-login.md
dependencies: []
---

# Plan: relocated CODEX_HOME and the doctor login probe

Approved decisions (spec): (1) when the default `credential_paths` list applies (the key is absent from every
config file) and `CODEX_HOME` is set, `<CODEX_HOME>/auth.json` is protected next to `~/.codex/auth.json`;
both stay. An absolute `CODEX_HOME` is used as is; a relative one is resolved against the run's `cwd`, where
Codex starts. An explicit list, and `[]`, are unchanged. (2) doctor runs `codex login status` (unforced, as
today) before Codex's `probe()` and `describe()`, which both start an app-server with
`-c forced_login_method=chatgpt`. If the login is an API key, signed out, or anything other than a ChatGPT
login, doctor reports that and skips the forced probe and the model listing for Codex; a ChatGPT login
proceeds as today. (3) `CHANGELOG.md` gets a Security and a Fixed line. Rejected: `account/read` over an
unforced app-server (more code, same answer); replacing `~/.codex/auth.json` (a shell-only `CODEX_HOME`
would lose protection). On today's hosts (no `CODEX_HOME`, ChatGPT login) nothing changes. Subscription login
only (#1831); never an API key.

Plan decisions, where the spec leaves a choice (revised after codex r1, lead decisions 1-5):

- Which `CODEX_HOME` (lead 1): every value a child can receive, plus the server's own, deduped. `childEnv`
  (`src/policy.ts:539-556`) copies `CODEX_HOME` only from the server environment (line 549) and then, for
  implement runs, applies `config.policy.coder_markers[backend]` (line 553), which may set a different one.
  So the candidate homes `v` are {server `CODEX_HOME`, each `coder_markers[*].CODEX_HOME`}, non-empty values
  only, trailing slashes dropped, deduped (one exported helper, `codexHomes(config, env)` in `src/config.ts`,
  used at load and at admission). Every run protects all of them: the set is fixed by the config and the
  server environment and covers each child's actual value; a Codex login is a secret for any backend's child.
- "Default applies" is read from the merged raw config in `loadConfig` (`Object.hasOwn(raw.policy,
  "credential_paths")`): the parsed config cannot tell a default from an explicit copy of it. The decision is
  carried to admission as `config.generated_credentials` (r3), set only when the default applies.
- Explicit lists (spec, stricter than lead r3 decision 2): the spec adds the entry only "when the default list
  applies", so an explicit `credential_paths` gets no generated entry at all and reaches every run exactly as
  written; no resolved-form comparison is needed.
- Entry shape (r2, lead): built the way Codex opens it, never through `join`/`resolve`, which drop `..` before
  symlinks resolve. At load the entry is the string `` `${v}/auth.json` ``, unnormalised.
- Resolution (lead 2, 3; r2, r3, r5): in `runs.ts`, before `read_dirs` admission and skills load,
  each `generated_credentials` entry is
  resolved: `dir` = `v` if absolute, else `` `${cwd}/${v}` `` (plain prefix, run's final
  cwd); then the nearest existing ancestor of `dir` (found by repeated `dirname`, which does not normalise
  `..`) is passed to `realpath`, and the remaining segments are appended as written, then `/auth.json`
  (path `P`). If `P` exists and `lstat` says it is a symlink (r3), its target is protected too: `realpath(P)`,
  or for a dangling link the link target resolved the same way. A relative generated entry is replaced by
  its resolved forms; an absolute one stays and its resolved forms are appended if different.
  This is the realpath step the Codex deny code (`denyTarget`, `src/backends/codex.ts:130-144`)
  already does, made once so Claude's deny list, `denials.ts:49` (lexical `resolve`) and the skill check see
  the real file. No other entry is touched: default and explicit entries stay byte-identical
  (`/x/link/../protected` stays as written).
- Tilde (lead 5): an environment value is not a config path and is not expanded. A literal value `~/.codex`
  (quoted, e.g. `CODEX_HOME='~/.codex'`) is relative and becomes `<cwd>/~/.codex/auth.json`; the default
  `<home>/.codex/auth.json` stays. An unquoted shell assignment `CODEX_HOME=~/.codex` reaches agent-mcp as the
  absolute `<home>/.codex`: its string equals the default, so the config list keeps 17 entries, but it stays
  in `generated_credentials` and each run still adds its resolved forms (r4).
- Doctor model probe: also skipped when the Codex login is not ChatGPT, since that turn starts Codex with the
  same forced login (API-key and signed-out logins already skip it today as failed checks).
- Doctor without a readable version (lead 4): for Codex, a missing or malformed version reports the existing
  `binary` fail and skips `probe()`, `describe()`, the login check and the model probe, so no app-server
  starts before a login check (`codex.ts:808-817` inspects for any non-empty version; `doctor.ts:32` is narrower).
- `docs/config.md` gets one sentence, so the documented default list stays true.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the default Codex credential path follows the effective CODEX_HOME | config.test.ts (server and coder-marker CODEX_HOME, tilde, explicit lists) and runs.test.ts (relative resolution, skill refused), red first | pre-merge |
| O2 doctor reads the login unforced first and reports a non-ChatGPT login without a forced launch | cli.test.ts fake codex with a launch trace, red first; doctor on p620 (lead) | pre-merge |
| O3 today's hosts unchanged; npm run check passes | existing config.test.ts and cli.test.ts cases unchanged; `npm run check`; doctor on p620 shows the same rows (lead) | pre-merge |

## Steps

1. O1, credential path (spec decision 1):
   - `src/config.ts:246`: `export type Config = z.infer<typeof configSchema> & { generated_credentials?:
     string[] }`. Not in the schema, so no config file can set it; `structuredClone` in `effectiveConfig`
     (`src/project.ts:28`) keeps it.
   - `src/config.ts` `loadConfig` (lines 341-373), after the expansions at lines 362-363: when
     `!(isObject(raw) && isObject(raw.policy) && Object.hasOwn(raw.policy, "credential_paths"))`, set
     `config.generated_credentials` to `` `${v}/auth.json` `` for each `v` of `codexHomes(config, env)` (new
     export: [`env.CODEX_HOME`, ...each `policy.coder_markers[id].CODEX_HOME`], non-empty, trailing `/`
     dropped, deduped). Every candidate stays in `generated_credentials`, also one whose string equals a
     default entry (r4); push the absolute ones onto `policy.credential_paths` unless that exact string is
     already there. No `join`, no `~` expansion. `isObject` is at line 277. With an explicit
     `credential_paths` the field stays unset and the list is untouched. One-line comment: the Codex login
     follows `CODEX_HOME`, the server's and any a child gets from `coder_markers`; it is resolved per run.
   - `src/runs.ts` (merged #152 code): resolve the generated entries once per cwd, before anything reads
     `config.policy.credential_paths`. New local helper `withCodexLogins(config, cwd)` returns `config`
     unchanged when `config.generated_credentials` is empty, else a copy whose `policy.credential_paths`
     holds the default entries as they are plus, for each generated entry, its resolved forms as in
     "Resolution" above (path and, for a symlinked file, its realpath), order kept; dedupe by exact string
     only after all resolved forms are added, never by dropping a generated entry; a relative generated
     string is not kept. Only `generated_credentials` drives this: no string matching against the list.
     - First call: right after the project policy has settled `config` (lines 500-515) and
       `checkProtected` (line 516), before `resolveReadDirs` at line 517: keep `const unresolved = config`,
       then `config = await withCodexLogins(unresolved, resolved)`. `resolveReadDirs`
       (`src/policy.ts:190`, credential walk at lines 205-213) then gets the resolved list through `config`;
       its signature is unchanged.
     - Worktree: when a worktree moves `cwd` (line 599), `config = await withCodexLogins(unresolved, cwd)`,
       so a relative `CODEX_HOME` follows the run's final cwd, where Codex starts. Implement runs cannot
       carry `read_dirs` (refused at line 494) and worktrees are implement-only, so `read_dirs` is never
       checked against a stale cwd. `config` is not reassigned between lines 517 and 599 today; keep it so.
     `resolveSkills` (line 640; credential list at `src/policy.ts:466`) and the spec at line 652 then see
     the resolved list. `lstat` is already imported (line 3); add `realpath` there and `isAbsolute`,
     `dirname` to the `node:path` import at line 4. Do not touch line 652.
   Tests:
   - `test/config.test.ts`, next to the #88 test (lines 115-134), using `setup` (lines 13-27) with env added:
     - `CODEX_HOME=/x/codex` → `/x/codex/auth.json` and `<home>/.codex/auth.json`, 18 entries.
     - Server `CODEX_HOME=/parent` and `{ policy: { coder_markers: { codex: { CODEX_HOME: "/child" } } } }` →
       both `/parent/auth.json` and `/child/auth.json`; marker equal to the server value → listed once.
     - `CODEX_HOME=rel/codex` → `rel/codex/auth.json` (unresolved at load); `CODEX_HOME=/a/link/../x` → the
       string `/a/link/../x/auth.json`, not `/a/x/auth.json`.
     - Literal `CODEX_HOME` value `~/.codex` → the entry is the string `~/.codex/auth.json`, 18 entries; the
       absolute `<home>/.codex` → 17 entries, and `generated_credentials` still holds
       `<home>/.codex/auth.json` (r4).
     - Explicit lists with `CODEX_HOME=/x/codex` and a coder marker set: `[]` → `[]`;
       `["/x/link/../protected"]` → exactly `["/x/link/../protected"]`.
     - The existing test (no `CODEX_HOME`) stays unchanged: 17 entries, all under home.
     - `config.generated_credentials` is set only with the default list: with `CODEX_HOME` and no
       `credential_paths` key it lists the generated strings; with an explicit list it is undefined.
   - `test/runs.test.ts`, next to the #88 run test (lines 481-500). Configs come from `loadConfig` (temp
     HOME and config file, `env.CODEX_HOME`), or from `configSchema.parse` with `generated_credentials` set
     the way `loadConfig` sets it:
     - `rel/codex` → the spec has `` `${await realpath(spec.cwd)}/rel/codex/auth.json` `` and no relative
       entry.
     - Explicit list (lead r3): `CODEX_HOME` is a symlinked folder `R/home-link` → `R/home`, config
       `credential_paths: ["R/home-link/auth.json", "/x/link/../protected"]` (absolute) → the spec's
       `credential_paths` deep-equals that list exactly (no resolved twin, no generated entry).
     - Shared file symlink (lead r3): `R/a/auth.json` and `R/b/auth.json` are symlinks to one fake file
       `R/shared/login`; server `CODEX_HOME=R/a` and a coder marker `CODEX_HOME=R/b` on an implement run →
       the spec has `R/a/auth.json`, `R/b/auth.json` (realpath'd folders) and `realpath(R/shared/login)`
       once. A dangling `auth.json` link still adds its resolved target path.
     - Default-path home (r4): temp HOME with `<home>/.codex` a symlink to `R/real-home` and
       `R/real-home/auth.json` a symlink to the fake file `R/shared/login`; `CODEX_HOME=<home>/.codex` →
       the spec has `<home>/.codex/auth.json` (the default string) once, `realpath(R/real-home)/auth.json`
       once and `realpath(R/shared/login)` once.
     - Symlink with `..` (r2): temp `R`; `R/t/sub` and `R/t/x` exist; `R/links/link` is a symlink to `R/t/sub`;
       `CODEX_HOME=R/links/link/../x` (absolute) → the spec has `` `${realpath(R/t)}/x/auth.json` `` and not
       `R/links/x/auth.json`; the original absolute string stays. Again with `R/t/x` absent → the same resolved
       entry (nearest existing ancestor `R/links/link/..`, tail `x` appended).
     - Skill trust, modelled on the skill test at lines 3738-3752: the trusted skill folder holds a fake
       `auth.json` (test-made text, never a real login) under a folder the run's relative `CODEX_HOME` entry
       names, and `probe/SKILL.md` is a symlink to it → the run is refused with `skill_untrusted`. Variant:
       that `auth.json` is itself a symlink to a fake file elsewhere in the trusted folder, and the skill
       links to that target → also refused.
     - `read_dirs` (r5), modelled on the admission test at lines 503-540: cwd `R/project`, generated
       `CODEX_HOME=../login` with `R/login` existing, an ask with `read_dirs: [R/login]` → refused with
       `invalid_request` ("read_dirs must not overlap credential paths") and the adapter's `start` is never
       called; the same request without the generated entry is admitted (control).
     - Worktree (r6), modelled on the worktree test at line 1365: an implement run with `worktree: "HEAD"`
       and generated `CODEX_HOME=rel/codex` → the spec's `cwd` is the new worktree, and its
       `credential_paths` has `` `${await realpath(spec.cwd)}/rel/codex/auth.json` `` and not the same path
       under the source checkout. Red if the second `withCodexLogins` call (after line 599) is left out.
   → verify by `node --test test/config.test.ts test/runs.test.ts`, then `npm run check`.
   Red: the `/x/codex` and coder-marker config cases, the relative runs case, the symlink case and the skill
   case fail on the current src (the skill loads today), and so does the `read_dirs` case;
   the shared-symlink case fails on the r2 rule and the
   default-path case on the r3 rule.
   The symlink case also fails with a `join`-based
   entry, so it guards against that regression.
   Deps: none
   Traps: never read, print or create a real `auth.json`; tests use temp folders and fake text only. #152 is
   merged: `resolveReadDirs` reads `config.policy.credential_paths`, so the resolved `config` must exist
   before line 517; do not edit `src/policy.ts`. `effectiveConfig`/`loadProjectPolicy` must keep
   `generated_credentials` (structuredClone does). Do not touch
   `src/backends/codex.ts` (#146, #147, #148 change it in parallel). Do not change `credentialDefaults` or
   `schema/config.schema.json`. A relative `CODEX_HOME` resolves against the run cwd, never the server's.
   oxlint `--deny-warnings`.
   Skills: none

2. O2, doctor login order (spec decision 2), `src/doctor.ts` loop body at lines 228-248:
   - Move `const childVars = childEnv(env, backend, config, 0)` (line 230) above the probe (line 228).
   - For `backend === "codex"` only: `const found = await adapter.version().catch(() => undefined)`.
     - `found` missing or not matching `versionShape` (line 32): add the existing `binary` fail row and call
       neither `probe()` nor `describe()`; `version` stays undefined, so login (line 246) and the model probe
       (line 372) are skipped as today.
     - Otherwise run `login(pinnedBinary(...), backend, childVars)` (lines 55-78) now and keep the result.
       `unforced` = that status is not `"ok"`. When `unforced`: no `probe()` or `describe()`; `version = found`;
       add `binary` ok, then `handshake` warn "not checked: Codex has no ChatGPT login" and `models` warn
       "not listed: Codex has no ChatGPT login". When ok: lines 228-239 run as today.
   - Line 247: add the kept login result instead of calling `login` again; other backends unchanged. Rows keep
     their order, so a ChatGPT host prints the same rows.
   - Model probe (lines 378-401): after the failed-checks branch at line 381, add `else if (unforced)` →
     `version-gate` `skipped` "not probed: Codex has no ChatGPT login"; no probe record is written.
   Tests in `test/cli.test.ts`:
   - Give `fakeCodexCli` (lines 132-138) an optional trace path: the `login status)` and `*)` branches append
     `$*` to it.
   - New test (#150): API-key login → the trace has `login status` and no app-server line, `login` fail,
     `handshake` and `models` warn with the messages above; "Not logged in" → no app-server line; an unknown
     status line → no app-server line, `login` warn, and with version `0.999.0` and `probe: true` →
     `version-gate` "not probed: Codex has no ChatGPT login"; `--version` printing nothing and printing
     `codex-cli garbage!` → `binary` fail, no app-server line; ChatGPT → `login status` is the first non-version
     line and app-server lines follow, `handshake` and `models` ok as in the existing test.
   - Existing tests at lines 140-184 and 443-454 pass unchanged (the API-key case still says "not probed: fix
     the failed checks first").
   → verify by `node --test test/cli.test.ts`, then `npm run check`.
   Red: the API-key no-app-server assertion fails on the current src.
   Deps: none (independent of step 1)
   Traps: doctor's order today is probe → describe → login; only Codex moves login first. `login()` maps output
   to a status; never print or store the CLI's output (doctor `--json` must stay free of identifiers, test at
   line 475; fake output carries `SENTINEL`). Subscription login only: no test sets a real API key, and the
   fake answers `login status` without any network. `adapter.version()` runs `codex --version` only, no
   app-server. #148 changes `fakeCodexCli` version strings in this file in parallel: keep the trace change
   small. Doctor tests live in `test/cli.test.ts`. oxlint `--deny-warnings`.
   Skills: none

3. `CHANGELOG.md` Unreleased: `Security:` the default credential paths also protect `auth.json` under the
   `CODEX_HOME` the server and its Codex children use (#150); `Fixed:` doctor checks the Codex login before
   starting Codex with a forced ChatGPT login, and skips the probe and model listing for any other login
   (#150). `docs/config.md` `credential_paths` (lines 283-297), after the default list: "With the default
   list, `auth.json` under a set `CODEX_HOME` (the server's, or one from `coder_markers`) is protected too; a
   relative `CODEX_HOME` resolves against the run's cwd and `~` in it is not expanded (#150)."
   → verify by `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#150"` → 2, and
   `grep -c "#150" docs/config.md` → 1.
   Deps: 1, 2
   Traps: lines at most 80 characters in CHANGELOG.md, as the existing entries.
   Skills: none

## Post-merge

1. Deploy with the next bump (p620, razer); `agent-mcp doctor --backend codex` on razer shows the same rows.

## Tests

- `npm run check` → 0 fail.
- Lead, live on p620 from the branch with the real ChatGPT login: `agent-mcp doctor --backend codex` shows the
  same rows and statuses as on `main` (`login` ok "subscription login (ChatGPT)", `handshake`, `models` ok).
  Compare statuses only; never print or open `auth.json`.

## Rollback

Revert the squash commit.

## Deviations

- Step 1: a literal `CODEX_HOME` of `~/.codex` keeps the load-time `credential_paths` at 17 entries. The step text
  pushes only absolute entries, and the Tests line expecting 18 contradicted it. `generated_credentials` holds
  `~/.codex/auth.json` and each run resolves it to `<realpath(cwd)>/~/.codex/auth.json`.
- Diff review r1: `src/configure.ts` (loosening and redaction) and `test/configure.test.ts` change, files the plan
  did not list; doctor treats a relative CODEX_HOME as unchecked and a failed status command as not ok.

## Evidence
- 1: `node --test test/config.test.ts test/runs.test.ts` → 239 pass, 0 fail
- 1 red: `node --test test/config.test.ts test/runs.test.ts` on the old src → 9 fail
- 1: `npm run check` → 689 pass, 0 fail
- 2: `node --test test/cli.test.ts` → 59 pass, 0 fail
- 2 red: `node --test test/cli.test.ts` on the old src → 1 fail (API-key login still reached the app server)
- 2: `npm run check` → 690 pass, 0 fail
- 2: live p620 `agent-mcp doctor --backend codex` from the branch, scratch state → binary, handshake, models, login ok, rows in today's order
- 3: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#150"` → 2; `grep -c "#150" docs/config.md` → 1
- 3: `npm run check` → 690 pass, 0 fail
- O1: `node --test test/cli.test.ts test/configure.test.ts` → 77 pass (adds explicit-default loosening, marker redaction from a loaded config, failed status command, relative CODEX_HOME); pre-fix src → 3 fail
- O1: `npm run check` → 692 pass, 0 fail
- O2: live p620 `agent-mcp doctor --backend codex` (step 2 Evidence) → ChatGPT login ok before any launch
- O3: `npm run check` → 692 pass, 0 fail; doctor rows on p620 unchanged (step 2 Evidence)
- O1: after r2: `node --test test/configure.test.ts` → 19 pass (an explicit list is loosening while a generated login exists; a root marker home is redacted); pre-fix src → 2 fail; `npm run check` → 693 pass, 0 fail
- O1: after r3: `node --test test/configure.test.ts` → 19 pass with `CODEX_HOME` unset and with `CODEX_HOME=/fixture`; `npm run check` → 693 pass, 0 fail
- O3: after r5: `npm run check` → 693 pass, 0 fail; `node --test test/config.test.ts` → 21 pass

## Review triage

- codex r1: 5 findings
- codex r1 F1 [blocker] server and child CODEX_HOME can differ through coder_markers => fixed (plan: every marker's CODEX_HOME too; test)
- codex r1 F2 [blocker] skills loaded before the relative entry was resolved => fixed (plan: resolve before skills; test)
- codex r1 F3 resolve() on every entry changed explicit paths with .. => fixed (plan: only the added entries; test)
- codex r1 F4 doctor had no branch for a missing or malformed version => fixed (plan: no probe or describe; test)
- codex r1 F5 tilde cases were ambiguous => fixed (plan: literal and absolute cases tested separately)
- codex r2: 1 finding
- codex r2 F1 join() dropped .. before symlinks resolved => fixed (plan: unnormalised entry, nearest existing ancestor; test)
- codex r3: 2 findings
- codex r3 F1 a symlinked auth.json was protected only by its link path => fixed (plan: link path and realpath; shared-file test)
- codex r3 F2 admission matched generated entries by string, changing explicit lists => fixed (plan: generated_credentials from load; exact-list test)
- codex r4: 1 finding
- codex r4 F1 [blocker] a CODEX_HOME equal to the default home was dropped from generated_credentials, so its symlink targets went unprotected => fixed (plan: keep every candidate, dedupe after resolving; default-path symlink test)
- codex r5: 1 finding
- codex r5 F1 [blocker] generated entries were resolved after read_dirs admission, so a relative CODEX_HOME folder could be granted => fixed (plan: resolve before line 517, again after a worktree; read_dirs refusal test)
- codex r6: 1 finding
- codex r6 F1 no test proved a relative CODEX_HOME follows a worktree's final cwd => fixed (plan: worktree run test, red without the second resolution)
- codex r7: 0 findings
- codex-diff r1: 4 findings
- codex-diff r1 F1 making the default credential_paths explicit dropped the generated Codex login with no loosening warning => fixed (`safeChange` adds the generated logins to the omitted default; test)
- codex-diff r1 F2 doctor checked a relative CODEX_HOME from its own cwd and probed from another => fixed (a relative CODEX_HOME is not checked and blocks the forced launch; test)
- codex-diff r1 F3 a failed login status command printing the ChatGPT line counted as ok => fixed (only a successful command is ok; test)
- codex-diff r1 F4 `config show` could expose a coder-marker CODEX_HOME through the generated paths => fixed (`redact` drops `generated_credentials` and marker logins; test)
- codex-diff r2: 3 findings
- codex-diff r2 F1 an explicit list that names the generated path still ended its per-run symlink resolution => fixed (any explicit `credential_paths` is loosening while a generated login exists; test)
- codex-diff r2 F2 doctor's injected env can differ from the env the Codex adapter probes with => rejected: the only production caller (`src/commands.ts:67`) passes `process.env`, the env the adapter reads; the option is a test seam
- codex-diff r2 F3 redaction built `//auth.json` for a root marker home => fixed (same construction as `loadConfig`; test)
- codex-diff r3: 1 finding
- codex-diff r3 F1 the loosening control assertion inherited the caller's CODEX_HOME => fixed (the test sets CODEX_HOME itself and asserts the server-only case)
- codex-diff r4: 1 finding
- codex-diff r4 F1 the config guide called any added-to list safe, but an explicit list ends the generated login => fixed (docs/config.md names the exception and points to `extra_credential_paths`)
- codex-diff r5: 2 findings
- codex-diff r5 F1 [blocker] the r4 sentence added a second `#150` to docs/config.md, so step 3's check returned 2 => fixed (reference removed; `grep -c "#150" docs/config.md` → 1)
- codex-diff r5 F2 "setting it at all" overstated it: only making the default explicit is loosening => fixed (reworded)
- codex-diff r6: 1 finding
- codex-diff r6 F1 [blocker] the reviewer's read-only sandbox could not write test fixtures under /tmp (EROFS), so the suite was unverified => rejected: an environment limit of the review, not a defect; the lead's `npm run check` at HEAD → 693 pass, 0 fail (O3 Evidence)
