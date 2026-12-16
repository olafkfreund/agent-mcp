---
status: approved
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

- `cwd`: absolute, and its `realpath` equals `realpath(spec.cwd)`; a relative or unresolvable reply path is
  a mismatch.
- `approvalPolicy`: exactly `"never"` (a string other than that, or the `granular` object, is a mismatch).
- `sandbox`: its `type` matches the mode asked for: `read-only` → `readOnly`, `workspace-write` →
  `workspaceWrite`, `danger-full-access` → `dangerFullAccess`. A credential permission profile counts as its
  base mode (`:read-only` → `readOnly`, `:workspace` → `workspaceWrite`), so the mode from `permissionsFor`
  is the one compared. `externalSandbox` is always a mismatch. `networkAccess` must be `false`: agent-mcp has
  no setting that enables network (no `network` anywhere in `src/` outside the protocol types), so a run never
  asks for it. `workspaceWrite.writableRoots` may only hold absolute paths inside `realpath(spec.cwd)`. Each
  root is resolved by the adapter's existing credential-path resolver `denyTarget` (`src/backends/codex.ts:130-148`):
  its realpath when it exists, else its nearest existing ancestor's realpath plus the missing tail, following a
  dangling symlink to its target. A relative root, or one `denyTarget` cannot resolve (returns `undefined`: a
  loop, EACCES, ENOTDIR or a device), is a mismatch. Only roots agent-mcp itself adds are allowed outside the
  cwd, and `permissionsFor` adds none (its `filesystem` entries are all `deny`), so any root outside the cwd
  fails the run. No Codex default is allowed; the recorded 0.172 reply at
  `test/fixtures/codex/steer-interrupt.ndjson:6` has `writableRoots: []`.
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
- The harness takes the reply override as a callback `reply?: (cwd: string) => Promise<Record<string,
  unknown>>`, called after it allocates `cwd` and before it writes the trace, so a test can create directories
  and symlinks under that cwd and name them in the reply (rather than a caller-prepared cwd, which would
  duplicate the harness's cleanup).
- Writable roots reuse `denyTarget`, not a new resolver: it already resolves missing paths through their
  existing ancestors and symlinks for the credential profile (#96).

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a wider or different cwd, approval policy or sandbox fails the run before the first turn | codex.test.ts #147 mismatch cases on start and resume, red first; runs.test.ts error-code row | pre-merge |
| O2 the effective model and provider are in the run's events | codex.test.ts #147 init event case | pre-merge |
| O3 runs where Codex applies what was asked are unchanged | existing codex.test.ts tests pass through the normalized reply; `npm run check`; live ask, review and implement on p620 | pre-merge |

## Steps

1. Lead, evidence only, live on p620 (codex 0.178, the owner's normal Codex config, a scratch git directory
   `S`), no repository change: a throwaway script in the session scratchpad speaks JSON-RPC to `codex app-server
   --listen stdio://` as `startAppServer` does (`initialize`, `initialized`, then `thread/start` with the params
   built at `src/backends/codex.ts:542-549`), never starting a turn. Six cases, each with its expected policy:

   | Case | Asked | Expected `sandbox` |
   |---|---|---|
   | a | `read-only` | `readOnly`, `networkAccess: false` |
   | b | `workspace-write` | `workspaceWrite`, `networkAccess: false`, every root inside `S` |
   | c | `danger-full-access` | `dangerFullAccess` |
   | d | `read-only` + credential profile (one existing, one absent deny path) | as a |
   | e | `workspace-write` + the same profile | as b |
   | f | `thread/resume` (`excludeTurns: true`, new app-server process) of the thread case b created | as b |

   Every case also expects `cwd` with realpath equal to `realpath(S)` and `approvalPolicy: "never"`. The thread
   for f is a disposable one made by case b with `ephemeral: false` and no turn; it stays in the owner's history,
   named in Evidence by id only.
   → verify by one Evidence line per case: per field `absent`, `match`, or `MISMATCH`/`MALFORMED` with the field
   name; paths written symbolically (`= S`, `inside S`, `outside S`), never as captured, so nothing host-specific
   is committed; `model` and `modelProvider` noted as `safe` or `unsafe` against `toolName`.
   Gate: an absent field is `absent` and is fine (the check treats it as no mismatch). Stop and return to the lead
   before step 2, listing the case under Deviations, on any `MISMATCH` or `MALFORMED` (a present field of the
   wrong shape) in any case, on a case not captured, or on a failed or refused resume. A writable root outside `S`
   under the owner's config is a spec question for the lead, never an allowance to encode.
   Deps: none
   Traps: the owner's `~/.codex` config is what real runs see, so do not use a scratch `CODEX_HOME` here; do not
   commit the script or any captured path.
   Skills: none

2. Check, init event and tests (`src/backends/codex.ts`, `src/backends/types.ts`, `test/codex.test.ts`):
   - `src/backends/types.ts:130`: `{ type: "status"; status: string }` gains `model?: string; provider?: string`.
   - `src/backends/codex.ts:5`: add `isAbsolute` and `sep` to the `node:path` import; add `import { toolName } from
     "../states.ts";` after line 14 (`states.ts` has no imports, so no cycle).
   - After `permissionsFor` (`src/backends/codex.ts:155-161`) add `settingsMismatch(reply, spec, sandbox)`, where
     `reply` is `Partial<Pick<ThreadStartResponse, "cwd" | "approvalPolicy" | "sandbox">>` and `sandbox` is the
     mode from `permissionsFor`. It returns the first mismatching fixed field name, or `undefined`. Each field
     is read as `unknown` and checked with `typeof`/`Array.isArray`, so a malformed value is a mismatch:
     `cwd` (a string, `isAbsolute` before any realpath, realpath equal; relative or unresolvable → `cwd`);
     `approvalPolicy` (`=== "never"`); `sandbox` (an object whose `type` is the asked type, else `sandbox`;
     `externalSandbox` → `sandbox`); for `readOnly` and `workspaceWrite`, `networkAccess === false` else
     `sandbox.networkAccess`; for `workspaceWrite`,
     `writableRoots` an array of strings, each `isAbsolute`, resolved by `denyTarget(root)` to a defined
     path `real`, and inside the cwd (`real === cwd || real.startsWith(cwd.endsWith(sep) ? cwd : cwd + sep)`,
     `cwd` being `realpathSync(spec.cwd)`), else `sandbox.writableRoots`. There is no allow list: agent-mcp adds
     no writable root. One-line doc comment citing #147.
   - Call site `src/backends/codex.ts:552-555`: keep the reply (`const reply = resume ? ... : ...; const {
     thread } = reply;`), then after `sessionId = thread.id` (line 554) and before `checkThreadTools` (line 555):
     emit `{ t: Date.now(), type: "status", status: "init", ...(safe model && { model }),
     ...(safe provider && { provider }) }` with safe meaning `typeof === "string" && toolName.test(value)`;
     then `const field = settingsMismatch(reply,
     spec, sandbox); if (field) throw new Error(\`effective_settings_mismatch: ${field}\`);`. The existing
     `.catch` at line 559 turns that into `finish("failed", ...)`, so no turn is started.
   - `test/codex.test.ts` `harness` (lines 33-81): before the trace is written (line 54), rewrite every `in`
     record whose `msg.result` has both `thread` and `cwd` keys: `cwd` set to the harness `cwd`,
     `approvalPolicy: "never"`, `sandbox` removed; then merge the result of a new optional harness option
     `reply?: (cwd: string) => Promise<Record<string, unknown>>` over it (a key set to `undefined` is deleted).
     The harness calls `reply` after `mkdtemp` (line 45) and before `writeFile` (line 54), so the callback can
     create directories and symlinks under `cwd`; anything it makes outside `cwd` it removes with its own
     `t.after`. Replies without `cwd` (`approvals.ndjson:5`) stay as they are. The fixture files are not edited.
   - New tests in `test/codex.test.ts`, titled with `(#147)`, replaying `[...setup, ...first]` (reply at
     `ask-schema-review.ndjson:8`: `readOnly`, `networkAccess: false`, model `gpt-6-luna`, provider `openai`):
     - proceeds (`succeeded`, a `turn/start` sent): an ask with `reply.sandbox = { type: "readOnly",
       networkAccess: false }`; an ask with `credential_paths` (profile `:read-only`) and the same reply; an
       implement with `sandbox: "workspace-write"` and `credential_paths` (profile `:workspace`), whose `reply`
       callback does `mkdir(join(cwd, "sub"))` and returns `{ sandbox: { type: "workspaceWrite", writableRoots:
       [join(cwd, "sub"), join(cwd, "sub", "missing")], networkAccess: false, excludeTmpdirEnvVar: false,
       excludeSlashTmp: false } }` (under `sandbox`, since the harness merges at the reply's top level); the
       same implement with the callback's `sandbox.type` changed to `readOnly` fails with `sandbox` and no turn,
       so the positive case cannot pass with the check broken; a `reply` callback that does `symlink(cwd,
       join(cwd, "self"))` and returns `{ cwd: join(cwd, "self") }`; `cwd`, `approvalPolicy` and `sandbox` all absent.
     - fails with `result.error` matching `^effective_settings_mismatch: <field>$` and no `turn/start` or
       `review/start` in `fake.messages()`: `networkAccess: true` on `readOnly` (`sandbox.networkAccess`);
       `approvalPolicy: "on-request"` and `approvalPolicy: 7` (`approvalPolicy`); `cwd` another `mkdtemp`
       directory and a relative `cwd`, `relative(process.cwd(), cwd)` from the callback (`cwd`);
       `workspaceWrite` asked and `readOnly` replied, `externalSandbox`, and `sandbox` without `type` (`sandbox`);
       `sandbox.writableRoots` for each of: `[tmpdir()]`; a relative root `["sub"]`; a missing descendant
       under a symlink pointing outside cwd (callback: `outside = await mkdtemp(...)` removed
       in `t.after`, `symlink(outside, join(cwd, "out"))`, root `join(cwd, "out", "missing")`; red against a
       prefix check on the unresolved string); an unresolvable root (callback: `symlink("loop", join(cwd,
       "loop"))`, root `join(cwd, "loop", "x")`).
     - resume: the `networkAccess: true` case and the matching case again with `thread/start` rewritten to
       `thread/resume` as the test at line 244 does, `resume_session` set → the same results.
     - O2: the matching ask emits exactly one `status` event, `{ status: "init", model: "gpt-6-luna", provider:
       "openai" }`; a reply `model: "bad model\n"` gives an init event without `model`.
   → verify by `node --test test/codex.test.ts`, then `npm run check`.
   Red: the mismatch and resume-mismatch cases and the O2 case fail on the current `src/` (the run succeeds and
   no init event is emitted); record the count under Evidence.
   Deps: 1
   Traps: app-server only, never the exec path (`startExec` at `codex.ts:604`, selected by `useExec` at line
   714); `denyTarget` returns `undefined` for a device or an unreachable path, which must fail; use the pinned 0.172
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

- Step 4: the cited doc lines had moved (A5 ends at `docs/security.md:429`, the `error` list at
  `docs/tools.md:459`); the text is as planned.
- Step 1, case f: a thread made by `thread/start` with no turn has no rollout, so `thread/resume` of case b's
  thread failed with "no rollout found". The lead resumed an earlier agent-mcp Codex thread instead (no turn
  started), with the same params as case b; the gate is unchanged.
- Diff review r1: reported paths with a `.` or `..` part are malformed, and the thread id must be a non-empty
  string equal to the requested one on resume (`effective_settings_mismatch: thread`); the plan kept the unchecked
  assignment.
- Diff review r2: cwd and writable roots resolve with `realpathSync.native` (OS semantics) in a new `nativeTarget`,
  not the plan's `realpathSync`/`denyTarget`; a dangling link is malformed.

## Evidence

- 1: live p620, codex 0.178.0, owner's config, scratch git dir S, `thread/start` per case (a–e) and `thread/resume` (f), no turn:
- 1: a read-only → cwd match; approvalPolicy match; sandbox readOnly match; networkAccess false; model and modelProvider safe
- 1: b workspace-write → cwd match; approvalPolicy match; workspaceWrite match; networkAccess false; writableRoots []; excludeTmpdirEnvVar=false, excludeSlashTmp=false; model, provider safe
- 1: c danger-full-access → cwd match; approvalPolicy match; dangerFullAccess match; model, provider safe
- 1: d read-only + profile → same as a
- 1: e workspace-write + profile → same as b
- 1: f resume (earlier thread 01a27e7b-aec5-7cd3-9f3d-1afda4b807db, excludeTurns) as b → same as b
- 1: gate passed: no MISMATCH or MALFORMED, no writable root outside S. Note: the tmp flags are false, so workspace-write also writes /tmp and $TMPDIR (Codex default, unchanged, not a writable root)
- 2: `node --test test/codex.test.ts` → 62 pass, 0 fail
- 2 red: `node --test test/codex.test.ts` on the old src → 21 fail (mismatch, malformed, resume and init-event cases)
- 2: `npm run check` → 704 pass, 1 fail: `slow spawn answers before the deadline` (test/runs.test.ts, untouched; host loaded by three agent runs); alone 3 of 3 pass
- 3: `node --test --test-name-pattern="known adapter errors" test/runs.test.ts` → 1 pass, 0 fail
- 3: red on the old src → 1 fail (`backend_error` instead of `effective_settings_mismatch`)
- 3: `npm run check` → 705 pass, 0 fail
- 4: `sed -n '/^## Unreleased/,/^## /p' CHANGELOG.md | grep -c "#147"` → 1
- 4: `grep -c effective_settings_mismatch docs/security.md docs/tools.md` → 1 each; `npm run check` → 705 pass, 0 fail
- O3: live p620, branch, scratch state, owner's Codex config: ask → succeeded; resume of the ask → succeeded; native review `review_target: uncommitted` → succeeded; implement (worktree, workspace-write, default credential_paths) → succeeded, `hello.txt` added; each run has one `init` event with model and provider
- O1: `node --test test/codex.test.ts` → 66 pass, 0 fail (adds `..` parts in cwd and writableRoots, a malformed thread id, a resume answered with another thread)
- O1 red: same file on the pre-fix src → 5 fail
- O1: `npm run check` → 709 pass, 0 fail
- O1: after r2: `node --test test/codex.test.ts` → 67 pass (adds a root through a link whose target's `..` leaves cwd, and the init event on a thread mismatch); pre-fix src → 4 fail; `npm run check` → 710 pass, 0 fail
- O3: after r2, the same four live p620 runs (ask, resume, native review, implement) → all succeeded, one `init` event each
- O1: after r3: `node --test test/codex.test.ts` → 69 pass (adds a dangling link with a trailing slash and a FIFO as roots); pre-fix src → 3 fail; `npm run check` → 712 pass, 0 fail
- O3: after r3, the four live p620 runs → all succeeded, one `init` event each
- O1: after r4: `node --test test/codex.test.ts` → 72 pass (adds `//` before a dangling link, a file named with a trailing `/`, a cwd with a trailing `/`); pre-fix src → 4 fail; `npm run check` → 715 pass, 0 fail
- O3: after r4, the four live p620 runs → all succeeded, one `init` event each

## Review triage
- codex r1: 4 findings
- codex r1 F1 [blocker] an unresolved writable root could pass the prefix check => fixed (plan)
- codex r1 F2 [blocker] live probe cannot authorize outside roots; allow list dropped => fixed (plan)
- codex r1 F3 probe gate missed cwd/type mismatches, incomplete capture and failed resume => fixed (plan)
- codex r1 F4 static reply override could not use the harness cwd => fixed (plan)
- codex r2: 2 findings
- codex r2 F1 a relative reported cwd could pass via process-cwd resolution => fixed (plan: isAbsolute first; test)
- codex r2 F2 workspace-profile test put the policy at the top level, so sandbox went unchecked => fixed (plan)
- codex r3: 0 findings
- codex-diff r1: 3 findings
- codex-diff r1 F1 [blocker] Node's realpathSync folds `..` before links, so a reported cwd or root with `..` could resolve elsewhere => fixed (a `.` or `..` part is malformed; tests)
- codex-diff r1 F2 O3 lacked its pre-merge live ask, review, implement and resume => fixed (O3 Evidence line)
- codex-diff r1 F3 a malformed thread id, or a resume answered with another thread, could reach a turn => fixed (thread id validated; tests)
- codex-diff r2: 2 findings
- codex-diff r2 F1 [blocker] a link target containing `..` is still folded by Node's realpath, so a root could resolve outside cwd => fixed (cwd and roots resolve with `realpathSync.native`, missing tails on the nearest existing ancestor, dangling links fail; test)
- codex-diff r2 F2 a thread mismatch dropped the init event => fixed (event before the id check; test)
- codex-diff r3: 3 findings
- codex-diff r3 F1 a dangling root link with a trailing slash was followed by lstat and passed => fixed (trailing slashes dropped first; test)
- codex-diff r3 F2 a vanished cwd compared equal to itself through the missing-tail resolution => fixed (cwd uses strict `realpathSync.native`)
- codex-diff r3 F3 a device or FIFO inside cwd passed as a root => fixed (only files and directories resolve; test)
- codex-diff r4: 2 findings
- codex-diff r4 F1 an ancestor from `dirname` could still end in `/` (from `//`), so lstat followed a dangling link => fixed (empty parts and a trailing `/` are malformed; test)
- codex-diff r4 F2 stripping a trailing `/` let `file/` resolve as the file => fixed (no stripping: a trailing `/` is malformed; test)
- codex-diff r5: 0 findings
