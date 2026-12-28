---
status: approved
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
  folders. Do not look for the repository root: a planted `.git` would hide files. The search stops at the owner's home folder,
  without looking in it. That is the account's home from the system (`os.userInfo().homedir`), not `HOME`, which can point into
  a checkout. Without such an entry there is no exception.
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
- **D9.** `workspaceServers()` learns the other three folder names, and the ACP lookup covers `read_dirs` too.
- **D10.** Docs name hooks, plugins, the setting and the gaps.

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
   - `src/policy.ts`, beside `checkProtected` (`:62`): `checkWorkspaceCommands(folders, trusted, home)`. It resolves
     each folder to its real path at every call, since a folder can be replaced while a run waits. It throws
     `PolicyError("workspace_commands", …, { file })`. Add `file` to `PolicyError.detail` (`:39`). A trusted entry that does not
     exist trusts nothing. Export the four folder names.
   - `src/config.ts:125`: `trusted_folders: z.array(absolutePath).default([])` for agy, with `~/` expanded where the other paths
     are (`:411`). `src/configure.ts:71`: removing entries is safe, anything else is loosening. Regenerate the schema.
   → verify by `node --test test/policy.test.ts test/config.test.ts test/configure.test.ts test/project.test.ts`
   Tests: each folder name and each file; a parent folder; a planted `.git`; a linked customization folder; a broken link; an
   unreadable folder; the account's home and a folder below it; `HOME` set to a folder in the checkout, whose files still refuse;
   a trusted folder, one below it, a sibling with the same prefix, a link into it.
   Deps: none
   Traps: the unreadable case needs a non-root user; compare folders with `atOrUnder`, never by prefix
   Skills: none
2. Use it.
   - `src/runs.ts`, admission: for agy, after the worktree block (`:845`) and before anything else runs in that folder, the
     quota read included. The existing rollback removes a refused new worktree.
   - `src/runs.ts:1304`, in the loop before each launch: after the version and branch checks and directly before `adapter.start`,
     with the newest config. Record the file as an event. Add the reason to `LAUNCH_REFUSALS` (`src/policy.ts:809`).
   - `src/run-schemas.ts:155`: `workspace_file` on a refusal. Return it from the refusal and the dry run (`src/runs.ts:1043`,
     `:1066`), and declare it in the strict reply schema (`src/server.ts:161`) and its key lists (`:120`, `:126`). Add the hint
     there (`:944`, `:966`) and in the CLI (`src/commands.ts:194`, `:216`).
   - A batch member copies the file as it does `project_policy` (`src/runs.ts:560`), and the batch text gets the hint (`src/server.ts:906`,
     `:916`). A refused chained review (`src/runs.ts:1635`) keeps the reason and gets the hint; its file goes into the events of
     the implement run, because the review is part of a record that `runs_list` shows.
   → verify by `node --test` on `test/runs.test.ts`, `test/server.test.ts`, `test/cli.test.ts`, and the marker checkouts with the
     real agy, run with this branch's CLI
   Tests: admission, a dry run, `read_dirs`, a created worktree and its rollback, a chained agy review; a queued run and a retry whose
   file appears, whose trust is removed, or whose folder becomes a link to another checkout meanwhile; the text and structured
   replies of a run, a batch and a chained review. `adapter.start` is called in none of the refusals; another backend is not affected.
   Deps: 1
   Traps: `runs_list` is shared between callers, so keep the file out of it; a refusal reply without the new field must not change
   Skills: none
3. `src/backends/agy-acp.ts:63`: look in all four folders. `:79`, `:797`: also look from each `read_dirs` entry, which agy gets
   at `:826`. A tool name that fits two servers stays denied → verify by `node --test test/agy-acp.test.ts test/agy.test.ts`
   Deps: 1
   Traps: the adapter tests start agy in checkouts with these files; the check stays in `src/runs.ts`, so they keep working
   Skills: none
4. `docs/security.md:358`, `:369`, `:726`, `docs/config.md:343`, `docs/tools.md:528`, `:560`, `CHANGELOG.md` → verify by the diff
   review. The changelog says that such checkouts stop working with agy by default and names the setting.
   Deps: 2, 3
   Traps: say plainly what is still not covered, from the spec's risks. Add that agy's own helper commands (version, handshake,
   lists, usage) run before or beside the check; on 1.6.4 they start nothing from a checkout.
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

- 1 red: `node --test --test-name-pattern='#243|loosening table' test/config.test.ts test/configure.test.ts` on the old code → 2 fail, no `trusted_folders` setting
- 1: 9fd8390
- 1: a1297eb
- 1: `node --test --test-name-pattern='#243' test/policy.test.ts` → 3 pass, 0 fail
- 2 red: `node --test --test-name-pattern='#243' test/runs.test.ts` with the check present but not called → 4 fail, the runs start
- 2: 9fd8390
- 2: a1297eb
- 2: `node --test test/runs.test.ts` → 393 pass, 0 fail
- 3 red: `node --test --test-name-pattern='#243' test/agy-acp.test.ts` on the old code → 1 fail, an ambiguous tool name is allowed
- 3: 9fd8390
- 3: a1297eb
- 3: `node --test --test-name-pattern='#243' test/agy-acp.test.ts` → 2 pass, 0 fail
- 4: 9fd8390
- O1: `agent-mcp run --backend agy --kind ask` built from a1297eb, real agy 1.6.4, on 14 checkouts with planted commands → 14 refused with `workspace_commands`, 0 markers written
- O2: `node --test --test-name-pattern='#243' test/server.test.ts test/cli.test.ts` → 2 pass, 0 fail
- O3: `node --test --test-name-pattern='links count' test/policy.test.ts` → 1 pass, 0 fail
- O4: `agent-mcp run --backend agy --kind ask` in a clean checkout and in two trusted ones, real agy 1.6.4 → 3 succeeded; the trusted ones ran their commands
- O4: `node --test` over every test file at a1297eb, in five parallel parts → 1580 pass, 0 fail, 1 skipped
- O4: `oxlint --type-aware --deny-warnings src test scripts` and both `tsc --noEmit` checks → exit 0
- O5: docs/security.md

## Review triage

- codex-plan r1: 5 findings
- codex-plan r1 F1 [blocker] the version and handshake commands start agy before the admission check => rejected: on agy 1.6.4 `--version`, `agents`, `models`, `mcp list`, `usage --json` and the ACP handshake started no server or hook in a checkout with both; the gap is documented in step 4
- codex-plan r1 F2 [blocker] the check before launch must resolve the folders again => fixed (plan/2026-12-28-243-agy-workspace-commands.md)
- codex-plan r1 F3 [blocker] the ACP server lookup leaves out `read_dirs` => fixed (plan/2026-12-28-243-agy-workspace-commands.md)
- codex-plan r1 F4 [blocker] the home exception fails when `HOME` is inside the checkout => fixed (plan/2026-12-28-243-agy-workspace-commands.md)
- codex-plan r1 F5 the reply schema, batches and chained reviews are missing from step 2 => fixed (plan/2026-12-28-243-agy-workspace-commands.md)
- codex-diff r1: 4 findings
- codex-diff r1 F1 [blocker] a trusted folder's link to a folder outside it is trusted as well => fixed (a1297eb)
- codex-diff r1 F2 the refused chained review's event is written without masking => fixed (a1297eb)
- codex-diff r1 F3 a FIFO or an endless `mcp_config.json` can hold up the server lookup => fixed (a1297eb)
- codex-diff r1 F4 the CLI prints no hint for a refusal after admission => fixed (a1297eb)
