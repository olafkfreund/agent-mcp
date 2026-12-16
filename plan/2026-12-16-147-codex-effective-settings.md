---
status: draft
issue: 147
spec: spec/2026-12-16-147-codex-effective-settings.md
coders:
  2: agy     # another provider named: owner's split, agy implements Codex-side fixes
  3: agy     # another provider named: same split as step 2
tiers:
  1: "light — lead-run live capture on p620, no repository change"
  2: "heavy — security: the sandbox and approval policy check gating every Codex app-server run"
  3: "light — one error-code line in src/runs.ts and one row in an existing table test"
  4: "light — documentation and changelog only"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implements; Codex knows its own app-server protocol
files:
  - src/backends/codex.ts
  - src/backends/types.ts       # step 2: model and provider on the status event
  - src/runs.ts                 # step 3: effective_settings_mismatch error code
  - test/codex.test.ts
  - test/runs.test.ts
  - docs/security.md
  - docs/tools.md
  - CHANGELOG.md
  - plan/2026-12-16-147-codex-effective-settings.md
dependencies: []
---

# Plan: Codex effective settings are checked before the first turn

Approved decisions (spec): on the app-server transport, the reply to `thread/start` or `thread/resume` is kept
whole. Before the first turn, each field it carries is compared with what agent-mcp asked for. A field that
is absent is not a mismatch; a field that is present but malformed is.

- `cwd`: `realpath` of the reply's `cwd` equals `realpath(spec.cwd)`; a reply path that cannot be resolved is
  a mismatch.
- `approvalPolicy`: exactly `"never"` (a string other than that, or the `granular` object, is a mismatch).
- `sandbox`: its `type` matches the mode asked for: `read-only` → `readOnly`, `workspace-write` →
  `workspaceWrite`, `danger-full-access` → `dangerFullAccess`. A credential permission profile counts as its
  base mode (`:read-only` → `readOnly`, `:workspace` → `workspaceWrite`), so the mode from `permissionsFor`
  is the one compared. `externalSandbox` is always a mismatch. `networkAccess` must be `false`: agent-mcp has
  no setting that enables network (no `network` anywhere in `src/` outside the protocol types), so a run never
  asks for it. `workspaceWrite.writableRoots` may only hold paths inside `realpath(spec.cwd)` (each root
  compared at its realpath, or as given when it cannot be resolved). `permissionsFor` adds no writable root
  (its `filesystem` entries are all `deny`), so the only allowed outside roots are Codex defaults that step 1
  records (the recorded 0.172 reply at `test/fixtures/codex/steer-interrupt.ndjson:6` has `writableRoots: []`).
- A mismatch fails the run before any turn is sent. The backend error is `effective_settings_mismatch: <field>`
  with `<field>` one of the fixed names `cwd`, `approvalPolicy`, `sandbox`, `sandbox.networkAccess`,
  `sandbox.writableRoots`; no reply value is written anywhere. That text lands in the event log as the run's
  `error` event (as `finish` already does), and the result's `error` code is `effective_settings_mismatch`
  (`src/runs.ts` `errorCode`). The verdict stays `backend_failed`, as for `tool_rules_unenforced`.
- The reply's `model` and `modelProvider` are recorded in one new event `{ type: "status", status: "init",
  model?, provider? }`, each kept only if it passes the repo's persisted-name rule `toolName`
  (`src/states.ts:33`, `/^[\w.:@/-]{1,64}$/`). The event is emitted before the check, so a failed run keeps
  them. A model that differs from the one asked for is never a mismatch (native review uses `review_model`,
  aliases resolve to other names).
- Exec (`useExec`) is out of scope: it has no such reply and does not change.
- Docs: `docs/security.md` A5 says Codex's resume policy is checked, not assumed; `CHANGELOG.md` gets a Security
  line; `docs/tools.md` lists the new error code.

Choices the spec left to the plan:
- Error code, not a new verdict reason: same route as `tool_rules_unenforced`; `verdict()` stays as is.
- Check placed after `sessionId = thread.id` and before `checkThreadTools`: fails fast, and the session id is
  still reported for diagnosis.
- `toolName` reused for model and provider: it is the existing rule for untrusted names in persisted events.
- Recorded fixtures stay untouched; `harness` in `test/codex.test.ts` normalizes the start/resume reply
  instead (they hold another host's `/work/work-codex` cwd and old `on-request`/`untrusted` policies).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a wider or different cwd, approval policy or sandbox fails the run before the first turn | codex.test.ts #147 mismatch cases on start and resume, red first; runs.test.ts error-code row | pre-merge |
| O2 the effective model and provider are in the run's events | codex.test.ts #147 init event case | pre-merge |
| O3 runs where Codex applies what was asked are unchanged | existing codex.test.ts tests pass through the normalized reply; `npm run check`; live ask, review and implement on p620 | pre-merge |

## Steps

1. Lead, live on p620 (codex 0.178, the owner's normal Codex config, scratch git directory), no repository
   change: a throwaway script in the session scratchpad speaks JSON-RPC to `codex app-server --listen stdio://`
   as `startAppServer` does (`initialize`, `initialized`, then `thread/start` with the params built at
   `src/backends/codex.ts:542-549`), never starting a turn. Capture `cwd`, `approvalPolicy`, `sandbox`, `model`,
   `modelProvider` for: `read-only`; `workspace-write`; `danger-full-access`; `read-only` and `workspace-write`
   each with a credential profile (one existing and one absent deny path); and one `thread/resume`
   (`excludeTurns: true`) of a persisted workspace-write thread.
   → verify by the five fields per case written under Evidence.
   Gate: if any case shows `networkAccess: true`, a `writableRoots` entry outside the cwd, or a policy other than
   `"never"`, list it under Deviations and stop for the lead before step 2 (the spec would fail every such run).
   Deps: none
   Traps: the owner's `~/.codex` config is what real runs see, so do not use a scratch `CODEX_HOME` here; do not
   commit the script or the capture's paths.
   Skills: none

2. Check, init event and tests (`src/backends/codex.ts`, `src/backends/types.ts`, `test/codex.test.ts`):
   - `src/backends/types.ts:130`: `{ type: "status"; status: string }` gains `model?: string; provider?: string`.
   - `src/backends/codex.ts:5`: add `sep` to the `node:path` import; add `import { toolName } from
     "../states.ts";` after line 14 (`states.ts` has no imports, so no cycle).
   - After `permissionsFor` (`src/backends/codex.ts:155-161`) add `settingsMismatch(reply, spec, sandbox)`, where
     `reply` is `Partial<Pick<ThreadStartResponse, "cwd" | "approvalPolicy" | "sandbox">>` and `sandbox` is the
     mode from `permissionsFor`. It returns the first mismatching fixed field name, or `undefined`. Each field
     is read as `unknown` and checked with `typeof`/`Array.isArray`, so a malformed value is a mismatch:
     `cwd` (string, realpath equal, unresolvable → `cwd`); `approvalPolicy` (`=== "never"`); `sandbox` (an object
     whose `type` is the asked type, else `sandbox`; `externalSandbox` → `sandbox`); for `readOnly` and
     `workspaceWrite`, `networkAccess === false` else `sandbox.networkAccess`; for `workspaceWrite`,
     `writableRoots` an array of strings each inside the cwd (`root === cwd ||
     root.startsWith(cwd.endsWith(sep) ? cwd : cwd + sep)` on realpaths) or in step 1's allowed list, else
     `sandbox.writableRoots`. One-line doc comment citing #147.
   - Call site `src/backends/codex.ts:552-555`: keep the reply (`const reply = resume ? ... : ...; const {
     thread } = reply;`), then after `sessionId = thread.id` (line 554) and before `checkThreadTools` (line 555):
     emit `{ t, type: "status", status: "init", ...(safe model && { model }), ...(safe provider && { provider }) }`
     with safe meaning `typeof === "string" && toolName.test(value)`; then `const field = settingsMismatch(reply,
     spec, sandbox); if (field) throw new Error(\`effective_settings_mismatch: ${field}\`);`. The existing
     `.catch` at line 559 turns that into `finish("failed", ...)`, so no turn is started.
   - `test/codex.test.ts` `harness` (lines 33-81): before the trace is written (line 54), rewrite every `in`
     record whose `msg.result` has both `thread` and `cwd` keys: `cwd` set to the harness `cwd`,
     `approvalPolicy: "never"`, `sandbox` removed; then merge a new optional harness option `reply?: Record<string,
     unknown>` over it (a key set to `undefined` is deleted). Replies without `cwd` (`approvals.ndjson:5`) stay
     as they are. The fixture files are not edited.
   - New tests in `test/codex.test.ts`, titled with `(#147)`, replaying `[...setup, ...first]` (reply at
     `ask-schema-review.ndjson:8`: `readOnly`, `networkAccess: false`, model `gpt-6-luna`, provider `openai`):
     - proceeds (`succeeded`, a `turn/start` sent): an ask with `reply.sandbox = { type: "readOnly",
       networkAccess: false }`; an ask with `credential_paths` (profile `:read-only`) and the same reply; an
       implement with `sandbox: "workspace-write"` and `credential_paths` (profile `:workspace`) and
       `{ type: "workspaceWrite", writableRoots: [<a subdirectory of cwd>], networkAccess: false,
       excludeTmpdirEnvVar: false, excludeSlashTmp: false }`; reply `cwd` a symlink to the harness cwd;
       `cwd`, `approvalPolicy` and `sandbox` all absent.
     - fails with `result.error` matching `^effective_settings_mismatch: <field>$` and no `turn/start` or
       `review/start` in `fake.messages()`: `networkAccess: true` on `readOnly` (`sandbox.networkAccess`);
       `approvalPolicy: "on-request"` and `approvalPolicy: 7` (`approvalPolicy`); `cwd` another `mkdtemp`
       directory (`cwd`); `workspaceWrite` asked and `readOnly` replied, `externalSandbox`, and `sandbox` without
       `type` (`sandbox`); `writableRoots: [tmpdir()]` (`sandbox.writableRoots`).
     - resume: the `networkAccess: true` case and the matching case again with `thread/start` rewritten to
       `thread/resume` as the test at line 244 does, `resume_session` set → the same results.
     - O2: the matching ask emits exactly one `status` event, `{ status: "init", model: "gpt-6-luna", provider:
       "openai" }`; a reply `model: "bad model\n"` gives an init event without `model`.
   → verify by `node --test test/codex.test.ts`, then `npm run check`.
   Red: the mismatch and resume-mismatch cases and the O2 case fail on the current `src/` (the run succeeds and
   no init event is emitted); record the count under Evidence.
   Deps: 1
   Traps: app-server only, never the exec path (`startExec`, `useExec`, `codex.ts:605-620`); use the pinned 0.172
   types (`ThreadStartResponse`, `ThreadResumeResponse`, `SandboxPolicy`) without `any`, and do not trust them at
   runtime (fields may be absent); compare realpaths on both sides (`realpathSync` is already imported at line
   1); the test cwd comes from `mkdtemp(tmpdir())`, which can be a symlink; no reply value goes into an event or
   the result, only the fixed field name; the existing test at line 244 asks `workspace-write` but its recorded
   reply is `readOnly`, which is why the harness drops `sandbox`; oxlint `--type-aware --deny-warnings`; #146,
   #148 and #150 change `src/backends/codex.ts` in parallel branches, so keep the edit to the new helper, the
   imports and lines 552-555, and do not reformat or move other code; do not read `node_modules`.
   Skills: none

3. `src/runs.ts:154` (in `errorCode`, lines 149-158): add `if (error.startsWith("effective_settings_mismatch"))
   return "effective_settings_mismatch";` next to the `tool_rules_unenforced` line. `test/runs.test.ts:938-944`
   (the table in "known adapter errors keep their code..."): add the row `["effective_settings_mismatch:
   sandbox.networkAccess", "effective_settings_mismatch"]`.
   → verify by `node --test --test-name-pattern="known adapter errors" test/runs.test.ts`, then `npm run check`.
   Deps: 2
   Traps: the field name must not reach the result: the code is the bare `effective_settings_mismatch`; do not
   touch `verdict()` in `src/policy.ts`; oxlint `--deny-warnings`.
   Skills: none

4. Lead: docs and changelog.
   - `docs/security.md:426-427` (A5): add that Codex's `thread/start` and `thread/resume` reply is checked before
     the first turn (cwd, approval policy, sandbox type, network, writable roots) and a mismatch fails the run
     with `effective_settings_mismatch` (#147).
   - `docs/tools.md:440-443` (`error` on a result): add `effective_settings_mismatch` to the list.
   - `CHANGELOG.md` Unreleased: one `- Security:` line (#147): Codex app-server runs fail before the first turn
     when Codex reports a cwd, approval policy or sandbox other than the one asked for; the effective model and
     provider are recorded in the run's `init` event.
   → verify by `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#147"` → 1, and
   `grep -c effective_settings_mismatch docs/security.md docs/tools.md` → 1 each.
   Deps: 2, 3
   Traps: lines at most 80 characters in the docs, as the surrounding text; `npm run check` still passes.
   Skills: none

## Post-merge

1. Deploy with the next bump (p620, razer); nixos_config patches agent-mcp, so check the host build, not only CI.

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch state, owner's Codex config: a Codex ask, a native review with
  `review_target`, and an implement with `sandbox: "workspace-write"` and `credential_paths` all succeed, and each
  run's event log has one `init` event with `model` and `provider`; a resume of the ask also succeeds.

## Rollback

Revert the squash commit.

## Deviations

None yet.

## Evidence

## Review triage
