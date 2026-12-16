---
status: approved
issue: 146
intent: intent/2026-12-16-146-codex-mcp-inventory.md
---

# Spec: Codex checks the whole MCP inventory

## Facts (Codex scout, verified against 0.178 source and this code)

- Before a run, agent-mcp lists servers with `codex mcp list --json` and disables each outside the allow-list
  (`src/backends/codex.ts:662-708`). After `thread/start`/`thread/resume` it reads the thread inventory
  (`mcpServerStatus/list`, paginated, `src/backends/codex-mcp-status.ts:23`) **only when tool rules exist**,
  and checks only the ruled names (`codex.ts:49`, `:497`).
- 0.178 `mcpServerStatus/list {threadId, detail: "toolsAndAuthOnly", cursor?}` returns
  `{data: McpServerStatus[], nextCursor}`; rows carry `name`, `runtimeStatus`, `pluginId`, `tools`,
  `toolsError`. Upstream lists the union of effective server keys and runtime-status keys.

## Design

1. App-server: for every run with a restricted `child_mcp` (not `inherit`), after `thread/start` or
   `thread/resume` and before `turn/start`/`review/start`, walk the whole inventory with the existing page
   walk. Every returned name must be in the allow-list (`codex_apps` counts as allowed only when listed, as
   today). A row for a server agent-mcp disabled counts as unexpected unless its `runtimeStatus` shows it is
   disabled; the plan's first step records a live 0.178 reply for a restricted run to fix which statuses a
   disabled server reports. Any unexpected name, or an inventory that can't be read, fails the run with the
   fixed reason `mcp_inventory_unexpected` (no server names in the result; the names go to the debug log
   only as safe names). The tool-rule checks keep using the same walk.
2. `inherit` runs: unchanged (no inventory request).
3. Exec: unchanged behaviour (servers outside the allow-list are disabled by config, as today); its
   capability stays as is, and `docs/security.md` says exec checks the configured list only, with no thread
   inventory check (O2 met by docs). Refusing restricted exec runs was rejected: it would break exec users.
4. `docs/security.md:284` (the #143 wording) updated to the new check; `CHANGELOG.md`: Security line.

## Alternatives rejected

- **Reporting exec as `unenforced`** (scout's option): the policy gate then refuses every restricted exec run,
  which breaks today's exec use.
- **Checking only `connected` rows:** a server that connects later in the turn would be missed.

## Risks

- A server Codex reports that agent-mcp can't disable (a plugin-provided one) now fails restricted runs. The
  failure is the point; the reason names the class, and the docs say to allow it or remove it.
- One extra request per restricted run (no model turn).
- Owner decision after the live capture (2026-12-16): Codex 0.178 reports a stdio server agent-mcp disabled
  as `runtimeStatus: "disabled"` (stable, `"connected"` when enabled), a value its own generated type
  `McpServerConnectionStatus` does not list. That live value is the disabled marker: a row is exempt only
  when agent-mcp disabled that server and the status is exactly `"disabled"`. `codex_apps` is absent when
  disabled, so it is never exempt. If a later Codex drops or renames the value, restricted runs with a
  disabled stdio server fail closed (`mcp_inventory_unexpected`) until the rule is updated.
  Second owner decision (2026-12-16, after the diff review): the same capture for the host's 7
  `streamable_http` servers showed C1 `"connected"` (one `"failed"`) and C2/C3 `"disabled"`, so the
  exemption covers `stdio` and `streamable_http` servers; any other or missing transport type is never exempt.
- The walk takes about 2 s on p620, most of it stdio server start-up; the owner accepted it over the
  intent's ~1 s budget. The discovery timeout still bounds it.

## Verification

- O1: `test/codex.test.ts`: restricted run without tool rules, an unlisted server on page two → failed
  `mcp_inventory_unexpected`, no `turn/start` sent; a disabled-status row (shape from the live capture) →
  run proceeds; unreadable inventory → failed. Live on p620: a restricted Codex ask succeeds.
- O2: docs diff; exec tests unchanged.
- O3: existing inventory, pagination and `inherit` tests pass; `npm run check`.
