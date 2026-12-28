---
status: draft
issue: 243
spec: spec/2026-12-28-243-agy-workspace-commands.md
# coders: none. Step 2 needs step 1, and the manager has the code at hand.
tiers:
  1: "heavy — decides which checkouts may run commands as the user"
  2: "heavy — the refusal itself, at admission and before every launch"
  3: "standard — three more folder names in an existing lookup"
  4: "light — docs and changelog"
reviewers:
  - codex (plan)  # another provider than the author
  - codex (diff)  # another provider than the implementer
files:
  - intent/2026-12-28-243-agy-workspace-commands.md
  - spec/2026-12-28-243-agy-workspace-commands.md
  - plan/2026-12-28-243-agy-workspace-commands.md
  - src/policy.ts
  - src/config.ts
  - src/configure.ts
  - src/run-schemas.ts
  - src/runs.ts
  - src/server.ts
  - src/commands.ts
  - src/backends/agy-acp.ts
  - schema/config.schema.json
  - test/*.test.ts
  - docs/*.md
  - CHANGELOG.md
dependencies: []
---

# Plan: refuse an agy run when the checkout would run its own commands

agy loads MCP servers, hooks and plugins from `.agents`, `.agent`, `_agents` and `_agent` in the run's folder, in folders above
it and in `read_dirs`, and runs their commands as the user, on read-only runs too. This plan refuses such a run before agy
starts. Line numbers are at 212ecd4.

## Decisions carried over from the spec

- **D1.** For the run's folder and each `read_dirs` entry, look in that folder and every folder above it, up to the root of the
  disk, for `mcp_config.json`, `hooks.json`, `plugins`, `plugins.json`, `sidecars` and `sidecars.json` in the four customization
  folders. Do not look for the repository root: a planted `.git` would hide files.
- **D2.** Being there is enough. Nothing is parsed, so an empty file is refused too.
- **D3.** Fail closed: any lookup error except "does not exist" refuses. Links are followed; a broken link refuses.
- **D4.** Check at admission, dry runs included, and again right before each launch, a retry too, for both transports. With `worktree`,
  admission checks the new worktree; a dry run checks the source folder and can differ from the real run.
- **D5.** Reason `workspace_commands`. The reply carries the first file found, and a hint names the setting. A run refused
  before its launch has the file in its events.
- **D6.** `backends.agy.trusted_folders`: absolute or `~/` paths, empty by default. Files in a listed folder or below it are not
  refused. Both sides are compared by real path. Adding is loosening, removing is safe. `.agent-mcp.json` cannot set it.
- **D7.** A created worktree is judged by its own path. A link back to the main checkout is no proof.
- **D8.** The same for every role, also with `child_mcp: "inherit"`.
- **D9.** `workspaceServers()` learns the other three folder names.
- **D10.** Docs name hooks, plugins, the setting and the gaps.

**One refinement, stricter than the spec:** the spec leaves out the home folder and the folders above it. This plan leaves out only
the home folder itself. If `HOME` points into a checkout, leaving out what is above it would skip the checkout.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 a run whose checkout would start a server or hook is refused, and no command runs | tests in `test/policy.test.ts` and `test/runs.test.ts`; the marker checkouts with the real agy | pre-merge |
| O2 the refusal names the file and what to do | tests on the MCP reply, the CLI output and the dry run | pre-merge |
| O3 a file that cannot be looked up refuses the run | tests with an unreadable folder and a broken link | pre-merge |
| O4 other checkouts and the owner's own agy setup work as before | tests with only `skills` and `rules`, files in the home folder, and a trusted folder; a real run in a clean checkout | pre-merge |
| O5 the docs say what is refused and what gaps remain | the diff review | pre-merge |

## Steps

1. The check and its setting.
   - `src/policy.ts`, beside `checkProtected` (`:62`): `checkWorkspaceCommands(folders, trusted, home)`. It throws
     `PolicyError("workspace_commands", …, { file })`. Add `file` to `PolicyError.detail` (`:39`). A trusted entry that does not
     exist trusts nothing. Export the four folder names.
   - `src/config.ts:125`: `trusted_folders: z.array(absolutePath).default([])` for agy, with `~/` expanded where the other paths
     are (`:411`). `src/configure.ts:71`: removing entries is safe, anything else is loosening. Regenerate the schema.
   → verify by `node --test test/policy.test.ts test/config.test.ts test/configure.test.ts test/project.test.ts`
   Tests: each folder name and each file; a parent folder; a planted `.git`; a linked customization folder; a broken link; an
   unreadable folder; `HOME` inside the checkout; a trusted folder, one below it, a sibling with the same prefix, a link into it.
   Deps: none
   Traps: the unreadable case needs a non-root user; compare folders with `atOrUnder`, never by prefix
   Skills: none
2. Use it.
   - `src/runs.ts`, admission: for agy, after the worktree block (`:845`) and before anything else runs in that folder, the
     quota read included. The existing rollback removes a refused new worktree.
   - `src/runs.ts:1304`, in the loop before each launch: after the version and branch checks and directly before `adapter.start`,
     with the newest config. Record the file as an event. Add the reason to `LAUNCH_REFUSALS` (`src/policy.ts:809`).
   - `src/run-schemas.ts:155`: `workspace_file` on a refusal. Return it from the refusal and the dry run (`src/runs.ts:1043`,
     `:1066`), and list it in the reply schemas (`src/server.ts:120`, `:126`). Add the hint there (`:944`, `:966`) and in the CLI
     (`src/commands.ts:194`, `:216`).
   → verify by `node --test` on `test/runs.test.ts`, `test/server.test.ts`, `test/cli.test.ts`, and the marker checkouts with the
     real agy, run with this branch's CLI
   Tests: admission, a dry run, `read_dirs`, a created worktree and its rollback, a chained agy review; a queued run and a retry whose
   file appears, or whose trust is removed, meanwhile; no launch in any of them; another backend is not affected.
   Deps: 1
   Traps: `runs_list` is shared between callers, so keep the file out of it; a refusal reply without the new field must not change
   Skills: none
3. `src/backends/agy-acp.ts:63`: look in all four folders → verify by `node --test test/agy-acp.test.ts test/agy.test.ts`
   Deps: 1
   Traps: the adapter tests start agy in checkouts with these files; the check stays in `src/runs.ts`, so they keep working
   Skills: none
4. `docs/security.md:358`, `:369`, `:726`, `docs/config.md:343`, `docs/tools.md:528`, `:560`, `CHANGELOG.md` → verify by the diff
   review. The changelog says that such checkouts stop working with agy by default and names the setting.
   Deps: 2, 3
   Traps: say plainly what is still not covered, from the spec's risks
   Skills: none

## Post-merge

None here. It ships with the next release.

## Tests

The full suite in parallel parts, lint and both type checks. The marker checkouts from the spec with the real agy: each is
refused and leaves no marker; a clean checkout still answers.

## Rollback

Revert the merge. A config that sets `trusted_folders` must drop it first, or the older version may refuse the key.

## Deviations

None yet.

## Evidence

None yet.

## Review triage

None yet.
