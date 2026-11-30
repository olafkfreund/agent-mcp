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

`npm run check` type-checks the sources and the tests and runs every test.
Node runs the TypeScript directly, so there is no test framework or linter.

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

## Changes

- Keep changes small and use the standard library or what is already here
  before adding a dependency.
- Add a test for new behaviour. A new backend follows
  [docs/adapters.md](docs/adapters.md).
- Update the docs when behaviour changes.
- Never commit account data, emails, host names, real prompts or secrets,
  including in fixtures.
- The `intent/`, `spec/` and `plan/` directories record how the project was
  designed. Contributors don't have to use that workflow.

Report security problems privately: see [SECURITY.md](SECURITY.md).
