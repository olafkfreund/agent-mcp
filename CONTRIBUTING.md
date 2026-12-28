# Contributing

## Setup

You need Node 22 or newer and git.

```sh
npm install
npm run check
npm run build
```

With Nix:

```sh
nix develop
```

`npm run check` runs the linter (`npm run lint`, oxlint), type-checks the sources
and the tests, and runs every test. Node runs the TypeScript directly, so there
is no test framework.

## Tests

Tests use fake backends only. They need no login, no API key and no network
access to a model, and they must stay that way. Use temporary `HOME` and XDG
directories; a test must never read or write your real client configuration.

`npm run check` runs a dry-run `npm pack`, which briefly replaces the
`plugins/claude/skills` symlink with a copy. If a run is interrupted, restore
it with:

```sh
node scripts/plugin-skills.mjs link
```

After changing the config schema:

```sh
npm run schema
```

If `package-lock.json` changes, update `npmDepsHash` in `flake.nix` and check
`nix build`.

## Offline CLI check

- **What it does:** the CI jobs `offline-codex` and `offline-claude` run the pinned Codex and Claude CLIs (versions in `test/offline/pins.json`) against a fake local model provider in a Docker container with no network and no credentials, through a real `agent-mcp` `run_start`. Each checks the answer and that nothing tried to reach the network, including the binary's own `--version` run. The Codex job also checks that Codex's sandbox refused a write; the Claude job checks that Claude read `probe.txt` and was offered no write or MCP tool. Fault runs (stall, wrong port, egress) and a wrong-digest fetch must each fail as expected.
- **Running it locally:** run `npm run offline-e2e` (needs Docker) for Codex, or `sh scripts/offline-e2e.sh --backend claude` for Claude. To run every mode, add `normal stall wrong-port egress`. The container mounts the checkout read-only, so run it only on a checkout without credentials in it.
- **Bumping a pin:** update the tested version and `test/offline/pins.json` together: for Codex, `codexTestedVersion` and the `url` from `npm view @openai/codex@<version>-linux-x64 dist.tarball`; for Claude, `claudeTestedVersion` and the `url` from `npm view @anthropic-ai/claude-code-linux-x64@<version> dist.tarball`. Pin the sha256 of that tarball, and the image digest if it changes. `test/offline-pins.test.ts` fails if they differ.
- **Fake config flags:** the Codex fake config sets `[features] plugins = false` and `[analytics] enabled = false`; without them Codex itself contacts `github.com` and `chatgpt.com`, which the job treats as egress. Claude gets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` for the same reason, and an empty `CLAUDE_CONFIG_DIR`.
- **Claude's credential:** Claude refuses to start a turn without one, so the job passes a fixed fake `CLAUDE_CODE_OAUTH_TOKEN`, with `ANTHROPIC_BASE_URL` pointing at the fake, both named in the test config's `backends.claude.extra_env`. `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are not used: `childEnv` strips them even when `extra_env` names them, and the job doesn't loosen that.
- **Runner requirements:** the Codex job needs `kernel.apparmor_restrict_unprivileged_userns=0` on the runner, and the container needs `seccomp=unconfined` and `apparmor=unconfined`, so Codex's `bwrap` sandbox can start. Without them the run fails closed. The Claude job needs no sysctl.
- **Scope:** `agy` is out of scope until it documents an offline endpoint.

## Changes

- Keep changes small and use the standard library or what is already here
  before adding a dependency.
- Add a test for new behaviour. A new backend follows
  [docs/adapters.md](docs/adapters.md).
- Update the docs when behaviour changes. A test fails when a tool, command,
  option, environment variable or error reason is not documented.
- Never commit account data, emails, host names, real prompts or secrets,
  including in fixtures.
- The `intent/`, `spec/` and `plan/` directories record how the project was
  designed. Contributors don't have to use that workflow.

Report security problems privately: see [SECURITY.md](SECURITY.md).
