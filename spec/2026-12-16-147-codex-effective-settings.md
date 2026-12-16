---
status: approved
issue: 147
intent: intent/2026-12-16-147-codex-effective-settings.md
---

# Spec: Codex effective settings are checked before the first turn

## Facts (Codex scout; pinned 0.172 and tagged 0.178 types agree)

- `thread/start` and `thread/resume` replies carry top-level `cwd` (absolute path string),
  `approvalPolicy` (`AskForApproval`), `sandbox` (tagged `SandboxPolicy`), `model`, `modelProvider`.
- agent-mcp asks for `cwd: spec.cwd`, `approvalPolicy: "never"`, and a sandbox of `read-only`
  (non-implement), or `read-only` / `workspace-write` / `danger-full-access` (implement). With credential
  paths it omits `sandbox` and selects an `agent-mcp` permission profile extending `:read-only` or
  `:workspace` (`src/backends/codex.ts:116`, `:149`, `:489`); the reply then shows the legacy projection
  (`readOnly` or `workspaceWrite`).
- `readOnly` has `networkAccess`; `workspaceWrite` has `writableRoots`, `networkAccess`,
  `excludeTmpdirEnvVar`, `excludeSlashTmp`.

## Design

1. At the shared call site (`codex.ts:497`), keep the whole start/resume reply and, before the first turn,
   compare each **present** field; an absent field is not a mismatch (intent constraint), a present but
   malformed one is:
   - `cwd`: `realpath` of the reply equals `realpath(spec.cwd)`;
   - `approvalPolicy`: exactly `"never"`;
   - `sandbox`: the type matches what was asked (`read-only` → `readOnly`, `workspace-write` →
     `workspaceWrite`, `danger-full-access` → `dangerFullAccess`; a profile counts as its base);
     `networkAccess` is not wider than asked (`false` unless the run's settings enable network);
     `workspaceWrite.writableRoots` contains no path outside `realpath(spec.cwd)` other than the roots
     agent-mcp itself added (the plan lists them from `permissionsFor`); `externalSandbox` is a mismatch.
2. A mismatch fails the run with the fixed reason `effective_settings_mismatch` (no values in the result);
   which field differed goes to the events as a fixed field name.
3. The effective `model` and `modelProvider` (safe-name checked, else omitted) are recorded in one new
   `status` event, `status: "init"` (the type exists, `src/backends/types.ts:130`, and the agy adapter
   already emits it), with two optional fields `model` and `provider` added to that event type.
4. Exec: out of scope (no such reply). `docs/security.md:421` says the resume policy is checked, not assumed.
   `CHANGELOG.md`: Security line.

## Alternatives rejected

- **Comparing `sandbox.type` only:** a same-type policy with network or extra writable roots would pass.
- **Failing on a model mismatch:** native review uses `review_model`, and aliases resolve to other names;
  recording is enough for diagnosis (intent O2).

## Risks

- Codex may report an equivalent `cwd` spelling (symlink): `realpath` on both sides covers it.
- A Codex default we don't know about in `writableRoots` (e.g. the temp folder) would fail every implement
  run: the plan's first step captures a live 0.178 reply for each sandbox mode on p620 and the allowed extra
  roots come from that capture.

## Verification

- O1: `test/codex.test.ts` reply fixtures: matching profile projection → proceeds; same type with
  `networkAccess: true` → failed `effective_settings_mismatch`, no turn sent; `approvalPolicy:
  "on-request"` → failed; different `cwd` → failed; fields absent → proceeds. Resume covered too.
- O2: `test/codex.test.ts`: the Codex run emits one `status: "init"` event with `model` and `provider`.
- O3: existing tests unchanged; live Codex ask, review and implement on p620 succeed; `npm run check`.
