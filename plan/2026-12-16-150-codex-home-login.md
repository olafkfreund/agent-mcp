---
status: draft
issue: 150
spec: spec/2026-12-16-150-codex-home-login.md
coders:
  1: agy     # another provider named: owner's split, agy implements Codex-side fixes
  2: agy     # another provider named: owner's split, agy implements Codex-side fixes
tiers:
  1: "heavy — credential protection (security), config and run admission, with config and manager tests"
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

Plan decisions, where the spec leaves a choice:

- The `CODEX_HOME` value is the server's own (`process.env`, the value `childEnv` passes to Codex at
  `src/policy.ts:477-490`), and the path is protected for every backend's runs: the Codex login is a secret
  for a Claude or agy child too. For Codex runs this is exactly the spec's "child environment".
- "Default applies" is read from the merged raw config in `loadConfig` (`Object.hasOwn(raw.policy,
  "credential_paths")`): the parsed config cannot tell a default from an explicit copy of it.
- `loadConfig` appends `join(CODEX_HOME, "auth.json")` unresolved; `runs.ts` resolves every credential path
  against the run's `cwd` (absolute ones are unchanged). One place resolves, and it is where `cwd` is known.
- `~` in `CODEX_HOME` is not expanded: it is an environment value, not a config path (the shell expands it).
- doctor also skips the Codex version-gate model probe (`--probe`) when the login is not ChatGPT: that turn
  starts Codex with the same forced login. An API-key or signed-out login already skips it today (a failed
  check); only the "login method unknown" case is new.
- `docs/config.md` gets one sentence, so the documented default list stays true.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 the default Codex credential path follows the effective CODEX_HOME | config.test.ts and runs.test.ts #150 cases, red first | pre-merge |
| O2 doctor reads the login unforced first and reports a non-ChatGPT login without a forced launch | cli.test.ts fake codex with a launch marker, red first; doctor on p620 (lead) | pre-merge |
| O3 today's hosts unchanged; npm run check passes | existing config.test.ts and cli.test.ts cases unchanged; `npm run check`; doctor on p620 shows the same rows (lead) | pre-merge |

## Steps

1. O1, credential path (spec decision 1):
   - `src/config.ts` `loadConfig` (lines 341-373), after the expansions at lines 362-363: when
     `!(isObject(raw) && isObject(raw.policy) && Object.hasOwn(raw.policy, "credential_paths"))` and
     `env.CODEX_HOME` is non-empty, push `join(env.CODEX_HOME, "auth.json")` onto `policy.credential_paths`
     unless already listed (so `CODEX_HOME=~/.codex` keeps 17 entries). `isObject` is at line 277; `join` is
     imported at line 3. One-line comment: the Codex login follows `CODEX_HOME`; a relative one resolves per run.
   - `src/runs.ts:648` (`credential_paths` in the spec literal, lines 640-651): map each entry through
     `resolve(cwd, path)` before the `Set`; `cwd` is the run's final directory (lines 480, 496, 595). Add
     `resolve` to the `node:path` import at line 4.
   Tests:
   - `test/config.test.ts`, next to the #88 test (lines 115-134), using `setup` (lines 13-27) with
     `env.CODEX_HOME` added: `/x/codex` → the list has `/x/codex/auth.json` and `<home>/.codex/auth.json`,
     18 entries; `rel/codex` → it has `rel/codex/auth.json`; `<home>/.codex` → 17 entries;
     `{ policy: { credential_paths: [] } }` → `[]`; `{ policy: { credential_paths: ["/u/.ssh"] } }` →
     `["/u/.ssh"]`. The existing test (no `CODEX_HOME`) stays unchanged: 17 entries, all under home.
   - `test/runs.test.ts`, next to the #88 run test (lines 481-500): a config from `configSchema.parse` with
     `"rel/codex/auth.json"` pushed onto `policy.credential_paths` after parsing (the schema refuses relative
     entries; `loadConfig` is the only producer) → the adapter's spec has `resolve(spec.cwd,
     "rel/codex/auth.json")` and the absolute entries unchanged.
   → verify by `node --test test/config.test.ts test/runs.test.ts`, then `npm run check`.
   Red: the `/x/codex` config case and the relative runs case fail on the current src.
   Deps: none
   Traps: tests use fake `CODEX_HOME` paths only; never read, print or create a real `auth.json`. The entry
   is relative in the loaded config until a run resolves it: `resolveSkills` (`src/policy.ts:406`) never
   matches it, which is harmless; #152 (not merged) adds `resolveReadDirs` in `src/policy.ts`, which walks
   `config.policy.credential_paths` and also touches `src/runs.ts:648`; whichever merges second must resolve
   relative entries against the run's cwd there too (tell the lead, do not edit `policy.ts` here). Do not touch
   `src/backends/codex.ts` (#146, #147, #148 change it in parallel). Do not change `credentialDefaults` or
   `schema/config.schema.json` (the committed schema test must stay green). oxlint `--deny-warnings`.
   Skills: none

2. O2, doctor login order (spec decision 2), `src/doctor.ts` loop body at lines 228-248:
   - Move `const childVars = childEnv(env, backend, config, 0)` (line 230) above the probe (line 228).
   - For `backend === "codex"` only: `const found = await adapter.version().catch(() => undefined)`; when it
     matches `versionShape` (line 32), run `login(pinnedBinary(...), backend, childVars)` (lines 55-78) now and
     keep its result. `unforced` = Codex and that result's status is not `"ok"`.
   - When `unforced`: do not call `adapter.probe()` or `adapter.describe()`; `version = found`; add
     `binary` ok as today, then `handshake` warn "not checked: Codex has no ChatGPT login" and `models` warn
     "not listed: Codex has no ChatGPT login". Otherwise lines 228-239 run as today.
   - Line 247: add the kept login result instead of calling `login` again; other backends unchanged. Rows keep
     their order, so a ChatGPT host prints the same rows.
   - Model probe (lines 378-401): after the failed-checks branch at line 381, add `else if (unforced)` →
     `version-gate` `skipped` "not probed: Codex has no ChatGPT login"; no probe record is written.
   Tests in `test/cli.test.ts`:
   - Give `fakeCodexCli` (lines 132-138) an optional marker path that its `*)` branch appends `$*` to.
   - New test (#150): API-key login → no marker file, `login` fail, `handshake` and `models` warn with the
     messages above; "Not logged in" → no marker; an unknown status line → no marker, `login` warn, and with
     version `0.999.0` and `probe: true` → `version-gate` "not probed: Codex has no ChatGPT login"; ChatGPT →
     the marker has the app-server launches and `handshake`, `models` are ok as in the existing test.
   - Existing tests at lines 140-184 and 443-454 pass unchanged (the API-key case still says "not probed: fix
     the failed checks first").
   → verify by `node --test test/cli.test.ts`, then `npm run check`.
   Red: the API-key no-marker assertion fails on the current src.
   Deps: none (independent of step 1)
   Traps: doctor's order today is probe → describe → login; only Codex moves login first. `login()` maps output
   to a status; never print or store the CLI's output (doctor `--json` must stay free of identifiers, test at
   line 475; fake output carries `SENTINEL`). Subscription login only: no test sets a real API key, and the
   fake answers `login status` without any network. `adapter.version()` runs `codex --version` only, no
   app-server. #148 changes `fakeCodexCli` version strings in this file in parallel: keep the marker change
   small. Doctor tests live in `test/cli.test.ts`. oxlint `--deny-warnings`.
   Skills: none

3. `CHANGELOG.md` Unreleased: `Security:` the default credential paths also protect `$CODEX_HOME/auth.json`
   when `CODEX_HOME` is set (#150); `Fixed:` doctor checks the Codex login before starting Codex with a forced
   ChatGPT login, and skips the probe and model listing for any other login (#150). `docs/config.md`
   `credential_paths` (lines 283-297), after the default list: "With the default list and `CODEX_HOME` set,
   `$CODEX_HOME/auth.json` is protected too; a relative `CODEX_HOME` resolves against the run's cwd (#150)."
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
