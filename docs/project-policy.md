# Troubleshooting `.agent-mcp.json`

A repository's `.agent-mcp.json` tightens agent-mcp's policy for runs inside
it ([config.md](config.md#per-project-policy-agent-mcpjson)). A broken file
fails closed: every run there is refused until it is fixed.

## Symptom

`run_start` (or `agent-mcp run`) is refused with
`reason: project_policy_invalid` and `project_policy: "invalid"`. Over MCP,
the text reply ends with:

```text
hint: project policy invalid: run `agent-mcp project check` in this repository
```

`agent-mcp doctor`, run inside the repository, shows
`fail  -  project-policy  invalid; run agent-mcp project check`.

## Find the cause

```bash
agent-mcp project check /path/to/repo
```

It prints one line per problem, as a JSON path and the rule it breaks, for
example `/backends/codex/enable: unknown key` or `/max_depth: must be a
nonnegative integer`, and exits 1. A valid file exits 0 and prints the
limits actually in force.

## Fix it

Edit or delete `.agent-mcp.json` in that checkout. It is read fresh for
every run, so the next run uses the change: no restart or reconnect.

## Prevent it

Run the check in CI or a pre-commit hook:

```bash
agent-mcp project check .
```

Add `"$schema"` pointing at `schema/project.schema.json` so your editor
flags a typo as you type it. A limit above the owner's is not an error (the
owner's applies), so a file valid on one host stays valid on another.
