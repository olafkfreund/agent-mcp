---
status: approved
issue: 38
intent: intent/2026-12-04-38-control-knobs.md
---

# Spec: Control knobs, part 2 (per-project policy)

Part b of #38. Part a (defaults and concurrency caps) shipped in PR #53.
The intent's decisions apply unchanged:

1. Two PRs under #38; this spec covers part b, the trust boundary.
3. Per-project fields: `protected_paths` and `protected_branches` (added
   to the owner's lists); `max_timeout_s`, `max_concurrent_runs` and
   `max_depth` (lowered only); `backends.<id>.enabled: false`. Nothing else.
4. The file is read only at the git top level of the run's `cwd` (for a
   created worktree, at its source checkout), read fresh for each run, and
   ignored outside a git work tree.

The intent's constraints apply as well. A repository can never loosen
anything. Unknown or loosening keys are refused with a fixed reason. Error
text never echoes the file or the caller's input.

## Design

### 1. The file

`<top level>/.agent-mcp.json`, for example:

```json
{
  "protected_paths": ["secrets", "/srv/shared"],
  "protected_branches": ["release"],
  "max_timeout_s": 900,
  "max_concurrent_runs": 1,
  "max_depth": 1,
  "backends": { "agy": { "enabled": false } }
}
```

A new `src/project.ts` parses it with a strict zod schema:

| Key | Rule |
|---|---|
| `protected_paths` | Up to 64 entries. An absolute entry is used as written; a relative one is resolved against the top level. Added to the owner's list. |
| `protected_branches` | Up to 64 branch names (the config's `name` rule). Added to the owner's list. |
| `max_timeout_s` | A positive integer. The effective limit is the lower of it and the owner's. |
| `max_concurrent_runs` | A positive integer. The effective limit is the lower of it and the owner's. |
| `max_depth` | A nonnegative integer. The effective limit is the lower of it and the owner's. |
| `backends` | Configured backend ids only. Each value is exactly `{ "enabled": false }`. |

**Reading the file:**
- The file is opened with `O_NOFOLLOW` and `fstat`, so a symlink or a
  non-regular file is refused. This means a symlinked file can't make
  agent-mcp read `/run/agenix/*`.
- The size limit is 64 KiB.
- The parsed object must be a plain JSON object.

**A limit above the owner's is not a refusal.** Taking the lower value
can never loosen anything. Refusing would make the same committed file work
on one host and stop every run on another whose owner config is stricter.
That mismatch is the likeliest way a correct file breaks a project. This
narrows the intent's "loosening keys are refused": the schema has no way to
express loosening at all, because `enabled` accepts only `false` and the
lists only add.

**One fixed refusal reason:** `project_policy_invalid`. The file can't be
read, isn't JSON, or has an unknown key or a wrong type (which includes
`enabled: true`). The reason text never quotes the file, a key or a value.

Unknown keys are refused, not ignored. Ignoring them would let a typo such
as `protected_path` silently protect nothing.

**When there is no file:**
- A missing file (`ENOENT`) means no project policy.
- A cwd outside a git work tree also means none: `git rev-parse
  --show-toplevel` fails, and the run goes on under the owner's config.

### 2. Where it applies (`src/runs.ts` `prepareRun`)

1. Resolve `cwd` first, with `resolveCwd` and the owner's config.
   - `request.cwd` is required, so it always exists.
   - This moves `resolveCwd` above the backend, timeout, depth and version
     checks. A refusal for a bad cwd now comes before
     `backend_unavailable`.
   - The recorded `cwd` is still set only after it resolves.
2. Run `loadProjectPolicy(cwd, config)`, which returns the **effective
   config**: a copy with the lists appended, the limits replaced by the
   lower project values, and the disabled backends set to
   `enabled: false`.
   - The owner's `default_timeout_s` is clamped to the effective
     `max_timeout_s`. A project that lowers the cap doesn't refuse every
     run that leaves out `timeout_s`; an explicit `timeout_s` above the cap
     still gets `invalid_timeout`.
3. Every later check reads the effective config:
   - `resolveCwd` again, now against the added protected paths;
   - the timeout, `checkDepth`, the `enabled` check (for both `backend` and
     `review_by`), `createWorktree`, `checkWorkspace` and
     `protected_branches`.
   - The refusal reasons stay the existing ones: `protected_path`,
     `protected_branch`, `invalid_timeout`, `max_depth`,
     `backend_unavailable` and `review_backend_unavailable`.
   - A default backend that the project disables is refused. It doesn't
     fall through to another default.
4. The run record gets `project_policy` (`"applied"` or `"invalid"`,
   see §3) whenever a file was found. `runs_list` and `run_status` show it,
   so a refusal can be traced to the project file without the reply naming
   a path.

**Created worktrees:** the file is read before `createWorktree`, at the top
level of the source checkout, which is what decision 4 says.

**Chained reviews (#35):** a chained review's cwd is the implementer's
created worktree, whose copy of the file the implementer could have edited
or deleted. So `followReview` passes the parent's effective config through
`link`, and the chained review doesn't read the file again.

**Batches (#36):** each `run_batch` member goes through `prepareRun` and
reads the file itself.

### 3. Diagnosing and fixing a broken file

A broken file has to be easy to prevent, easy to see and quick to fix.

**Prevent:**
- `agent-mcp project check [dir]` validates the file at the top level of
  `dir` (default: the current directory) against the same parser and the
  local owner config. It exits 0 for valid or absent and 1 for invalid, so a
  repository can run it in pre-commit or CI.
- `schema/project.schema.json` is published next to `config.schema.json`.
  A `"$schema"` key is allowed in the file, so editors flag a typo while it
  is typed.

**See:**
- A refused run's reply and record carry `project_policy: "invalid"`. An
  accepted or limit-refused run under a valid file carries
  `project_policy: "applied"`.
- The text fallback adds a fixed hint:
  `project policy invalid: run agent-mcp project check in this repository`.
- `agent-mcp doctor`, run inside a git work tree, adds a `project-policy`
  check line: absent, valid, or invalid.

**Explain:**
- `project check` prints, to the owner's own terminal and never to a tool
  reply, each problem as a JSON path and a fixed rule. Examples:
  `/max_timeout_s: must be a positive integer` and `/backends/agy/enabled:
  must be false`.
- It also prints the effective limits, so the owner can see what is
  actually in force.
- An unknown key is shown with control characters escaped and cut to 64
  characters, because the file is repository content.

**Fix:** edit or delete the file in that checkout. It is read fresh for
every run, so the next run sees the change. No restart or reconnect is
needed.

### 4. Concurrency (`drain`)

A run carries its project key (the top level) and the project's
`max_concurrent_runs` when the file sets one. `drain()`'s `free()` gains a
third check, `project:<top level>`, counted in `runningBy` like the
backend and role keys. The same rules apply: a capped run keeps its place in
the queue, and runs for other projects start ahead of it.

### 5. What doesn't change

- `agents_list` takes no cwd, so it keeps reporting the owner's `max_depth`
  and `enabled`.
- `config_preview` and `config_apply` read only the owner's file.
- The tool input schemas are untouched, so the agy byte budget is
  unaffected.

### 6. Docs

- `docs/config.md`: a new "Per-project policy" section covering the
  schema, the merge rules and the reasons.
- `docs/security.md`: a §"Per-project policy (#38)" trust note. The file
  is repository content; it can only tighten; it is not read through
  symlinks; nothing from it reaches a child's argv or env.
- `docs/tools.md`: `project_policy` on the record and the new reason.
- `docs/project-policy.md`: a short troubleshooting page covering the
  symptom, `project check`, and the fix.
- `CHANGELOG.md`.
- The `agent-mcp-delegate` skill: on `project_policy_invalid`, tell the
  owner to run `agent-mcp project check`. Never edit the file for them.

## Alternatives rejected

- **Read `HEAD:.agent-mcp.json` with `git show` instead of the working
  file.** An implementer can edit the working file, but since the file only
  tightens, the worst an edit can do is fall back to the owner's config.
  Reading the working file also lets the owner try a change before
  committing it.
- **Refuse a limit above the owner's.** A file valid on one host would
  stop every run on a stricter one. `project check` prints the effective
  limits instead, so the author still sees what is in force.
- **Walk up to the nearest `.agent-mcp.json`, as `.editorconfig` does.**
  Decision 4 says the top level only. Walking up would also let a file
  outside the repository apply.
- **Per-project defaults, models or `on_finish`.** These are excluded by
  decision 3. They would let a cloned repository choose what runs.

## Risks

- **A broken file stops every run in that repository** (fail closed). §3
  covers it: `project check` in CI or pre-commit catches it before it is
  committed; the reply's hint and `doctor` name the cause; editing or
  deleting the file fixes the next run.
- **The order of refusals changes.** A bad `cwd` is now refused before
  `backend_required` or `backend_unavailable`. That is visible only to a
  caller that sends both mistakes in one call; tests that assert the old
  order are updated.
- **Cost:** one `git rev-parse` and one small file read per run. A review
  already pays for a git snapshot.
- **A relative protected path that doesn't exist** fails with
  `protected_path_unresolved`, as an owner path does today. This is
  documented.
- **Hosts:** p620, razer and p510 after the deploy. Nothing changes until a
  repository adds the file.

## Verification

- `npm run check` with new tests in `src/project.test.ts` and
  `src/runs.test.ts`:
  - **Parsing:** each key and `$schema` accepted; an unknown key, a wrong
    type, `enabled: true`, a non-object, more than 64 KiB, a symlink and a
    FIFO are refused with `project_policy_invalid`, and no reply text
    contains any part of the file; a limit above the owner's is accepted
    and the owner's applies.
  - **`project check`:** exit codes 0 and 1; one JSON-path line per
    problem; an unknown key with control characters is printed escaped;
    the effective limits are printed. `doctor` shows the `project-policy`
    line inside a repository and omits it outside one.
  - **Schema parity:** `schema/project.schema.json` accepts and rejects the
    same fixtures as the zod parser.
  - **No project policy:** no file, and a cwd outside git, both run under
    the owner's config.
  - **Merging:**
    - an added protected path and branch refuse an implement run;
    - a relative path resolves against the top level;
    - a lower `max_depth` refuses at the right depth;
    - a lower `max_timeout_s` refuses an explicit larger timeout and clamps
      the default;
    - a disabled backend is refused even when it is the configured
      default.
  - **The record:** `project_policy: "applied"` on accepted and
    limit-refused runs, `"invalid"` on a broken file, and absent without a
    file.
  - **Chained review:** after the implementer deletes the file in its
    worktree, the review still runs under the parent's effective config.
  - **Concurrency:** with `max_concurrent_runs: 1` in project A, a second
    A run waits while a run in project B, queued after it, starts.
  - **Fresh per run:** editing the file between two runs changes the second
    one.
- `nix build`.
- **Live after the deploy:** a scratch repository with a
  `.agent-mcp.json` that disables `codex` gets `backend_unavailable` and
  `project_policy: "applied"` for a Codex ask. A typo in the file gives
  `project_policy_invalid`, and `project check` names the key. After the
  file is fixed, the same ask succeeds without a restart.
