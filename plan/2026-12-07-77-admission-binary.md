---
status: approved
issue: 77
spec: spec/2026-12-07-77-admission-binary.md
tiers:
  1: standard # new regression tests in an existing file, with existing fixtures
  2: heavy    # admission policy: the #59 rule that a run uses the file checked at admission (security invariant)
  3: light    # docs and changelog
  4: heavy    # deployment to three hosts, plus the live checks (risk-first rubric: deployment is heavy)
reviewers:
  - codex     # plan review (team policy: steps above light)
  - codex     # diff review: a provider other than the implementer (the manager, Claude)
files:
  - plan/2026-12-07-77-admission-binary.md
  - src/runs.ts
  - test/runs.test.ts
  - docs/tools.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Never admit a run without a bound backend binary

Worktree `/mnt/code/Source-home/GitHub/agent-mcp-77`, branch
`fix/77-admission-binary`, base `origin/main` 4c32b8b. All steps are done by
the manager in this session; they are sequential and small, so no
`coders:` handoff.

## Approved decisions (from the spec)

- Admission (`RunManager.prepare`, `src/runs.ts`) refuses a run whose
  backend binary can't be found with the new reason `binary_not_found`,
  message `"backend binary not found"`. The check runs straight after the
  `adapter.binary()` lookup, before the version lookup and the gate, so
  `allow_unverified` can't let it through. The text is fixed and names no
  path.
- It applies to every kind. Without `allow_unverified` a missing binary is
  now `binary_not_found`, not `backend_unverified`, and has no `gate`.
  Every refusal where a binary exists is unchanged.
- A refusal keeps its usual metadata-only record (`refused: true`). The
  check runs before worktree creation and the workspace lock, so neither is
  made.
- The chained reviewer and `run_batch` members are admitted through the
  same `prepare()`, so they are covered with no extra code. A chained
  reviewer refused this way leaves the `implement` verdict alone, with
  `review: {state: "failed", reason: "binary_not_found"}`.
- `backend_unavailable` keeps its meaning (unknown or disabled backend).
- The adapters' `spec.binary ?? binary()` fallback stays; `RunSpec.binary`
  stays optional.
- Docs: `docs/tools.md` lists the reason; `CHANGELOG.md` gets an entry.

## Steps

1. **`test/runs.test.ts`: the red tests.**
   Two new tests after the gate test (line 186), each with its own name so
   the red run shows both failures. Both use a `fakeAdapter` whose
   `binary` throws `new Error("backend binary not found")` and whose
   `start` counts calls; every refusal is asserted while `binary` still
   throws.
   - "binary_not_found: allow_unverified does not admit a run with no
     binary": a manager with `allow_unverified: true` (the `lenient`
     config of the gate test). `ask` and `review` are refused with exactly
     `{run_id, state: "failed", reason: "binary_not_found", refused:
     true}`, and `start` was never called. Then `binary` is restored to
     `() => process.execPath`, and a new `ask` with `wait_s: 3` ends
     `succeeded` (the fixture's default is `wait_s: 0`).
   - "binary_not_found: a missing binary is not reported as an unverified
     version": the default manager (no `allow_unverified`) refuses `ask`
     with the same exact object, with no `gate`.
   - In "a refused, failing or writing reviewer leaves the implement verdict
     alone" (line 1206): one more case, a `chained(t)` whose
     `reviewer.binary` throws. The `implement` run ends `succeeded` and
     `review` is `["failed", "binary_not_found"]`, with its refusal record
     linked by `review_of`.
   → verify: `node --test --test-name-pattern="binary_not_found|reviewer
   leaves" test/runs.test.ts` fails, because `origin/main` admits the
   lenient runs and reports `backend_unverified`. Record the red result
   under Deviations.
   Traps: the Bash hook blocks command lines containing the word for
   stopping a host (use script files); `git stash` is denied, so red
   checks run in this worktree before step 2, not after.

2. **`src/runs.ts`, lines 716-726 on 4c32b8b: the check.**
   After the `try { path = adapter.binary(); } catch {}` add
   `if (path === undefined) throw new PolicyError("binary_not_found",
   "backend binary not found");`. Then simplify: `binaryIdentity =
   fileIdentity(path)`; `lookup = kind === "implement" ?
   adapter.version(path).catch(() => undefined) : this.version(adapter,
   path)`; drop the comment "No binary found: nothing was checked …".
   Keep the comment about binding (#59).
   → verify: step 1's tests pass; `npm run check` passes.
   Traps: error text never echoes the path or caller input; the gate's
   `gate` object stays only on `backend_unverified`.

3. **Docs.**
   - `docs/tools.md` line 308, "Refused before starting": add
     `binary_not_found` after `backend_unverified`.
   - `docs/tools.md`, under "## Refusals", one line: `binary_not_found`
     means the configured binary (`backends.<id>.binary`, or the name on
     `PATH`) was not found when the run was admitted; `allow_unverified`
     does not cover it.
   - `CHANGELOG.md` under Unreleased: a run whose backend binary is
     missing is refused as `binary_not_found`, even with
     `allow_unverified`, so every run uses the binary checked when it was
     admitted (#77).
   → verify: `npm run check` passes (it has no docs check), and
   `git diff origin/main -- docs CHANGELOG.md` shows only these lines.
   Traps: no host names, user names or home paths in docs.

4. **Deploy and live checks.**
   1. After the diff review and fixes: PR, CI, merge.
   2. nixos worktree off `origin/main`: `nix flake update agent-mcp`;
      build the p620, razer and p510 toplevels (the herdr patch must still
      apply); PR, CI, merge.
   3. Rebuild from `origin/main`. Read the bus (`read_new`), then post the
      heads-up.
   4. p620: `nix-env --set` plus `AGENT_BUS_ANNOUNCED=1 switch`. razer and
      p510: `nix copy` plus ssh.
   5. `systemctl --failed` on each host; bus "Done"; remove the worktree.
   → verify, live:
     - (a) In a throwaway `XDG_CONFIG_HOME`/`XDG_STATE_HOME` whose config
       sets `backends.claude.binary` to a missing absolute path and
       `allow_unverified: true`, run
       `agent-mcp run --backend claude --kind ask --prompt smoke --cwd "$scratch"`
       with an allowed scratch directory. It exits 1, and its JSON has
       `state: "failed"`, `reason: "binary_not_found"`, `refused: true`
       and no `gate`.
     - (b) The #63 self-heal: this session's agent-mcp server (reconnected
       to 4c32b8b on 2026-12-07) becomes stale with the deploy. Before the
       p620 switch, record that server's pid. After it, with no agent-mcp
       call, run or preparation in flight, show that the pid exits and its
       log has "stale and idle; exiting so the client starts the new
       build" (the exit also needs a recognized respawning client). Then
       the next `agents_list` call from this session reports
       `server.stale: false` from a new pid.
   The PR is merged before these checks run, so the evidence goes in a
   **post-merge docs PR**: this plan's Deviations get (a) and (b), and the
   #63 plan (`plan/2026-12-06-63-lifecycle-b.md`, its Deviations only)
   gets (b). That PR adds the #63 plan to this plan's `files:` as a
   recorded deviation. Then close #63.
   Traps: subscription logins only (strip the API-key variables); p510
   bumps of agent-mcp are approved; announce on the bus before switching;
   never print secrets; no `--force` pushes.

## Tests

- `npm run check`: all pass, including 3 new or extended tests.
- The new tests fail on 4c32b8b (step 1) and pass after step 2.
- Live checks (a) and (b) in step 4.

## Plan reviews

- **Codex (gpt-6.2-astra), NOT READY, 4 findings, all confirmed against the
  code and folded in:**
  1. The live check in 4(a) had no `--prompt`, so the CLI would refuse it
     before admission (`src/commands.ts:116`). Fixed: the full command and
     the expected exit code and JSON.
  2. Step 1 restored the shared adapter before the strict-manager check,
     and the recovery `ask` used `wait_s: 0`. Fixed: two separately named
     tests, every refusal asserted while `binary` throws, and `wait_s: 3`.
  3. A fresh reply alone doesn't prove the self-heal. Fixed: record the old
     pid, see it exit with the idle-exit log line, then see `stale: false`
     from a new pid. The evidence goes in a post-merge docs PR.
  4. Rollback had no exact target. Fixed: record the lock revision and
     each host's generation first.

## Rollback

Before the switch, record the current `agent-mcp` revision in nixos_config's
`flake.lock` and each host's current system generation.

- **A live check fails on a host:** switch that host back to its recorded
  generation, then check the active generation and `systemctl --failed`.
- **The change itself is wrong:** revert the merge commit in agent-mcp, pin
  nixos_config's `agent-mcp` input back to the recorded revision, and
  redeploy as in step 4.

No state or config format changes: refusal records with the new reason are
ordinary refusal records.

## Deviations

- **Step 1 red, on 4c32b8b's `src/runs.ts` with this branch's tests:** all 3
  fail. The lenient `ask` is admitted (`state: "running"`); the strict `ask`
  is refused as `backend_unverified` with `gate: {state: "unverified"}`; the
  chained reviewer reports `["failed", "backend_unverified"]`. After step 2,
  `npm run check` passes: 364 of 364.
- **Diff review (Codex gpt-6.2-astra): READY, no findings.** It reran the
  3 tests red on the base `src/runs.ts` and green on HEAD, checked a
  `run_batch` with a missing binary (`binary_not_found`, `refused: true`,
  no `gate`, only `meta.json` kept), and `npm run check` (364 of 364).
- **Step 4 (2026-12-07).** Deployed: agent-mcp PR #79 (dfdbc29), nixos_config
  7d96657 on p620, razer and p510, 0 failed units on each.
  - (a) **Passed.** With `backends.claude.binary` set to a missing absolute
    path and `allow_unverified: true`, `agent-mcp run --backend claude --kind
    ask --prompt smoke` exits 1 with
    `{"state":"failed","reason":"binary_not_found","refused":true}` and no
    `gate`.
  - (b) **Failed.** The session's server stayed up and idle after the switch
    until its first request taught it the client. One `agents_list` answered
    `stale: true`, and the server exited as designed. Claude Code 2.1.337
    then marked agent-mcp as failed and dropped its tools; no new server
    started until the owner's `/mcp` reconnect, which answered `stale:
    false`. Filed as #80, which removes the exit. The evidence went into
    #80's PR, not a separate docs PR.
