---
status: draft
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
   - A new test after the gate test (line 186): a `fakeAdapter` whose
     `binary` throws `new Error("backend binary not found")` and whose
     `start` counts calls, on a manager with `allow_unverified: true` (the
     `lenient` config of the gate test). `ask` and `review` are refused
     with exactly `{run_id, state: "failed", reason: "binary_not_found",
     refused: true}`, and `start` was never called. Then `binary` is
     restored to `() => process.execPath` and a new `ask` succeeds.
   - In the same test: the default manager (no `allow_unverified`) refuses
     `ask` the same way, with no `gate`.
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
       `allow_unverified: true`, `agent-mcp run --backend claude --kind
       ask` is refused with `binary_not_found`.
     - (b) The #63 self-heal: this session's agent-mcp server (reconnected
       to 4c32b8b on 2026-12-07) becomes stale with the deploy. It should
       exit by itself once idle, and the next agent-mcp tool call is
       answered by a fresh, non-stale server.
   Record both under Deviations here, and (b) in the #63 plan through the
   same PR or a small docs PR; then close #63.
   Traps: subscription logins only (strip the API-key variables); p510
   bumps of agent-mcp are approved; announce on the bus before switching;
   never print secrets; no `--force` pushes.

## Tests

- `npm run check`: all pass, including 3 new or extended tests.
- The new tests fail on 4c32b8b (step 1) and pass after step 2.
- Live checks (a) and (b) in step 4.

## Rollback

Revert the merge commit in agent-mcp, then bump `agent-mcp` in nixos_config
back and redeploy. No state or config format changes: refusal records with
the new reason are ordinary refusal records.

## Deviations

None yet.
