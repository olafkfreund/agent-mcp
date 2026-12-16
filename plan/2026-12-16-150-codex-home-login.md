---
status: draft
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
  (`src/policy.ts:479-496`) copies `CODEX_HOME` only from the server environment (line 489) and then, for
  implement runs, applies `config.policy.coder_markers[backend]` (line 493), which may set a different one.
  So the added entries are `join(v, "auth.json")` for `v` in {server `CODEX_HOME`, each
  `coder_markers[*].CODEX_HOME`}, non-empty values only. Every run protects all of them: the set is fixed at
  config load and covers each child's actual value; a Codex login is a secret for any backend's child.
- "Default applies" is read from the merged raw config in `loadConfig` (`Object.hasOwn(raw.policy,
  "credential_paths")`): the parsed config cannot tell a default from an explicit copy of it.
- Resolution (lead 2, 3): `loadConfig` adds the entries unresolved. Explicit and default entries are always
  absolute after load (schema regex at `src/config.ts:9`, `~` expanded by `credentialPath`), so the added
  relative entries are the only relative ones. `runs.ts` resolves only relative entries, against the run's
  final `cwd`, before skills load; every other entry stays byte-identical (no `resolve()` on it, so
  `/x/link/../protected` stays as written).
- Tilde (lead 5): an environment value is not a config path and is not expanded. A literal value `~/.codex`
  (quoted, e.g. `CODEX_HOME='~/.codex'`) is relative and becomes `<cwd>/~/.codex/auth.json`; the default
  `<home>/.codex/auth.json` stays. An unquoted shell assignment `CODEX_HOME=~/.codex` reaches agent-mcp as the
  absolute `<home>/.codex`, so its entry equals the default and is deduped (17 entries).
- Doctor model probe: also skipped when the Codex login is not ChatGPT, since that turn starts Codex with the
  same forced login (API-key and signed-out logins already skip it today as failed checks).
- Doctor without a readable version (lead 4): for Codex, a missing or malformed version reports the existing
  `binary` fail and skips `probe()`, `describe()`, the login check and the model probe, so no app-server
  starts before a login check (`codex.ts:809` inspects for any non-empty version; `doctor.ts:32` is narrower).
- `docs/config.md` gets one sentence, so the documented default list stays true.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the default Codex credential path follows the effective CODEX_HOME | config.test.ts (server and coder-marker CODEX_HOME, tilde, explicit lists) and runs.test.ts (relative resolution, skill refused), red first | pre-merge |
| O2 doctor reads the login unforced first and reports a non-ChatGPT login without a forced launch | cli.test.ts fake codex with a launch trace, red first; doctor on p620 (lead) | pre-merge |
| O3 today's hosts unchanged; npm run check passes | existing config.test.ts and cli.test.ts cases unchanged; `npm run check`; doctor on p620 shows the same rows (lead) | pre-merge |

## Steps

1. O1, credential path (spec decision 1):
   - `src/config.ts` `loadConfig` (lines 341-373), after the expansions at lines 362-363: when
     `!(isObject(raw) && isObject(raw.policy) && Object.hasOwn(raw.policy, "credential_paths"))`, for each
     non-empty `v` in [`env.CODEX_HOME`, ...each `policy.coder_markers[id].CODEX_HOME`], push
     `join(v, "auth.json")` onto `policy.credential_paths` unless already listed (dedupe). No `~` expansion.
     `isObject` is at line 277; `join` is imported at line 3. One-line comment: the Codex login follows
     `CODEX_HOME`, the server's and any a child gets from `coder_markers`; a relative one resolves per run.
   - `src/runs.ts`: just before the skills load at line 636 (after the worktree may move `cwd`, line 595),
     when `config.policy.credential_paths` has a relative entry, replace `config` (a `let`, line 463) with a
     copy whose `policy.credential_paths` maps only relative entries to `resolve(cwd, path)`. `resolveSkills`
     (`src/policy.ts:406`) and the spec at line 648 then both see the resolved list. Add `resolve` and
     `isAbsolute` to the `node:path` import at line 4. Do not touch line 648 otherwise.
   Tests:
   - `test/config.test.ts`, next to the #88 test (lines 115-134), using `setup` (lines 13-27) with env added:
     - `CODEX_HOME=/x/codex` → `/x/codex/auth.json` and `<home>/.codex/auth.json`, 18 entries.
     - Server `CODEX_HOME=/parent` and `{ policy: { coder_markers: { codex: { CODEX_HOME: "/child" } } } }` →
       both `/parent/auth.json` and `/child/auth.json`; marker equal to the server value → listed once.
     - `CODEX_HOME=rel/codex` → `rel/codex/auth.json` (unresolved at load).
     - Literal `CODEX_HOME` value `~/.codex` → the entry is the string `~/.codex/auth.json`, 18 entries; the
       absolute `<home>/.codex` → 17 entries (deduped against the default).
     - Explicit lists with `CODEX_HOME=/x/codex` and a coder marker set: `[]` → `[]`;
       `["/x/link/../protected"]` → exactly `["/x/link/../protected"]`.
     - The existing test (no `CODEX_HOME`) stays unchanged: 17 entries, all under home.
   - `test/runs.test.ts`, next to the #88 run test (lines 481-500), configs from `configSchema.parse` with the
     relative entry pushed after parsing (the schema refuses relative entries; `loadConfig` is their only
     producer):
     - `"rel/codex/auth.json"` → the spec has `resolve(spec.cwd, "rel/codex/auth.json")`; an explicit
       `"/x/link/../protected"` in the same list reaches the spec unchanged.
     - Skill trust, modelled on the skill test at lines 3686-3700: the trusted skill folder holds a fake
       `auth.json` (test-made text, never a real login) under a folder the run's relative `CODEX_HOME` entry
       names, and `probe/SKILL.md` is a symlink to it → the run is refused with `skill_untrusted`.
   → verify by `node --test test/config.test.ts test/runs.test.ts`, then `npm run check`.
   Red: the `/x/codex` and coder-marker config cases, the relative runs case and the skill case fail on the
   current src (the skill loads today).
   Deps: none
   Traps: never read, print or create a real `auth.json`; tests use temp folders and fake text only. #152 (not
   merged) adds `resolveReadDirs` in `src/policy.ts`, called at about `src/runs.ts:517`, before this step's
   resolution, and it reads `config.policy.credential_paths`; whichever merges second must resolve relative
   entries against the run's cwd there too (tell the lead, do not edit `policy.ts` here). Do not touch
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

None yet.

## Evidence

## Review triage

- codex r1: 5 findings
  - F1 [blocker] server and child `CODEX_HOME` can differ (`coder_markers`, `src/policy.ts:493`): accepted
    (lead 1); entries for the server's and every marker's `CODEX_HOME`, deduped; coder-marker config test.
  - F2 [blocker] skills load (`src/runs.ts:636`) before the relative entry is resolved: accepted (lead 2);
    resolution moved before skills; skill-symlink refusal test.
  - F3 [high] `resolve()` on every entry changes explicit paths with `..`: accepted (lead 3); only relative
    (added) entries are resolved; `/x/link/../protected` tests in config and runs.
  - F4 [high] doctor had no branch for a missing or malformed version: accepted (lead 4); no `probe()` or
    `describe()` without a valid version; two version cases in the trace test.
  - F5 [low] tilde cases ambiguous: accepted (lead 5); literal `~/.codex` and absolute home path tested
    separately, resolution stated.
