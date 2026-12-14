---
status: approved
issue: 122
intent: intent/2026-12-14-122-routing-workflow-docs.md
---

# Spec: Routing, per-tool MCP rules and the team workflow in the user docs

## Decisions on the intent's open questions

Taken as recommended when the intent was approved (2026-12-14):

1. The team workflow gets a new page, `docs/workflow.md`. The README links it from "Start here". The tour gets a
   short section that points to it.
2. The workflow page shows one `agent-mcp runs report` sample: the owner's runs and verdict passes by backend over
   30 days, with no repository names.

## Design

Docs only. Nothing under `src/`, `test/` or `skills/` changes.

### Captured output (O1, O2)

The tour's rule stays: output comes from real runs, and a block that wasn't captured is marked "example shape".

- Captures run in the tour's existing scratch repository, `~/src/app`, which holds one file, `calc.py`.
- Captures use a scratch state directory (`XDG_STATE_HOME`), so the cold start is real and no tutorial label
  reaches the owner's route memory.
- A scratch config, passed with `AGENT_MCP_CONFIG`, adds the following. The live config is not touched.
  - A two-rung ladder for Codex: the explorer pair, then the reviewer pair.
  - `start: { light: "r0" }`.
  - `floors.domains: { security: "r1" }`.
  - A `child_mcp_tools` rule on the explorer role.
- Run ids are cut to 8 characters, and long output is trimmed with `…`, as the tour does now.
- `runs report` needs `--since` with a UTC timestamp ending in `Z`. Every report command in the docs carries it.
- Home paths are shown as `~`. The output names no host and no private repository.

### `docs/showcase.md` (O1)

Insert three sections before "Upgrades", which becomes section 14. No other file links to a numbered tour anchor,
so renumbering breaks no link.

- **11. Cheapest-first routing.** The section follows the tour's pattern:
  - when to use it: "Use it when…";
  - the config fragment;
  - captures, in this order:
    - a routed dry run on cold history ("cold start at r0");
    - a real routed `ask`;
    - `runs next` before a label (`label_missing`);
    - `runs label --outcome pass`;
    - `runs report --by route`;
    - a dry run on a floored domain that is raised to the floor;
    - an explicit pair below the floor, refused with `below_floor`.
  - The pick rule in one paragraph, using the same wording as `docs/tools.md#routing`.
  - A note on runs without `route`: there is no automatic pick, but the given pair is still checked against any
    role, kind or tier floor that applies, and can be refused with `below_floor` or `off_ladder`. Only a run
    that no floor covers is left as it was. This is the wording of `docs/tools.md#routing`.
  - Reference links to `tools.md#routing` and `config.md#routing`.
- **12. Per-tool rules for child MCP servers.** The section has:
  - when to use it;
  - the `child_mcp_tools` fragment;
  - a dry run showing `child_mcp` and the effective `child_mcp_tools`;
  - the `doctor` line for the role;
  - the refusal reasons (`tool_rules_unenforced`, `tool_rules_unverified`), quoted from `docs/config.md`;
  - a reference link to `config.md#child_mcp_tools`.
- **13. A team workflow.** The manager, worker and reviewer loop in one paragraph, then real output from this
  change's own handed-off step: the routed `implement` run's result, with its rung and pick reasons, and its
  label. Then a link to
  `workflow.md`.

### `docs/workflow.md` (new, O1)

- **The loop.**
  - One manager session per task: it plans, reviews and commits.
  - Workers implement one plan step each, through `run_start` with `kind: implement`.
  - Reviewers are read-only, on a different provider from the implementer.
- **Roles and models.** A role table built from `examples/config.example.json`'s roles, with no owner models. The
  owner's table is given as one labelled example.
- **Tiers and routing.**
  - A plan step's tier (light, standard, heavy) maps to a `start` rung.
  - A handoff passes `tier` and `route: "<work class>[/<domain>]"` and no model.
  - Domains with a floor are for risky work.
- **Labels and retries.**
  - The manager reruns the step's check, then labels the attempt.
  - The triage classes map to labels: capability → `model-fail`, plan-gap → `brief-fail`, environment or flaky →
    `env-fail`.
  - A retry uses `runs next`, at most three attempts per step.
- **Reviews.**
  - `review_by` for a quick chained review.
  - `run_batch` for a council.
  - A plan or diff review under a reviewer contract. Output is advice, never approval.
- **Gates stay with a person.** agent-mcp approves nothing. A team that uses intent, spec and plan gates keeps them
  in the repository and outside agent-mcp. The owner's NixOS setup is named once as an example, with its `handoff`
  and `second-opinion` skills.
- **Watching cost.** The 30-day `runs report` sample (decision 2), with both bounds pinned and `runs` and `passed`
  summed per backend. How to read pass rate, and that token sums cover only runs that reported usage
  (`observed_runs`).
- **Onboarding a teammate.** A checklist:
  - the CLIs and subscription logins;
  - `agent-mcp doctor`;
  - the shared config: roles, ladder and floors;
  - `install` for each client;
  - the skills;
  - a first `ask`, review and implement;
  - the first labelled routed run.

### `docs/onboarding.md` (O2)

Insert "10. Route to the cheapest model" before "Day to day", which becomes 11.

- Add a minimal ladder to the config.
- Run `agent-mcp run --dry-run … --route docs --tier light`.
- Start one routed `ask`.
- Label it.
- Read `runs report --by route`.

The step reuses the guide's own scratch repository and its style. It points to tour section 11 for the full
picture.

Two lines in the guide refer to "step 10" for upgrades and worktree cleanup (`docs/onboarding.md:114` and `:246`).
They become "step 11". The guide's "ten steps" (`docs/onboarding.md:3`) and the README's (`README.md:48`)
become "eleven steps", and the guide's capture line adds the new step's date and commit.

### `README.md` (O3)

- **"What you get":** add one bullet each for:
  - routing (`route`, ladder, floors, labels, `runs report --by route`);
  - per-tool child MCP rules.
- **"Start here":** add "3. [Team workflow](docs/workflow.md)".
- **"Requirements":**
  - name each CLI's subscription login as `docs/onboarding.md` words it (`codex login`, `claude`, agy's sign-in),
    not `docs/install.md`, which only checks logins;
  - state that a config with roles is required, and that `routing` is optional.
- **"Documentation":** add the workflow page.

### Consistency (O4)

- Each routing or `child_mcp_tools` statement in the new text is checked against `docs/tools.md` and
  `docs/config.md`.
- Where they differ, the reference page wins, because it describes the code. If a reference page is wrong, that is
  a separate code-docs issue, not this change.
- A link check covers every relative link in `README.md` and `docs/*.md`: the target file exists, and for
  `#anchor`, the heading exists.

## Alternatives rejected

- **Workflow inside the tour:** the tour is per feature, and the workflow spans several features (decision 1).
- **Example-shape blocks instead of captures:** real output is the tour's promise, and the captures cost a few
  cheap explorer runs.
- **Updating `docs/tools.md` or `docs/config.md` here:** both already cover routing and `child_mcp_tools`. Changing
  reference text without a code change risks drift.

## Risks

- **Captured output goes stale** when agent-mcp changes. The tour already dates its captures. The new sections add a
  line naming the commit they were captured at.
- **Private detail leaks into the docs.** Captures run in `~/src/app` with a scratch config. Before commit, a grep
  for the owner's home path, host names and `/mnt/` must find nothing in the changed docs.
- **Cost:** about five explorer-pair runs. No implement run, except the plan's handed-off step.

## Verification

- **O1:**
  - `grep` finds the three new tour headings and `docs/workflow.md`.
  - Every capture in the new sections comes from a run recorded in the plan's Evidence by run id.
  - The privacy grep (above) is empty.
- **O2:** `grep` finds the routing step in `docs/onboarding.md`. Its commands run as written against the scratch
  config, with exit 0, except the documented refusal.
- **O3:** `grep` finds the new "What you get" bullets, the workflow link and the login commands in `README.md`.
- **O4:**
  - The link check exits 0.
  - `npm run check` still passes; it doesn't read docs, but it confirms nothing outside docs changed.
  - `git diff --stat main` lists only `README.md`, `docs/` and the three artifact files.
