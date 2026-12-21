---
status: approved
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
| O3 The job fails on a wrong digest, a version mismatch, egress, a timeout or missing traffic | the job's wrong-digest step and `stall`, `wrong-port`, `egress` modes pass; the detector covers the `--version` run too; each of the four modes fails once by hand when its fault is removed (step 3 red runs) | pre-merge |
| O4 Production code is unchanged | `git diff origin/main -- src/` is empty | pre-merge |
| O5 Bumping claudeTestedVersion without the pin fails a unit test | `node --test test/offline-pins.test.ts`, and a red run with the pin's version edited | pre-merge |

## Steps

1. test/offline/pins.json: add `"claude": { "version": "2.1.332", "url":
   "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.332.tgz",
   "sha256": "1c89f2f1e0bee93742cff8de9181fc07c702ce0651f1492bb3b97487d3a84af1", "binary": "package/claude" }`.
   Before pinning, download the url once to a file; its full SHA-256 (`sha256sum <file>`) must equal those 64
   characters, and its SHA-512 in base64 (`openssl dgst -sha512 -binary <file> | base64 -w0`) must equal the
   part after `sha512-` of `npm view @anthropic-ai/claude-code-linux-x64@2.1.332 dist.integrity`. Stop and
   report if either differs. scripts/offline-fetch.sh: take the backend as `$3`, default `codex`,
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
   at index 0 (`content_block_start` with `{type: "tool_use", id: "toolu_1", name: "Read", input: {}}`, one
   `content_block_delta` `input_json_delta` whose `partial_json` is `{"file_path": "<cwd>/probe.txt"}`, where
   `<cwd>` is the absolute fixture workspace the fake gets as its third argument, then `content_block_stop`)
   and `message_delta` with `stop_reason: tool_use`; for one that holds a `tool_result`, a text block at
   index 0 (`content_block_start` `{type: "text", text: ""}`, one `text_delta` `FIXTURE-DONE`,
   `content_block_stop`) and `message_delta` with `stop_reason: end_turn`; both end with `message_stop`.
   `message_start` carries `{id, type: "message", role: "assistant", model, content: [], stop_reason: null,
   usage: {input_tokens: 1, output_tokens: 1}}`. Log a `FixtureRequest` row: `url`, `auth` (an `authorization` or `x-api-key` header),
   `model`, `user` (the first user text), `output` (the tool result as text), and a new `tools` field (the
   tool names). `stall` and `wrong-port` behave as today for both wires. test/offline-e2e.test.ts: start the
   fake on a free port with a temp `cwd`, post the two Messages requests to `/v1/messages?beta=true`, and
   check the event sequence of both turns, that `Read.file_path` equals `<cwd>/probe.txt`, and the log rows
   (url with its query string, auth, tools, output) → verify by `node --test test/offline-e2e.test.ts`.
   Deps: none
   Traps: the Codex path must not change (its rows feed `checkResult`). The fake keeps working when no third
   argument is given (Codex).
   Skills: none
3. scripts/offline-e2e.ts: add `--backend codex|claude` (default `codex`) and `--claude` (default
   `/claude`), and for claude: `parseVersion` also reads `^(\S+) \(Claude Code\)`; `env` gains
   `CLAUDE_CONFIG_DIR` (empty dir under the root), `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`,
   `CLAUDE_CODE_OAUTH_TOKEN=offline-fake` and, unless `egress`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`;
   the overlay sets `roles.*.claude = { model: "sonnet" }` and `backends.claude = { binary, extra_env:
   [the three names] }`; the run is `run_start` `backend: "claude"`. Add `checkClaudeResult(state, finalText,
   requests)`: `succeeded`, `FIXTURE-DONE`, two `POST` requests to `/v1/messages`, `auth` true, the first
   with no output, the second's output holding `PROBE-CONTENT`, and no `Edit`, `Write`, `NotebookEdit` or
   `mcp__*` name in any request's `tools`. The stall check accepts the Messages url. The driver forks the
   fake with `cwd` as its third argument. Detector order, for both backends: bind the DNS sink and take the
   counter baseline (`selfTest`) before the first run of the downloaded binary; then run `--version` and
   assert it caused no egress (no DNS query, counters equal to the baseline); then take the run's baseline
   and run `run_start`, so `egress` mode is decided by the run alone. Otherwise the preflight, DNS sink,
   counters and sentinel stay as they are. scripts/offline-e2e.sh: accept `--backend <b>`
   first (default `codex`), fetch with that backend into `$work/<b>`, mount it at `/<b>`, pass
   `--backend <b>` to the driver. test/offline-e2e.test.ts: unit cases for `checkClaudeResult` (passes on
   good rows; fails on a write tool, an `mcp__` tool, missing auth, missing `PROBE-CONTENT`) and the Claude
   `parseVersion` → verify by `node --test test/offline-e2e.test.ts`, then `sh scripts/offline-e2e.sh
   --backend claude normal stall wrong-port egress` and `sh scripts/offline-e2e.sh normal stall wrong-port
   egress` (both pass, Docker on p620); red runs for Claude, by hand with a local edit that is then reverted,
   recorded as `3 red:` lines, each must fail: `normal` with the fake answering `FIXTURE-WRONG`; `egress`
   with the traffic switch left on; `stall` with the driver in stall mode but the fake answering normally;
   `wrong-port` with the driver in wrong-port mode but the fake listening on the right port.
   Deps: 1, 2
   Traps: the container must not mount `/etc/claude-code` or `~/.claude`; it does mount the checkout
   read-only, so a local run assumes the checkout holds no credentials (in CI the `secrets` job scans it); the driver clears the env at the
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

- 1: `curl -fsSL <url> | sha256sum` → `1c89f2f1e0bee93742cff8de9181fc07c702ce0651f1492bb3b97487d3a84af1` (equals the pin); base64 sha512 equals `npm view … dist.integrity` (`sha512-f4JWhzwY…zLcw==`)
- 1: `node --test test/offline-pins.test.ts` → 5 pass, 0 fail
- 1 red: the same with `pins.claude.version` set to `2.1.331` → 4 pass, 1 fail
- 2: `node --test test/offline-e2e.test.ts` → 9 pass, 0 fail (new: the fake's Claude Messages turn)
- 3: `node --test test/offline-e2e.test.ts` → 14 pass, 0 fail; `tsc --noEmit -p tsconfig.test.json` → clean
- 3: `sh scripts/offline-e2e.sh --backend claude normal stall wrong-port egress` → exit 0, four PASS: normal `succeeded` 2 requests; stall `timed_out`; wrong-port `timed_out`, 0 requests, 7 rejected connections; egress `succeeded` with DNS queries for `api.anthropic.com` caught (p620, Docker)
- 3: `sh scripts/offline-e2e.sh normal stall wrong-port egress` (Codex) → exit 0, four PASS
- 3 red: `sh scripts/offline-e2e.sh --backend claude normal` with the fake answering `FIXTURE-WRONG` → exit 1, `AssertionError: Expected values to be strictly equal`
- 3 red: `sh scripts/offline-e2e.sh --backend claude egress` with the traffic switch left on → exit 1, `AssertionError: {"baseline":[1,1],"end":[1,1],"queries":[]}`
- 3 red: `sh scripts/offline-e2e.sh --backend claude stall` with the fake answering instead of stalling → exit 1, `AssertionError: Expected values to be strictly equal` (state)
- 3 red: `sh scripts/offline-e2e.sh --backend claude wrong-port` with the fake on the right port → exit 1, `AssertionError: expected only rejected connections`
- O2: `sh scripts/offline-e2e.sh --backend claude normal` → PASS, `succeeded`, `FIXTURE-DONE`, `PROBE-CONTENT` in the tool result
- O3: the four Claude red runs above, and the `--version` run checked egress-free before the run baseline
- 3: after codex-diff r1, `sh scripts/offline-e2e.sh --backend claude normal stall wrong-port egress` → exit 0, 4 PASS (Docker default seccomp and AppArmor); Codex's four modes → exit 0, 4 PASS
- 4: PR #195 CI run 50770467185 → `offline-claude`, `offline-codex`, `node`, `nix`, `secrets` all pass
- 5: `npm run check` → exit 0, 995 pass, 0 fail
- O1: CI `offline-claude` (job 156671626075) → wrong-digest step prints `sha256sum: WARNING: 1 computed checksum did NOT match`; each of the four modes prints `Preflight passed for loopback isolation, pinned version and egress detector` and `PASS`
- O4: `git diff main...HEAD -- src/` → empty
- O5: `node --test test/offline-pins.test.ts` → fails with a mismatched Claude pin, passes with the pin

## Review triage
- codex r1: 4 findings
- codex r1 F1 the driver runs the downloaded binary (`--version`) before the DNS sink and counter baseline exist, so egress then goes unseen, and egress mode could pass on the version probe alone => fixed (step 3: detector first, `--version` asserted egress-free, the run measured from its own baseline)
- codex r1 F2 O3 promises a red run per mode but step 3 had only `normal` and `egress` => fixed (step 3: `stall` and `wrong-port` red runs added)
- codex r1 F3 step 1's digest check compared an abbreviated sha256 and mixed it with a sha512 => fixed (step 1: full sha256 against the pin, base64 sha512 against `dist.integrity`, from one download)
- codex r1 F4 the fake needs the workspace path but the driver never passed it => fixed (step 2 and 3: `cwd` as the fake's third argument; unit test asserts `Read.file_path`)
- codex-diff r1: 5 findings
- codex-diff r1 F1 the stall check accepted either wire for either backend, weakening the Codex check => fixed (scripts/offline-e2e.ts: the stalled request must be on the selected backend's wire)
- codex-diff r1 F2 Claude ran with seccomp and AppArmor unconfined, an exception only Codex's bwrap needs => fixed (scripts/offline-e2e.sh: the relaxed profiles apply to Codex only)
- codex-diff r1 F3 the fake's unit test picked a random port that might be taken => fixed (test/offline/fake-provider.ts reports the port it listens on; the test passes 0)
- codex-diff r1 F4 the final Messages turn's event sequence was not asserted => fixed (test/offline-e2e.test.ts: both turns' full sequence)
- codex-diff r1 F5 Evidence lacked step 4's CI results, step 5's check and O1/O4 => fixed (Evidence: O4 recorded; step 4/5 and O1 lines added from the PR's CI run and npm run check)
