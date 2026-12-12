---
status: approved
issue: 110
intent: intent/2026-12-12-110-assign-skills.md
---

# Spec: Assign skills to delegated runs, from any manager to any backend

The intent is approved with its proposed answers: trusted folders are each backend's skill folder plus
`~/.agents/skills`; review and ask runs may get skills; at most 64 KiB of skill text per run; extra files are
read from the skill's folder.

## Design

### Request

`runRequestSchema` (`src/run-schemas.ts`) gets `skills: string[]`, optional, 1 to 8 unique names. Each name
matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`: no `/`, no `..`, so a name can only be a direct entry of a
trusted folder. `batchRequestSchema` picks `skills` too, and every member gets the same skills.
`src/server.ts` publishes it bare (`z.array(z.string()).optional()`), like `review_by`, to stay inside agy's
tool-size budget (#17); `runRequestSchema` does the checking. The CLI's `run` gets a repeatable `--skill <name>`.

Because the server is the only entry point, every caller is covered by the same code: a Claude Code, Codex or
agy session with agent-mcp as an MCP server (O2), and a delegated run that has agent-mcp in its `child_mcp`
(O3). Any backend and model the request names are unaffected: skills only add text.

### Config

- Top level `skills.folders`: absolute paths, searched in order. Default, when the key is absent:
  `~/.agents/skills`, `$CLAUDE_CONFIG_DIR|~/.claude` + `/skills`, `$CODEX_HOME|~/.codex` + `/skills`,
  `~/.gemini/config/skills` (the same directories `skillDirectory` in `src/doctor.ts` uses; reuse it).
  A folder that does not exist is skipped. No repository folder unless the owner lists it.
- `roles.<role>.skills`: the names that role may receive, or `["*"]` for any skill in the trusted folders.
  Absent means none. Adding names is **loosening**; `src/configure.ts` classifies it so.

### Admission (`src/runs.ts`, in the existing pre-start checks, next to `resolveModel`)

A new `resolveSkills(config, role, names)` in `src/policy.ts`, beside `resolveModel`:

1. Each name must be in the role's `skills` (or the role has `"*"`), else refuse `skill_not_allowed`.
2. The first folder holding `<folder>/<name>/SKILL.md` as a readable regular file (symlinks followed: the
   owner's skill folders are home-manager links into the Nix store) wins; none → `skill_unknown`.
3. Total text over 65,536 bytes → `skills_too_large`.

Refusals have the shape of other policy refusals (`state: failed`, `reason`, a recorded `run_id` with
`refused: true`; a dry run answers without one) and happen before any process starts. Reading happens once, at admission; the text goes into the `RunSpec`.

### Delivery: the role contract, not the prompt

The skills are appended to `spec.instructions`, after `roleContract(...)`. That text already reaches every
backend in its strongest place:

| Backend | Where `instructions` goes |
| --- | --- |
| claude | `--append-system-prompt` (`src/backends/claude.ts:143`) |
| codex | `developerInstructions` (app-server) or `-c developer_instructions` (exec); also kept by Codex's native review, which drops the prompt |
| agy | first block of the first prompt (`src/backends/agy.ts:199`, `src/backends/agy-acp.ts:80`) |

So no adapter changes beyond Claude's `--add-dir` (below). A resume is a new `run_start` with
`resume_session`, so it gets the skills its own request names; nothing is carried over from the first run. The appended block is:

```text
## Assigned skills

The lead assigned these skills for this run. Follow the parts that apply to your task. Skip steps that need an
interactive user, a manager gate or tools you do not have; your role contract above wins over a skill.

### Skill: <name>
Folder: <absolute folder of the skill>. Read any other file this skill names from there.

<SKILL.md text>
```

### Extra files

The skill's folder is outside the worktree. Codex's read-only and workspace-write sandboxes read any path.
For Claude, the adapter passes `--add-dir <folder>` for each assigned skill (a `RunSpec.skill_dirs` list), so
`Read` reaches it in every permission mode, plan mode included. agy is checked live (Verification O2); if it
can't read the folder, its block says so and the plan records it as a Deviation, not a blocker: most skills
are self-contained.

### Record

The run's `meta.json` and `wire()` gain `skills: [{ name, path, bytes, sha256 }]`, shown by `run_status`,
`run_result` and `runs show` (O5). Never the text itself.

### Nothing else changes

No tool lists, permission modes, sandboxes or credential rules change (#106's lean flags stay). A request
without `skills` builds exactly today's `instructions` (O6).

### Skills that pass skills on (O7)

- This repo: `skills/agent-mcp-delegate` and `skills/agent-mcp-review` document `skills` in `run_start`, and
  `docs/tools.md`, `docs/config.md`, `docs/security.md` and `CHANGELOG.md` describe the feature.
- nixos_config, after the release: the `handoff` and `second-opinion` skills pass a plan step's `Skills:` line
  as `skills`, and the artifact-workflow plan template gains an optional `Skills:` line per step. That change
  is the nixos_config session's; agent-mcp tells it when #110 ships.

## Alternatives rejected

- **Claude's built-in `Skill` tool:** about 5,072 tokens on every request, shows all 73 skills including
  manager-only ones, and exists only on Claude.
- **Skill text in the prompt:** Codex's native review drops the prompt, and a long prompt mixes the task with
  reference text. The instructions channel reaches all three backends.
- **Paths instead of names:** a caller, or a prompt-injected run with agent-mcp, could point a worker at any
  file as instructions.
- **Copying skills into the worktree:** pollutes the diff that `implement` runs are judged by.
- **Per-backend skill folders** (codex runs only see `~/.codex/skills`): the owner wants any skill on any
  backend; one ordered list is simpler and records which file was used.

## Risks

- **Instructions from files:** a skill is trusted text by construction; the guard is the owner's folder list
  and role allowlist. `"*"` is the owner's explicit choice.
- **Bigger system prompts:** up to 64 KiB (~16k tokens) per run when used. Runs without skills don't pay.
- **agy schema budget:** one more published property on `run_start`; published bare, and the existing
  schema-size test must still pass.
- **Nested delegation:** a delegating run may only name skills its children's roles allow; it can't widen
  them, since the same config applies.
- **Same name in two folders:** first folder wins; the record names the path, so a surprise is visible.
- **Hosts:** p620 and razer after a release and flake bump; `herdr-observation.patch` may need its context
  checked if `RunManager.start` changes.

## Verification

- O1: unit tests in `test/runs.test.ts`: a request with `skills` produces a spec whose `instructions` holds
  each skill's text and folder after the role contract; live, one run per backend (claude, codex, agy) with a
  temporary trusted folder holding a skill whose text tells the agent to answer with a nonce, through
  `AGENT_MCP_CONFIG` overlay; each final answer carries the nonce.
- O2: the three live runs above, started from this Claude Code session; plus one started by a `codex exec`
  session and one by an agy session that use agent-mcp as their MCP server, each naming the nonce skill for a
  run on a different backend and model than its own. agy's ability to read a file from the skill folder is
  checked in its run.
- O3: unit test: the admission path is identical whatever client calls it (a request with `skills` from a
  `RunManager` started for a delegated child, `depth` > 0, behaves the same); live: a Claude worker with
  `allow_delegate` and agent-mcp in `child_mcp` starts an ask with the nonce skill.
- O4: unit tests for `skill_not_allowed`, `skill_unknown`, `skills_too_large`, names with `/` or `..`
  rejected by the schema, a role without `skills`, and `"*"`; dry runs refuse the same way.
- O5: unit test: `meta.json`, `run_status` and `run_result` list name, path, bytes and sha256, never text;
  `runs show` prints them.
- O6: unit test: a request without `skills` yields byte-identical `instructions` to `roleContract(...)`.
- O7: the repo's skills and docs changes, reviewed in the diff; post-merge, the nixos_config change to
  `handoff`, `second-opinion` and the plan template, checked by one handoff whose plan step names a skill.

## Amendment after the plan reviews (2026-12-12)

Codex and agy both reviewed the plan draft and found two design gaps. Each changes a decision above:

1. **Links are followed only into trusted places.** Admission resolves `<folder>/<name>/SKILL.md` with
   `realpath`. The real file must lie under the real path of a trusted folder or under `/nix/store/`
   (where home-manager puts the owner's skills; read-only and holding no decrypted secrets, which live in
   `/run/agenix`). Anything else is refused with the new reason `skill_untrusted`. The file is opened once,
   checked to be a regular file, and read with a bound (the `src/project.ts` pattern), so a large file is
   never loaded whole and the checked file is the one delivered. The first folder that has a `<name>` entry
   decides: if its `SKILL.md` is missing, unreadable or untrusted, the request is refused, with no fallback to
   a later folder.
2. **Claude reads the skill folder through read-only allow rules, not `--add-dir`.** `--add-dir` makes a
   folder a working directory, which in `acceptEdits` and `bypassPermissions` lets a writing run edit the
   skill, and it loads nested skills and commands from it. Instead, the per-run Claude `settings.json` gets
   `permissions.allow` entries `Read(/<dir>)` and `Read(/<dir>/**)` (the `//` absolute form already used for
   the credential denials) for each skill's folder and, when it differs, its resolved real folder. Deny rules
   still win, and no edit right is added. `RunSpec.skill_dirs` carries the folders.

The verification gains: a link to a file outside the trusted places is refused; in a live `implement` run a
Claude worker reads `extra.txt` from the skill folder but an attempt to edit it is denied.

Callers that need a change to the owner's own MCP client config (agy's MCP entry, and a delegating Claude
child's `child_mcp`, which reads the installed `agent-mcp` from `~/.claude.json`) are checked live after the
release reaches p620, with the installed build. Before the merge, the Claude Code and Codex callers are
checked with command-line MCP config that points at the draft build, changing no config file.

