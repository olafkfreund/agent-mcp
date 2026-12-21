---
status: draft
issue: 188
spec: spec/2026-12-19-188-offline-claude.md
tiers:
  1: "heavy — the digest check gates running an external executable (supply chain)"
  2: "standard — new fake wire with a unit test; no isolation logic"
  3: "heavy — shared preflight, egress detector and result checks are both jobs' critical invariant"
  4: "heavy — a CI workflow that downloads and runs an external binary (supply chain)"
  5: "light — one docs file, checked by npm run check"
reviewers:
  - codex      # plan review (team policy: plan reviewer; steps are heavy)
  - codex-diff # diff review (team policy: a provider other than the implementer; the manager implements every step)
files:
  - plan/2026-12-19-188-offline-claude.md
  - test/offline/pins.json
  - scripts/offline-fetch.sh
  - test/offline-pins.test.ts
  - test/offline/fake-provider.ts
  - test/offline-e2e.test.ts
  - scripts/offline-e2e.ts
  - scripts/offline-e2e.sh
  - .github/workflows/ci.yml
  - docs/onboarding.md
dependencies:
  - test/offline/pins.json # adds the pinned Claude linux-x64 package (version, url, sha256)
---

# Plan: run the pinned Claude CLI against a fake local provider in CI, offline

The approved spec, carried over. A new CI job `offline-claude` runs the pinned Claude CLI 2.1.332 (the native
`@anthropic-ai/claude-code-linux-x64` package, fetched by URL and checked by sha256) in the same
`--network none` container as `offline-codex`, against a loopback fake Messages server, through one real
agent-mcp `run_start` (backend `claude`, kind `ask`). The harness becomes per backend (`--backend codex|claude`)
instead of being copied. No production code changes: the fake endpoint, a fixed dummy
`CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` reach Claude only through the test
config's `backends.claude.extra_env`; `childEnv` (`src/policy.ts:555-578`) still strips `ANTHROPIC_API_KEY`
and `ANTHROPIC_AUTH_TOKEN`. Modes as for Codex: `normal`, `stall`, `wrong-port`, `egress` (`egress` leaves out
the traffic switch, and the detector must fire). Claude's fixture turn calls `Read` on `probe.txt` (proven
offline on 2026-12-20); the write check is that the tool list Claude sends holds no `Edit`, `Write`,
`NotebookEdit` or `mcp__` tool, not a Bash write.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 CI runs the exact pinned Claude CLI, digest-checked, in a no-network container with no host credentials | the `offline-claude` job on the PR: fetch with `claude`, the preflight lines (only `lo`, sentinel invisible) in its log | pre-merge |
| O2 One agent-mcp claude ask runs end to end against the fake and returns the fixture answer | `offline-claude` `normal` mode prints `PASS` with `succeeded`, `FIXTURE-DONE`, a tool result holding `PROBE-CONTENT` | pre-merge |
| O3 The job fails on a wrong digest, a version mismatch, egress, a timeout or missing traffic | the job's wrong-digest step and `stall`, `wrong-port`, `egress` modes pass; each mode fails once by hand when its fault is absent (step 3 red runs) | pre-merge |
| O4 Production code is unchanged | `git diff origin/main -- src/` is empty | pre-merge |
| O5 Bumping claudeTestedVersion without the pin fails a unit test | `node --test test/offline-pins.test.ts`, and a red run with the pin's version edited | pre-merge |

## Steps

1. test/offline/pins.json: add `"claude": { "version": "2.1.332", "url":
   "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.332.tgz",
   "sha256": <re-taken>, "binary": "package/claude" }`. Re-take the sha256 with
   `curl -fsSL <url> | sha256sum` and compare it with the gate's `1c89f2f1…a84af1` and with the registry's
   `dist.integrity` (`npm view @anthropic-ai/claude-code-linux-x64@2.1.332 dist.integrity`, sha512 of the same
   bytes); stop and report if any differ. scripts/offline-fetch.sh: take the backend as `$3`, default `codex`,
   accept only `codex` or `claude`, and read `p[backend]` in `field()` (line 7). test/offline-pins.test.ts:
   assert `pins.claude.version === claudeTestedVersion` (import from `src/backends/claude.ts`), the url
   names `claude-code-linux-x64-<version>.tgz`, the sha256 shape; run the wrong-digest test for both
   backends (a loop over `["codex", "claude"]`, passing the backend to the script); and an unknown backend
   exits non-zero → verify by `node --test test/offline-pins.test.ts`; red: set `pins.claude.version` to
   `2.1.331` locally and see it fail, then restore.
   Deps: none
   Traps: the script is `#!/bin/sh` (no bash), run directly; keep the `case` path checks and `sha256sum -c`
   before `mkdir`. The test needs `curl`, `tar`, `sha256sum` and `LC_ALL=C` (#192).
   Skills: none
2. test/offline/fake-provider.ts: serve `POST /v1/messages` (any query string) beside `/v1/responses`.
   Stream SSE: `message_start`; for a request whose last message holds no `tool_result`, a `tool_use` block
   (`id` `toolu_1`, `name` `Read`, `input` via one `input_json_delta` of `{"file_path": "probe.txt"}` resolved
   by the fake against the `cwd` it is given as a third argument) and `message_delta` `stop_reason: tool_use`;
   for one that holds a `tool_result`, a text block `FIXTURE-DONE` and `stop_reason: end_turn`; then
   `message_stop`. Log a `FixtureRequest` row: `url`, `auth` (an `authorization` or `x-api-key` header),
   `model`, `user` (the first user text), `output` (the tool result as text), and a new `tools` field (the
   tool names). `stall` and `wrong-port` behave as today for both wires. test/offline-e2e.test.ts: start the
   fake on a free port, post the two Messages requests in order, and check the event sequence and the log
   rows → verify by `node --test test/offline-e2e.test.ts`.
   Deps: none
   Traps: the Codex path must not change (its rows feed `checkResult`). Reference: the gate's `fake2.mjs`.
   Skills: none
3. scripts/offline-e2e.ts: add `--backend codex|claude` (default `codex`) and `--claude` (default
   `/claude`), and for claude: `parseVersion` also reads `^(\S+) \(Claude Code\)`; `env` gains
   `CLAUDE_CONFIG_DIR` (empty dir under the root), `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`,
   `CLAUDE_CODE_OAUTH_TOKEN=offline-fake` and, unless `egress`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`;
   the overlay sets `roles.*.claude = { model: "sonnet" }` and `backends.claude = { binary, extra_env:
   [the three names] }`; the run is `run_start` `backend: "claude"`. Add `checkClaudeResult(state, finalText,
   requests)`: `succeeded`, `FIXTURE-DONE`, two `POST` requests to `/v1/messages`, `auth` true, the first
   with no output, the second's output holding `PROBE-CONTENT`, and no `Edit`, `Write`, `NotebookEdit` or
   `mcp__*` name in any request's `tools`. The stall check accepts the Messages url. The preflight, DNS
   sink, counters and sentinel stay shared and unchanged. scripts/offline-e2e.sh: accept `--backend <b>`
   first (default `codex`), fetch with that backend into `$work/<b>`, mount it at `/<b>`, pass
   `--backend <b>` to the driver. test/offline-e2e.test.ts: unit cases for `checkClaudeResult` (passes on
   good rows; fails on a write tool, an `mcp__` tool, missing auth, missing `PROBE-CONTENT`) and the Claude
   `parseVersion` → verify by `node --test test/offline-e2e.test.ts`, then `sh scripts/offline-e2e.sh
   --backend claude normal stall wrong-port egress` and `sh scripts/offline-e2e.sh normal stall wrong-port
   egress` (both pass, Docker on p620); red runs, by hand, recorded as `3 red:` lines: `normal` with the fake
   answering `FIXTURE-WRONG`, and `egress` with the traffic switch left on, each must fail.
   Deps: 1, 2
   Traps: the container must not mount `/etc/claude-code` or `~/.claude`; the driver clears the env at the
   exec boundary (`/usr/bin/env -i`), keep that. On p620 the host's leaked processes slow `/proc` scans
   (session note), not this job. Claude's state dirs live under the run root, as Codex's do.
   Skills: none
4. .github/workflows/ci.yml: add job `offline-claude` after `offline-codex` (line 63): same `runs-on`,
   `timeout-minutes`, `permissions: contents: read`, the same pinned `checkout` and `setup-node` and
   `npm ci`, the wrong-digest step with `claude` passed to the fetch and `p.claude.sha256` mutated, then
   `sh scripts/offline-e2e.sh --backend claude normal stall wrong-port egress`. No apparmor sysctl step
   (no bwrap) → verify by the job on the PR, plus `offline-codex` unchanged and green.
   Deps: 3
   Traps: actions stay pinned by commit SHA; no secrets referenced; `git push --force` is blocked, so
   update the branch by merging main.
   Skills: none
5. docs/onboarding.md:515-522: describe both jobs; how to bump the Claude pin (`npm view
   @anthropic-ai/claude-code-linux-x64@<v> dist.tarball`, its sha256, `claudeTestedVersion`); the dummy
   token and the traffic switch, and why `ANTHROPIC_API_KEY` is not used; run locally with
   `sh scripts/offline-e2e.sh --backend claude`; remove the "stage two" scope line, keep the agy line →
   verify by `npm run check`.
   Deps: 3
   Traps: none
   Skills: none

## Tests

- `node --test test/offline-pins.test.ts test/offline-e2e.test.ts` → all pass.
- `sh scripts/offline-e2e.sh --backend claude normal stall wrong-port egress` → four `PASS` lines.
- `sh scripts/offline-e2e.sh normal stall wrong-port egress` → four `PASS` lines (Codex unchanged).
- `npm run check` → exit 0.
- CI: `offline-claude`, `offline-codex`, `node`, `secrets` green on the PR.

## Rollback

Revert the merge. Only test, script, CI and docs files change; production code is untouched.

## Deviations

None yet.

## Evidence

## Review triage
