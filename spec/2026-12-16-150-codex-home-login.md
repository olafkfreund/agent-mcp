---
status: approved
issue: 150
intent: intent/2026-12-16-150-codex-home-login.md
---

# Spec: Codex credential path and doctor login order

## Facts (Codex scout, verified in code)

- `credentialDefaults` has `~/.codex/auth.json` (`src/config.ts:104`), expanded against `HOME`; defaults
  apply only when `credential_paths` is absent, `[]` opts out (`config.ts:254`, `:359`). `childEnv` passes
  `CODEX_HOME` to Codex (`src/policy.ts:477`).
- doctor calls `adapter.probe()` first; Codex's probe connects an app-server with
  `-c forced_login_method=chatgpt` (`src/backends/codex.ts:45`, `:270`), then `describe()` opens another
  forced app-server, and only then `codex login status` runs, unforced (`src/doctor.ts:228`).

## Design

1. **O1:** when the default list applies and the child environment has `CODEX_HOME`, add
   `<CODEX_HOME>/auth.json` next to `~/.codex/auth.json` (both protected). An absolute `CODEX_HOME` is used
   as is; a relative one is resolved against the run's `cwd`, where Codex starts. Explicit lists and `[]`
   are unchanged.
2. **O2:** doctor runs `codex login status` (unforced, as today) **before** `probe()` and `describe()`. If it
   reports an API key, signed out, or anything other than a ChatGPT login, doctor reports that and skips the
   forced probe and model listing for Codex (they would force the login method); a ChatGPT login proceeds
   as today.
3. `CHANGELOG.md`: Security and Fixed lines.

## Alternatives rejected

- **`account/read` over an unforced app-server** (scout's option): more code for the same answer
  `codex login status` already gives.
- **Replacing `~/.codex/auth.json` with the `CODEX_HOME` path:** a run without `CODEX_HOME` set in agent-mcp
  but set in the shell would lose protection; keeping both costs nothing.

## Risks

- On these hosts (no `CODEX_HOME`, ChatGPT login) nothing changes.

## Verification

- O1: `test/config.test.ts` or `test/runs.test.ts`: with `CODEX_HOME=/x/codex` the run's credential paths
  contain `/x/codex/auth.json` and `~/.codex/auth.json`; relative `CODEX_HOME` resolves against cwd;
  `credential_paths: []` stays empty.
- O2: `test/cli.test.ts` (where doctor is tested) with a fake `codex`: `login status` says API key → no app-server launched, doctor
  reports it; ChatGPT → probe runs as today.
- O3: `npm run check`; `agent-mcp doctor` on p620 shows the same rows as before.
