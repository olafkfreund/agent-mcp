---
status: draft
issue: 122
spec: spec/2026-12-14-122-routing-workflow-docs.md
coders:
  1: "claude — independent (Deps: none; passes its own link and privacy check alone); handed off through handoff with route docs, which also gives nixos_config#3697 its first real labelled handoff"
tiers:
  1: "standard — a new documentation page of about 150 lines, beyond light's 40-line limit; checked by headings, link and privacy greps"
  2: "light — no repository file changes; captures output into a scratch file with commands that already exist"
  3: "standard — three new tour sections, about 150 lines, built from step 2's captures; checked by greps and the link check"
  4: "light — one guide step of about 40 lines and two renumbered references, with the link check"
  5: "light — README bullets, links and requirements, about 20 lines, with greps and the link check"
reviewers:
  - "codex (plan) — default plan reviewer when Claude Code manages"
  - "agy (diff) — a provider other than the implementers (Claude worker and manager); the owner wants agy as a reviewer on agent-mcp plans"
files:
  - docs/workflow.md   # new
  - docs/showcase.md
  - docs/onboarding.md
  - README.md
  - plan/2026-12-14-122-routing-workflow-docs.md
dependencies: []
---

# Plan: Routing, per-tool MCP rules and the team workflow in the user docs

The change is docs only. Nothing under `src/`, `test/`, `skills/` or `schema/` changes. These are the approved
spec decisions:

- **Decision 1:** the team workflow gets a new page, `docs/workflow.md`.
  - The README links it from "Start here" and "Documentation".
  - The tour gets a short section 13 that points to it.
- **Decision 2:** the workflow page shows one 30-day `agent-mcp runs report` sample: runs and verdict passes by
  backend, with no repository names.
- **Captured output.**
  - Every new output block comes from a real run, or is marked "example shape".
  - Captures run in `~/src/app` (one file, `calc.py`) under a scratch config passed with `AGENT_MCP_CONFIG`. The
    live config is never touched.
  - Run ids are cut to 8 characters, long output is trimmed with `…`, and home paths are shown as `~`.
  - No host names, private repositories or `/mnt/` paths appear.
- **Reference pages win.** `docs/tools.md` and `docs/config.md` are not edited, and the new text must agree with
  them.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The tour has routing, per-tool MCP rules and team workflow sections with real output | headings grep, captures traced to run ids, privacy grep empty | pre-merge |
| O2 The getting-started guide has a routing step | headings grep; its commands rerun against the scratch config with the documented results | pre-merge |
| O3 The README lists routing and per-tool MCP rules and names what a new user needs | README greps for the bullets, the workflow link and the login commands | pre-merge |
| O4 No reference page contradicts the new text and no relative link is broken | the link check exits 0; `npm run check` passes; the diff lists only README, docs and the artifacts | pre-merge |

## Steps

1. `docs/workflow.md` (new): write the team workflow page, with these sections in order:
   - **The loop.**
     - One manager session per task: it plans, reviews and commits.
     - Workers implement one plan step each, with `run_start` and `kind: implement` in a linked worktree.
     - Reviewers are read-only, on a provider other than the implementer.
   - **Roles and models.** A table of manager, reviewer, worker and explorer, with what each does. Models are given
     as placeholders, as in `examples/config.example.json`. One labelled example row set shows the owner's December
     2026 table:
     - manager: opus (high), gpt-6.2-astra (high), gemini-4-neon-high;
     - reviewer: opus (medium), gpt-6.2-astra (medium), gemini-4-neon-medium;
     - worker: sonnet (medium), gpt-6.2-sol (medium), gemini-4-hydrogen-medium;
     - explorer: haiku (low), gpt-6-luna (low), gemini-4-hydrogen-low.
   - **Tiers and routing.**
     - A plan step's tier (light, standard, heavy) maps to a `routing.start` rung.
     - A tiered handoff passes `tier` and `route: "<work class>[/<domain>]"`, with no `model` or `effort`.
     - Floors apply to domains for risky work (security, secrets, deploy).
     - A run without `route` is not checked against the ladder.
     - The pick rule is quoted from `docs/tools.md#routing`.
   - **Labels and retries.**
     - The manager reruns the step's check, then labels the attempt once with
       `agent-mcp runs label <id> --outcome …`.
     - The triage classes map to labels: capability → `model-fail`, plan-gap → `brief-fail`, environment or flaky →
       `env-fail`.
     - A retry uses `agent-mcp runs next <id>`. `routing_blocked` or a `brief-fail` returns the step to the manager.
       There are at most three attempts per step.
   - **Reviews.**
     - `review_by` gives a chained quick review.
     - `run_batch` gives a council review.
     - Plan and diff reviews run under a reviewer contract.
     - Output is advice, never approval.
   - **Gates stay with a person.**
     - agent-mcp approves nothing.
     - Intent, spec and plan gates live in the repository.
     - The owner's NixOS setup is named once as an example, with its `handoff` and `second-opinion` skills.
   - **Watching cost.**
     - Use `agent-mcp runs report` and `agent-mcp runs report --by route`.
     - Include this sample with its source line (`runs report --since 2026-11-14`, 30 days to 2026-12-14):

       | Backend | Runs | Verdict passed |
       |---|---|---|
       | Codex | 1,190 | 1,101 |
       | Claude | 390 | 307 |
       | agy | 367 | 244 |

     - State that "passed" is the verdict, not a person's acceptance.
   - **Onboarding a teammate.** A checklist:
     - the CLIs and subscription logins;
     - `agent-mcp doctor`;
     - a shared config with roles, `routing.ladder`, `start` and `floors.domains`;
     - `agent-mcp install <client> --print`, then `--yes`;
     - the delegate and review skills;
     - a first `ask`, review and `implement`;
     - a first routed run that is labelled.

   Use relative links only to existing files: `tools.md`, `config.md`, `security.md`, `onboarding.md`,
   `showcase.md`.
   → verify by the link check (Tests), plus
   `grep -c '^## ' docs/workflow.md` → at least 7, and the privacy grep on `docs/workflow.md` → no output.
   Deps: none
   Traps:
   - Docs only: no file other than `docs/workflow.md`.
   - Prose style: short sentences, no "simply" or "just", tables for comparisons.
   - Do not invent commands: every command must appear in `agent-mcp --help` or `docs/tools.md`.
   Skills: none

2. Capture output for steps 3 and 4 into
   `/tmp/claude-1000/s/245396468480/scratchpad/captures-122.md`. No repository file changes.
   - Set up the scratch repository `~/src/app`, if missing: `git init`, plus `calc.py` from `docs/onboarding.md`'s
     opening example.
   - Write the scratch config: a copy of the live config with these changes:
     - `routing = { ladder: [r0 explorer pair, r1 reviewer pair], start: { light: "r0" }, floors: { domains: {
       security: "r1" } } }`, where r0 is the explorer pair and r1 the reviewer pair;
     - `roles.explorer.child_mcp_tools` with one `allow` rule for a server the explorer role already lists.
   - Capture each of these:
     1. `agent-mcp run --dry-run --backend codex --kind ask --route docs --tier light` (cold start at r0);
     2. a real routed `ask` about `calc.py`;
     3. `agent-mcp runs next <id>` (`label_missing`);
     4. `agent-mcp runs label <id> --outcome pass`;
     5. `agent-mcp runs report --by route`;
     6. a dry run with `--route docs/security --tier light` (raised to r1);
     7. the same with the r0 pair given explicitly (`below_floor`);
     8. a dry run showing `child_mcp` and `child_mcp_tools`;
     9. `agent-mcp doctor`'s line for the explorer role's rules.
   - Record each run id and the commit `git rev-parse --short HEAD`.
   → verify by every capture being non-empty, with the expected `reason` or `reasons` value.
   Deps: none
   Traps:
   - `AGENT_MCP_CONFIG` must point at the scratch config for every command. The live
     `~/.config/agent-mcp/config.json` must stay byte-identical: compare its `sha256sum` before and after.
   - The labelled run writes route memory under the `docs` work class. That is expected and harmless.
   Skills: none

3. `docs/showcase.md`: insert these sections before `## 11. Upgrades`, and renumber that heading to
   `## 14. Upgrades`:
   - **`## 11. Cheapest-first routing`:**
     - "Use it when…";
     - the routing config fragment;
     - captures 1 to 7, with a sentence each;
     - the pick rule;
     - the no-route note;
     - "Captured at commit <sha>, <date>.";
     - reference links: `tools.md#routing` and `config.md#routing`.
   - **`## 12. Per-tool rules for child MCP servers`:**
     - "Use it when…";
     - the `child_mcp_tools` fragment;
     - captures 8 and 9;
     - the refusal reasons, `tool_rules_unenforced` and `tool_rules_unverified`, as `docs/config.md` words them;
     - a reference link: `config.md#child_mcp_tools`.
   - **`## 13. A team workflow`:** about ten lines on the loop, then a link to `workflow.md`.

   → verify by `grep -c '^## 1[1-4]\. ' docs/showcase.md` → 4, the link check, and the privacy grep → no output.
   Deps: 2
   Traps:
   - Keep the tour's format: "Use it when", fenced captures, then a "Reference:" line.
   - Mark any block that wasn't captured as "example shape".
   Skills: none

4. `docs/onboarding.md`: insert `## 10. Route to the cheapest model` before `## 10. Day to day`, which becomes
   `## 11. Day to day`.
   - The new step adds a minimal ladder, then shows the dry run, one routed `ask`, `runs label` and
     `runs report --by route`, from step 2's captures.
   - It points to tour section 11.
   - Change "See step 10 for upgrades" (line 114) and "(step 10)" (line 246) to step 11.

   → verify by `grep -c '^## 1[01]\. ' docs/onboarding.md` → 2, `grep -c 'step 10' docs/onboarding.md` → 0, and the
   link check.
   Deps: 2
   Traps: The guide addresses the reader as "you". Keep its scratch repository and its style.
   Skills: none

5. `README.md`:
   - **"What you get":** add a routing bullet (`route`, ladder, floors, `runs label`, `runs report --by route`) and
     a `child_mcp_tools` bullet, each linking its reference section.
   - **"Start here":** add `3. [Team workflow](docs/workflow.md)`.
   - **"Requirements":**
     - name the subscription login for each CLI, as `docs/install.md` names them;
     - say that a config with roles is required and `routing` is optional.
   - **"Documentation":** add `[Team workflow](docs/workflow.md)`.

   → verify by `grep -c 'docs/workflow.md' README.md` → 2, `grep -c 'child_mcp_tools\|runs label' README.md` → at
   least 2, and the link check.
   Deps: 1
   Traps: Requirements must not claim a login command that `docs/install.md` does not document.
   Skills: none

## Post-merge

1. Close #122.
2. Comment on nixos_config#3697 with step 1's run id and label, then tick its remaining O4 line.

## Tests

The link check covers every relative link and anchor in `README.md` and `docs/*.md`. It exits 1 and lists the
broken ones:

```sh
python3 -I - <<'PY'
import pathlib, re, sys
def slug(h):
    h = re.sub(r"[`*]", "", h.strip().lower())
    return re.sub(r"\s", "-", re.sub(r"[^\w\s-]", "", h))
bad = []
for f in [pathlib.Path("README.md"), *sorted(pathlib.Path("docs").glob("*.md"))]:
    text = re.sub(r"```.*?```", "", f.read_text(), flags=re.S)
    for target in re.findall(r"\]\(([^)\s]+)\)", text):
        if re.match(r"[a-z]+:", target):
            continue
        path, _, anchor = target.partition("#")
        dest = (f.parent / path).resolve() if path else f.resolve()
        if not dest.exists():
            bad.append(f"{f}: {target}")
        elif anchor and dest.suffix == ".md":
            heads = {slug(h) for h in re.findall(r"^#+ (.+)$", dest.read_text(), re.M)}
            if anchor not in heads:
                bad.append(f"{f}: {target}")
print("\n".join(bad) or "links ok")
sys.exit(1 if bad else 0)
PY
```

The privacy grep must print nothing:

```sh
grep -nE '/home/|/mnt/|p620|p510|razer|freundcloud|olaf' docs/workflow.md docs/showcase.md docs/onboarding.md README.md | grep -v 'github.com/olafkfreund/agent-mcp/'
```

Also:

- `npm run check` → all pass.
- `git diff --stat main` → only `README.md`, `docs/` and the three artifact files.

## Rollback

Revert the merge commit. Nothing outside the docs changes, so nothing else needs undoing. The route-memory lines
that step 2 wrote stay; they are harmless (the `docs` work class only).

## Deviations

None yet.

## Evidence

## Review triage
