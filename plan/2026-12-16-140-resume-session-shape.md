---
status: approved
issue: 140
spec: spec/2026-12-16-140-resume-session-shape.md
coders:
  1: agy     # another provider named: owner wants a Codex/agy team per finding; Codex reviews its own CLI's fix
tiers:
  1: "heavy — security: argument injection at a trust boundary"
  2: "light — docs and changelog, two files, with an existing check"
reviewers:
  - codex    # plan review (team policy); the plan has a heavy step
  - codex    # diff review: agy implemented step 1, Codex knows its own exec argv
files:
  - src/run-schemas.ts
  - src/server.ts
  - src/backends/codex.ts
  - test/runs.test.ts
  - test/server.test.ts
  - test/codex.test.ts
  - docs/tools.md
  - CHANGELOG.md
  - plan/2026-12-16-140-resume-session-shape.md
dependencies: []
---

# Plan: a session id can't be read as an option

Approved decisions (spec): one shape rule, `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, exported as `validSessionId`
from `src/run-schemas.ts`, applied to `resume_session` in the request schema (line 43) and the MCP tool schema
(`src/server.ts:219`); a value that fails gives `invalid_request` (`src/runs.ts:291`). Codex exec puts its
options before an end-of-options marker: `resume`, the flags, `--`, the id, `-`. Claude `--resume` and agy
`--conversation` keep their argv (an id can no longer start with `-`); app-server and ACP pass the id in JSON.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a bad-shaped resume_session is refused as invalid_request before any process starts | runs.test.ts and server.test.ts cases | pre-merge |
| O2 Codex exec passes the id after `--` | codex.test.ts argv assertion, red first | pre-merge |
| O3 real ids still resume on Codex (both transports), Claude and agy | existing resume scenarios pass (only two exec argv-order assertions change); live exec resume | pre-merge |
| O4 npm run check passes; no other request field changes | `npm run check`; `git diff origin/main -- src/run-schemas.ts src/server.ts` shows only resume_session and its import | pre-merge |

## Steps

1. `src/run-schemas.ts:14-15,43`: add `export const validSessionId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;`
   next to `validTier`; `resume_session: z.string().refine((v) => validSessionId.test(v)).optional()`.
   `src/server.ts:219`: same refine on the tool schema (import `validSessionId`).
   `src/backends/codex.ts:577-585`: for a resume, push `resume` before the flags and, after
   `--skip-git-repo-check`, push `--`, the id, then `-`; a first run and a native review keep today's argv
   exactly. Tests:
   - `test/runs.test.ts` (near the `invalid_request` loop at line 866): `resume_session` values
     `--dangerously-bypass-approvals-and-sandbox`, `a b`, `x\ny`, `"a".repeat(129)` each return
     `{ state: "failed", reason: "invalid_request" }` and start no adapter; a UUID is accepted.
   - `test/server.test.ts` (in the schema-rejection loop at line 918): the same four values as
     `{ resume_session: ... }` each give `result.isError === true` from `callTool`, the input-validation
     error the other fields get, not a manager `invalid_request` (which would pass even without the tool
     schema refine).
   - `test/codex.test.ts:420` and `:519`: update the argv slices to the new order and assert
     `args.slice(args.indexOf("--"))` is `["--", "<id>", "-"]`; a first-run argv test still has no `--`.
   → verify by `node --test test/runs.test.ts test/server.test.ts test/codex.test.ts`, then `npm run check`.
   Red: the new runs.test.ts and codex.test.ts cases fail on `origin/main`.
   Deps: none
   Traps: `npm run check` is oxlint `--deny-warnings` + two tsc configs; keep lines ≤ 140 characters as the
   codebase does; do not change any other request field; existing test ids (`abc`, `old-session`,
   `session-1`, `s1`, `exec-session`, UUIDs) must still pass the shape.
   Skills: none
2. `docs/tools.md` (the `resume_session` row near line 118): state the accepted shape. `CHANGELOG.md` under
   Unreleased: `Security: resume_session must look like a session id, and Codex exec passes it after --
   (#140).` → verify by `grep -n "resume_session" docs/tools.md` (the row names the shape),
   `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep "#140"` (the Security line is under Unreleased)
   and `npm run check`.
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the other wave-1 fixes through a nixos_config bump (p620, razer).

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch `XDG_STATE_HOME`, a `RunManager` driver whose config sets
  `backends.codex.profile_mode: "exec"`: an ask "Remember the word PELICAN-7; reply ok.", then a resume of its
  session asking "Which word did I ask you to remember?" → both succeeded, the second answers PELICAN-7.

## Rollback

Revert the squash commit; no data or config changes.

## Deviations

None yet.

## Evidence

- 1: `npm run check` → 626 pass, 0 fail
- 1 red: `node --test test/runs.test.ts test/server.test.ts test/codex.test.ts` (old src) → 4 fail
- 2: `grep -c '#140' docs/tools.md` → 1; Security line under Unreleased → 1
- O1: `node --test test/runs.test.ts test/server.test.ts` → the four bad values refused at both boundaries (in the 626 pass)
- O2: `node --test test/codex.test.ts` → exec resume argv ends `--`, id, `-`
- O3: live p620, branch RunManager, codex profile_mode exec, scratch state: ask "Remember the word PELICAN-7" (run 30ca9ddb) then resume (run 202f550f) → both succeeded, same session, answered PELICAN-7
- O4: `npm run check` → 626 pass, 0 fail; `git diff origin/main -- src/run-schemas.ts src/server.ts` → only resume_session and the import

## Review triage
- codex-plan r1: 4 findings
- codex-plan r1 F1 [blocker] MCP tool boundary tested with one value; must test all four as schema errors => fixed (plan r2)
- codex-plan r1 F2 O4 had no check that other request fields are unchanged => fixed (plan r2: scoped diff)
- codex-plan r1 F3 docs grep passes on the changelog alone => fixed (plan r2: separate checks)
- codex-plan r1 F4 live O3 check could run on app-server; needs exec and a marker word => fixed (plan r2)
- codex-diff r1: 2 findings
- codex-diff r1 F1 live O3 resume result not recorded => fixed (O3 evidence line)
- codex-diff r1 F2 tools.md promised invalid_request; the MCP tool gives an input-validation error => fixed (tools.md row)
