---
status: approved
issue: 58
spec: spec/2026-12-04-58-showcase-onboarding.md
coders:
  3: claude   # independent once step 2's captures exist (own new file, own checks) → a Claude worker, in parallel with step 4
tiers:
  1: standard # new diagnostic logic (raw-input traversal) with a regression check
  2: standard # capture every example against an identified build; privacy review of each capture
  3: standard # 300 lines that must match the captures and the code
  4: standard # 400 lines of steps and real-use figures that must match their sources
  5: light    # README list, changelog line, reference gaps found against the schemas
  6: light    # run the checks
reviewers:
  - codex     # plan review (team policy: a step above light)
  - codex     # diff review: a provider other than the implementers (Claude)
files:
  - plan/2026-12-04-58-showcase-onboarding.md
  - src/project.ts
  - test/project.test.ts
  - docs/showcase.md
  - docs/onboarding.md
  - README.md
  - docs/tools.md       # only shipped fields it still misses
  - docs/config.md      # only shipped fields it still misses
  - CHANGELOG.md
dependencies: []
---

# Plan: Feature showcase, onboarding how-to and README refresh

## Approved decisions (from the intent and spec)

1. The docs are Markdown in the repository. A web page can come later if
   wanted.
2. The showcase is about 300 lines and the how-to about 400. The
   reference docs keep the detail.
3. Model names appear as they did at the time, with the date.
4. **Constraints:**
   - No private details: no host names, user names, home paths, emails,
     account ids or session links. Examples use neutral paths such as
     `~/src/app` and `<run-id>`.
   - Every real-use example really happened, with its numbers copied from
     the cited issue, PR or plan; a box whose figure can't be found says so
     or is dropped.
   - Nothing is claimed beyond `main`.
   - Subscription logins only.
   - Plain language.
5. **Sample output** is copied from real commands run on `main` (ce79764
   or later) while writing. It is trimmed with `…`, ids are shortened, and
   private values are replaced.
6. **The one code change:** `project check` prints `required` for a
   missing key, instead of `must be false`.
7. **Out of scope:** a published page, translations, screenshots and
   other code changes.

## Plan review (Codex gpt-6.2-astra, NOT READY, 6 findings, all confirmed and folded in)

1. The capture plan couldn't meet "every example ran" → new step 2: the
   manager captures every example, including the MCP-only ones, against
   an identified build. The worker reuses those captures.
2. The `required` wording isn't on `main` → the docs use a typo whose
   shipped wording is unchanged (`max_depth: -1`). `required` is checked
   only by step 1's test.
3. The privacy grep missed untracked files and listed private terms in the
   plan → step 6 greps the deliverable files directly. The pattern list
   lives only in the scratchpad, and every captured block is read by hand.
4. The worker had no acceptance check → it gets the captures as its input
   and matches every section to a capture. The link check runs after both
   guides exist.
5. The section titles dropped detail → the specifics are listed in steps
   3 and 4.
6. Step 1 was graded too low → it is now `standard`.

## Steps

1. **`src/project.ts:58-70` and `test/project.test.ts:94-100`: the
   missing-key wording.**
   - `diagnostics(issue)` becomes `diagnostics(issue, raw)`. The call at
     `:113` uses an explicit callback,
     `.flatMap((issue) => diagnostics(issue, raw))`.
   - The `unrecognized_keys` branch at `:60` stays first.
   - For any other issue with a non-empty path:
     - walk `raw` to the parent of the last path segment;
     - if that parent is a plain object (not an array) and
       `!Object.hasOwn(parent, last)`, the rule is `required`;
     - otherwise the existing rule chain applies.
   - Never put a value into the line.
   - Test: `{"backends":{"agy":{"enable":false}}}` gives exactly
     `/backends/agy/enable: unknown key` and `/backends/agy/enabled:
     required`. The present-value case (`enabled: true` → `must be false`)
     stays.
   - Check: `npm run check`.
   - Deps: none.
2. **Capture the examples (manager).**
   - **The build.** Record `agent-mcp --version` and the deployed
     agent-mcp commit (the nixos `flake.lock` rev, ce79764 or later) in the
     scratchpad capture file. Every capture comes from that build.
   - **Precondition:** the owner reconnects this session once
     (`/mcp` → agent-mcp → Reconnect), so its MCP tools are the deployed
     build, with `run_batch`. If that hasn't happened, MCP-only examples
     are marked "example shape", not captured replies.
   - **CLI captures**, from a scratch git repository under the scratchpad:
     - `agent-mcp doctor`;
     - `agent-mcp run --kind ask --prompt "…"`, with defaults choosing the
       backend;
     - `--kind review --backend codex --prompt "…"`;
     - `agent-mcp runs --follow <id>`;
     - `agent-mcp runs --active --short`;
     - `agent-mcp runs list`;
     - `agent-mcp runs report --since …`;
     - `agent-mcp runs prune --dry-run`;
     - `agent-mcp worktree clean --dry-run`;
     - `agent-mcp project check` (absent, a valid file, and a file with
       `max_depth: -1`).
   - **MCP captures:**
     - `run_start` `ask`;
     - `run_start` `implement` with `worktree: "new"` and `review_by`,
       ending with a non-empty diff and a review;
     - `run_batch` with two providers and `findings: true`, then
       `batch_status`;
     - a refused `run_start` showing `project_policy`.
   - **Privacy.** Each capture goes into
     `<scratchpad>/captures/<name>.txt`. Read each one by hand and replace
     paths, ids, account or host values with neutral ones (`~/src/app`,
     `<run-id>`), keeping the shape.
   - Check: every planned example has a capture file, or a recorded reason
     why not.
   - Traps:
     - Never read or print `auth.json` or `/run/agenix`.
     - Each run spends a subscription turn, so capture each example once.
   - Deps: none (step 1 runs alongside).
3. **`docs/showcase.md` (new): the feature tour.** A Claude worker
   (`coders:`), given the step 2 captures as input. Spec §1.
   - It opens with one paragraph on what agent-mcp is and the architecture
     diagram.
   - Then the 11 sections, each with "use it when", one example, its
     captured output and a reference link:
     1. **ask.**
     2. **Review by another provider**, with the reviewer contract.
     3. **Implement in a worktree**, with `worktree: "new"`. The verdict
        checks the diff, HEAD, the index and denied actions.
     4. **Review chains:** `review_by`, the `reviewing` state, and
        `review` in the result. Includes the sequence diagram.
     5. **Council review:** `run_batch` with `findings`. How to read it:
        agreement, disagreement, and what each provider couldn't verify.
     6. **Watching runs:** `runs --follow`, the status line, the
        session-start summary and the `/agent-mcp:` commands.
     7. **Finished-run notices:** the `finished` field and `on_finish`.
     8. **Defaults and caps**, per backend, role and project.
     9. **Per-project policy:** `.agent-mcp.json` and `project check`.
     10. **Guard rails:**
         - subscription logins only;
         - environment stripping;
         - protected paths and branches;
         - delegation depth;
         - the version gate;
         - no echo of input.
     11. **Upgrades:** a stale server is detected. Claude Code 2.1.336
         restarts an exited server; Codex 0.173.0 does not. State it as
         tested, with those versions.
   - Diagrams: exactly three (architecture, the chained-review sequence,
     the run lifecycle). States come from `src/runs.ts` `RunState`.
   - Acceptance: every example and output block matches a step 2 capture,
     named in a hidden comment such as `<!-- capture: ask-cli -->`. The
     manager removes those comments when reviewing.
   - Traps: workers do not stage, commit, push or deploy, and run no
     provider calls; the captures are their only output source.
   - Deps: 2.
4. **`docs/onboarding.md` (new): the how-to (manager).** Spec §2.
   - Ten steps, each with a goal, a command, the captured output and "if
     it goes wrong":
     1. **Install** from source or Nix (link `install.md`), and a
        subscription login for each CLI, never an API key.
     2. **Check:** `agent-mcp doctor`, and `doctor --probe --backend <id>`
        for an untested version.
     3. **Register** with Claude Code, Codex or agy (link), then reconnect
        the client.
     4. **First `ask`:** from the CLI (`agent-mcp run`) and from a session
        (`run_start`).
     5. **A second-opinion review of a diff** by another provider.
     6. **An `implement` handoff** in a `worktree: "new"` with `review_by`.
        Read the verdict and the review.
     7. **Council review** with `run_batch`.
     8. **Make it yours:**
        - `defaults` (reviews and asks to Codex, workers to Claude);
        - `max_concurrent_per_backend` and `max_concurrent_per_role`;
        - `notifications.on_finish` with `notify-send`;
        - `config_preview` and `config_apply`.
     9. **Protect a repository:** `.agent-mcp.json`; `project check` in
        pre-commit; the troubleshooting page.
     10. **Day-to-day:**
         - the status line;
         - `runs --follow`;
         - `runs report` for usage;
         - `runs prune`;
         - `worktree clean`.
   - **"From real use" boxes** (`> [!TIP]` and `> [!WARNING]`): symptom,
     cause, fix, then a source link. Figures are copied from the source,
     read with `gh issue view` and `gh pr view`. The candidates are those
     in spec §2:
     - #29 (agy auto-update, `doctor --probe`);
     - #28 (stale server, self-heal; Codex 0.173.0 doesn't restart a
       server);
     - the 587k-token research run, which is dropped if no recorded source
       is found;
     - review finding counts from #50–#57;
     - the #57 typo;
     - the project cap.
   - Model names appear with "December 2026".
   - Deps: 2 (in parallel with step 3).
5. **`README.md`, `CHANGELOG.md` and reference gaps (manager).** Spec §3
   and §4.
   - `README.md:20-35`: rewrite "What you get", one line each:
     - the 11 tools;
     - ask, review and implement, with the verdict;
     - review chains and council review;
     - defaults and caps;
     - per-project policy;
     - finished-run notices and `on_finish`;
     - follow, the status line and the plugin;
     - self-heal;
     - the skills.
   - Add "Start here", linking `docs/onboarding.md` then
     `docs/showcase.md`, before "Requirements" (`:37`).
   - `README.md:153-160`: add the showcase, onboarding and
     `project-policy.md`.
   - Compare the `outputSchemas` field names and the `configSchema` keys
     on `main` with `docs/tools.md` and `docs/config.md`, and add only
     shipped fields they miss.
   - `CHANGELOG.md`: an Unreleased line for the docs and the wording fix.
   - Deps: 3, 4.
6. **Verification (manager).**
   - **Privacy:** grep the deliverable files themselves (`README.md`,
     `docs/*.md`, `CHANGELOG.md`, tracked or not) with the pattern list
     kept in `<scratchpad>/privacy-patterns.txt`, which is never
     committed. The patterns cover host names, the user name, home paths,
     email domains, session and artifact URLs, UUIDs and store paths.
     Every hit is reviewed. The only allowed hit is the repository URL in
     a `$schema` example.
   - **Links:** a scratchpad Python script checks every relative link and
     `#anchor` in `README.md` and `docs/*.md`, run after steps 3–5.
   - **Accuracy:** spot-check that three commands from the how-to rerun
     with matching output, and that three real-use figures match their
     sources.
   - `npm run check`.
   - Mermaid renders, checked in the PR preview.
   - Deps: 1–5.

## Tests

- `npm run check`: all pass, including the new missing-key case.
- The privacy grep over the deliverable files: no hits beyond the reviewed `$schema` URL.
- The link script: 0 broken links.
- A manager spot-check: three commands from the how-to rerun with
  matching output, and three real-use figures matched against their
  sources.

## Rollback

Revert the PR. The docs and the one diagnostic string have no runtime
state.

## Deviations

- **Step 2, the build.** The captures were taken again on 2026-12-06 from
  agent-mcp 2946650 (nixos `flake.lock`), after the session reconnected, so
  the examples include the #59, #62 and #63 fixes. The captures from
  ce79764 were discarded: on that build Codex council reviews failed
  `unsupported` and the explorer `ask` could not read the file.
- **`worktree: "new"` does not exist.** The shipped `worktree` field takes
  a base commit (`src/worktrees.ts`, `docs/tools.md`); `"new"` is refused
  with `invalid_base`. The docs use `worktree: "HEAD"`. Steps 3, 4 and 6
  read `"new"` as `"HEAD"`.
- **The MCP `ask` capture** returned `tool_calls: 0` (the explorer model
  skipped its tools, as measured in #62). It is used as a "check
  `tool_calls`" warning; the main `ask` example is the CLI capture, which
  read the file.
- **`runs --follow`** also showed another session's run. The capture keeps
  only this example's two runs.
- **Step 3, length.** `docs/showcase.md` is about 495 lines, not 300: the
  captured output blocks take most of it. The manager cut two duplicate
  blocks and kept the rest, because every section's example is a real
  capture. The worker (Claude `sonnet` medium, run 4c9482b9) could not run
  `npm run check` in its fresh worktree (no `node_modules`); the manager
  ran it.
- **Step 3, accuracy fixes by the manager.** `stale_server` is only on
  `run_start` replies, and the self-heal line now says that real Claude
  Code sessions have stayed stale (#63) and to reconnect.
- **Step 4, "from real use" boxes dropped.** The 587k-token run has no
  recorded source in the repository or its issues, and the project-cap
  candidate was only a test, not an incident; both are dropped. The #57
  typo box says it was the planned live check. A box on `tool_calls: 0`
  (#62) was added.
- **Step 5, reference gaps.** None found: the output-schema names missing
  from `docs/tools.md` are settings-form fields and internals, and every
  `configSchema` key is in `docs/config.md`. The README also says #63
  tracks sessions that stay stale.
- **Step 6, privacy.** The only hits are in files this PR doesn't change:
  `docs/config.md` (the `$schema` URL and an `~/.config/nixos` example) and
  `docs/guided-setup.md` (`/nix/store`, `~/.config/nixos`), all generic.
- **Diff review (Codex gpt-6.2-astra, NOT READY, 14 findings).** Fixed by
  the manager: a config and `--backend` before the first `ask`; absolute
  `cwd` and full run ids in examples; the merge step (edits are left
  uncommitted in the worktree); softer isolation and no-echo wording;
  `runs result` shown for CLI answers; the doctor line order; the finished
  notice uses the `implement` run and states the exclusions; the
  architecture diagram (the CLI runs its own manager; the store is under
  `~/.local/state`); per-process caps; `linked_worktree_required`; the
  stale and version-gate wording; README verdict and review-chain wording;
  `--review-target` for reviewing a diff; failure notes and a goal for
  steps 5, 7 and 10; the lifecycle diagram; and the `config_apply`
  wording. **Accepted as an exception:** the public repository's issue and
  PR links contain the account name, like the allowed `$schema` URL; they
  are public citations, not private details. **Not changed (outside this
  plan):** existing README lines on credentials and staged content.
