---
status: approved
issue: 122
spec: spec/2026-12-14-122-routing-workflow-docs.md
coders:
  1: "claude — independent (Deps: none; passes its own heading, link and privacy checks alone); handed off through handoff with route docs, which also gives nixos_config#3697 its first real labelled handoff"
tiers:
  1: "standard — a new documentation page of about 150 lines, beyond light's 40-line limit; checked by exact headings, link and privacy checks"
  2: "light — no repository file changes; captures output into a scratch file with commands that already exist, under isolated state"
  3: "standard — three new tour sections, about 150 lines, built from steps 1 and 2; checked by exact headings, link and privacy checks"
  4: "light — one guide step of about 40 lines plus four small text fixes, with replayed commands and the link check"
  5: "light — README bullets, links and requirements, about 20 lines, with exact-string greps and the link check"
  6: "light — a read-only comparison of the new text against two reference pages, recorded in Evidence"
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
  - The tour gets section 13, which shows this change's own handed-off step and links to the page.
- **Decision 2:** the workflow page shows one 30-day `runs report` sample, with both bounds pinned, and `runs` and
  `passed` summed per backend. It names no repositories.
- **Unrouted runs.** Without `route` there is no automatic pick. The given pair is still checked against any role,
  kind or tier floor that applies, and can be refused (`below_floor`, `off_ladder`). Only a run that no floor
  covers is left as it was. This is the wording of `docs/tools.md#routing`.
- **Captured output.**
  - Every new output block comes from a real command, or is marked "example shape".
  - Captures run in `~/src/app` under a scratch config (`AGENT_MCP_CONFIG`) and a scratch state directory
    (`XDG_STATE_HOME`). The live config and the owner's route memory are never touched.
  - Run ids are cut to 8 characters, long output is trimmed with `…`, and home paths are shown as `~`.
  - No host names, private repositories or `/mnt/` paths appear.
- **`runs report` always carries `--since`** with a UTC timestamp ending in `Z`.
- **Logins** are worded as `docs/onboarding.md` words them: `codex login`, `claude`, and agy's sign-in.
- **Reference pages win.** `docs/tools.md` and `docs/config.md` are not edited, and the new text must agree with
  them.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The tour has routing, per-tool MCP rules and team workflow sections with real output | exact heading checks; each capture traced in Evidence; privacy check empty | pre-merge |
| O2 The getting-started guide has a routing step | exact heading check; the step's commands replayed as written with the documented results | pre-merge |
| O3 The README lists routing and per-tool MCP rules and names what a new user needs | exact-string greps for the bullets, workflow links, login wording and the roles sentence | pre-merge |
| O4 No reference page contradicts the new text and no relative link is broken | step 6's statement list; the link check exits 0; `npm run check` passes; the diff lists only README, docs and artifacts | pre-merge |

## Steps

1. `docs/workflow.md` (new): write the team workflow page. Use these eight `##` headings, exactly and in this
   order, with the content below each:
   1. `## The loop`
      - One manager session per task: it plans, reviews and commits.
      - Workers implement one plan step each, with `run_start` and `kind: implement` in a linked worktree.
      - Reviewers are read-only, on a provider other than the implementer.
   2. `## Roles and models`
      - A table of manager, reviewer, worker and explorer, with what each does. Models are given as placeholders,
        as in `examples/config.example.json`.
      - One labelled example shows the owner's December 2026 table:
        - manager: opus (high), gpt-6.2-astra (high), gemini-4-neon-high;
        - reviewer: opus (medium), gpt-6.2-astra (medium), gemini-4-neon-medium;
        - worker: sonnet (medium), gpt-6.2-sol (medium), gemini-4-hydrogen-medium;
        - explorer: haiku (low), gpt-6-luna (low), gemini-4-hydrogen-low.
   3. `## Tiers and routing`
      - A plan step's tier (light, standard, heavy) maps to a `routing.start` rung.
      - A tiered handoff passes `tier` and `route: "<work class>[/<domain>]"`, with no `model` or `effort`.
      - Domain floors are for risky work (security, secrets, deploy).
      - The unrouted-run wording above, verbatim in meaning.
      - The pick rule quoted from `docs/tools.md#routing`.
   4. `## Labels and retries`
      - The manager reruns the step's check, then labels the attempt once with
        `agent-mcp runs label <id> --outcome …`.
      - The triage classes map to labels: capability → `model-fail`, plan-gap → `brief-fail`, environment or
        flaky → `env-fail`.
      - A retry uses `agent-mcp runs next <id>`. `routing_blocked` or a `brief-fail` returns the step to the
        manager. There are at most three attempts per step.
   5. `## Reviews`
      - `review_by` gives a chained quick review, and `run_batch` a council review.
      - Plan and diff reviews run under a reviewer contract.
      - Output is advice, never approval.
   6. `## Gates stay with a person`
      - agent-mcp approves nothing.
      - Intent, spec and plan gates live in the repository.
      - The owner's NixOS setup is named once as an example, with its `handoff` and `second-opinion` skills.
   7. `## Watching cost`
      - `agent-mcp runs report --since <UTC>` and `--by route`.
      - This sample, with its source line
        `agent-mcp runs report --since 2026-11-14T00:00:00Z --until 2026-12-14T15:51:26Z`, summed per backend:

        | Backend | Runs | Verdict passed |
        |---|---|---|
        | Codex | 1,190 | 1,101 |
        | Claude | 390 | 307 |
        | agy | 367 | 244 |

      - "Passed" is the verdict, not a person's acceptance.
      - Token sums cover only runs that reported usage (`observed_runs`).
   8. `## Onboarding a teammate`, a checklist:
      - the CLIs and their subscription logins (`codex login`, `claude`, agy's sign-in);
      - `agent-mcp doctor`;
      - a shared config with roles, `routing.ladder`, `start` and `floors.domains`;
      - `agent-mcp install <client> --print`, then `--yes`;
      - the delegate and review skills;
      - a first `ask`, review and `implement`;
      - a first routed run, labelled.

   Use relative links only to existing files: `tools.md`, `config.md`, `security.md`, `onboarding.md`,
   `showcase.md`.
   → verify by the heading check (Tests) → the eight headings in order, the link check → `links ok`, and the
   privacy check → `privacy ok`.
   Deps: none
   Traps:
   - Docs only: no file other than `docs/workflow.md`.
   - Prose style: short sentences, no "simply" or "just", tables for comparisons.
   - Do not invent commands: every command must appear in `agent-mcp --help` or `docs/tools.md`.
   Skills: none

2. Capture output for steps 3 and 4 into `/tmp/claude-1000/s/245396468480/scratchpad/captures-122.md`. No
   repository file changes.
   - **Scratch repository.** Set up `~/src/app` if it's missing: `git init`, `calc.py` from `docs/onboarding.md`'s
     opening example, and one commit, so it has a `HEAD`.
   - **Isolated state and config.** Export these for every command in the step:
     - `XDG_STATE_HOME=<scratch>/state`;
     - `AGENT_MCP_CONFIG=<scratch>/config.json`.

     The scratch config is a copy of the live config with these changes:
     - `routing = { ladder: [r0, r1], start: { light: "r0" }, floors: { domains: { security: "r1" } } }`, where
       r0 is the explorer pair and r1 the reviewer pair;
     - `roles.explorer.child_mcp_tools`: one `allow` rule for a server the explorer role already lists.
   - **Captures.** Record each command, its exit status and the relevant fields:
     1. `agent-mcp run --dry-run --backend codex --kind ask --route docs --tier light` → `cold start at r0`;
     2. a real routed `ask` about `calc.py` → record its run id;
     3. `agent-mcp runs next <id>` → `label_missing`;
     4. `agent-mcp runs label <id> --outcome pass`;
     5. `agent-mcp runs report --since <today>T00:00:00Z --by route` → one `docs` group with one pass;
     6. a dry run with `--route docs/security --tier light` → raised to r1;
     7. the same with the r0 pair given explicitly → `below_floor`;
     8. a dry run showing `child_mcp` and `child_mcp_tools`;
     9. `agent-mcp doctor`'s line for the explorer role's rules.
   - Record the agent-mcp revision: `git -C <agent-mcp repo> rev-parse --short HEAD`.
   - Record capture 2's run id in Evidence. Dry runs write no run record, so record each of them by its command and
     exit status.

   → verify by every capture being non-empty with the expected value above, and by `sha256sum` of the live
   `~/.config/agent-mcp/config.json` and the live `route-memory.ndjson` being the same before and after.
   Deps: none
   Traps:
   - If the routed `ask` fails under the scratch state directory, report it and stop. Do not fall back to live
     state.
   - Never put the scratch paths into the docs. Show `~/src/app` only.
   Skills: none

3. `docs/showcase.md`: insert three sections before `## 11. Upgrades` (line 479), and renumber that heading to
   `## 14. Upgrades`.
   - **`## 11. Cheapest-first routing`:**
     - "Use it when…";
     - the routing config fragment;
     - captures 1 to 7, with a sentence each;
     - the pick rule;
     - the unrouted-run wording above;
     - "Captured at agent-mcp <sha>, <date>.";
     - reference links: `tools.md#routing` and `config.md#routing`.
   - **`## 12. Per-tool rules for child MCP servers`:**
     - "Use it when…";
     - the `child_mcp_tools` fragment;
     - captures 8 and 9;
     - the refusal reasons, `tool_rules_unenforced` and `tool_rules_unverified`, as `docs/config.md` words them;
     - a reference link: `config.md#child_mcp_tools`.
   - **`## 13. A team workflow`:**
     - the loop in one paragraph;
     - step 1's real handoff: its `run_result`, trimmed to state, rung, `picked`, `reasons`, `changed_files` and
       `label`;
     - a link to `workflow.md`.

   → verify by the heading check → exactly `## 11. Cheapest-first routing`,
   `## 12. Per-tool rules for child MCP servers`, `## 13. A team workflow` and `## 14. Upgrades`, in order. Also
   the link check → `links ok`, and the privacy check → `privacy ok`.
   Deps: 1, 2
   Traps:
   - Keep the tour's format: "Use it when", fenced captures, then a "Reference:" line.
   - Mark any block that wasn't captured as "example shape".
   Skills: none

4. `docs/onboarding.md`:
   - Insert `## 10. Route to the cheapest model` before `## 10. Day to day` (line 356), which becomes
     `## 11. Day to day`. The new step:
     - adds a minimal ladder;
     - shows the dry run, one routed `ask`, `runs label` and `runs report --since <UTC> --by route`, from step 2's
       captures;
     - points to tour section 11.
   - Change "See step 10 for upgrades" (line 114) and "(step 10)" (line 246) to step 11.
   - Change "in ten steps" (line 3) to "in eleven steps".
   - After the capture line on lines 4–6, add the new step's capture date and agent-mcp revision.

   → verify by:
   - the heading check → `## 10. Route to the cheapest model`, then `## 11. Day to day`;
   - `grep -c 'step 10\|ten steps' docs/onboarding.md` → 0;
   - replaying the new step's commands as written, under step 2's scratch environment → the same results as the
     captures;
   - the link check → `links ok`.
   Deps: 2
   Traps: The guide addresses the reader as "you". Keep its scratch repository and its style.
   Skills: none

5. `README.md`:
   - **"What you get":** add a routing bullet that names `route`, the ladder, floors, `runs label` and
     `runs report --by route` and links `docs/tools.md#routing`. Add a bullet that names `child_mcp_tools` and
     links `docs/config.md#child_mcp_tools`.
   - **"Start here":** add `3. [Team workflow](docs/workflow.md)`, and change "ten steps" (line 48) to "eleven
     steps".
   - **"Requirements":**
     - change the CLI bullet to name the subscription logins: `codex login`, `claude`, and agy's sign-in;
     - add: "A config with at least one role; `routing` is optional."
   - **"Documentation":** add `- [Team workflow](docs/workflow.md)`.

   → verify by:
   - `grep -c 'docs/workflow.md' README.md` → 2;
   - `grep -c 'docs/tools.md#routing' README.md` → at least 1;
   - `grep -c 'docs/config.md#child_mcp_tools' README.md` → 1;
   - `grep -c 'codex login' README.md` → at least 1;
   - `grep -c 'routing. is optional' README.md` → 1;
   - `grep -c 'ten steps' README.md` → 0;
   - the link check → `links ok`.
   Deps: 1
   Traps: Do not name an agy login command; the docs only say "agy's sign-in".
   Skills: none

6. Consistency review (manager, read-only). List each statement about routing or `child_mcp_tools` in the new text
   of steps 1, 3, 4 and 5. For each, give the `docs/tools.md` or `docs/config.md` line that supports it.
   - Fix any new text that disagrees, in its step's file.
   - A reference page that is wrong is filed as a separate issue, not fixed here.

   → verify by the list in Evidence, with every statement mapped to a supporting line and no unmapped statement
   left.
   Deps: 1, 3, 4, 5
   Traps: none
   Skills: none

## Post-merge

1. Close #122.
2. Comment on nixos_config#3697 with step 1's run id and label, then tick its remaining O4 line.

## Tests

**Link check.** It checks every relative link and anchor in `README.md` and `docs/*.md`, with headings inside code
fences excluded on both sides. It exits 1 and lists the broken ones:

```sh
python3 -I - <<'PY'
import pathlib, re, sys
unfence = lambda s: re.sub(r"```.*?```", "", s, flags=re.S)
def slug(h):
    h = re.sub(r"[`*]", "", h.strip().lower())
    return re.sub(r"\s", "-", re.sub(r"[^\w\s-]", "", h))
bad = []
for f in [pathlib.Path("README.md"), *sorted(pathlib.Path("docs").glob("*.md"))]:
    for target in re.findall(r"\]\(([^)\s]+)\)", unfence(f.read_text())):
        if re.match(r"[a-z]+:", target):
            continue
        path, _, anchor = target.partition("#")
        dest = (f.parent / path).resolve() if path else f.resolve()
        if not dest.exists():
            bad.append(f"{f}: {target}")
        elif anchor and dest.suffix == ".md":
            heads = {slug(h) for h in re.findall(r"^#+ (.+)$", unfence(dest.read_text()), re.M)}
            if anchor not in heads:
                bad.append(f"{f}: {target}")
print("\n".join(bad) or "links ok")
sys.exit(1 if bad else 0)
PY
```

**Privacy check.** It fails when a file is missing. It strips only the public repository's own URLs before
scanning:

```sh
python3 -I - docs/workflow.md docs/showcase.md docs/onboarding.md README.md <<'PY'
import re, sys
bad = []
for f in sys.argv[1:]:
    for n, line in enumerate(open(f), 1):
        line = re.sub(r"https://github\.com/olafkfreund/agent-mcp/[^\s)]*", "", line)
        if re.search(r"/home/|/mnt/|p620|p510|razer|freundcloud|olaf|claude-1000", line):
            bad.append(f"{f}:{n}: {line.strip()}")
print("\n".join(bad) or "privacy ok")
sys.exit(1 if bad else 0)
PY
```

**Heading check.** It prints the `##` headings of a file in order:

```sh
grep -n '^## ' <file>
```

Also:

- `npm run check` → all pass.
- `git diff --stat main` → only `README.md`, `docs/` and the three artifact files.

## Rollback

Revert the merge commit. Nothing outside the docs changes. Step 2's state lives in a scratch directory and can be
deleted.

## Deviations

- Step 1: the worker's run ended `failed` / `denied_actions` (a Claude permission denial; agent-mcp records only the
  tool name, so the blocked call is unknown). The file was complete; the manager reviewed it, added the
  `routing_blocked` stop condition from `docs/tools.md#routing`, reran the checks and labelled the attempt `pass`.
- Step 2: `AGENT_MCP_CONFIG` is an overlay merged over the live config, so the scratch overlay also set
  `start.standard`/`heavy` and the `secrets`/`deploy` floors to r1 (the live values named rungs r2 and r3, which
  the two-rung ladder lacks). The tool rule moved from `explorer` to `manager`: on the installed Codex 0.177.4
  (tested 0.172.0) and Claude 2.1.346 (tested 2.1.332) any tool rule refuses the run with
  `tool_rules_unverified`, which would have blocked the routing captures. Section 12 shows that refusal.
- Step 3: section 12's refusal came from the scratch state directory, which has no probe results; with the
  machine's probes the same rule is admitted on Codex, Claude and agy. The text now says so and names
  `agent-mcp doctor --probe` (manager finding M1). Section 13's `run_result` has no `reasons` (only dry runs return
  them), so it is shown without them; a `Reference:` line was added (agy-diff r1 F3).
- Step 1: the onboarding checklist adds `claude mcp add`, because `install claude` only links skills (agy-diff r1 F2).

## Evidence

- 1: `agent-mcp runs result 61f201d0` → Claude worker, route docs, tier standard, rung r1 (sonnet, medium), label pass
- 1: `grep -c '^## ' docs/workflow.md` → 8, the plan's headings in order
- 1: `python3 -I linkcheck.py` → links ok; `python3 -I privacy.py docs/workflow.md` → privacy ok
- 2: `agent-mcp run --backend codex --kind ask --route docs --tier light` → run e238687b succeeded at r0
- 2: `agent-mcp runs next e238687b` → label_missing (exit 1); `runs label … --outcome pass` → recorded
- 2: `agent-mcp runs report --since <today> --by route` → docs: 1 task, 1 pass at r0
- 2: `run --dry-run … --route docs/security --tier light` → r1, "raised to floor r1"; with luna/low → below_floor
- 2: `run --dry-run --backend agy --kind ask --role manager` → admitted with child_mcp_tools; codex, claude →
  tool_rules_unverified
- 2: `sha256sum -c before.sha` → live config and route-memory.ndjson OK (unchanged); agent-mcp at 029226b
- 3: `grep -n '^## 1[1-4]\. ' docs/showcase.md` → 11 Cheapest-first routing, 12 Per-tool rules…, 13 A team
  workflow, 14 Upgrades, in order
- 3: `python3 -I linkcheck.py` → links ok; `python3 -I privacy.py docs/showcase.md` → privacy ok
- O1: docs/showcase.md
- 4: `grep -n '^## 1[01]\. ' docs/onboarding.md` → 10 Route to the cheapest model, then 11 Day to day
- 4: `grep -c 'step 10\|ten steps' docs/onboarding.md` → 0; link check → links ok; privacy check → privacy ok
- 4: replayed under the scratch env → dry run r0 "cold start at r0"; label pass; report docs 1 task 1 pass;
  luna/low on docs/security → below_floor
- 2: `tail -1 route-memory.ndjson` (live) → only run 61f201d0's step-1 label was added; no capture reached it
- O2: docs/onboarding.md
- 5: `grep -c` in README.md → docs/workflow.md 2, docs/tools.md#routing 1, docs/config.md#child_mcp_tools 1,
  codex login 1, "routing` is optional" 1, ten steps 0
- 5: link check → links ok; privacy check on README.md → privacy ok
- O3: README.md
- 6: pick rule (workflow, tour 11, guide 10, README) → docs/tools.md:473-475, quoted verbatim in workflow.md
- 6: retry climbs on model-fail, stays on brief/env, routing_blocked after 3 or 2 model fails → docs/tools.md:475-477
- 6: label_missing, routing_unconfigured → docs/tools.md:477-478; label outcomes → docs/tools.md:480
- 6: floors, below_floor, off_ladder, unrouted runs still floor-checked → docs/tools.md:466-469
- 6: ladder rungs, start per tier, floors by roles, tiers, domains → docs/config.md:490-507
- 6: report needs --since …Z, counts finished runs, observed_runs → docs/tools.md:616-631; --by route → :636
- 6: child_mcp_tools allow/block, doctor, dry run, tool_rules_unverified/unenforced → docs/config.md:70-103
- 6: guide 10 "two passes" omitted "more passes than model failures" → fixed in docs/onboarding.md
- O4: `python3 -I linkcheck.py` → links ok
- O4: `npm run check` → 566 tests, 566 pass, 0 fail
- O4: `git diff --stat main -- . ':!intent' ':!spec' ':!plan'` → only README.md and docs/ (4 files)
- 3: `AGENT_MCP_CONFIG=rules-only.json run --dry-run --kind ask --role manager` (live probes) → codex, claude,
  agy admitted with child_mcp_tools
- 3: link check → links ok; privacy check (4 files) → privacy ok, after the review fixes

## Review triage

- codex-plan r1: 7 findings
- codex-plan r1 F1 [blocker] unrouted runs can still be refused by role, kind or tier floors => fixed (fd6a169)
- codex-plan r1 F2 [blocker] runs report needs --since with a Z timestamp => fixed (plan steps 1, 2, 4)
- codex-plan r1 F3 [blocker] captures reused live route memory; no HEAD in ~/src/app => fixed (plan step 2)
- codex-plan r1 F4 [blocker] login commands are in onboarding.md, not install.md => fixed (plan step 5)
- codex-plan r1 F5 weak step checks; section 13 had no real output => fixed (plan steps 1, 3, 4, 5, 6)
- codex-plan r1 F6 privacy grep dropped whole lines; anchors read from fences => fixed (plan Tests)
- codex-plan r1 F7 "ten steps" in README and guide; guide capture date => fixed (plan steps 4, 5)
- agy-diff r1: 3 findings
- agy-diff r1 F1 guide step 10 "whatever you ask for" is ambiguous for an explicit pair => fixed (docs/onboarding.md)
- agy-diff r1 F2 `install claude --yes` does not register the server => fixed (docs/workflow.md)
- agy-diff r1 F3 section 13 lacks a Reference line; run_result has no reasons => fixed (docs/showcase.md)
