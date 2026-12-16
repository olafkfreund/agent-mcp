---
status: approved
issue: 146
spec: spec/2026-12-16-146-codex-mcp-inventory.md
coders:
  2: agy     # owner's split: agy implements Codex-side fixes; Codex reviews its own app-server protocol
tiers:
  1: "heavy — live capture that fixes the security rule's disabled-row shape; no check exists until it is recorded"
  2: "heavy — security: the MCP allow-list gate for every restricted app-server run, its public code and private
    diagnostic, with red-first replay and manager tests"
  3: "light — docs and changelog only, two files, grep checks"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implements; Codex knows its own app-server protocol
files:
  - src/backends/codex.ts
  - src/backends/codex-mcp-status.ts   # step 2: runtimeStatus, only for capture result B
  - src/backends/types.ts              # step 2: private BackendOutcome.diagnostic
  - src/runs.ts                        # step 2: errorCode row; diagnostic to debug.log
  - test/codex.test.ts
  - test/runs.test.ts                  # step 2: run_result code and debug.log diagnostic
  - test/fake-backend.ts               # step 2: default empty inventory page; "exit" and delayMs pages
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
run with the fixed reason `mcp_inventory_unexpected`, with no server names in the result or events; the names go
to the debug log only as safe names. The tool-rule checks use the same single walk. `inherit` runs without
tool rules send no inventory request (with rules, today's tool-rule thread check stays; see below).
Exec (`profile_mode: exec` or a role profile) is unchanged in code and in its `mcp_allowlist`
capability; `docs/security.md` says exec checks the configured list only, with no thread inventory check.
Refusing restricted exec runs, reporting exec as `unenforced`, and checking only `connected` rows were rejected.
`CHANGELOG.md` gets a Security line. One extra request per restricted run, no model turn.

Plan decisions (left open by the spec, or decided by the lead after plan review r1):

- Public field: the serialized `run_result` field `error` carries `mcp_inventory_unexpected` end to end. The
  adapter sets `outcome.error`; `errorCode()` (`src/runs.ts:149-160`) gains a row that keeps it instead of
  `backend_error`. The verdict `reason` stays the generic `backend_failed` (`src/policy.ts:696-697`), as for
  `tool_rules_unenforced`.
- Debug log (spec option kept): a private `BackendOutcome.diagnostic?: string`, never copied into
  `ResultFields`, events or `run_result`. `finish` in `src/runs.ts` writes it with `debugLog` as an `Error`
  (`src/debuglog.ts:21-24` reduces a non-Error to `non-Error string`). It lists only names that pass the existing
  `toolName` rule (`src/states.ts:33`); others are left out.
- Unreadable inventory on a list run: a failed page read, a malformed page or row, an empty cursor (rejected at
  once, before any further page), a repeated cursor, or a walk that does not finish within the bound give
  `mcp_inventory_unexpected`, also when tool rules are set. A readable inventory that breaks a tool rule keeps
  `tool_rules_unenforced`. The per-server tool discovery before launch (`src/backends/codex.ts:746-763`) is a
  separate path: it keeps its codes and calls `statusRows` exactly as today.
- Stricter walk: `statusRows` gains an optional third argument `{ strict?: boolean }`; with `strict` an empty
  cursor throws at once (today's lenient path for discovery is untouched). The bound is a check around the walk:
  a `Promise.race` with `sleep(timeoutMs)`, as `inspect` does (`codex.ts:775-780`), using the adapter's
  `discoveryTimeoutMs` (default 15 s), passed to `startAppServer`. A pending request left behind is dropped when
  the run finishes and the app-server shuts down. Strict mode and the bound apply to list runs only.
- App-server exit mid-walk (lead, after plan review r3): a flag `inventoryCheck` is true while a list run's
  check is in flight. The `rpc.closed` handler (`codex.ts:561-566`) checks it first and finishes the run with
  `mcp_inventory_unexpected`, so the close path never reports the generic exit text for this phase. The check's
  own rejection (pending requests rejected at `codex.ts:285-288`) throws the same code, so either order of the
  two gives one result (`finish` is idempotent, line 374).
- Inherit runs (lead, after plan reviews r2 and r3): the allow-list check runs only when `child_mcp` is a list.
  Today's tool-rule thread check still runs whenever tool rules are set (`enabled.size`), `"inherit"` included
  (`src/config.ts:73` allows rules under inherit), exactly as today: lenient `statusRows`, no deadline, today's
  codes. An inherit run without rules sends no inventory request.
- The allow-list check runs before the tool-rule checks on the same rows: an unlisted server is the wider fault.
- The fake backend answers `mcpServerStatus/list` with an empty page when a test gives no `--mcp-status` file, so
  the other restricted replay tests need no fixture edits (an empty inventory passes the allow-list).
- The capture result is kept in `## Evidence`
- 1: live p620, codex 0.178.0, owner's config, one configured stdio server S, ephemeral thread, no turn, full handshake:
- 1: C1 (S enabled, apps on) → 37 rows; S present `runtimeStatus: "connected"`; codex_apps present `"connected"`; walk 2,062 ms
- 1: C2 (S disabled, apps off) → 36 rows; S present `runtimeStatus: "disabled"`; codex_apps absent; walk 2,102 ms
- 1: C3 (as C2, list after 5 s) → 36 rows; S present `"disabled"`; codex_apps absent; walk 754 ms
- 1: codex_apps → class A. S → class C by the plan's rule: the value is stable and differs from C1, but 0.178's own generated type (`codex app-server generate-ts`, `v2/McpServerConnectionStatus.ts`) is `"notStarted" | "starting" | "connected" | "authenticationRequired" | "failed" | "cancelled"`, which has no `"disabled"`, so the B evidence is missing
- 1: walk time in C2 is about 2.1 s (over the 1 s gate); C3 shows most of it is server start-up
- 1: gate: stop before step 2; both points go to the owner
 and copied into the test as an in-line row; no new fixture file.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a restricted app-server run fails on any server outside the allow-list, before the prompt | codex.test.ts #146 tests (unexpected server on page two, unreadable inventory, start/resume/native review), red first; runs.test.ts serialized run_result error is mcp_inventory_unexpected; live restricted Codex ask on p620 from the branch succeeds | pre-merge |
| O2 exec reports only the enforcement it can establish | docs/security.md diff; exec capability asserts at codex.test.ts:780-785 unchanged | pre-merge |
| O3 inherit runs and all-allowed runs unchanged; npm run check passes | inherit run without rules sends no mcpServerStatus/list; inherit run with a tool rule still fails a tool outside the rule before the turn; existing #114 pagination and tool-rule tests pass; `npm run check` | pre-merge |

## Steps

1. Live capture (lead, on p620 or any host with codex-cli 0.178.0; no model turn). A small Node script in the
   scratchpad (never committed) drives `codex -c forced_login_method=chatgpt [overrides] app-server --listen
   stdio://` with the adapter's full handshake: `initialize` with `clientInfo {name: "agent-mcp", version:
   "0.0.0"}` and `capabilities: null`, then the `initialized` notification (`src/backends/codex.ts:308-311`), then
   `thread/start {cwd, ephemeral: true, approvalPolicy: "never", sandbox: "read-only"}`, then
   `mcpServerStatus/list {threadId, detail: "toolsAndAuthOnly"}` following `nextCursor`. Bounds: 15 s per reply,
   at most 20 pages, stop on a repeated cursor; any bound hit is result D. Pick one configured stdio server S.
   Captures, in this order:
   - **C1 positive control:** `-c mcp_servers.S.enabled=true -c features.apps=true`. Both S's row and the
     `codex_apps` row must be present. A class whose row is missing here is **inconclusive**: no classification
     for it; stop and repeat on a host where it shows (S configured and started; apps available to the login).
   - **C2:** `-c mcp_servers.S.enabled=false -c features.apps=false`, as agent-mcp writes them (`:732-736`).
   - **C3:** C2 again after 5 s of waiting before the list, to see whether a status changes over time.
   Record in `## Evidence`: per capture every row's `name`, `runtimeStatus` (exact JSON), `pluginId`, and the
   time from the `thread/start` reply to the last page. Classify S and `codex_apps` separately:
   - **A (absent):** the row is present in C1 (positive control) and absent in C2 and C3.
   - **B (disabled value):** present in C2 and C3 with the same `runtimeStatus` value V, V differs from its C1
     value, and V is shown to mean disabled in 0.178: its enum name or doc says disabled, or the 0.178 source
     sets it only for a server with `enabled = false`. Cite that evidence in `## Evidence`. Without it → C.
   - **C (indistinguishable):** present in C2 or C3 with a value that is not B (same as C1, `null`, missing,
     varying between C2 and C3, or B's evidence missing).
   - **D (failed probe):** a reply error, a bound hit, or a page `parseStatusPage` (`codex-mcp-status.ts:24-39`)
     rejects.
   What the results mean for step 2:
   - both A → names only: no `runtimeStatus` parsing, no disabled set, `codex-mcp-status.ts` unchanged.
   - both B, or one A and one B → parse `runtimeStatus`; a row is exempt only when its name is in the set
     agent-mcp disabled and its status is V for that server class; an A server is never exempt.
   - any C or D → stop; do not start step 2; the spec goes back to the owner.
   - any inconclusive class → stop; repeat step 1 on a suitable host before step 2.
   - walk time over about 1 s in C2 → raise with the owner before step 2 (intent constraint).
   Owner decision after step 1 (2026-12-16; spec Risks): S's live `"disabled"` counts as B although the 0.178
   generated type lacks it, so V = `"disabled"` (exact) for a stdio server; `codex_apps` is A. Step 2 runs with
   one A (`codex_apps`) and one B (S): `disabled` holds only the `stdio` and `streamable_http` servers
   `mcpOverrides` writes `.enabled=false` for (the HTTP class confirmed by the same capture after the diff
   review; owner decision, spec Risks). Retry: `mcp_inventory_unexpected` is never retried by a transient pattern. The walk time (about 2.1 s) is accepted. The line numbers in step 2 predate #145,
   #147, #148 and #150 on main: find each place by its content.
   → verify by: the Evidence entry names the class for S and for `codex_apps`, the B evidence if any, and the
   walk time.
   Deps: none
   Traps: a scratch thread (`ephemeral: true`) and no `turn/start`; do not commit the script; write server names
   as `S` and `codex_apps` only, never a private name.
   Skills: none

2. The inventory check, its public code and its private diagnostic (step 1 results A and/or B only).
   - `src/backends/types.ts:145-158` (`BackendOutcome`): add `diagnostic?: string` with a doc comment: private,
     written to debug.log by the manager, never part of a result or event.
   - `src/backends/codex.ts:51-64` (`statusRows`): optional third argument `{ strict?: boolean } = {}`; with
     `strict`, a `""` next cursor throws `mcpServerStatus/list returned an empty cursor` before the next request.
     The discovery caller at line 748 passes nothing and behaves as today.
   - `src/backends/codex.ts:66-86` (`checkThreadTools`): becomes the one check of the thread inventory. Signature
     `(request, threadId, allowed: string[] | undefined, enabled: Map<string, string[]>, disabled: Set<string>,
     timeoutMs: number)`, returning the unexpected names. When `allowed` is a list: walk once with
     `statusRows(..., { strict: true })` raced against `sleep(timeoutMs, undefined, { signal, ref: false })`
     (abort the timer in `finally`, as `inspect` does at lines 773-783); any read failure (error reply, app-server
     exit, malformed page or row, empty or repeated cursor, timeout) throws `Error("mcp_inventory_unexpected")`.
     When `allowed` is undefined (inherit with rules): today's walk exactly, lenient and unbounded, and today's
     `tool_rules_unenforced: Codex thread tool check failed` on a read failure.
     Then, when `allowed` is a list, collect every row name not in it (B: and not an exempt disabled row as
     step 1 defines it); if any, return them. Then run the existing per-server tool-rule loop (lines 76-85)
     unchanged, which keeps `tool_rules_unenforced` (an empty `enabled` makes it a no-op). Update the doc comment.
   - `src/backends/codex.ts:555` (in `startAppServer`): `if (enabled.size) await checkThreadTools(...)` becomes
     `if (spec.child_mcp !== "inherit" || enabled.size)`, calling it with `spec.child_mcp === "inherit" ?
     undefined : spec.child_mcp`, so neither the allow-list path nor the ruled-inherit path is dropped. When it
     returns names: set `outcome.diagnostic = "mcp_inventory_unexpected: " + names.filter((name) =>
     toolName.test(name)).join(", ")` (import `toolName` from `../states.ts`), then
     `finish("failed", "mcp_inventory_unexpected")` and return. A throw reaches the existing `.catch` at line 559.
     Either way no `turn/start` or `review/start` is sent (`startTurn`, line 558). Set `inventoryCheck = true`
     just before the list-run call and false right after it returns or throws (`try`/`finally`).
   - `src/backends/codex.ts:561-566` (`rpc.closed` handler): first branch under `!terminal`: `if (inventoryCheck)
     finish("failed", "mcp_inventory_unexpected")`; the other branches unchanged.
   - `src/backends/codex.ts:336-339` and `:845`: `startAppServer` gains a `timeoutMs` parameter, passed
     `options.discoveryTimeoutMs ?? 15_000` from `start` (the same bound the discovery uses at line 749).
   - B only: `src/backends/codex.ts:732-736` (`mcpOverrides`) collects `disabled`: each name it writes
     `.enabled=false` for (if S is B), plus `codex_apps` when it writes `features.apps=false` (if `codex_apps` is
     B); return it at line 764 next to `overrides` and `enabled`; pass it through `start` (lines 840-845) as a new
     last parameter of `startAppServer` (lines 336-339, default `new Set<string>()`). Both A: no `disabled`.
   - B only: `src/backends/codex-mcp-status.ts`: `StatusRow` gains `runtimeStatus: unknown` kept from the row,
     compared in `checkThreadTools` with V by `JSON.stringify` equality; no `any`; the header comment names 0.178
     and #146.
   - `src/runs.ts:153` (`errorCode`): add `"mcp_inventory_unexpected"` to the exact-match list.
   - `src/runs.ts` `finish` (line 986), before `await run.writes` (line 1003): if `outcome.diagnostic`, chain
     `debugLog(this.stateDir, "adapter_diagnostic", new Error(outcome.diagnostic), run.meta.run_id,
     run.spec.prompt)` into `run.writes`, as line 924 does. `diagnostic` is not read anywhere else.
   - `test/fake-backend.ts:100,106`: with no `--mcp-status` file, answer `mcpServerStatus/list` with
     `{ data: [], nextCursor: null }` (read the status as `{}` and drop `|| !status` from the early return).
     Two page forms next to `"hang"` (line 112): `"exit"` ends the process at once (`process.exit(0)`) without
     replying; a page with `delayMs` is written after `await sleep(delayMs)` (the extra key is ignored by
     `parseStatusPage`).
   - `test/codex.test.ts`, new tests titled with `(#146)`, using `ruled()` (lines 657-666):
     - start, resume (the `resumed` records built at lines 767-768) and native review (`[...setup,
       ...recorded.slice(review)]`, as at line 753), no tool rules: page one `[row allowed]` with cursor `"1"`,
       page two `[row "blocked", row "bad name!"]` → `failed`, `error === "mcp_inventory_unexpected"`,
       `diagnostic` contains `blocked` and not `bad name!`, the error and every event free of both names, and no
       `turn/start`/`review/start` sent (red on the current src: the run succeeds);
     - unreadable, each without rules and with `allowed: {allow: ["status"]}` → `failed`,
       `mcp_inventory_unexpected`, no `turn/start`: error reply; malformed page; malformed row
       (`{...row([]), tools: ["a"]}`); repeated cursor; an empty cursor on page one followed by a valid final
       page, asserting exactly one thread `mcpServerStatus/list` was sent (immediate rejection; the fake maps
       `""` to page 0, so only the request count proves it); a thread page `"hang"` with `discoveryTimeoutMs:
       1_000` (from `ruled()`), finishing well inside the test timeout; a thread page `"exit"` (the child exits
       mid-walk) → `error === "mcp_inventory_unexpected"`, not the app-server exit text (red without the
       close-handler branch);
     - inherit: `child_mcp: "inherit"` with `child_mcp_tools: {allowed: {allow: ["status"]}}` and a thread row
       `allowed` with tools `["status", "search"]` → `failed`, `/^tool_rules_unenforced/`, no `turn/start` (red
       if the guard drops the inherit path); the same with a conforming `allowed` row plus a `blocked` row →
       succeeded (no allow-list check under inherit); a conforming thread page with `delayMs: 1_500`, past the
       1 s `discoveryTimeoutMs` → succeeded and `turn/start` sent (no deadline under inherit);
     - `child_mcp: []` with an `allowed` row → failed; `child_mcp: ["allowed", "codex_apps"]` with rows
       `allowed` and `codex_apps` → succeeded;
     - B only: a disabled server's row with V → succeeded; the same V on a `ghost` row (not in `codex mcp list`,
       so not disabled by agent-mcp) → failed. Both A: no extra case.
   - `test/codex.test.ts` edits to existing tests:
     - lines 739-757: split `failing`. Readable inventories that break a tool rule (tool outside the list,
       environmentId, pluginId, failed catalog, missing row) keep `/^tool_rules_unenforced/`. Unreadable ones
       (error reply, malformed page, empty cursor, repeated cursor) now expect `mcp_inventory_unexpected`; these
       move into the new unreadable test above, so the old loop holds only the readable ones. Both
       groups still assert no `turn/start`/`review/start`. Lines 715-735 (pre-launch discovery) are unchanged;
     - line 693: the page-one row named `"other"` becomes `"nested"` (allowed, unruled), so the pagination test
       still checks a row for another server without tripping the allow-list;
     - lines 777-791: title becomes "Codex exec mode cannot enforce tool rules; no rules means no tool discovery
       (#114, #146)"; lines 788-789 assert exactly one `mcpServerStatus/list`, with `threadId` and no
       `serverName`, and argv length 2 as now;
     - lines 124-125 (inherit run): assert the shared `stdin.ndjson` holds exactly one `mcpServerStatus/list`
       (the restricted run's), so the inherit run sent none.
   - `test/runs.test.ts`, next to the #114 test at line 3816: a `fakeAdapter` whose `start` returns a handle with
     `done` resolving `{status: "failed", exit_code: 0, signal: null, final_text: "", denied_actions: [],
     error: "mcp_inventory_unexpected", diagnostic: "mcp_inventory_unexpected: srv-safe"}` for a restricted run
     → `JSON.stringify(resultWire(...))` (or `manager.result`) has `error: "mcp_inventory_unexpected"`;
     `debugEntries(stateDir, "adapter_diagnostic")` (line 3187) holds one entry containing `srv-safe`; the
     serialized result and the run's events do not contain `srv-safe`.
   → verify by `node --test --test-name-pattern="#146" test/codex.test.ts test/runs.test.ts`, then
   `npm run check`. Red: the start/resume/native unexpected-server test fails against the current `src/` (status
   `succeeded`); the runs.test case fails before the `errorCode` row (`backend_error`).
   Deps: 1 (results A and/or B only)
   Traps: #147, #148 and #150 change `src/backends/codex.ts` on parallel branches: touch only lines 51-86,
   336-339, 555, 561-566, 845, the import block, and for B 732-736, 764, 840-844; no reformatting or moved code.
   Leave the per-server discovery at 746-763 alone (it calls `statusRows` without `strict`).
   The ruled-inherit path must keep today's checks and codes: only the allow-list part is gated on a list.
   App-server only: `startExec`, `capabilities()` (lines 798-807) and the exec tests' asserts stay as they are.
   The pinned 0.172 closure has no `mcpServerStatus`; keep the hand-written types in
   `codex-mcp-status.ts`, validated at runtime, no `any`. Do not edit `test/fixtures/codex/*.ndjson`: the fake
   answers `mcpServerStatus/list` outside the replay, and an unanswered one makes the replay throw `unexpected
   JSON-RPC input`. No server name in `error`, `final_text`, any event or `run_result`; `diagnostic` must not be
   spread into `ResultFields` (`src/runs.ts:1013`) or meta. oxlint `--type-aware --deny-warnings`;
   `npm run check`. Do not read `node_modules`.
   Skills: none

3. Docs and changelog.
   - `docs/security.md:260` (allow-list table, Codex row): split into "Codex (app-server)": every other configured
     server is disabled with a config override, as is the built-in apps server, and before the first turn the
     thread's whole reported inventory is checked: any other server, or an inventory that can't be read, fails the
     run with `mcp_inventory_unexpected`; and "Codex (exec mode, or a profile)": the overrides only; exec has no
     thread, so the configured list is what is checked, not what Codex connects to.
   - `docs/security.md:274` (per-tool table, Codex app-server row): drop "for the servers that have rules only: a
     server the thread reports with no rules is not refused (#146)"; say the same walk checks the allow-list.
   - `docs/security.md:286-290` (Codex's residual limit): a reported server outside the list now fails the run;
     an environment registration the thread-scoped list does not report stays outside what agent-mcp can see; a
     plugin server can't be disabled by agent-mcp, so allow it or remove it; the names go to `debug.log` only.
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
  `mcp_inventory_unexpected` and its name in `debug.log` only, if such a server can be set up there.

## Rollback

Revert the squash commit. No data or config migration.

## Deviations

None yet.
- Step 3: `docs/tools.md` lists every public `error` code, so `mcp_inventory_unexpected` is added there too
  (one word, not in the plan's files).

## Evidence
- 2: `node --test --test-name-pattern="#146" test/codex.test.ts test/runs.test.ts` → 6 pass (agy run 828b8d5f, rerun by the lead)
- 2 red: the same with the new tests and the old `src` → 5 fail, 1 pass (the inherit case)
- O3: `npm run check` → 774 pass, 0 fail
- O1: live on p620 from the branch, scratch state, Codex 0.178.0: a restricted reviewer ask (`child_mcp` lists 1 of the host's 37 Codex MCP servers) → succeeded, and a native review → succeeded; the 36 disabled servers passed the inventory check as `"disabled"`
- O1: the live failing case (an unlisted server enabled by a project config) was not set up; the replay tests carry it
- 3: `sed -n '/^## Unreleased/,/^## [0-9]/p' CHANGELOG.md | grep -c "#146"` → 1; `grep -c "is not refused (#146)" docs/security.md` → 0
- 2: after codex-diff r1: `node --test --test-name-pattern="#146" test/codex.test.ts test/runs.test.ts` → 6 pass (HTTP exempt; `sse` and untyped transports not exempt; one start under a matching transient pattern)
- 2 red: the same tests with the pre-fix `src` → 2 fail
- O3: `npm run check` → 774 pass, 0 fail
- O1: capture (step 1's script) for each of the host's 7 `streamable_http` servers → C1 `"connected"` (6) or `"failed"` (1), C2 and C3 `"disabled"` (7 of 7)
- O1: live on p620 with the stdio-only exemption → restricted ask and native review failed `mcp_inventory_unexpected`; the 7 unexpected names were exactly the HTTP servers (compared as sets, not printed); with stdio and HTTP exempt → both succeeded

## Review triage

- codex r1: 5 findings
- codex r1 F1 [blocker] mcp_inventory_unexpected flattened to backend_error in run_result => fixed (plan)
- codex r1 F2 [blocker] default dropped the spec's debug-log names => fixed (plan)
- codex r1 F3 [blocker] unreadable inventory with tool rules kept tool_rules_unenforced, not the spec => fixed (plan)
- codex r1 F4 step 1 lacked enabled and apps-on controls, per-class results and bounds => fixed (plan)
- codex r1 F5 docs Codex row is line 260, not 259 => fixed (plan)
- codex r2: 3 findings
- codex r2 F1 [blocker] the inherit guard dropped the tool-rule thread check for ruled inherit runs => fixed (plan)
- codex r2 F2 step 1 could read an unobserved row as absent; handshake lacked version => fixed (plan)
- codex r2 F3 empty cursor and an unanswered page did not give the inventory code => fixed (plan)
- codex r3: 2 findings
- codex r3 F1 an app-server exit mid-walk could end as the generic exit error => fixed (plan)
- codex r3 F2 the new deadline changed ruled inherit runs => fixed (plan)
- codex r4: 0 findings
- codex-diff r1: 3 findings
- codex-diff r1 F1 [blocker] the disabled-server exemption covered every transport, past the owner's stdio-only decision => fixed (only `stdio` and `streamable_http`, the latter after a live capture and a second owner decision; tests)
- codex-diff r1 F2 a matching transient pattern could retry an inventory refusal and lose its diagnostic => fixed (`mcp_inventory_unexpected` is never retried; test asserts one start)
- codex-diff r1 F3 a tool-rule mismatch (#114) names the allowed, ruled server in its error event => deferred: #167
- codex-diff r2: 2 findings
- codex-diff r2 F1 the checkThreadTools comment called the exemption stdio-only => fixed (names streamable_http too)
- codex-diff r2 F2 docs/tools.md is outside files: => rejected: recorded under Deviations (step 3)
