---
status: draft
issue: 88
spec: spec/2026-12-09-88-credential-deny-list.md
tiers:
  1: light    # read-only spike: Codex deny entries, Claude rule syntax, agy ACP read refusal
  2: standard # config and project policy, with tests
  3: heavy    # Claude deny rules (security; a wrong rule can block the CLI's own login)
  4: heavy    # Codex sandbox deny entries, or the reported gap (security)
  5: heavy    # agy ACP command denial (security)
  6: standard # doctor and agents_list report per-backend enforcement
  7: light    # docs and changelog
  8: heavy    # deployment and live checks
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-09-88-credential-deny-list.md
  - src/config.ts              # policy.credential_paths
  - src/project.ts             # project may add, never remove
  - src/backends/claude.ts     # permissions.deny in settings()
  - src/backends/codex.ts      # thread/start config deny entries
  - src/backends/agy-acp.ts    # deny commands naming a credential path (from #87)
  - src/backends/types.ts      # capabilities: credential_paths
  - src/doctor.ts
  - src/server.ts
  - test/config.test.ts
  - test/project.test.ts
  - test/claude.test.ts
  - test/codex.test.ts
  - test/agy-acp.test.ts
  - test/server.test.ts
  - test/fixtures/tool-input-schemas.json
  - docs/security.md
  - docs/config.md
  - docs/project-policy.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Deny children access to credential files by default

- **Where:** worktree `/mnt/code/Source-home/GitHub/agent-mcp-88`, branch
  `feat/88-credential-deny-list`.
- **When:** starts after #87 merges. Rebase onto `origin/main` first,
  so `src/backends/agy-acp.ts` exists.
- **Who:** the manager does every step. The steps are sequential, so
  there is no `coders:` handoff.

## Decisions carried over from the approved spec

- **The setting:** `policy.credential_paths`, a list of paths written
  relative to `~` and expanded with `expandHome`. The default:

  ```text
  ~/.ssh  ~/.aws  ~/.gnupg  ~/.netrc  ~/.git-credentials  ~/.kube/config
  ~/.docker/config.json  ~/.config/gh/hosts.yml  ~/.config/gcloud  ~/.azure
  ~/.npmrc  ~/.pypirc  ~/.vault-token
  ~/.codex/auth.json  ~/.claude.json  ~/.claude/.credentials.json  ~/.gemini/oauth_creds.json
  ```

- **Who may change the list:**
  - **user config** may add to it or replace it;
  - **a project file** may only add, and a project list that removes a
    default is refused;
  - **`.env` files in the workspace** stay readable.
- **Per backend:**
  - **Claude:** `permissions.deny` in the generated `settings.json`,
    with `Read`, `Edit` and `Write` for `<path>` and `<path>/**`.
    Known gap: `Bash` reads.
  - **Codex:** sandbox file-system entries `{ path, access: "deny" }`
    through `thread/start` `config`, if step 1 shows it works.
    Otherwise `credential_paths: "unenforced"` and runs continue.
  - **agy on ACP:** an `execute` request whose command line names a
    credential path, written as `~/…` or expanded, is denied in every
    run kind. Reads outside the workspace are refused by agy itself
    (step 1 confirms this for `~/.ssh`).
  - **agy on `--print`:** `unenforced`.
- **Denials** go into `denied_actions`, and events carry the tool name
  only.
- **Reporting:** `doctor` and `agents_list` report each backend as
  `enforced`, `partial` (Claude, because of `Bash`) or `unenforced`.

## Steps

1. **Spike, read-only:**
   - **Codex:**
     - find the config key that carries `FileSystemSandboxEntry` with
       `access: "deny"` (search the 0.172 protocol types and `codex
       --help`, and `strings` the binary for `"deny"` near `filesystem`);
     - try it on a `thread/start` with a scratch deny path, and check
       that a read of the denied file fails while a workspace read
       works. One turn on `gpt-6-luna`.
   - **Claude:** confirm `Read(~/x/**)` syntax against `claude --help` or
     the settings docs in the installed bundle.
   - **agy:** one ACP ask to `read_file` a scratch file under a test
     directory outside the workspace; it is refused by agy itself.
   - Record each result in `## Evidence`, and the design branch taken
     in `## Deviations`.
   - → verify by the Evidence lines.
   - Traps: only scratch files, never a real credential. Strip the
     API-key variables.
2. **Config and project policy:**
   - `src/config.ts`: add `credential_paths: z.array(name).default([...])`
     to `policy`, expanded in `loadConfig`, as `protected_paths` is at
     line 260.
   - `src/project.ts`: add `credential_paths: z.array(z.string()).max(64)
     .optional()` to the project schema. Merge it by appending.
     Absolute paths and `~` paths only; anything else is refused as
     `project_policy_invalid`.
   - **Tests:** the default; a user addition; a user replacement; a
     project addition; a relative project path is refused.
   - Regenerate the project JSON schema fixture if one exists.
   - → verify by `npm test -- test/config.test.ts test/project.test.ts`.
   - Traps: `policy` is a `z.strictObject`. A project can only append
     by construction, so "removal" means a replacement attempt, which
     the schema does not offer.
3. **Claude:** in `src/backends/claude.ts`, `settings()` (line 84)
   returns `permissions: { deny: [...] }` built from the expanded list,
   merged with the existing `hooks` key.
   - **Test:** the generated `settings.json` contains `Read(<home>/.ssh)`
     and `Read(<home>/.ssh/**)`, and the hooks are still present.
   - → verify by `npm test -- test/claude.test.ts`.
   - Traps: never deny the whole `~/.claude` directory, because the CLI
     reads its config there. Paths are absolute after expansion.
4. **Codex,** following step 1's branch:
   - **If it works:** add the entries to `params.config` at
     `src/backends/codex.ts:381-382`, and the matching `-c` override in
     `startExec` (line 446). Test that the params contain them.
   - **If not:** the capability says `credential_paths: "unenforced"`,
     and there is no code in the run path.
   - → verify by `npm test -- test/codex.test.ts`.
   - Traps: the reviewer role already sets `config` keys; merge, don't
     replace.
5. **agy ACP:** in `answerPermission` (`src/backends/agy-acp.ts`, from
   #87), deny any `execute` request whose `CommandLine` contains a
   credential path in `~/` form or expanded, for every run kind.
   - **Tests:** implement `cat ~/.ssh/id_x` is denied; review
     `cat ~/.ssh/id_x` is denied (it was already); implement
     `cat README.md` is allowed.
   - → verify by `npm test -- test/agy-acp.test.ts`.
   - Traps: compare after expanding `~` and `$HOME` text forms. A
     command that uses another variable or a symlink is not caught;
     the docs say so.
6. **Reporting:** add `credential_paths: "enforced" | "partial" |
   "unenforced"` to the `capabilities()` of each adapter, shown by
   `agents_list` (`src/server.ts`) and by a `doctor` check.
   - **Test:** the `agents_list` output contains the field for every
     backend. Regenerate `tool-input-schemas.json` if the output schema
     snapshot covers it.
   - → verify by `npm test`.
7. **Docs:**
   - `docs/security.md`: a new "Credential paths" section with the
     per-backend table and gaps.
   - `docs/config.md` and `docs/project-policy.md`: the setting.
   - `CHANGELOG.md`: an Unreleased "Added" entry.
   - → verify by `npm run check`.
8. **Ship:** PR, CI, merge. Then bump nixos_config, check the herdr
   patch, build the three hosts, and switch them (p510 with the owner's
   OK). Announce on the bus first.
   - **Live checks:** add a test path to user config (a scratch
     directory with a dummy file), then:
     - a Claude ask to read it ends `denied_actions`;
     - a Codex ask fails the read, or `doctor` shows `unenforced`;
     - an agy ask to `cat` it is denied.

     Remove the test path afterwards.
   - → verify by run results and `systemctl --failed`.
   - Traps: never point a check at a real credential file.

## Tests

`npm run check` passes. The red runs: the Claude settings test and the
agy implement-deny test fail on the base before steps 3 and 5.

## Rollback

Set `policy.credential_paths: []` in user config to turn it off without
a release. A full rollback reverts the merge and bumps nixos_config
back.

## Evidence

None yet.

## Deviations

None yet.
