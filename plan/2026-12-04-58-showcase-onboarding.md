---
status: draft
issue: 58
spec: spec/2026-12-04-58-showcase-onboarding.md
coders:
  2: claude   # independent (no Deps, own new file, own checks) → a Claude worker runs it in parallel with step 3
tiers:
  1: light    # one function in src/project.ts plus one test line, with the existing project tests
  2: standard # 300 lines that must match the code and real output; no automatic check of accuracy
  3: standard # 400 lines of steps and real-use figures that must match their sources
  4: light    # README list, changelog line, reference gaps found against the schemas
  5: light    # run the checks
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

## Steps

1. **`src/project.ts:58-70` and `test/project.test.ts:100`: the
   missing-key wording.**
   - `diagnostics(issue)` becomes `diagnostics(issue, raw)`. Before the
     rule chain, walk `raw` along `issue.path`. If the parent is a plain
     object and the key is not its own property, the rule is `required`.
   - The call at `:113` passes `raw`.
   - Test: `{"backends":{"agy":{"enable":false}}}` gives exactly
     `/backends/agy/enable: unknown key` and `/backends/agy/enabled:
     required`. The existing `"/backends/agy/enabled: must be false"`
     case (a present non-false value) stays.
   - Check: `npm run check`.
   - Traps: never put the value into the line; the path segments go
     through `problem()` as now.
   - Deps: none.
2. **`docs/showcase.md` (new): the feature tour.** Spec §1, a Claude
   worker.
   - Structure: one paragraph on what agent-mcp is, the architecture
     diagram, then the 11 sections in the spec's order:
     1. ask;
     2. review by another provider;
     3. implement in a worktree, with its verdict;
     4. review chains;
     5. council review;
     6. watching runs;
     7. finished-run notices;
     8. defaults and caps;
     9. per-project policy;
     10. guard rails;
     11. upgrades.

     Each section has "use it when", one example (tool-call JSON or a
     command), real output, and a reference link.
   - Diagrams: three in all (architecture, the chained-review sequence,
     the run lifecycle). States and fields come from `src/server.ts`
     `outputSchemas` and `src/runs.ts` `RunState`.
   - To get real output, run on this host from a scratch git repository
     under the scratchpad:
     - `agent-mcp run --kind ask` (defaults pick the backend);
     - `--kind review`;
     - `agent-mcp runs --follow <id>`;
     - `agent-mcp runs --active --short`;
     - `agent-mcp project check`;
     - `agent-mcp doctor`.

     Calls that go through MCP only (`run_batch`, `review_by`) show their
     JSON shape from `docs/tools.md` and are marked as an example shape,
     not a captured reply.
   - Check: the step 5 privacy grep and link script, run on this file.
   - Traps:
     - Never print or paste `auth.json` or anything under
       `/run/agenix`.
     - Each `run` spends a subscription turn, so keep it to the six
       commands above.
     - Workers do not stage, commit, push or deploy.
   - Deps: none.
3. **`docs/onboarding.md` (new): the how-to.** Spec §2, the manager.
   - Ten steps:
     1. install;
     2. `doctor`;
     3. register;
     4. first `ask`;
     5. second-opinion review;
     6. implement with `review_by`;
     7. council review;
     8. make it yours (`defaults`, caps, `on_finish`, config preview and
        apply);
     9. protect a repository;
     10. day-to-day.

     Each step has a goal, a command, the expected output and "if it goes
     wrong".
   - "From real use" boxes (`> [!TIP]` and `> [!WARNING]`). Each box is
     symptom, cause, fix, then a source link. Every figure is copied from
     the cited issue, PR or plan, read with `gh issue view` and
     `gh pr view`. The candidates are those in spec §2: #29, #28 (twice),
     the 587k-token research run, plan and diff review counts from
     #50–#57, the #57 typo, and the project cap.
   - The "make it yours" step shows a `defaults` block like the deployed
     one: reviews and asks to Codex, workers to Claude.
   - Check: the step 5 grep and link script.
   - Deps: none (in parallel with step 2).
4. **`README.md`, `CHANGELOG.md` and reference gaps.** Spec §3 and §4.
   - `README.md:20-35`: rewrite "What you get" (11 tools and the current
     features, one line each). Add "Start here", linking
     `docs/onboarding.md` and `docs/showcase.md`, before "Requirements".
   - `README.md:153-160`: add the showcase, onboarding and
     `project-policy.md` to the documentation list.
   - Compare the `outputSchemas` fields and the `configSchema` keys on
     `main` with `docs/tools.md` and `docs/config.md`, and add only fields
     they miss.
   - `CHANGELOG.md`: an Unreleased line for the docs and the wording fix.
   - Check: step 5.
   - Deps: 2, 3.
5. **Verification.**
   - Privacy grep:

     ```bash
     git diff main -- README.md docs CHANGELOG.md | grep -nEi 'p620|razer|p510|olafkfreund|/home/|freundcloud|@[a-z0-9-]+\.(com|ai)|session_'
     ```

     Its only allowed hit is the repository URL in a `$schema` example,
     checked by hand.
   - A link and anchor check: a short Python script in the scratchpad
     that resolves every relative link and `#anchor` in `README.md` and
     `docs/*.md`. It isn't committed.
   - `npm run check`.
   - Mermaid renders, checked in the PR preview.
   - Deps: 1–4.

## Tests

- `npm run check`: all pass, including the new missing-key case.
- The privacy grep: no hits beyond the reviewed `$schema` URL.
- The link script: 0 broken links.
- A manager spot-check: three commands from the how-to rerun with
  matching output, and three real-use figures matched against their
  sources.

## Rollback

Revert the PR. The docs and the one diagnostic string have no runtime
state.

## Deviations

None yet.
