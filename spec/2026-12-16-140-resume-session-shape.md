---
status: approved
issue: 140
intent: intent/2026-12-16-140-resume-session-shape.md
---

# Spec: resume_session can be parsed as a CLI option

## Design

1. **One shape rule, at the request boundary.** `src/run-schemas.ts:43` changes `resume_session: name.optional()`
   to a string matching `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` (owner's decision 1), exported as
   `validSessionId` next to `validTier` (line 15). A failing value fails the request schema, which
   `RunManager.start` already reports as `invalid_request` (`src/runs.ts:291`; owner's decision 2). The MCP
   tool schema (`src/server.ts:219`, `z.string()`) gets the same refine so the server refuses it before the
   manager; the CLI (`src/commands.ts:140`) goes through the manager's schema.
2. **Codex exec: options before the id, then `--`.** `src/backends/codex.ts:577` today pushes
   `resume <id>` and then the flags. It changes to `resume`, then the flags (`--json`, `-m`, `-o`,
   `--output-schema`, `--skip-git-repo-check`), then `--`, the id and `-` (the stdin prompt). A first run
   (no resume) keeps its argv byte for byte.
3. **Claude and agy print** keep `--resume <id>` and `--conversation <id>`: with the shape rule an id can't
   start with `-`, so it can't be read as an option. Codex app-server and agy ACP pass the id inside JSON and
   need nothing.
4. `docs/tools.md` (the `resume_session` row near line 118) states the accepted shape; `CHANGELOG.md` gets a
   Security line.

## Alternatives rejected

- **Per-backend escaping only:** Claude's and agy's CLIs have no documented end-of-options handling for an
  option's value; one rule at the boundary covers every backend, including future ones.
- **Binding the id to an earlier agent-mcp run** (the Codex review's broader suggestion): a separate design
  question (an id from outside agent-mcp is a supported use today); out of scope.

## Risks

- A real id outside the shape would be refused. Codex and Claude ids are UUIDs and agy's are UUIDs; existing
  tests use ids like `old-session` and `s1`, which pass.
- Codex exec's argument order changes for resumes only; covered by the exec argv test.

## Verification

- O1: `test/runs.test.ts`: `start` with `resume_session` `--dangerously-bypass-approvals-and-sandbox`, `a b`,
  `x\ny` and a 129-character id returns `invalid_request` and starts no adapter; `test/server.test.ts`: the
  MCP tool refuses the same values.
- O2: `test/codex.test.ts`: an exec resume's argv has the flags before `--`, then the id, then `-`; a red run
  shows today's order.
- O3: existing resume tests for Codex (app-server and exec), Claude and agy (ACP and print) pass unchanged; a
  UUID id is accepted.
- O4: `npm run check`.
