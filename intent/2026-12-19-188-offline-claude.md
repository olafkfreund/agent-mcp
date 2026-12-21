---
status: approved
issue: 188
author: olafkfreund
---

# Intent: run the pinned Claude CLI against a fake local provider in CI, offline

## Problem

Stage two of #177. The `offline-codex` CI job (`.github/workflows/ci.yml:39-63`) runs the pinned Codex CLI
against a loopback fake provider with no network. Nothing does the same for Claude 2.1.332
(`claudeTestedVersion`, `src/backends/claude.ts:15`). A Claude release that changes its flags, its
stream-json events or its request shape is found only by a manual `scripts/e2e.ts` run or a failed real run.

The gate in #188 passed on 2026-12-19 (recorded on the issue):
- the CLI is the native package `@anthropic-ai/claude-code-linux-x64@2.1.332`, pinnable by sha256;
- in a loopback-only namespace, with an empty `CLAUDE_CONFIG_DIR` and `HOME`, agent-mcp's own argument
  shape returned the fixture's answer from a fake `POST /v1/messages` (streaming);
- it needs a dummy credential. `childEnv` strips `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` even when
  `extra_env` names them (`src/policy.ts:557`), but a dummy `CLAUDE_CODE_OAUTH_TOKEN` passes through
  `extra_env` and works;
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` stops every connect Claude itself makes to Anthropic
  (22 attempts without it, 0 with it).

## Proposed outcome

- **O1.** A CI job runs the exact pinned Claude CLI, fetched by URL and checked against a SHA-256 in
  `test/offline/pins.json`, in a container with no network (`--network none`) and no host credentials.
- **O2.** In that job a fake Messages provider on loopback answers Claude, and one agent-mcp request
  (`run_start`, backend `claude`, kind `ask`) runs end to end and returns the fixture's answer and a
  terminal state. The fake checks it received the expected request.
- **O3.** The job fails on a wrong digest, a version that differs from `claudeTestedVersion`, a network
  egress attempt, a timeout, or missing fixture traffic.
- **O4.** Production code is unchanged: no CI-only switch in the Claude adapter, and `childEnv`'s secret
  stripping is as it is. The fake endpoint and dummy credential come only from test config `extra_env`.
- **O5.** Bumping `claudeTestedVersion` without bumping the Claude pin fails a unit test.

## Affected users and systems

- `.github/workflows/ci.yml`, `test/offline/pins.json`, `scripts/offline-fetch.sh`, `scripts/offline-e2e.sh`
  and `scripts/offline-e2e.ts` (or a Claude sibling), `test/offline/fake-provider.ts` (a Messages
  endpoint), `test/offline-pins.test.ts`, and the docs that describe `offline-codex`.
- GitHub Actions minutes on `ubuntu-24.04`. No host deploys.
- Maintainers: each Claude bump also bumps a checksum in the repo.

## Constraints

- No network in the job after the artifacts are fetched and verified; no real Anthropic credential in CI.
- Supply chain: the Claude package pinned by version and SHA-256; the base image stays pinned by digest.
- The Codex job's checks must not weaken; `scripts/e2e.ts` stays the manual real-model suite.
- Locally, `/etc/claude-code/managed-settings.json` loads even with an empty config dir and its hooks reach
  the network. The CI runner has no such file; the container must not mount it.
- Heavy tier, as for #177: a CI job that downloads and runs an external binary, with an egress detector as
  its critical invariant. Intent, spec and plan, each approved.
- #193 changed `test/offline-pins.test.ts` (merged); this branch includes it.

## Open questions

1. **One job or two?** Recommended: a separate `offline-claude` job that shares the fetch, the container and
   the driver, so a Claude failure never hides a Codex result and each can be re-run alone.
2. **Dummy credential:** a fixed fake `CLAUDE_CODE_OAUTH_TOKEN` named in test `extra_env`. Acceptable, or
   should the spec look for a route that needs no credential at all (none found in the gate)?
3. **Fault modes:** recommended the same set as Codex (`normal`, `stall`, `wrong-port`, `egress`), where
   `egress` leaves out `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and the detector must fire.

## Decisions (owner, 2026-12-20, accepting the recommendations)

1. A separate `offline-claude` job, sharing the fetch, container and driver with `offline-codex`.
2. A fixed fake `CLAUDE_CODE_OAUTH_TOKEN`, named in test `extra_env`, is the credential.
3. Fault modes as for Codex: `normal`, `stall`, `wrong-port`, `egress`; `egress` leaves out
   `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and the detector must fire.
4. #193 has merged; this branch starts from it.
