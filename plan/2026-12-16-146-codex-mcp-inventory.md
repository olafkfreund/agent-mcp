---
status: draft
issue: 146
spec: spec/2026-12-16-146-codex-mcp-inventory.md
coders:
  2: agy     # owner's split: agy implements Codex-side fixes; Codex reviews its own app-server protocol
tiers:
  1: "heavy — live capture that fixes the security rule's disabled-row shape; no check exists until it is recorded"
  2: "heavy — security: the MCP allow-list gate for every restricted app-server run, with red-first replay tests"
  3: "light — docs and changelog only, two files, grep checks"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implements; Codex knows its own app-server protocol
files:
  - src/backends/codex.ts
  - src/backends/codex-mcp-status.ts   # step 2: runtimeStatus, only for capture result B
  - test/codex.test.ts
  - test/fake-backend.ts               # step 2: default empty inventory page when no --mcp-status is given
  - docs/security.md
  - CHANGELOG.md
  - plan/2026-12-16-146-codex-mcp-inventory.md
dependencies: []
---

# Plan: Codex checks the whole MCP inventory

Approved decisions (spec): on the app-server transport, every run whose `child_mcp` is a list (not `"inherit"`)
reads the thread's whole MCP inventory after `thread/start` or `thread/resume` and before `turn/start` or
`review/start`, with the existing paginated `mcpServerStatus/list {threadId, detail: "toolsAndAuthOnly"}` walk
(`statusRows`). Every returned name must be in `child_mcp`; `codex_apps` counts as allowed only when listed, as
today. A row for a server agent-mcp disabled is unexpected unless its `runtimeStatus` shows it is disabled; step 1
records a live 0.178 reply to fix that shape. Any unexpected name, or an inventory that can't be read, fails the
run with the fixed reason `mcp_inventory_unexpected`: no server names in the result or events (names to the debug
log only as safe names; see Open question 1). The tool-rule checks use the same single walk. `inherit` runs send no
inventory request. Exec (`profile_mode: exec` or a role profile) is unchanged in code and in its `mcp_allowlist`
capability; `docs/security.md` says exec checks the configured list only, with no thread inventory check.
Refusing restricted exec runs, reporting exec as `unenforced`, and checking only `connected` rows were rejected.
`CHANGELOG.md` gets a Security line. One extra request per restricted run, no model turn.

Plan decisions (left open by the spec):

- An unreadable inventory on a run that also has tool rules keeps `tool_rules_unenforced` (O3: the existing #114
  inventory tests stay unchanged); without tool rules it is `mcp_inventory_unexpected`.
- The allow-list check runs before the tool-rule checks on the same rows: an unlisted server is the wider fault.
- The fake backend answers `mcpServerStatus/list` with an empty page when a test gives no `--mcp-status` file, so
  the other restricted replay tests need no fixture edits (an empty inventory passes the allow-list).
- The capture result is kept in `## Evidence` and copied into the test as an in-line row; no new fixture file.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a restricted app-server run fails on any server outside the allow-list, before the prompt | codex.test.ts #146 tests (unexpected server on page two, unreadable inventory, start/resume/native review), red first; live restricted Codex ask on p620 from the branch succeeds | pre-merge |
| O2 exec reports only the enforcement it can establish | docs/security.md diff; exec capability tests at codex.test.ts:777-791 unchanged in their exec asserts | pre-merge |
| O3 inherit runs and all-allowed runs unchanged; npm run check passes | inherit run sends no mcpServerStatus/list; existing #114 inventory and pagination tests pass; `npm run check` | pre-merge |

## Steps

1. Live capture (lead, on p620 or any host with codex-cli 0.178.0; no model turn). With a small Node script in the
   scratchpad (never committed), start `codex -c forced_login_method=chatgpt -c features.apps=false
   -c mcp_servers.<one configured server>.enabled=false app-server --listen stdio://`, send `initialize`,
   `thread/start {cwd, ephemeral: true, approvalPolicy: "never", sandbox: "read-only"}`, then
   `mcpServerStatus/list {threadId, detail: "toolsAndAuthOnly"}` until `nextCursor` is null. Record in
   `## Evidence`: every row's `name`, `runtimeStatus` (exact JSON) and `pluginId`, with the disabled server, an
   enabled one, and `codex_apps` marked; and the time from the `thread/start` reply to the last page.
   Repeat once without `features.apps=false` to see `codex_apps` live. What each result means:
   - **A. Disabled servers (and `codex_apps` with apps off) are absent.** Step 2 checks names only: no
     `runtimeStatus` parsing, no disabled set, `codex-mcp-status.ts` unchanged. The spec's "disabled-status row"
     test becomes "a disabled server is absent and the run proceeds" (the default rows already cover it).
   - **B. They are present with a `runtimeStatus` no enabled server shows** (for example `"disabled"`). Step 2
     parses `runtimeStatus` and exempts a row only when its name is in the set agent-mcp disabled and its status
     equals the captured value. `codex_apps` joins that set when agent-mcp wrote `features.apps=false`.
   - **C. They are present and their status can't be told from a live server's** (same value, `null`, missing,
     or `codex_apps` live with apps off). The spec's rule would fail every restricted run on a host with any
     unlisted server. Stop: do not start step 2; the spec goes back to the owner.
   - **D. The request fails, or a page does not match `parseStatusPage`** (`codex-mcp-status.ts:24-39`). Stop and
     raise with the owner, as for C.
   - **Slow:** the walk takes more than about 1 s → raise with the owner before step 2 (intent constraint).
   → verify by: the Evidence entry names the result (A, B, C or D) and the walk time.
   Deps: none
   Traps: use a scratch thread (`ephemeral: true`) and no `turn/start`; do not commit the script; record
   server names only if they are not private (replace them with `srv-disabled`/`srv-enabled` otherwise).
   Skills: none

2. The inventory check (result A or B only).
   - `src/backends/codex.ts:66-86` (`checkThreadTools`): becomes the one check of the thread inventory. Signature
     `(request, threadId, allowed: string[], enabled: Map<string, string[]>, disabled: Set<string>)`. Walk once
     with `statusRows` (lines 51-64). A read failure throws `tool_rules_unenforced: Codex thread tool check
     failed` when `enabled.size`, else `mcp_inventory_unexpected`. Then, for each row whose name is not in
     `allowed` (B only: and is not a disabled row as step 1 defines it), throw `Error("mcp_inventory_unexpected")`,
     the message exactly that, no name. Then the existing per-server tool-rule loop (lines 76-85) unchanged.
     Update the doc comment above it.
   - `src/backends/codex.ts:555` (in `startAppServer`): `if (enabled.size) await checkThreadTools(...)` becomes
     `if (spec.child_mcp !== "inherit") await checkThreadTools(rpc.request, thread.id, spec.child_mcp, enabled,
     disabled)`. The existing `.catch` at line 559 already finishes the run as `failed` with the error text,
     before `startTurn` (line 558), so no `turn/start` or `review/start` is sent.
   - B only: `src/backends/codex.ts:732-736` (`mcpOverrides`) collects `disabled`: each name it writes
     `.enabled=false` for, plus `codex_apps` when it writes `features.apps=false`; return it at line 764 next to
     `overrides` and `enabled`; pass it through `start` (lines 840-845) as a new last parameter of
     `startAppServer` (lines 336-339, default `new Set<string>()`). A: drop the `disabled` parameter everywhere.
   - B only: `src/backends/codex-mcp-status.ts`: `StatusRow` gains `disabled: boolean`, set in `parseStatusPage`
     (lines 28-37) by comparing `row.runtimeStatus` with the captured disabled value; a `runtimeStatus` of a shape
     the capture did not show is not disabled. No `any`; the header comment names 0.178 and #146.
   - `test/fake-backend.ts:100,106`: with no `--mcp-status` file, answer `mcpServerStatus/list` with
     `{ data: [], nextCursor: null }` (read the status as `{}` and drop `|| !status` from the early return).
   - `test/codex.test.ts`, new tests titled with `(#146)`, using `ruled()` (lines 657-666) without tool rules:
     - start, resume (the `resumed` records built at lines 767-768) and native review (`[...setup,
       ...recorded.slice(review)]`, as at line 753): page one `[row allowed]` with cursor `"1"`, page two
       `[row named "blocked"]` → `failed`, `error === "mcp_inventory_unexpected"`, the error and every event free
       of `"blocked"`, and no `turn/start`/`review/start` sent (red on the current src: the run succeeds);
     - error reply, malformed page and repeated cursor, no rules → `failed`, `mcp_inventory_unexpected`;
     - `child_mcp: []` with an `allowed` row → failed; `child_mcp: ["allowed", "codex_apps"]` with rows
       `allowed` and `codex_apps` → succeeded;
     - B only: a `blocked` row with the captured disabled `runtimeStatus` → succeeded; the same status on a
       `ghost` row (not in `codex mcp list`, so not disabled by agent-mcp) → failed; A only: no extra case.
   - `test/codex.test.ts` edits to existing tests:
     - line 693: the page-one row named `"other"` becomes `"nested"` (allowed, unruled), so the pagination test
       still checks a row for another server without tripping the allow-list;
     - lines 777-791: title becomes "Codex exec mode cannot enforce tool rules; no rules means no tool discovery
       (#114, #146)"; lines 788-789 assert exactly one `mcpServerStatus/list`, with `threadId` and no
       `serverName`, and argv length 2 as now;
     - lines 124-125 (inherit run): assert the shared `stdin.ndjson` holds exactly one `mcpServerStatus/list`
       (the restricted run's), so the inherit run sent none.
   → verify by `node --test --test-name-pattern="#146" test/codex.test.ts`, then `npm run check`.
   Red: the start/resume/native unexpected-server test fails against the current `src/` (status `succeeded`).
   Deps: 1 (result A or B)
   Traps: #147, #148 and #150 change `src/backends/codex.ts` on parallel branches: touch only lines 66-86, 555,
   and for B 336-339, 732-736, 764, 840-845; no reformatting or moved code. App-server only: `startExec`,
   `capabilities()` (lines 798-807) and the exec tests' asserts stay as they are. The pinned 0.172 closure has no
   `mcpServerStatus`; keep the hand-written types in `codex-mcp-status.ts`, validated at runtime, no `any`. Do not
   edit `test/fixtures/codex/*.ndjson`: the fake answers `mcpServerStatus/list` outside the replay, and an
   unanswered one makes the replay throw `unexpected JSON-RPC input`. No server name in `error`, `final_text` or
   any event. oxlint `--type-aware --deny-warnings`; `npm run check`. Do not read `node_modules`.
   Skills: none

3. Docs and changelog.
   - `docs/security.md:259` (allow-list table, Codex row): split into "Codex (app-server)": every other configured
     server is disabled with a config override, as is the built-in apps server, and before the first turn the
     thread's whole reported inventory is checked: any other server fails the run with `mcp_inventory_unexpected`;
     and "Codex (exec mode, or a profile)": the overrides only; exec has no thread, so the configured list is
     what is checked, not what Codex connects to.
   - `docs/security.md:274` (per-tool table, Codex app-server row): drop "for the servers that have rules only: a
     server the thread reports with no rules is not refused (#146)"; say the same walk checks the allow-list.
   - `docs/security.md:286-290` (Codex's residual limit): a reported server outside the list now fails the run;
     an environment registration the thread-scoped list does not report stays outside what agent-mcp can see; a
     plugin server can't be disabled by agent-mcp, so allow it or remove it.
   - `CHANGELOG.md` Unreleased, first line: "Security: a restricted Codex app-server run reads the thread's whole
     MCP inventory before the prompt and fails with `mcp_inventory_unexpected` on any server outside the role's
     list; exec mode checks the configured list only (#146)."
   → verify by `sed -n '/^## Unreleased/,/^## [0-9]/p' CHANGELOG.md | grep -c "#146"` → 1, and
   `grep -c "is not refused (#146)" docs/security.md` → 0, and `npm run check`.
   Deps: 2
   Traps: wrap at the file's existing width; keep table rows on one line. The #143 Unreleased line stays.
   Skills: none

## Post-merge

1. Deploy at the next bump on p620 and razer (the nixos_config patch on agent-mcp can break host builds while CI
   is green; build the host first).

## Tests

- `npm run check` → 0 fail.
- Live on p620 from the branch, scratch state: a restricted Codex ask (role with a `child_mcp` list, the host's
  other servers unlisted) succeeds; the same with one unlisted server enabled by a project config fails with
  `mcp_inventory_unexpected` if such a server can be set up there.

## Rollback

Revert the squash commit. No data or config migration.

## Deviations

None yet.

## Evidence

## Review triage

## Open questions for the lead

1. **Debug log of the unexpected names.** The spec sends the names to the debug log as safe names, but an adapter
   has no debug-log channel once `start()` has returned: `debugLog` is called only from `src/runs.ts` (line 924
   logs errors thrown by `adapter.start`), and the inventory check runs later, inside `startAppServer`'s detached
   startup (`codex.ts:538-559`), whose failure reaches runs.ts only as `outcome.error`. Options: (a) log the
   names nowhere (the plan as written); (b) add an internal `BackendOutcome` field that runs.ts writes with
   `debugLog` at finish and never copies into the result, which adds `src/backends/types.ts` and `src/runs.ts`
   to `files:` and a manager test. The plan does not pick one; step 2 ships (a) unless the lead decides (b).
2. The spec's line references are from an older tree: `mcp list` handling is now `codex.ts:716-765`, the thread
   check `:66-86` and its call `:555`; the old `docs/security.md:284` wording is now lines 274 and 286-290. The
   plan uses the current lines; no design change follows.
