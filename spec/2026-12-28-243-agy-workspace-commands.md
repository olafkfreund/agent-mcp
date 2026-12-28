---
status: approved
issue: 243
intent: intent/2026-12-28-243-agy-workspace-commands.md
---

# Spec: refuse an agy run when the checkout would run its own commands

Line numbers are at c5d3350. Checked with agy 1.6.4 on 2026-12-28.

## What agy loads

agy's built-in help names the folders: `.agents`, `.agent`, `_agents` and `_agent`, looked up from the run's folder to the
repository root. Tests with marker files showed:

| Case | MCP server started | Hook ran |
|---|---|---|
| each of the four folder names | yes | yes |
| `.agents` is a link to another folder of the checkout | yes | yes |
| at the repository root, run started in a subfolder | yes | yes |
| in a folder given with `read_dirs` | yes | yes |
| `transport: "print"` command line, started by hand | yes | yes |
| in the run's folder, outside git | yes | yes |
| in the parent folder, outside git | no | no |
| above the repository; in the main checkout around a nested worktree | no | no |
| plugin in `.agents/plugins/<name>/`, listed in `plugins.json` or not | no | yes |
| `.gemini/`, `.mcp.json` | no | not tested |
| at the repository root, with an empty `.git` folder planted in the run's subfolder | yes | yes |
| the same with a junk `.git` file | no | no |
| at the root of a Jujutsu repository (`.jj`), run started in a subfolder | yes | yes |
| the same with `.hg` | no | no |

The intent left some of these open. `read_dirs` and the other three folder names are new since it was approved.

## Design

1. **One check.** A new function gets the run's folder and its `read_dirs`. For each it looks in that folder and in every
   folder above it, up to the root of the disk. It leaves out the owner's home folder and the folders above that, which are
   not part of a checkout. In the four customization folders it looks for `mcp_config.json`, `hooks.json`, `plugins`,
   `plugins.json`, `sidecars` and `sidecars.json`.
   It does not try to find the repository root: agy skips a `.git` it finds invalid and knows other markers, so a checkout
   could hide its files from a check that stops at the nearest `.git`.
2. **Being there is enough.** The files are not parsed. agy accepts comments and other loose forms, so a parser of ours could
   read a file differently than agy does. An empty or harmless file is therefore refused too.
3. **Fail closed.** If a folder or file cannot be looked up for any reason except that it does not exist, the run is refused.
   Links are followed as agy does; a broken link is refused.
4. **Two moments.** The check runs at admission, so a dry run reports it and nothing is queued. It runs again right before agy
   starts, for both transports, because the files can change while a run waits. With `worktree`, admission checks the new
   worktree; a dry run creates none, so it checks the folder the worktree would be made from and can differ from the real run.
5. **The refusal** has the reason `workspace_commands`. The reply carries the first file found, and a hint names the setting
   below. A run refused right before the start has the file in its events.
6. **The way out** is `backends.agy.trusted_folders` in the owner's config: a list of absolute or `~/` paths, empty by default.
   Files in a listed folder, or below it, are not refused. Both sides are compared by real path. Adding a folder is
   **loosening**, removing one is **safe**. A repository's `.agent-mcp.json` cannot set it.
7. **Created worktrees** are judged by their own path. To use agy with `worktree` on a trusted repository, the owner also
   lists the worktree folder. A link back to the main checkout is not used as proof, because a checkout can forge it.
8. **Same rule for every role**, also with `child_mcp: "inherit"`. That setting is about the owner's servers.
9. **`workspaceServers()`** (`src/backends/agy-acp.ts:63`) learns the other three folder names, so tool calls to a trusted
   checkout's servers are matched correctly.
10. **Docs:** `docs/security.md`, `docs/config.md` and `docs/tools.md` get the refusal, the setting and the gaps below. Hooks are
    named, and the wrong "folders above it" is corrected. The changelog says that such checkouts stop working by default.

## Alternatives rejected

- **Switch the files off in agy.** agy's help and changelog document this only for administrators: a managed settings file on
  the whole machine, and for plugins. The program holds an undocumented name, `disableDefaultCustomizations`; I did not try it.
- **Stop at the repository root**, as the first version of this spec did. The planted `.git` in the table gets around it.
- **Refuse only servers outside `child_mcp`.** A checkout can reuse a trusted name, and hooks have no name to compare.
- **Refuse every customization folder.** `.agents/skills` and `.agents/rules` are common and are text for the model.
- **Trust by file content (a hash).** Safer than a folder, but every edit would need a new approval. It can be added later.

## Risks

- **Runs that work today are refused** in checkouts with these files. This is intended; the message names the setting.
- **More is refused than agy would load:** files in a folder above the repository, outside the home folder, count too. The owner can
  move them or list that folder.
- **A trusted folder stays trusted** when someone else's branch is checked out in it. The docs must say so.
- **Remaining gaps:** a file that appears between the last check and agy's own reading; files an `implement` run writes itself
  and agy loads later; new file names in later agy versions. Sidecars did not run in my one test, but I guessed their format, so
  they are refused as a precaution. Programs a custom agent definition in `.agents/agents` might start were not tested.
- **Print transport:** tested with agy directly, not through agent-mcp.

## Verification

- O1: tests with the fake agy: a refusal for each folder name, each file, a subfolder, a planted `.git`, a link and `read_dirs`, on both
  transports, at admission and again at the start. agy is not launched. With the real agy: the marker checkouts above are
  refused and no marker appears.
- O2: a test on the reason, the file and the setting's name in the message, also in a dry run.
- O3: tests with an unreadable folder and a broken link.
- O4: tests that these still run: no such files, only `skills` and `rules`, files in the home folder itself, a trusted folder. A run
  with the real agy in a clean checkout. A test that `.agent-mcp.json` cannot set the list and that adding a folder is loosening.
- O5: the docs changes, read in the diff review.
