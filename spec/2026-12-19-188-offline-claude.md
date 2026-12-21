---
status: approved
issue: 188
intent: intent/2026-12-19-188-offline-claude.md
---

# Spec: run the pinned Claude CLI against a fake local provider in CI, offline

## Design

Reuse the Codex harness (#177) and make it per backend, rather than copy it. Decisions 1-3 of the approved
intent apply: a separate `offline-claude` job, a fixed fake `CLAUDE_CODE_OAUTH_TOKEN`, and the same four
modes.

**Pin.** `test/offline/pins.json` gains a `claude` entry next to `codex`:
`version` `2.1.332`, `url` `https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.332.tgz`,
`sha256` `1c89f2f1e0bee93742cff8de9181fc07c702ce0651f1492bb3b97487d3a84af1` (taken in the gate, re-taken from
a raw `curl` download in the plan's first step), `binary` `package/claude`. The `@anthropic-ai/claude-code`
wrapper is a stub and is not fetched. The base image stays the one digest-pinned `image`.

**Fetch.** `scripts/offline-fetch.sh` takes the backend as a third argument (`codex` or `claude`) and reads
`p[backend]` instead of `p.codex`. Everything else stays: the path checks, `sha256sum -c` before `mkdir`,
the cleanup traps. The Codex CI step that feeds a wrong digest runs for Claude too.

**Fake provider.** `test/offline/fake-provider.ts` serves both wires on the same port: `POST /v1/responses`
(Codex, unchanged) and `POST /v1/messages` (Claude, any query string). The Messages path streams SSE:
`message_start`, then for the first request a `tool_use` block calling `Read` on `probe.txt`, ended with
`stop_reason: tool_use`; for the request that carries a `tool_result`, a text block `FIXTURE-DONE` and
`stop_reason: end_turn`; then `message_stop`. It logs the same `FixtureRequest` row (method, url, auth
present, model, the user text, the tool result). `stall` and `wrong-port` behave as for Codex. The gate's
`fake2.mjs` (Read turn) is the reference: it passed offline with Claude 2.1.332 on 2026-12-20.

**Driver.** `scripts/offline-e2e.ts` gains `--backend codex|claude` (default `codex`), and
`scripts/offline-e2e.sh` takes `--backend` before the modes and passes it to the fetch and the driver. For
Claude the driver:
- sets `env` to `PATH`, `HOME`, `CLAUDE_CONFIG_DIR` (empty dir under the run root), `XDG_*`,
  `AGENT_MCP_CONFIG`, plus `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`, `CLAUDE_CODE_OAUTH_TOKEN=offline-fake`
  and, unless the mode is `egress`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`;
- writes the overlay config with `roles.*.claude = { model: "sonnet" }` and
  `backends.claude = { binary, extra_env: ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] }`. These names reach the child only through `extra_env`;
  `childEnv` and its stripping (`src/policy.ts:555-578`) are untouched;
- checks `claude --version` against `pins.claude.version`;
- runs `run_start` with `backend: "claude"`, kind `ask`, and checks: a terminal `succeeded`, `final_text`
  `FIXTURE-DONE`, a `/v1/messages` request whose tool result holds `PROBE-CONTENT`, and the auth header
  present (the fake token, never a real one).
The preflight (only `lo`, the host sentinel invisible), the DNS sink and the interface counters are shared
and unchanged. In `egress` mode the detector must fire: without the traffic switch Claude made 22 connect
attempts to Anthropic in the gate.

**Write check.** The Codex job proves the sandbox refused a write. Claude has no OS sandbox in agent-mcp; an
`ask` run gets `READ_TOOLS` (`src/backends/claude.ts:18`) and agent-mcp's read-only settings. The Claude
fixture therefore checks the tool list the fake received: no `Edit`, `Write` or `NotebookEdit`. It does not
ask Claude to write through Bash. That would test Claude's own Bash checker, which refused the gate's
`$?` command before agent-mcp's policy was even reached.

**CI.** `.github/workflows/ci.yml` gains `offline-claude`, a copy of `offline-codex` with `--backend claude`:
same runner, timeout, `permissions: contents: read`, pinned actions, the wrong-digest step, then
`sh scripts/offline-e2e.sh --backend claude normal stall wrong-port egress`. It needs no apparmor sysctl,
since Claude uses no bwrap, so that step is left out; the container keeps `--network none` and the same
mounts. `/etc/claude-code` is never mounted.

**Version test.** `test/offline-pins.test.ts` asserts `pins.claude.version === claudeTestedVersion`, as it
does for Codex, and the wrong-digest test runs for both entries.

**Docs.** `docs/onboarding.md:515-522` describes both jobs, how to bump the Claude pin (`npm view
@anthropic-ai/claude-code-linux-x64@<v> dist.tarball`, its sha256), and drops the "stage two" scope line.

## Alternatives rejected

- **A separate Claude driver and fake.** About 150 duplicated lines whose isolation checks would drift
  apart; the shared preflight and detector are the job's critical invariant.
- **One job running both backends.** Rejected by the owner (decision 1): a Claude failure would hide the
  Codex result.
- **`ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` as the dummy.** `childEnv` strips both even when
  `extra_env` names them; allowing them would loosen production secret handling (intent O4).
- **Installing through npm in the container.** The wrapper's install step fetches the platform package
  over the network; fetching the one platform tarball by digest keeps the job offline after the fetch.
- **A Bash write probe.** Tests Claude's built-in command checker, not agent-mcp; see Write check.

## Risks

- **The fake's Messages shape drifts** from what a later Claude expects. That is the point of the job: it
  fails on the bump, and the fake is updated with the pin.
- **`CLAUDE_CODE_OAUTH_TOKEN` handling changes** (e.g. Claude validates it against Anthropic first). The
  job fails at the bump; the fix is a new gate, not loosening `childEnv`.
- **Claude reads host state.** Locally it loaded `/etc/claude-code/managed-settings.json` and plugin MCP
  servers despite an empty `CLAUDE_CONFIG_DIR`. In the container neither exists; the driver also asserts
  the tool list holds no `mcp__` tool, so a leak fails loudly instead of reaching the network.
- **Shared-harness edits break `offline-codex`.** Both jobs run on every PR, and the Codex job's four modes
  are the regression check.
- Hosts: none. GitHub Actions minutes only.

## Verification

- O1: the `offline-claude` job runs `scripts/offline-fetch.sh ... claude` (digest checked) and the
  `--network none` container; the preflight asserts only `lo` and an invisible host sentinel.
- O2: `normal` mode passes with `succeeded`, `FIXTURE-DONE`, the `PROBE-CONTENT` tool result in the fake's
  log, and a tool list with no write or `mcp__` tools.
- O3: the wrong-digest step fails as expected; `--version` mismatch is asserted; `stall` ends `timed_out`,
  `wrong-port` sees only rejected connections, `egress` trips the detector. Each mode must fail when its
  fault is absent (checked once by hand per mode, recorded in the plan's evidence).
- O4: `git diff main -- src/` is empty.
- O5: `node --test test/offline-pins.test.ts` fails with a bumped `claudeTestedVersion` and passes
  with the pin.
