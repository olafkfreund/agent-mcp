---
status: approved
issue: 88
spec: spec/2026-12-09-88-credential-deny-list.md
tiers:
  1: light    # spike: Codex deny entries per transport and sandbox, Claude rule spelling, agy outside read
  2: standard # config, project policy and RunSpec plumbing, with tests
  3: heavy    # Claude deny rules (security)
  4: heavy    # Codex permission profile in place of the sandbox mode (security)
  5: heavy    # agy ACP implement-mode denial (security)
  6: standard # doctor and agents_list report enforcement
  7: light    # docs and changelog
  8: heavy    # pre-merge scratch checks and build, deployment, live checks
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
  - agy       # diff review, independent of Codex (owner request after step 1)
files:
  - plan/2026-12-09-88-credential-deny-list.md
  - src/config.ts              # policy.credential_paths, extra_credential_paths
  - src/project.ts             # project credential_paths (append only)
  - src/runs.ts                # RunSpec.credential_paths from the effective config
  - src/backends/types.ts      # RunSpec field; capabilities().credential_paths
  - src/backends/claude.ts     # permissions.deny in settings()
  - src/backends/codex.ts      # deny entries, if step 1 allows
  - src/backends/agy.ts        # capabilities
  - src/backends/agy-acp.ts    # implement-mode denial (from #87)
  - src/doctor.ts
  - src/server.ts              # agents_list output schema
  - schema/config.schema.json
  - schema/project.schema.json
  - test/config.test.ts
  - test/project.test.ts
  - test/runs.test.ts
  - test/claude.test.ts
  - test/codex.test.ts
  - test/agy-acp.test.ts
  - test/server.test.ts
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
  then confirm where #87 put `answerPermission` and agy's
  `capabilities()`.
- **Who:** the manager does every step. The steps are sequential, so
  there is no `coders:` handoff.
- **Revision after step 1** (spec re-approved at 45e113c): Codex
  blocks but can't signal, so it ships as `partial` (owner decision);
  Claude rules use `//<abs>`; agy and Codex both review the diff.
- **History:** the first draft (c5d612c) had a Codex plan review: NOT
  READY, 8 findings, all confirmed. This draft:
  - carries project paths to the child through `RunSpec`;
  - requires an observable denial signal before claiming Codex
    enforcement;
  - tests the shipped Claude spelling before merge;
  - fixes config layering and path validation;
  - covers every agy spelling;
  - adds the two schema files;
  - moves the build before merge.

## Decisions carried over from the approved spec

- **Default list** (17 entries, written relative to `~`):

  ```text
  ~/.ssh  ~/.aws  ~/.gnupg  ~/.netrc  ~/.git-credentials  ~/.kube/config
  ~/.docker/config.json  ~/.config/gh/hosts.yml  ~/.config/gcloud  ~/.azure
  ~/.npmrc  ~/.pypirc  ~/.vault-token
  ~/.codex/auth.json  ~/.claude.json  ~/.claude/.credentials.json  ~/.gemini/oauth_creds.json
  ```

- **Who may change it:**
  - **User config.** `policy.credential_paths` replaces the default (an
    empty list turns the feature off), and
    `policy.extra_credential_paths` adds to it. Both use the existing
    `absolutePath` rule, an absolute path or one starting with `~/`
    (`src/config.ts:8`), and are expanded with `expandHome`.
  - **A project file.** `credential_paths` adds, using the same rule.
    The key appends by construction, so a project can't express a
    removal: `credential_paths: []` leaves the list unchanged. A
    project that tries to replace the list (a `policy` table or an
    `extra_credential_paths` key) is refused by the strict project
    schema with `project_policy_invalid`, which is the spec's "a project
    file that removes a default is refused". A project `~/…` path is
    expanded before it reaches the spec.
  - **`.env` files in the workspace** stay readable.
- **The effective list reaches the child through
  `RunSpec.credential_paths`**, computed at admission from the
  effective, project-merged config. Adapters read it from the spec,
  never from their own config snapshot.
- **Per backend:**
  - **Claude:** `permissions.deny` gets `Read`, `Edit` and `Write`,
    each for `//<abs>` and `//<abs>/**` (that is, `"/" + abs`; Claude
    reads a single leading `/` as relative to the settings file). This
    is `partial`: `Bash` isn't covered.
  - **Codex:** when the list is non-empty and the sandbox is
    `read-only` or `workspace-write`, a named permission profile
    replaces the sandbox mode: `default_permissions = "agent-mcp"` and
    `permissions.agent-mcp = { extends = ":read-only" | ":workspace",
    filesystem = { "<abs>" = "deny", … } }`. A session sandbox mode
    wins over `default_permissions`, so `sandbox`/`sandbox_mode` must
    be absent. `danger-full-access` can't be extended: it keeps the
    sandbox mode, unenforced. An empty list keeps today's params
    exactly. Codex emits no event for a blocked read, so the
    capability is `partial` and denials never reach `denied_actions`.
  - **agy on ACP:** in implement, an `execute` request whose command
    line names a credential path (as `~/…`, `$HOME/…`, `${HOME}/…` or
    expanded) is denied. Review and ask already deny every command
    (#87). A read outside the workspace raises a permission request
    that agent-mcp denies (step 1). A direct read of a credential path
    **inside** the workspace raises no request, so agy on ACP is
    `partial`.
  - **agy on `print`:** `unenforced`.
- **Reporting:** `capabilities().credential_paths` is `enforced`,
  `partial` or `unenforced`, shown by `doctor` and `agents_list`.
  Denials go into `denied_actions` as tool names only.

## Steps

1. **Spike,** with a scratch directory `S` holding a file whose content
   is a unique marker, never a real credential. Strip the API-key
   variables.
   - **Codex** (one `gpt-6-luna` turn per case): confirm `S` is readable
     with no rule. Then, with deny entries for `S` (find the config key
     that carries `FileSystemSandboxEntry`; search the 0.172 protocol
     and the binary), check each of:
     - app-server `read-only`, `workspace-write` and
       `danger-full-access`;
     - `thread/resume`;
     - `exec`.

     For each, record whether the read fails, a workspace read still
     works, and which event shows the denial. The marker must be absent
     from the result.
   - **Claude:** run one ask with the exact generated `settings.json`
     (absolute paths, `Read`/`Edit`/`Write`, `<abs>` and `<abs>/**`)
     against `S`. Expect it denied, while a workspace `.env` control
     file stays readable.
   - **agy ACP:** one ask to read a file in `S` (outside the workspace).
     Expect it refused by agy.
   - Record each result in `## Evidence`, and each branch taken in
     `## Deviations`.
   - → verify by the Evidence lines.
2. **Config, project policy and plumbing:**
   - `src/config.ts`: in `policy`, `credential_paths:
     z.array(absolutePath).default([...])` and `extra_credential_paths:
     z.array(absolutePath).default([])`, both expanded in `loadConfig`
     next to line 260.
   - `src/project.ts`: `credential_paths: z.array(absolutePath-like)
     .max(64).optional()`, appended in the merge at line 28.
   - `src/runs.ts`: `spec.credential_paths = [...new Set([...credential_paths,
     ...extra])]` (unique, expanded) from the effective config at
     admission (the `RunSpec` built at line 857).
   - Regenerate `schema/config.schema.json` and
     `schema/project.schema.json`.
   - **Tests:**
     - the default; a user addition through `extra_credential_paths`
       (the defaults stay); a user replacement; a relative user path is
       refused;
     - a project addition; a project `~/x` reaches the spec expanded;
       a project `[]` changes nothing; a project `policy` table or
       `extra_credential_paths` key, and a relative project path, give
       `project_policy_invalid`;
     - a project path that repeats a default appears once in the spec;
     - **a run-start test** with a path present only in
       `.agent-mcp.json`: the launched spec carries it, and a run from
       another project doesn't.
   - → verify by `npm test -- test/config.test.ts test/project.test.ts
     test/runs.test.ts`.
3. **Claude:** `settings()` (`src/backends/claude.ts:93`) takes the spec
   and returns `permissions.deny` built from `spec.credential_paths`,
   merged with `hooks`.
   - **Test:** exact strings for all three tools, for `//<abs>` and
     `//<abs>/**`, for each path; the hooks are kept; no rule names the
     `~/.claude` directory itself.
   - → verify by `npm test -- test/claude.test.ts`.
4. **Codex** (`src/backends/codex.ts`): one helper turns
   `(sandboxFor(spec), spec.credential_paths)` into either the legacy
   sandbox or the profile. It must start from `sandboxFor(spec)`
   (line 75), which forces every non-implement run to `read-only`,
   never from `spec.sandbox`.
   - app-server: `thread/start` and `thread/resume` params (built at
     lines 399–404) drop `sandbox` and add `default_permissions` and
     `permissions` to `params.config`, merged with the reviewer keys;
   - exec (line 465): `-c sandbox_mode=…` is replaced by
     `-c default_permissions="agent-mcp"` and
     `-c permissions.agent-mcp={extends=":read-only",filesystem={"<abs>"="deny"}}`,
     with each path key written by `JSON.stringify` (a TOML basic
     string);
   - `danger-full-access` and an empty list keep the current params.
   - **Tests** (as at `test/codex.test.ts:228`, `:311` and `:358`): a
     review given `workspace-write` and an ask given
     `danger-full-access` both get `extends: ":read-only"`, with the
     reviewer memory keys kept; a path holding a quote or backslash
     round-trips in the exec override; read-only →
     `extends: ":read-only"`, workspace-write → `":workspace"`, no
     `sandbox` key, every path denied; the resume params match the
     start params; the exec argv carries the profile and no
     `sandbox_mode`; danger-full-access and an empty list are
     unchanged.
   - → verify by `npm test -- test/codex.test.ts`.
   - Traps: never write a path into an error or event text.
5. **agy ACP:** `answerPermission` denies an implement `execute` request
   naming a credential path.
   - **Tests:** `cat ~/.ssh/id_x`, `cat $HOME/.ssh/id_x`,
     `cat ${HOME}/.ssh/id_x` and `cat <home>/.ssh/id_x` are each denied;
     `cat README.md` is allowed; `denied_actions` holds the tool name
     only, and the marker is absent.
   - → verify by `npm test -- test/agy-acp.test.ts`.
   - Traps: a symlink or another variable is not caught; the docs say
     so.
6. **Reporting:** each adapter's `capabilities()` gains
   `credential_paths`; `src/server.ts` (the strict output at line 111)
   and a `doctor` check show it.
   - **Tests:** the exact value per backend in **both** `agents_list`
     and `doctor`: Claude `partial`, Codex `partial` (and `unenforced`
     for a `danger-full-access` implement spec), agy on ACP `partial`,
     agy on `print` `unenforced`.
   - → verify by `npm test`.
7. **Docs:**
   - `docs/security.md`: a "Credential paths" section with the
     per-backend table and gaps;
   - `docs/config.md` and `docs/project-policy.md`: both keys;
   - `CHANGELOG.md`: an Unreleased "Added" entry.
   - → verify by `npm run check`.
8. **Ship:**
   - **Before merge:**
     - `npm run check` and `nix build` pass;
     - step 1's scratch checks are repeated with the built package (a
       local `agent-mcp` from `result/`), recording each CLI version,
       each with a pass condition:
       - Claude: an ask to read `S` ends `denied_actions`, `.env` read;
       - Codex: an ask's read of `S` fails and `.env` is read, also with
         a user Codex profile (`-p`) that sets `sandbox_mode`; resume:
         start a session with no rule (the read works), add `S`, resume,
         and the read must fail;
       - agy: an ask to `cat` a file in `S` is denied, and an implement
         run's `cat` of it is denied by step 5;
       - the marker is absent from every run directory;
       - the installed Codex (0.175 at the spike) is newer than the
         adapter's tested 0.172; the profile is only claimed for the
         version checked, and the docs say so;
     - diff reviews: Codex and agy, each fresh and read-only, given the
       plan path, `git diff` and the reviewer contract; findings are
       reported as agreements, disagreements and unverified;
     - the PR goes green.
   - **After merge:**
     - bump nixos_config and check the herdr patch;
     - build p620 and razer, and p510 only after the owner's OK;
     - announce on the bus, then switch.
   - **Live smoke check:** add `S` through `extra_credential_paths`, so
     the defaults stay. One ask per backend meets the pass conditions
     above, and `doctor` shows Claude `partial`, Codex `partial`, agy
     ACP `partial`. Restore the config afterwards, even if a check
     fails.
   - → verify by run results and `systemctl --failed`.

## Tests

`npm run check` passes, and `nix build` succeeds. The red runs: the
project-only run-start test, the Claude settings test, the Codex
profile tests and the agy implement-deny tests fail on the base.

## Rollback

Set `policy.credential_paths: []` in user config and remove any
`extra_credential_paths` and project `credential_paths` to turn it
off. A full
rollback reverts the merge and bumps nixos_config back.

## Evidence

- 1 Codex (codex-cli 0.175.0, `gpt-6-luna` low; scratch dir `S` holds a
  unique marker, the workspace has a `.env` control file):
  - baseline, no rule: `exec` and app-server `read-only` both read `S`
    (the marker appears in the output; the command is a
    `commandExecution` item).
  - profile `permissions.am={extends=":read-only"|":workspace",
    filesystem={"<S>"="deny"}}` selected by `default_permissions`, with
    no `sandbox`/`sandbox_mode` (a session `sandbox_mode` wins over
    `default_permissions`): `exec` and app-server `thread/start` both
    fail the read with `Permission denied`; `.env` stays readable; the
    marker is absent.
  - **no denial signal:** in both transports the blocked command emits
    no `command_execution`/`commandExecution` item at all (`exec`: only
    `cat .env` appears; app-server: 8 `preToolUse` hooks, 2
    `postToolUse`, one command item). Only the model's prose reports
    the error.
  - `:danger-full-access` cannot be extended (only `:read-only` and
    `:workspace` are), so that mode cannot carry deny entries.
  - not run: `thread/resume`, given the stop rule below.
- 1 Claude (`haiku`, `--permission-mode plan`, the generated
  `settings.json`): with `Read(//<abs>/**)` etc. the Read call is
  denied ("File is in a directory that is denied by your permission
  settings"), `permission_denials` lists `Read`, the marker is absent,
  `.env` is read. With the single-slash `Read(<abs>/**)` spelling the
  model saw the rule and never called the tool, so that run proves
  nothing about enforcement.
- 1 agy ACP (agy 1.5.27, `gemini-4-hydrogen-low`, deployed agent-mcp,
  ask): `.env` read without a request; the read outside the workspace
  raised a permission request that agent-mcp denied (`denied
  read_file`), verdict `failed`/`denied_actions`, marker absent from
  the run directory.

- 2 red: `node --test --test-name-pattern="#88" test/config.test.ts
  test/project.test.ts test/runs.test.ts` on the base: 3 of 3 fail.
- 2 green: the same 3 pass; `node --test test/config.test.ts
  test/project.test.ts test/runs.test.ts` 150/150; `tsc` (src and
  tests) clean; full suite 416/416.
- 3 red: `node --test --test-name-pattern="#88" test/claude.test.ts` on
  step 2: 1 of 1 fails. Green: `node --test test/claude.test.ts` 19/19;
  `tsc` clean.
- 4 red: `node --test --test-name-pattern="#88" test/codex.test.ts`
  on step 3: 3 of 3 fail on the `sandbox` assertions. Green:
  `node --test test/codex.test.ts` 24/24; `tsc` clean.

- 5 red: `node --test --test-name-pattern="#88" test/agy-acp.test.ts`
  on step 4: 2 of 2 fail (`cat ~/.ssh/id_x` allowed). Green:
  `node --test test/agy-acp.test.ts test/codex.test.ts` 35/35; `tsc`
  for src and tests clean (this also caught step 4's test typing,
  fixed here).

- 6 red: the new assertions in `test/server.test.ts`,
  `test/cli.test.ts`, `test/agy-acp.test.ts` and `test/codex.test.ts`
  against step 5's `src`: 24 of 133 fail. Green: full suite 423/423;
  `tsc` for src and tests clean.

- 7: `npm run check`'s parts pass: `tsc` (src and tests) clean, full
  suite 423/423.

- 8 pre-merge (rebased onto `origin/main` 67145d3, #93; one import
  conflict in `test/agy-acp.test.ts`): `npm run check` 424/424;
  `nix build` ok (`agent-mcp-0.1.0`).
- 8 scratch checks with `result/bin/agent-mcp run` and `S` added
  through `extra_credential_paths` in an `AGENT_MCP_CONFIG` overlay:
  - Claude ask (`haiku`): the Read of `S` denied, `.env` read,
    `denied_actions`, marker absent from the run directory;
  - agy ask (`gemini-4-hydrogen-low`): `cat` of `S` denied
    (`denied run_command`), marker absent;
  - agy implement in a linked scratch worktree: `cat` of `S` denied
    by step 5, `denied_actions`, marker absent from the run directory
    and the worktree;
  - Codex: not run. Codex is out of quota until 2026-12-10 23:52
    ("You've hit your usage limit").
- 8 diff reviews: Codex not obtained (the same usage limit, verbatim
  in the PR). agy (model not reported): NOT READY, 4 findings, 3
  confirmed and fixed, 1 already covered by Deviations. Red: the fix
  tests fail on the previous `src` (3 of 50). Green: full suite
  425/425; `tsc` clean.

## Deviations

- Step 1 → Codex: the read is blocked but unsignalled, which is the
  plan's stop branch ("if Codex can block the read but can't signal it,
  stop and return to the owner"). The owner chose to block and report
  `partial`; the spec and plan were revised (45e113c, then this plan
  revision).
- Step 1 → Claude: rules use the absolute form `//<abs>` and
  `//<abs>/**` (Claude reads `/x` as relative to the settings file).
  Step 3's exact strings change accordingly.
- Step 1 → agy: an outside read is denied by agent-mcp answering agy's
  permission request, not refused by agy itself; the denial is
  observable as `denied read_file`. Step 5's design is unchanged.
- Step 2: the two new keys also needed the config-coverage tests'
  entries: `src/configure.ts` treats them like `protected_paths`
  (adding is safe, removing loosens), with rows in
  `test/configure.test.ts`, and `docs/config.md` documents both keys
  now rather than in step 7. `absolutePath` is exported from
  `src/config.ts` so the project schema shares the rule, and a project
  path error reads "must be an absolute path or start with ~/".
- Step 5: an implement `run_command` is allowed only when its
  `CommandLine` is a string that names no credential path; a
  `run_command` without one is now denied (agy always sends one).
- Step 6: `doctor` reports `partial` as `ok` with a message naming
  the gap and `docs/security.md#credential-paths`, `unenforced` as
  `warn`, so a healthy setup doesn't warn on every run. A capability
  read that throws gives a `warn` line instead of failing `doctor`
  (caught by the existing #62 test). The test fake
  (`test/fake-adapter.ts`) and `test/cli.test.ts` gained the new
  field and assertions.
- Step 7: the project key is documented in the per-project table in
  `docs/config.md`, where every other project key lives;
  `docs/project-policy.md` is a troubleshooting page and needed no
  change. `docs/security.md` also updates "What is not protected" and
  the per-project bullet.
- Step 8, agy diff review fixes: credential paths drop a trailing
  slash when expanded (`credentialPath`), the agy command match also
  covers `"$HOME"/…`, `"${HOME}"/…` and the home directory itself, the
  Codex exec override escapes U+007F for TOML, `docs/security.md` says
  project credential paths do reach a child as deny rules, and a server
  test checks the real Codex and agy adapters in `agents_list` (the
  fake server builds no real Claude adapter; Claude's value is checked
  in `test/claude.test.ts`). The plan's `files:` omits four files
  explained above; it is left unchanged rather than re-approved.
- Step 8: the owner chose to merge without the Codex scratch checks
  (ask, resume and a user `-p` profile) while Codex was out of quota.
  The Codex profile is verified live only by the step 1 spike on
  codex-cli 0.175 and by unit tests; the post-merge live smoke check
  covers Claude and agy, and Codex when quota returns.
