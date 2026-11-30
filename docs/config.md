# Configuration

agent-mcp reads JSON from `$XDG_CONFIG_HOME/agent-mcp/config.json`
(`~/.config/agent-mcp/config.json` by default). If `AGENT_MCP_CONFIG` names a
second file, it is laid over the first: objects merge, arrays and single values
replace. A named overlay that doesn't exist is an error, so a typo can't
silently drop guards or protected paths.

Unknown keys are rejected. When a file is invalid, commands say only which
kind of file (config or overlay) is wrong. `schema/config.schema.json` gives
editors completion and shows the mistake.

The server reads the config when it starts. The top-level keys are `roles`,
`backends`, `policy` and `herdr`.

## Minimal example

```json
{
  "$schema": "../schema/config.schema.json",
  "roles": {
    "explorer": { "codex": { "model": "<codex-model>", "effort": "low" } },
    "reviewer": { "claude": { "model": "<claude-model>", "effort": "medium" } },
    "worker": {
      "child_mcp": [],
      "agy": { "model": "<agy-model>" }
    }
  },
  "policy": { "protected_paths": ["~/.config/nixos"] }
}
```

There are no default models: a run needs a role entry for its backend. See
`examples/config.example.json` for every role, and
`examples/owner-overlay.example.json` for a fuller overlay with guards, coder
markers and herdr.

A protected path that doesn't exist blocks every run
(`protected_path_unresolved`), so list only paths you have.

## roles

`roles.manager`, `roles.reviewer`, `roles.worker`, `roles.explorer`. No other
role names are accepted.

| Key | Default | Meaning |
| --- | --- | --- |
| `child_mcp` | `[]` | MCP servers the child may use, by name, or `"inherit"` for all |
| `allow_delegate` | `false` | allows `agent-mcp` itself in the list; required for `"inherit"` |
| `allowed_models` | unset | when set, a per-run `model` must be one of these |
| `claude`, `codex`, `agy` | unset | settings for that backend |

Per backend:

| Key | Meaning |
| --- | --- |
| `model` | required |
| `effort` | reasoning effort; agy model names usually carry it |
| `mode` | agy `--mode` for `implement` (default `accept-edits`) |
| `sandbox` | Codex: `read-only`, `workspace-write` (default for `implement`) or `danger-full-access`. agy: `true` or `false`. Not accepted for Claude |
| `permission_mode` | Claude permission mode for `implement` (default `acceptEdits`, because headless `default` mode denies every edit). For agy, `bypassPermissions` skips permission prompts on `implement` |
| `agent` | a named agent of the backend |
| `profile` | Codex profile; selects exec mode |

`review` and `ask` are read-only whatever these say.

## backends

`backends.claude`, `backends.codex`, `backends.agy`.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true`; `false` for agy | agy must be turned on explicitly; see the README's vendor terms |
| `binary` | the backend's name | an absolute path, or a name looked up on `PATH`; resolved once to a real file |
| `extra_env` | `[]` | extra variable names passed to the child; API keys are removed anyway |
| `allow_unverified` | `false` | lets `review` and `ask` run on an unverified version |
| `profile_mode` | `"app-server"` | Codex only: `app-server` or `exec` |

## policy

| Key | Default | Meaning |
| --- | --- | --- |
| `protected_paths` | `[]` | no run may use a directory under these; absolute or `~/` |
| `protected_branches` | `["main", "master"]` | `implement` is refused on these |
| `max_depth` | `2` | delegation depth at which `run_start` is refused |
| `default_timeout_s` | `1200` | |
| `max_timeout_s` | `3600` | |
| `max_concurrent_runs` | `4` | further runs queue |
| `required_guards` | `{}` | per backend: `[{ "path": "…", "kind": "executable" \| "file" }]`, checked before `implement` |
| `guard_probe` | `{}` | per backend: a command (argv list) that proves the guard works |
| `transient_errors` | `["connecting to sandbox server"]` | error texts that get one retry |
| `coder_markers` | `{}` | per backend: variables set on `implement` children, so your hooks can recognise them |

### Guards

Each guard has a `path` and a `kind`. An `implement` run is refused with
`guard_missing` if a listed guard is absent (or, for the kind `executable`, not
executable). When `guard_probe` is set for a backend,
`implement` also needs a passed probe for the current backend version, or it is
refused as `guard_unprobed`. The command runs with the child environment, and
only under `agent-mcp doctor --probe`; exit 0 means passed.

Claude children additionally get each `executable` guard as a blocking
`PreToolUse` hook on `Bash`.

## herdr

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | spawn children as `<wrapper> <backend> <command…>` |
| `wrapper` | `"herdr-run"` | |

The wrapper is used only when the server runs inside herdr (`HERDR_ENV=1`)
and `agent-mcp doctor` has recorded that it passes stdin and stdout through
unchanged, with the child in the wrapper's process group (Linux). Otherwise
children are spawned directly, with one warning on stderr. Only the `HERDR_*`
variables the wrapper needs are passed on.

## State

Under `$XDG_STATE_HOME/agent-mcp/` (`~/.local/state/agent-mcp/` by default):

- `runs/<id>/`: `meta.json`, `events.ndjson`, `final.md` and files generated
  for the backend. The directory is private (mode 0700). Runs are not pruned;
  delete old directories yourself.
- `probes.json`: per backend `{version, ok, at, guard?}`, plus the herdr probe
  result. `ok` counts for that exact version only.

## Environment variables

| Variable | Use |
| --- | --- |
| `AGENT_MCP_CONFIG` | overlay file |
| `AGENT_MCP_DEPTH` | delegation depth; set by agent-mcp on children |
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME` | locations; relative values are ignored |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | passed to that backend's children |
