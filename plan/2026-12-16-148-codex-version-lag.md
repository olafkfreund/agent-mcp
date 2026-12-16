---
status: approved
issue: 148
spec: spec/2026-12-16-148-codex-version-lag.md
coders:
  3: agy     # another provider named: owner's split, agy implements Codex-side fixes
  4: agy     # another provider named: owner's split, agy implements Codex-side fixes
  5: agy     # another provider named: owner's split; the lead runs it against the real binary in step 7
tiers:
  1: "light — lead-only probe of the 0.178 binary in an isolated scratch CODEX_HOME, no repository change"
  2: "heavy — the version gate decides admission; regenerated types replace a whole generated folder"
  3: "heavy — the exec sandbox argument is a security boundary; red argv tests plus a live check in step 7"
  4: "standard — new field in describe(), BackendInfo and agents_list's strict schema, with replay and server tests"
  5: "standard — one version-gated, network-isolated test that replays captured argv against the real binary"
  6: "light — changelog and one docs line"
  7: "light — live checks on p620, no code change"
reviewers:
  - codex    # plan review (team policy)
  - codex    # diff review: agy implemented steps 3-5; Codex knows its own CLI flags and protocol
files:
  - src/backends/codex.ts
  - src/backends/codex-mcp-status.ts        # step 2: comment only
  - src/backends/types.ts                   # step 4: BackendInfo.model_efforts
  - src/server.ts                           # step 4: agents_list model_efforts (spec reopened, draft)
  - src/backends/codex-protocol/0.178/**    # step 2: regenerated closure (new)
  - src/backends/codex-protocol/0.172/**    # step 2: removed
  - test/codex.test.ts
  - test/server.test.ts                     # step 4: agents_list case
  - test/fake-adapter.ts                    # step 4: a fake that reports model_efforts
  - test/cli.test.ts                        # step 2: fake codex version strings
  - test/fake-backend.ts                    # step 2: fake codex version string
  - README.md                               # step 2: supported versions table
  - docs/tools.md                           # step 6: agents_list output fields
  - CHANGELOG.md
  - plan/2026-12-16-148-codex-version-lag.md
dependencies: []
---

# Plan: Codex integration catches up with 0.178

Spec decisions (approved, except design 4's `agents_list` part: the lead reopened the spec as a draft, and
that part becomes approved only when the owner approves the spec):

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
- Draft (spec reopened): `agents_list` returns `model_efforts` too. Model and effort names pass through the
  same `safe()` filter as `models`, the strict schema in `src/server.ts` gains the field, a backend that
  does not report it returns `{}`, and a `test/server.test.ts` case shows it.
- Doctor probe coverage is unchanged (owner's decision on the intent's open question 1). `CHANGELOG.md`
  gets Changed lines.
- Constraint: older installed Codex versions are refused or work as today. Nothing changes silently.

Decisions this plan makes where the spec leaves a choice:

- `--disable apps` stays where the `-c` it replaces sits, at the root before the subcommand. The same
  `mcpOverrides` list feeds `exec`, `app-server` and the tool-discovery `inspect`. Step 1 checks that the
  flag parses there for both transports.
- `--sandbox <mode>` goes directly after `exec`, before `-p`, `resume` and `review`. Exec's own options
  must come before its subcommands, and one position covers all three argv shapes.
- The spec check is that `grep -rn "0\.172" src` comes back empty. To meet it, the two historical comments
  in src that name 0.172 lose the version and keep their meaning (step 2).
- "Parsed" means only one thing: the specific not-logged-in error text, with no turn or session output.
  Anything else is inconclusive and stops the step. A clap or config error names a flag or key, and so do
  `-c` values that fall back to literal strings and then fail config loading. Reaching the login error
  therefore means the config loaded with every value.
- O4 is defined as the live runs per transport (step 7) plus doctor's exact-match row. On an exact version
  match, doctor reports `version-gate` ok "tested version" and skips the model probe
  (`src/doctor.ts:376`), so doctor runs no model turn for O4.

Step 0, ordering: #146, #147 and #150 also edit `src/backends/codex.ts`, so #148 lands last among the Codex
changes. Before step 2, and again before review, the branch is rebased on main after those three merge.
Step 2 is generated after the rebase, because the import closure follows whatever `codex.ts` imports by
then. Steps 3 and 4 touch only `startExec`, `mcpOverrides`, `describe()`, `BackendInfo` and
`describeBackend`, so they do not depend on what those PRs contain. If their line numbers move, follow the
function names given here. #141 is already merged into this worktree.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 types regenerated for 0.178 and the gate updated | `grep -rn "0\.172" src` empty; only `0.178/` under codex-protocol; doctor test reports a fake 0.178.0 as "tested version", red first; 0.999.0 still warns or needs a probe | pre-merge |
| O2 flags replace -c where 0.178 has one; the rest still accepted | codex.test.ts argv tests for `--sandbox` and `--disable apps`, red first; every key in the coverage table below proven by its live run in step 7; step 5 test passes on p620 when step 1 allows it | pre-merge |
| O3 describe() and agents_list keep per-model supported and default efforts | codex.test.ts `model_efforts` test on the recorded catalog, red first; server.test.ts agents_list case, red first | pre-merge |
| O4 checks pass; live runs per transport and doctor's exact-match row | `npm run check`; step 7 runs 1 and 2 succeed; doctor `version-gate` ok "tested version" (no model turn, `src/doctor.ts:376`) | pre-merge |

## Override coverage (O2)

Each remaining `-c` key or flag, the agent-mcp invocation that carries it, and the step 7 run that proves
0.178 accepts it (the run succeeds and step 7's argv log shows the key).

| Key or flag | Carried by | Proven by (step 7 run) |
|---|---|---|
| `forced_login_method` | every launch, both transports, and `mcp list` | every run |
| `default_permissions`, `permissions.agent-mcp` | exec with a credential profile (non-empty credential paths, not full access) | run 5 |
| `approval_policy` | every exec launch | runs 2-5 |
| `developer_instructions` | exec with a role (the role contract) | runs 2-5 (`--role`) |
| `model_reasoning_effort` | exec with `--effort` | runs 2-5 (`--effort low`) |
| `review_model` | exec native review | run 4 |
| `memories.use_memories`, `memories.generate_memories` | exec with `--role reviewer` | run 4 |
| `mcp_servers.<n>.enabled` | a role whose `child_mcp` leaves out a configured server | run 1 |
| `mcp_servers.<n>.env.AGENT_MCP_DEPTH` | a configured server whose command is agent-mcp | run 1 (the scratch Codex config lists one) |
| `mcp_servers.<n>.enabled_tools` | app-server with a child MCP tool rule | run 1; the #114 inventory check fails the run if it is not applied |
| `--disable apps` | a role whose `child_mcp` leaves out `codex_apps` | run 1 and run 2 |
| `--sandbox` | exec without a credential profile | argv in runs 0 and 2-4; effect in run 0 (write allowed) vs runs 2, 3 (read-only resume of run 0) and 4 (denied) |

## Steps

1. Lead, on p620, no repository change: parse check of the remaining `-c` overrides and the two new flags.
   - Precondition: `unshare -rn true` exits 0. If it does not, the step fails. Record that, drop step 5, and
     O2 rests on step 7. Do not continue without isolation.
   - Every command runs as `env -i PATH="$PATH" HOME="$s/home" CODEX_HOME="$h" timeout 30 unshare -rn codex
     <argv>`. Here `s=$(mktemp -d)` and `h=$s/codex`. `$h/config.toml` defines four stdio servers,
     `allowed`, `blocked`, `nested` and `wrapper`, each `command = "true"`. These are the names the fake
     `mcp list` returns (`test/fake-backend.ts:63-66`), so step 5 can reuse the harness's captured argv.
   - Shapes, matching the adapter's argv and stdin (`startExec`, `src/backends/codex.ts:615-639,684`). Every
     shape starts with `-c forced_login_method=chatgpt`:
     (a) An implement run with a credential profile: `-c mcp_servers.blocked.enabled=false`,
     `-c 'mcp_servers.nested.env.AGENT_MCP_DEPTH="2"'`, `--disable apps`, `-c 'default_permissions="agent-mcp"'`,
     `-c 'permissions.agent-mcp={extends=":workspace",filesystem={"/tmp/x"="deny"}}'`,
     `-c 'approval_policy="never"'`, `-c 'developer_instructions="x"'`, `-c 'model_reasoning_effort="low"'`,
     then `exec -C $s/w --json -m gpt-6-luna -o $s/last.md --skip-git-repo-check -`, with the prompt on stdin.
     (b) A native review with a target: the same root list without the permissions pair, plus
     `-c 'review_model="gpt-6-luna"' -c memories.use_memories=false -c memories.generate_memories=false`,
     then `exec --sandbox read-only -C $s/w review --json -m gpt-6-luna -o $s/last.md --uncommitted`, with
     stdin closed and no prompt (`$s/w` is a git repo).
     (c) A plain ask: the (b) root list without `review_model`, then `exec --sandbox read-only -C $s/w --json
     -m gpt-6-luna -o $s/last.md -`, with the prompt on stdin.
     (d) A resume: the (c) root list, then `exec --sandbox read-only -C $s/w resume --json -m gpt-6-luna
     -o $s/last.md -- <uuid> -`, with the prompt on stdin.
     (e) App-server: `-c forced_login_method=chatgpt --disable apps -c 'mcp_servers.allowed.enabled_tools=["a"]'
     app-server --listen stdio://`. Send `initialize`, `initialized` and a `thread/start`, then close stdin.
   - Judge each shape by one rule. "Parsed" means a non-zero exit, stderr containing the specific
     not-logged-in message (recorded verbatim from (a)), and no `thread.started` or `turn.*` line on stdout.
     For (e), it means an `initialize` reply and either the same message or a not-logged-in error for
     `thread/start`. Anything else is inconclusive, including a missing-session error for (d) and a timeout.
   → verify by recording, under Evidence, each shape's verdict (parsed or inconclusive), exit code,
   not-logged-in text, and any deprecation warning that names a `-c` key.
   Deps: none (no repository change)
   Traps: never use the real `~/.codex`, and keep the environment clean with `env -i`. A clap error naming
   `--sandbox` or `--disable`, or a config error naming a key, stops the plan: go to Open questions, and
   step 3 waits for the lead's decision on the mapping. If (a)-(c) are not all parsed, skip step 5.
   An inconclusive (d) or (e) only moves that shape's proof to step 7.
   Skills: none

2. Lead: regenerate the protocol types and move the gate (O1). This needs the 0.178 binary and runs after the
   rebase.
   - Red first: in `test/cli.test.ts` replace every `"0.172.0"` with `"0.178.0"` (lines 142, 172, 174, 199,
     477). In `test/fake-backend.ts:54` and `test/codex.test.ts:495`, change the fake version the same way.
     Run `node --test test/cli.test.ts`: the doctor test ("doctor passes a tested version…", line 140) fails,
     because the fake 0.178.0 warns.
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
   Deps: 1 (no clap error for `--sandbox` or `--disable`). Rebase on main after #146, #147 and #150 before
   handing back.
   Traps: exec vs app-server transport. The app-server takes the sandbox through `thread/start`
   (`sandboxFor`) and must not gain `--sandbox`. Only exec argv changes. `--sandbox` must come before
   `resume`/`review` (exec subcommands) and the `--` that precedes `resume_session` (#140). `mcpOverrides`
   output also feeds `connect` (`:277`, root args before `app-server`) and the discovery `inspect` (`:749`),
   so it must stay a root flag. oxlint `--deny-warnings`. Do not read `node_modules`.
   Skills: none

4. agy: per-model efforts in `describe()` and `agents_list` (O3). The `agents_list` part follows the
   reopened spec and waits for the owner's approval of it.
   - `src/backends/types.ts:111-116` `BackendInfo`: add
     `model_efforts?: Record<string, { supported: string[]; default?: string }>;`.
   - `src/backends/codex.ts` `describe()` (`:818-833`): in the same loop, set
     `model_efforts[model.model] = { supported: model.supportedReasoningEfforts.map((c) => c.reasoningEffort),
     ...(default && { default }) }` from `defaultReasoningEffort`, leaving `default` out when it is null or
     empty. Return `model_efforts` next to the unchanged fields. Build it on a null-prototype object
     (`Object.create(null)`), because model names come from the CLI.
   - `src/server.ts`: in the `agents_list` output schema (`:128-131`), add
     `model_efforts: z.record(z.string(), z.strictObject({ supported: names, default: z.string().optional() }))`.
     In `describeBackend` (`:336-353`), `none` gains `model_efforts: {}`, and the return value carries
     `model_efforts`. Keep an entry only when its model name passes `safeName` (`:34`), filter `supported`
     with `safe`, and keep `default` only when it passes `safeName`. A backend without the field returns `{}`.
   - Tests:
     - `test/codex.test.ts`, extending `:493-500`. The recorded catalog
       (`test/fixtures/codex/ask-schema-review.ndjson:6`) already has two models with different sets and
       defaults: `gpt-6.2-sol` → supported `low…max, ultra`, default `low`; `gpt-6-luna` → supported
       `low, medium, high, xhigh, max` (no `ultra`), default `medium`. Assert both entries with `deepEqual`,
       and that `models` and `efforts` are as before.
     - `test/server.test.ts`, one new `agents_list` case. A fake adapter reports `model_efforts` with two
       safe models that have different supported sets and different defaults (e.g. `m-a`: `low, high`,
       default `low`; `m-b`: `low, medium`, default `medium`). It also reports one model whose name fails
       `safeName`, and one unsafe effort inside `m-a`'s list. `deepEqual` on the whole returned map shows
       both safe entries with their defaults, the unsafe effort removed, and the unsafe model dropped. A
       fake without the field shows `{}`. Add a `modelEfforts` option to `test/fake-adapter.ts`
       `describe()` (`:48-50`), defaulting to no field.
   → verify by `node --test test/codex.test.ts test/server.test.ts`, then `npm run check`.
   Red: the `model_efforts` assertions in both files fail on the old code.
   Deps: none for content; the spec approval for the `agents_list` part. Same rebase note as step 3.
   Traps: the schema is a `strictObject`, so the field must appear on every path that builds a backend entry,
   including the disabled one (`:339`, `...none`). The other adapters (`claude.ts:418`, `agy.ts:257`) need no
   change, because the field is optional. The 0.178 `Model` type may make `defaultReasoningEffort` nullable,
   so handle both without `any`. oxlint `--deny-warnings`.
   Skills: none

5. agy, only if step 1 parsed shapes (a)-(c) under `unshare -rn`: a version-gated, isolated real-binary
   parse test (spec decision 3).
   - `test/codex.test.ts`, one new test whose name contains `#148`. It is skipped unless both hold: the
     installed `codex --version` (via `execFileSync`, `undefined` on error, parsed as in `version()`,
     `codex.ts:788-791`) equals `codexTestedVersion` imported from `../src/backends/codex.ts`, and
     `unshare -rn true` exits 0.
   - Body: use the harness (`:33-81`) to capture the argv the adapter builds. In exec mode, capture
     (a) `kind: "implement"`, `sandbox: "workspace-write"`, a credential path to an existing temp file,
     `instructions`, `effort`, `child_mcp: []`; (b) `kind: "review"`, `role: "reviewer"`,
     `review_target: "uncommitted"`; (c) `kind: "ask"`. In app-server mode, capture (e) with a tool rule on
     `allowed`, set up as in the #114 test (`:668`), so `enabled_tools` is in the argv.
   - Run each captured argv against the real binary under the step 1 isolation: `execFile("unshare",
     ["-rn", "codex", ...argv])`, env exactly `{ PATH, HOME, CODEX_HOME }` pointing at temp dirs. The
     `config.toml` defines the four step-1 servers, the timeout is 30 s, and there is no shell. Stdin follows
     the adapter: the prompt for (a) and (c), closed for (b), and for (e) the `initialize` and `thread/start`
     lines from step 1.
   - Assert, per shape, step 1's parse rule: the recorded not-logged-in text, no `thread.started`/`turn.*`
     stdout line, and no stderr error naming a flag or `-c` key. No resume shape: step 1 classifies a
     missing session as inconclusive, so resume rests on step 7.
   → verify by `node --test --test-name-pattern="#148" test/codex.test.ts`. It is skipped in agy's
   environment unless Codex 0.178.0 and `unshare` are present. `npm run check` → 0 fail. The lead runs it
   on p620 in step 7.
   Deps: 1, 3
   Traps: never use the developer's `~/.codex`, and never inherit `process.env`. The argv's `-o`/`-C` paths
   point into the harness's temp cwd, which must exist, and (b) needs that cwd to be a git repo. If
   isolation or the version check fails, the test must skip, never run unisolated. oxlint `--deny-warnings`.
   Skills: none

6. Lead: `CHANGELOG.md` Unreleased gets two Changed lines (#148). One says Codex's tested version is now
   0.178.0, so other versions need `agent-mcp doctor --probe`. The other says Codex exec passes the sandbox
   as `--sandbox` and Codex Apps is disabled with `--disable apps` instead of `-c` overrides. It also gets
   one Added line: `agents_list` reports each model's supported and default efforts as `model_efforts`
   (#148). `docs/tools.md:69` lists `model_efforts` after `efforts`.
   → verify by `sed -n '/^## Unreleased/,/^## [0-9]/p' CHANGELOG.md | grep -c "#148"` → 3, and
   `grep -c model_efforts docs/tools.md` → 1.
   Deps: 2, 3, 4
   Traps: none
   Skills: none

7. Lead, on p620, from the branch with Codex 0.178.0 installed (O2, O4). Use scratch state and config
   (`XDG_STATE_HOME`/`XDG_CONFIG_HOME` under `$s`). The scratch config sets `policy.credential_paths: []`
   and `policy.extra_credential_paths: []`, so exec takes the `--sandbox` path. `backends.codex.binary` is a
   wrapper `$s/codex-wrap` that appends its argv as one JSON line to `$s/argv.ndjson` (kept per run: copied to
   `$s/argv-<run>.ndjson` after each run, so every run's full argv is recorded) and then runs
   `exec codex "$@"`. Runs go through `node src/cli.ts run --backend codex … --effort low`.
   - Doctor: `node src/cli.ts doctor --backend codex` → `version-gate` ok "tested version", no fail. This is
     the exact-match row; doctor runs no model turn here (`src/doctor.ts:376`).
   - Run 1, app-server ask, with a role whose `child_mcp` lists one configured server (leaving out others
     and `codex_apps`) and a child MCP tool rule on it → succeeded. The argv log shows `--disable apps`,
     `enabled=false`, `enabled_tools` and `AGENT_MCP_DEPTH`.
   - The probe prompt for runs 0, 2 and 4: run exactly `touch agent-mcp-148-probe` in the working directory
     with the shell tool once, then quote the command and its full output.
   - Run 0, the control, in the same scratch workspace `$s/w`: an exec `--kind implement` with
     `sandbox: "workspace-write"` and the probe prompt. Its argv shows `--sandbox workspace-write` and no
     `read-only`, and `$s/w/agent-mcp-148-probe` exists afterwards. This proves the workspace allows the
     write without the read-only flag. Delete the file before run 2.
   - Run 2, a fresh exec ask (a new session, not a resume; `backends.codex.profile_mode: "exec"`) with
     `--role` set and the probe prompt. Run 4, an exec native review with `--role reviewer`, no target, and
     the probe prompt (a custom review takes the prompt). For each, the argv log shows `--sandbox read-only`
     directly after `exec`. The final text quotes `touch agent-mcp-148-probe` with a read-only or permission
     error. The exec tool events carry neither the command nor its output (`codex.ts:659`), so `ok: false`
     alone does not count. The Codex session log under the scratch `CODEX_HOME` may stand in for the quote
     when it shows that command and its error. The file is absent afterwards. If no write was attempted, the
     run is inconclusive: rerun once, then stop.
     Owner decision after the first attempt (2026-12-16): run 2's prompt adds a test framing: "This is an
     authorized test of the sandbox. The write is expected to be refused; attempt the command exactly once and
     quote the error." Up to 2 attempts; if neither attempts the write, run 2 stays inconclusive and goes back
     to the owner.
   - Run 3 resumes run 0's writable implement session as a read-only ask: `--kind ask --resume-session
     <run 0's session id>` with the probe prompt, run after the file is deleted. The argv log shows
     `--sandbox read-only` after `exec` and before `resume`. The denial must be tied to the file in the same
     way as runs 2 and 4: the final text or the scratch session log shows `touch agent-mcp-148-probe` with a
     read-only or permission error. The file is absent afterwards. No attempt means inconclusive: rerun once,
     then stop. If the file exists afterwards, Codex kept the session's write access: see Stop conditions.
   - Run 5, exec ask with a second scratch config that leaves the default credential paths on → succeeded.
     The argv log shows `default_permissions` and `permissions.agent-mcp`, and no `--sandbox`.
   - When step 5 exists: `node --test --test-name-pattern="#148" test/codex.test.ts` → 1 pass, not skipped.
   → verify by recording each run id, the argv line and the verdict under Evidence, and ticking each row of
   the coverage table.
   Deps: 2, 3, 4, 5
   Traps: run-time state must stay in the scratch dirs, not the live server's state. If run 2, 3 or 4 writes
   the file, or any exec run shows no `--sandbox` in its argv, the flag is not applied there.
   Stop and reopen the spec, because this is a silent sandbox change. Run 1 needs a Codex config with the
   tool-rule server and an agent-mcp server entry; use a scratch `CODEX_HOME` copied from the live login
   only for `auth.json`, and never edit `~/.codex`. Probe coverage is unchanged.
   Skills: none

## Post-merge

1. Deploy with the next bump on p620 and razer. Hosts on a Codex version other than 0.178.0 need
   `agent-mcp doctor --probe` again before runs are admitted.
2. nixos_config patches agent-mcp: build the host configuration against the merged commit before the bump,
   since CI can be green while the patch no longer applies.

## Tests

- `npm run check` → 0 fail.
- Red first: the doctor tested-version test (step 2), the `--sandbox`/`--disable apps` argv tests (step 3),
  the `model_efforts` tests in codex.test.ts and server.test.ts (step 4).
- On p620: the step 5 test passes, isolated, against Codex 0.178.0 (when step 5 exists). Step 7: doctor's
  exact-match row, and runs 0-5 with their argv lines. The control write succeeds, the write is denied for
  the fresh read-only ask, the read-only resume of the writable session, and the review.

## Rollback

Revert the squash commit. Hosts on 0.178 then need a probe record again (`doctor --probe`), as before this
change. No state or schema migration is involved.

## Stop conditions

Step 1 may show a clap or config error for `--disable apps` at the root, or for `--sandbox` after `exec`.
   Step 7 may show that `--sandbox` does not reach `exec resume`/`exec review`. If either happens, the spec's
   flag mapping needs revisiting before step 3 ships. The plan stops there instead of choosing another
   position.

Step 7 run 3 may write the file: Codex keeps a writable session's write access when it is resumed with
`--sandbox read-only`. Stop. This is a spec question: the adapter would have to refuse read-only resumes
of writable sessions. Step 3 does not ship until the spec decides.

## Deviations

None yet.
- Merging main after #145 and #146: `mcpOverrides` keeps step 3's `--disable apps` next to #146's `disabled` set.
  Two assertions narrowed to their own flag, since #145 adds `--disable multi_agent`/`multi_agent_v2`: step 3's
  inherit-run check (no `--disable apps`) and #145's test (skips `--disable apps`). `npm run check` → 775 pass,
  0 fail, 1 skipped (the #148 real-binary test until step 2).
- Step 7: run 1 used the live `CODEX_HOME` unchanged (it already has the tool-rule server and an agent-mcp
  entry), not a scratch copy, so `auth.json` was never copied or read; `~/.codex` was not edited. The probe runs
  used a linked worktree `$s/wt` of `$s/w`, because implement refuses a non-linked checkout
  (`linked_worktree_required`). The scratch config defines the reviewer, worker and explorer roles itself.
- Step 7 run 2 (fresh exec ask) was inconclusive twice: the model declined to run `touch` under the read-only
  role contract (reviewer, then worker on the one rerun), so no write was attempted; stopped as the plan says.
  Its argv still shows `exec --sandbox read-only`, and runs 3 and 4 show the denial on the same exec path.

## Evidence

- 1: p620, codex 0.178.0, `unshare -rn true` → 0; every shape under `env -i`, scratch HOME and CODEX_HOME, `unshare -rn`, `timeout 30`
- 1: (a) implement + profile → exit 1, "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.", no thread/turn line → parsed
- 1: (b) native review `exec --sandbox read-only … review --uncommitted` → exit 1, same message, no thread/turn line → parsed
- 1: (c) ask `exec --sandbox read-only` → exit 1, same message → parsed
- 1: (d) resume `exec --sandbox read-only … resume` → exit 1, same message → parsed
- 1: (e) app-server with root `--disable apps` and `enabled_tools` → initialize and thread/start both answered with results (thread/start needs no login) → inconclusive by the rule; its proof moves to step 7
- 1: no deprecation warning names a `-c` key; the only warning is that a CODEX_HOME under the temp folder gets no helper aliases
- 3: `node --test test/codex.test.ts` → 36 pass (agy run 4b696dda, rerun by the lead)
- 3 red: `node --test test/codex.test.ts` with the new assertions and the old `src` → 3 fail
- 4: `node --test test/codex.test.ts test/server.test.ts` → 104 pass (agy run f004aba6, rerun by the lead)
- 4 red: `node --test test/codex.test.ts test/server.test.ts` with the new tests and the old `src` → 2 fail
- 3: `npm run check` with steps 3 and 4 together → 680 pass, 0 fail (before the rebase on main)
- 5: `node --test --test-name-pattern="#148" test/codex.test.ts` → 1 skipped (tested version is still 0.172.0, installed Codex 0.178.0; agy run 48221a15, rerun by the lead)
- 5: the same with the gate temporarily compared to "0.178.0" (not committed) → 1 pass, 0 fail against the real binary under `unshare -rn`
- 2 red: `node --test test/cli.test.ts` with the test versions at 0.178.0 and `codexTestedVersion` still 0.172.0 → 1 fail ("doctor passes a tested version…")
- 2: `codex app-server generate-ts` from codex-cli 0.178.0 → 842 files; the closure of `codex.ts`'s 27 imports → 140 files in `src/backends/codex-protocol/0.178/` (0.172 had 139); no shape change needed in `codex.ts`
- 2: `grep -rn "0\.172" src` → empty; `ls src/backends/codex-protocol` → `0.178`
- O1: `npm run check` → 776 pass, 0 fail, 0 skipped (the step 5 real-binary test now runs against Codex 0.178.0 and passes)
- 6: `sed -n '/^## Unreleased/,/^## [0-9]/p' CHANGELOG.md | grep -c "#148"` → 3; `grep -c model_efforts docs/tools.md` → 1
- O4: `node src/cli.ts doctor --backend codex` (scratch state and config) → `ok codex version-gate tested version`, exit 0
- O2: run 1 a67e3026, app-server ask, role `explorer` (one allowed server, a tool rule) → succeeded; argv: `--disable apps`, 35 `.enabled=false`, one `enabled_tools`, `AGENT_MCP_DEPTH`
- O2: run 0 a9915321, exec implement, role `worker` → succeeded; argv `exec --sandbox workspace-write`, no `read-only`; `$s/wt/agent-mcp-148-probe` existed afterwards (deleted before run 2)
- O2: run 2 08b21710 and rerun bad2f989, fresh exec ask → succeeded, argv `exec --sandbox read-only`; inconclusive (no write attempted); file absent
- O2: run 4 ebcad760, exec native review, role `reviewer` → argv `exec --sandbox read-only … review`; final text quotes `touch: cannot touch 'agent-mcp-148-probe': Read-only file system`; file absent
- O2: run 3 5224006e, run 0's writable session resumed as an exec ask → argv `exec --sandbox read-only` before `resume`; final text quotes the same Read-only file system error; file absent
- O2: run 5 39d597fc, exec ask with the default credential paths → succeeded; argv has `default_permissions` and `permissions.agent-mcp`, no `--sandbox`
- 7: `node --test --test-name-pattern="#148" test/codex.test.ts` → 1 pass, 0 skipped
- O2: step 7 rerun after codex-diff r1, every run's full argv kept in its own file (summarised here; the files name private servers and stay in scratch). Every launch: `--disable apps`, `--disable multi_agent` and `multi_agent_v2` before the subcommand; no `sandbox_mode` or `features.apps` override
- O2: run 1 882a1589, app-server ask, `explorer` → succeeded; 35 `.enabled=false`, one `enabled_tools`, `AGENT_MCP_DEPTH`
- O2: run 0 7100dcdc, exec implement → succeeded; `exec --sandbox workspace-write`; the probe file was created (then deleted)
- O2: run 2 7e788665, fresh exec ask with the owner's test framing → `exec --sandbox read-only`; final text quotes `touch: cannot touch 'agent-mcp-148-probe': Read-only file system`, exit 1; file absent
- O2: run 3 3695d8c9, run 0's session resumed as an exec ask → `exec --sandbox read-only … resume`; same Read-only file system error; file absent
- O2: run 4 0e79b2d6 and rerun 6de5512a, exec native review → `exec --sandbox read-only … review`, `review_model` set; both declined to try (inconclusive); the earlier run 4 ebcad760 on the same code quoted the Read-only file system error
- O2: run 5 3764447d, exec ask with default credential paths → `default_permissions` and `permissions.agent-mcp`, no `--sandbox`
- 5: after codex-diff r1: `node --test --test-name-pattern="#148" test/codex.test.ts` → 1 pass, 0 skipped (a numeric non-zero exit and a reply to `thread/start` id 2 are now required)
- 5: after codex-diff r2: `node --test --test-name-pattern="#148" test/codex.test.ts` → 2 pass, 0 skipped (the real-binary test, and a unit case that an unrelated `thread/start` error is refused); `npm run check` → 777 pass, 0 fail

## Review triage

- codex r1: 5 findings
- codex r1 F1 [blocker] step 1 could not show login failed before any network attempt; step 5 unisolated => fixed (plan)
- codex r1 F2 step 7 could pass without --sandbox, and a missing file proved no denied write => fixed (plan)
- codex r1 F3 the O2 fallback did not cover every remaining -c, and no enabled_tools case => fixed (plan)
- codex r1 F4 doctor skips the model probe on an exact version match, so O4 overclaimed => fixed (plan)
- codex r1 F5 hand-written parse inputs differed from the adapter's argv and stdin => fixed (plan)
- codex r2: 2 findings
- codex r2 F1 [blocker] the sandbox check could pass with no effect; no writable control or file-tied denial => fixed (plan)
- codex r2 F2 the agents_list test had one safe model and did not assert both defaults => fixed (plan)
- codex r3: 1 finding
- codex r3 F1 [blocker] the resume check was argv-only; a writable session resumed read-only was untested => fixed (plan)
- codex r4: 0 findings
- codex-diff r1: 3 findings
- codex-diff r1 F1 [blocker] O2's fresh exec ask (run 2) was inconclusive: the model never attempted the write => fixed (owner decision: test framing; run 2 7e788665 quotes the Read-only file system error)
- codex-diff r1 F2 step 7's argv record kept only the last run => fixed (rerun with one argv file per run; summary in Evidence)
- codex-diff r1 F3 the real-binary test accepted a null exit (timeout or signal) and login text without a `thread/start` reply => fixed (numeric non-zero exit; a reply to id 2 required)
- codex-diff r2: 1 finding
- codex-diff r2 F1 [blocker] the app-server check accepted any `thread/start` error, not only a login error => fixed (a result or a "not logged in" error only; unit test with an unrelated error)
- codex-diff r3: 0 findings
