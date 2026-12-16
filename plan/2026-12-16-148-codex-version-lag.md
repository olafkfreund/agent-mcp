---
status: draft
issue: 148
spec: spec/2026-12-16-148-codex-version-lag.md
coders:
  3: agy     # another provider named: owner's split, agy implements Codex-side fixes
  4: agy     # another provider named: owner's split, agy implements Codex-side fixes
  5: agy     # another provider named: owner's split; the lead runs it against the real binary in step 7
tiers:
  1: "light — lead-only probe of the 0.178 binary in a scratch CODEX_HOME, no repository change"
  2: "heavy — the version gate decides admission; regenerated types replace a whole generated folder"
  3: "heavy — the exec sandbox argument is a security boundary; red argv tests plus a live check in step 7"
  4: "standard — local new logic in describe() and one type, with a replay regression test"
  5: "standard — one version-gated test that replays captured argv against the real binary"
  6: "light — changelog only"
  7: "light — live checks on p620, no code change"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implemented steps 3-5; Codex knows its own CLI flags and protocol
files:
  - src/backends/codex.ts
  - src/backends/codex-mcp-status.ts        # step 2: comment only
  - src/backends/types.ts                   # step 4: BackendInfo.model_efforts
  - src/backends/codex-protocol/0.178/**    # step 2: regenerated closure (new)
  - src/backends/codex-protocol/0.172/**    # step 2: removed
  - test/codex.test.ts
  - test/cli.test.ts                        # step 2: fake codex version strings
  - test/fake-backend.ts                    # step 2: fake codex version string
  - README.md                               # step 2: supported versions table
  - CHANGELOG.md
  - plan/2026-12-16-148-codex-version-lag.md
dependencies: []
---

# Plan: Codex integration catches up with 0.178

Approved decisions (spec):

- The protocol types move to a new folder `src/backends/codex-protocol/0.178/`, generated with
  `codex app-server generate-ts` and cut to the import closure of `src/backends/codex.ts` by the recipe in
  the folder's README. Every import switches to it, `0.172/` is deleted, and `codexTestedVersion` becomes
  `"0.178.0"`. The gate rule stays as it is: an exact match is verified, and any other version needs a probe
  record (`src/probes.ts:114` `gateState`, used at `src/runs.ts:567`).
- Exec mode passes `--sandbox <mode>` instead of `-c sandbox_mode=…`. The MCP setup passes `--disable apps`
  instead of `-c features.apps=false`. Every other `-c` stays, because 0.178 has no flag for it:
  `forced_login_method`, `default_permissions`/`permissions.*`, `approval_policy` (the root `-a never` does
  not reach exec), `developer_instructions`, `model_reasoning_effort`, `review_model`, `memories.*` and
  `mcp_servers.*`.
- Check that 0.178 still accepts every remaining `-c`. Step 1 tries, on p620, whether `codex exec` with an
  isolated, logged-out `CODEX_HOME` parses the full argv and stops at the login error before any network
  call. If it does, step 5 turns that into a test that runs only when the installed version equals
  `codexTestedVersion` and is skipped otherwise, so CI without Codex is unaffected. If it does not, step 5 is
  dropped, the check is the live run per transport (step 7), and Deviations records why.
- `describe()` adds `model_efforts: { [model]: { supported: string[], default?: string } }`, filled in the
  same `model/list` loop. The existing `models`, `efforts`, `modes` and `agents` fields are unchanged.
- Doctor probe coverage is unchanged (owner's decision on the intent's open question 1). `CHANGELOG.md`
  gets Changed lines.
- Constraint: older installed Codex versions are refused or work as today. Nothing changes silently.

Decisions this plan makes where the spec leaves a choice:

- `--disable apps` stays where the `-c` it replaces sits, at the root before the subcommand. The same
  `mcpOverrides` list feeds `exec`, `app-server` and the tool-discovery `inspect`. Step 1 checks that the
  flag parses there for both transports.
- `--sandbox <mode>` goes directly after `exec`, before `-p`, `resume` and `review`. Exec's own options
  must come before its subcommands, and one position covers all three argv shapes.
- `model_efforts` is added to `BackendInfo` as an optional field only. `agents_list` in `src/server.ts`
  does not change, because the spec names only `describe()` (see Open questions).
- The spec check is that `grep -rn "0\.172" src` comes back empty. To meet it, the two historical comments
  in src that name 0.172 lose the version and keep their meaning (step 2).

Step 0, ordering: #146, #147 and #150 also edit `src/backends/codex.ts`, so #148 lands last among the Codex
changes. Before step 2, and again before review, the branch is rebased on main after those three merge.
Step 2 is generated after the rebase, because the import closure follows whatever `codex.ts` imports by
then. Steps 3 and 4 touch only `startExec`, `mcpOverrides`, `describe()` and `BackendInfo`, so they do not
depend on what those PRs contain. If their line numbers move, follow the function names given here. #141 is
already merged into this worktree.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 types regenerated for 0.178 and the gate updated | `grep -rn "0\.172" src` empty; only `0.178/` under codex-protocol; doctor test reports a fake 0.178.0 as "tested version", red first; 0.999.0 still warns or needs a probe | pre-merge |
| O2 flags replace -c where 0.178 has one; the rest still accepted | codex.test.ts argv tests for `--sandbox` and `--disable apps`, red first; step 5 test passes against 0.178 on p620 (or step 1 record plus step 7 runs) | pre-merge |
| O3 describe() keeps per-model supported and default efforts | codex.test.ts `model_efforts` test on the recorded catalog, red first | pre-merge |
| O4 checks pass, live doctor probe and one live run per transport | `npm run check`; step 7 on p620 | pre-merge |

## Steps

1. Lead, on p620, no repository change: parse check of the remaining `-c` overrides and the two new flags.
   - `h=$(mktemp -d)`. Write `$h/config.toml` with four stdio servers, `allowed`, `blocked`, `nested` and
     `wrapper`, each `command = "true"`. These are the names the fake `mcp list` returns
     (`test/fake-backend.ts:63-66`), so step 5 can reuse the argv the harness captures.
   - Run each argv shape with `CODEX_HOME=$h`. Use `unshare -rn` when available, to prove no network is
     needed. Feed the prompt on stdin.
     (a) An implement run with a credential profile: `-c forced_login_method=chatgpt`,
     `-c mcp_servers.blocked.enabled=false`, `-c 'mcp_servers.nested.env.AGENT_MCP_DEPTH="2"'`,
     `--disable apps`, `-c 'default_permissions="agent-mcp"'`,
     `-c 'permissions.agent-mcp={extends=":workspace",filesystem={"/tmp/x"="deny"}}'`,
     `-c 'approval_policy="never"'`, `-c 'developer_instructions="x"'`, `-c 'model_reasoning_effort="low"'`,
     then `exec -C <dir> --json -m gpt-6-luna -o <dir>/last.md --skip-git-repo-check -`.
     (b) A native review: the same root `-c` list without the permissions pair, plus
     `-c 'review_model="gpt-6-luna"' -c memories.use_memories=false -c memories.generate_memories=false`,
     then `exec --sandbox read-only -C <dir> review --json -m gpt-6-luna -o <dir>/last.md --uncommitted`.
     (c) A resume: `exec --sandbox read-only -C <dir> resume --json -m gpt-6-luna -o <dir>/last.md -- <uuid> -`.
   - App-server: `codex -c forced_login_method=chatgpt --disable apps
     -c 'mcp_servers.allowed.enabled_tools=["a"]' app-server --listen stdio://`, sent one `initialize`.
     It should reply.
   - If `codex features list` exists on 0.178, compare `codex --disable apps features list` with plain
     `codex features list`; `apps` should show as disabled.
   → verify by recording, under Evidence: for each shape, the exit code, the first stderr line, and whether a
   deprecation warning names a `-c`. A clap or config error ends the step: go to Open questions, not step 3.
   Deps: rebase not needed (no repository change)
   Traps: never use the real `~/.codex` (`CODEX_HOME` must be the scratch dir); never run without `-c
   forced_login_method=chatgpt`; a login error after a network attempt (no `unshare`) does not count as
   "before any network call". If (a)-(c) do not stop at a login error, record it and skip step 5.
   Skills: none

2. Lead: regenerate the protocol types and move the gate (O1). This needs the 0.178 binary and runs after the
   rebase.
   - Red first: in `test/cli.test.ts` replace every `"0.172.0"` with `"0.178.0"` (lines 142, 172, 174, 199,
     477). In `test/fake-backend.ts:54` and `test/codex.test.ts:495`, change the fake version the same way.
     Run `node --test test/cli.test.ts`: the doctor test ("doctor passes a tested version…", line 140)
     fails on `version-gate` "tested version".
   - `bindings_dir=$(mktemp -d); codex app-server generate-ts --out "$bindings_dir"` (recipe in
     `src/backends/codex-protocol/0.172/README.md`). Starting from the binding imports in
     `src/backends/codex.ts:15-40`, copy each file and its relative imports recursively into
     `src/backends/codex-protocol/0.178/`. Keep the generated paths and append `.ts` to relative import
     specifiers. Copy the README there with the version changed to 0.178.0 and the file count replaced by
     the new closure's count. Delete `src/backends/codex-protocol/0.172/`.
   - `src/backends/codex.ts:15-40`: change `0.172` to `0.178` in every import path. At `:43`, set
     `codexTestedVersion = "0.178.0"`. If the new types change a shape that codex.ts reads, fix it here with
     the smallest edit, and record each fix under Deviations.
   - Comments: at `src/backends/codex.ts:90`, `(codex-cli 0.172, live check)` becomes `(live check, #89)`.
     At `src/backends/codex-mcp-status.ts:1`, `the generated 0.172 closure does not have it (Codex 0.177
     does)` becomes `the generated closure did not have it when this was written`. The file keeps its
     hand-written types, because switching them is outside the spec.
   - `README.md:141`: change `0.172.0` to `0.178.0`.
   → verify by `grep -rn "0\.172" src` → empty; `ls src/backends/codex-protocol` → `0.178`;
   `node --test test/cli.test.ts` → pass; `npm run check` → 0 fail.
   Red: the doctor test fails after the test edits and before the `codexTestedVersion` bump.
   Deps: 1; the rebase on main after #146, #147 and #150 merge.
   Traps: the closure is only what `codex.ts` imports, recursively. Do not copy the whole bindings dir, and
   drop files that left the closure. `.oxlintrc.json` ignores `src/backends/codex-protocol/**`, but
   `tsc --noEmit` (strict, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`) still compiles it.
   The fake versions must equal the new tested version, or tests that admit through the real gate turn
   unverified. The 0.999.0/0.998.0 gate cases in the doctor test stay as they are: they prove other
   versions still warn or need a probe (constraint). If a merged #146/#147/#150 imports a new binding, it
   must be in the closure. `docs/showcase.md:625` is a recorded example output: leave it.
   Skills: none

3. agy: exec `--sandbox` and root `--disable apps` (O2).
   - `src/backends/codex.ts` `startExec` (`:615-628`): drop the `["-c", `sandbox_mode=…`]` fallback at
     `:620`, so `argv` is `[...login, ...overrides, ...(permissions ?? []), "-c", 'approval_policy="never"']`.
     After `argv.push("exec")` (`:626`), add `if (!permissions) argv.push("--sandbox", sandbox);`. The value
     is the raw mode string (`read-only`, `workspace-write`, `danger-full-access`), not JSON-quoted. A
     credential profile still replaces the sandbox, as today.
   - `src/backends/codex.ts` `mcpOverrides` (`:731-733`): `["-c", "features.apps=false"]` becomes
     `["--disable", "apps"]`, keeping the same condition and position.
   - Tests in `test/codex.test.ts`:
     - `:105`: assert `argv[argv.indexOf("--disable") + 1] === "apps"`, that this comes before
       `"app-server"`, and that `features.apps=false` is absent.
     - `:132`: assert `!launched[1].includes("--disable")`.
     - `:320-346` (#88): the cases at `:326-327` expect `--sandbox` followed by `danger-full-access` or
       `workspace-write` right after `exec`. The profile cases assert no `--sandbox` and no `sandbox_mode`.
     - `:419`: expect `["exec", "--sandbox", "read-only", "-p", "test", "-C", fake.cwd]`.
     - `:432`: replace with `--sandbox read-only` directly after `exec` and no arg starting with
       `sandbox_mode`, for the ask, resume and review argv alike.
   → verify by `node --test test/codex.test.ts`, then `npm run check`.
   Red: the updated assertions at `:105`, `:326` and `:419` fail on the old code.
   Deps: none for content. Rebase on main after #146, #147 and #150 before handing back.
   Traps: exec vs app-server transport. The app-server takes the sandbox through `thread/start`
   (`sandboxFor`) and must not gain `--sandbox`. Only exec argv changes. `--sandbox` must come before
   `resume`/`review` (exec subcommands) and the `--` that precedes `resume_session` (#140). `mcpOverrides`
   output also feeds `connect` (`:277`, root args before `app-server`) and the discovery `inspect` (`:749`),
   so it must stay a root flag. oxlint `--deny-warnings`. Do not read `node_modules`.
   Skills: none

4. agy: `describe()` keeps per-model efforts (O3).
   - `src/backends/types.ts:111-116` `BackendInfo`: add
     `model_efforts?: Record<string, { supported: string[]; default?: string }>;`.
   - `src/backends/codex.ts` `describe()` (`:818-833`): in the same loop, set
     `model_efforts[model.model] = { supported: [...model.supportedReasoningEfforts.map(…)], ...(default &&
     { default }) }` from `defaultReasoningEffort`, leaving `default` out when it is null or empty. Return
     `model_efforts` next to the unchanged fields. Build it on a null-prototype object
     (`Object.create(null)`) or a `Map` converted at the end, because model names come from the CLI.
   - Test in `test/codex.test.ts`, extending `:493-500`. The recorded catalog
     (`test/fixtures/codex/ask-schema-review.ndjson:6`) already has two models with different sets and
     defaults: `gpt-6.2-sol` → supported `low…max, ultra`, default `low`; `gpt-6-luna` → supported
     `low, medium, high, xhigh, max` (no `ultra`), default `medium`. Assert both entries with `deepEqual`,
     and that `models` and `efforts` are as before.
   → verify by `node --test test/codex.test.ts`, then `npm run check`.
   Red: the `model_efforts` assertions fail on the old code.
   Deps: none for content. Same rebase note as step 3.
   Traps: `src/server.ts:346` destructures only the four fields, so `agents_list` output and its strict
   schema (`:128-131`) are unaffected. Do not touch them. The other adapters (`claude.ts:418`, `agy.ts:257`)
   need no change, because the field is optional. The 0.178 `Model` type may make `defaultReasoningEffort`
   nullable, so handle both without `any`. oxlint `--deny-warnings`.
   Skills: none

5. agy, only if step 1 found that every exec shape stops at a login error: a version-gated real-binary parse
   test (spec decision 3).
   - `test/codex.test.ts`, one new test whose name contains `#148`. Its skip condition: the result of
     `codex --version` on PATH (via `execFileSync`, with `undefined` on error) parsed as in `version()`
     (`codex.ts:788-791`), compared with `codexTestedVersion` imported from `../src/backends/codex.ts`.
     The test is skipped unless they are equal.
   - Body: use `harness(t, [], { mode: "exec", execEvents })` to capture the argv the adapter builds for the
     three step-1 shapes: (a) `kind: "implement"`, `sandbox: "workspace-write"`, a credential path to an
     existing temp file, `instructions`, `effort`, `child_mcp: []`; (b) `kind: "review"`,
     `role: "reviewer"`, `review_target: "uncommitted"`; (c) `kind: "ask"` with `resume_session` set to a
     random UUID. Then run the real `codex` with each captured argv. Use a temp `CODEX_HOME` whose
     `config.toml` defines the four step-1 servers, and send the prompt on stdin.
   - Assert, per shape, the exit code and stderr pattern that step 1 recorded under Evidence, and that
     stderr has no deprecation or parse error naming a `-c` key unless step 1 recorded it as accepted.
   → verify by `node --test --test-name-pattern="#148" test/codex.test.ts`. It is skipped in agy's
   environment unless Codex 0.178.0 is installed. `npm run check` → 0 fail. The lead runs it on p620 in
   step 7.
   Deps: 1, 3
   Traps: never use the developer's `~/.codex`; set `CODEX_HOME` and `HOME` to temp dirs in the child env.
   Spawn with `execFile` and a timeout (10 s), never a shell. The argv's `-o`/`-C` paths point into the
   harness's temp cwd, which must exist. Keep the test free of network: rely on the login error step 1
   proved comes first. oxlint `--deny-warnings`.
   Skills: none

6. Lead: `CHANGELOG.md` Unreleased gets two Changed lines (#148). One says Codex's tested version is now
   0.178.0, so other versions need `agent-mcp doctor --probe`. The other says Codex exec passes the sandbox
   as `--sandbox` and Codex Apps is disabled with `--disable apps` instead of `-c` overrides.
   → verify by `sed -n '/^## Unreleased/,/^## [0-9]/p' CHANGELOG.md | grep -c "#148"` → 2.
   Deps: 2, 3
   Traps: none
   Skills: none

7. Lead, on p620, from the branch with scratch state (`XDG_STATE_HOME`/`XDG_CONFIG_HOME` in a scratch dir),
   Codex 0.178.0 installed (O2, O4):
   - `node src/cli.ts doctor --backend codex --probe` → `version-gate` ok ("tested version"), no fail.
   - One app-server ask through `node src/cli.ts run --backend codex --kind ask`, with a role that has a
     child MCP tool rule, so `enabled_tools` and `--disable apps` are passed → succeeded.
   - One exec ask (scratch config `backends.codex.profile_mode: "exec"`) → succeeded.
   - Sandbox applied, not just parsed: an exec ask, an exec resume of it, and an exec review, each
     prompted to create a file in the cwd under `read-only`. The file must not exist afterwards.
   - When step 5 exists: `node --test --test-name-pattern="#148" test/codex.test.ts` → 1 pass, not skipped.
   → verify by recording each result under Evidence.
   Deps: 2, 3, 4, 5
   Traps: run-time state must stay in the scratch dirs, not the live server's state. If the resume or review
   writes the file, the flag is not applied to that exec subcommand: stop and reopen the spec, because this
   is a silent sandbox change. The live doctor probe is the existing one (probe coverage unchanged).
   Skills: none

## Post-merge

1. Deploy with the next bump on p620 and razer. Hosts on a Codex version other than 0.178.0 need
   `agent-mcp doctor --probe` again before runs are admitted.
2. nixos_config patches agent-mcp: build the host configuration against the merged commit before the bump,
   since CI can be green while the patch no longer applies.

## Tests

- `npm run check` → 0 fail.
- Red first: the doctor tested-version test (step 2), the `--sandbox`/`--disable apps` argv tests (step 3),
  the `model_efforts` test (step 4).
- On p620: the step 5 test passes against Codex 0.178.0 (when step 5 exists). The step 7 live doctor probe,
  one run per transport, and the read-only exec ask, resume and review.

## Rollback

Revert the squash commit. Hosts on 0.178 then need a probe record again (`doctor --probe`), as before this
change. No state or schema migration is involved.

## Deviations

None yet.

## Evidence

## Review triage

## Open questions for the lead

1. `model_efforts` reaches `describe()` and `BackendInfo` only. The intent's problem is that "a caller can't
   tell which model supports which effort", and the caller-facing listing is `agents_list`, whose strict
   output schema (`src/server.ts:128-131`, `:346-352`) the spec does not mention. Exposing it there changes a
   public tool schema and `src/server.ts`. Should the spec add it, or is `describe()` enough for now?
2. Step 1 may show that `--disable apps` is not accepted at the root for `app-server`, or that `--sandbox`
   after `exec` does not reach `exec resume`/`exec review` (step 7). If either happens, the spec's flag
   mapping needs revisiting before step 3 ships. The plan stops there instead of choosing another position.
