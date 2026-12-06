---
status: approved
issue: 58
intent: intent/2026-12-04-58-showcase-onboarding.md
---

# Spec: Feature showcase, onboarding how-to and README refresh

Approved intent decisions:

1. Markdown in the repository; a web page later if wanted.
2. About 300 lines for the showcase and 400 for the how-to. The reference
   docs keep the detail.
3. Model names appear as they did at the time, with the date.

The intent's constraints apply throughout:
- no private details (hosts, users, home paths, emails, account ids,
  session links);
- every real-use example really happened, with the numbers as recorded;
- nothing is claimed beyond the code on `main`;
- subscription logins only;
- plain language.

## Design

### 1. `docs/showcase.md` (new, about 300 lines)

A tour for someone deciding whether agent-mcp is worth installing. It opens
with one paragraph on what agent-mcp is and the architecture diagram, then
has one section per capability in this order:

| Section | Shows | Issue |
|---|---|---|
| Ask another model | A `run_start` `ask` call and its reply | 0.1.0 |
| A review from another provider | `kind: review` with the reviewer contract | 0.1.0 |
| Implement in a worktree, with a verdict | `worktree: "new"`; what the verdict checks (diff, HEAD, index, denied actions) | #34 |
| Review chains | `review_by`, the `reviewing` state, `review` in the result (sequence diagram) | #35 |
| Council review | `run_batch` with two or three providers and `findings`; how to read agreement | #36 |
| Watching runs | `runs --follow`, the status line, the session-start summary, `/agent-mcp:` commands | #37, #39 |
| Finished-run notices | The `finished` field and the desktop notification | #40 |
| Defaults and caps | `defaults`, and caps per backend, role and project | #38 |
| Per-project policy | `.agent-mcp.json` and `project check` | #38 |
| Guard rails | Subscription logins, env stripping, protected paths and branches, depth, version gate, no echo of input | security.md |
| Upgrades | A stale server is detected; Claude Code restarts it once idle | #28 |

Each section has:
- a one-line "use it when";
- one example: a tool call as JSON, or a command;
- what comes back, copied from a real run (§4) and trimmed;
- a link to the reference section.

There are three diagrams in all, not one per section: the architecture,
the chained-review sequence, and the run lifecycle with its states.

### 2. `docs/onboarding.md` (new, about 400 lines)

From zero to daily use. Each step states its goal, the command or call,
the expected output, and "if it goes wrong".

1. **Install:** from source or Nix (links to `install.md` for detail), and
   log in to each CLI with its subscription.
2. **Check:** `agent-mcp doctor`, and `doctor --probe --backend <id>` for a
   version that hasn't been tested yet.
3. **Register:** register with your client, then reconnect.
4. **First `ask`:** from the CLI (`agent-mcp run`) and from a session
   (`run_start`).
5. **A second-opinion review:** of a diff, by another provider.
6. **Hand off an `implement` step:** in a worktree, with `review_by`. Read
   the verdict and the review.
7. **Council review:** `run_batch` for a decision where disagreement is the
   point.
8. **Make it yours:**
   - `defaults`, so `backend` is optional;
   - caps;
   - `notifications.on_finish`;
   - preview and apply config changes (`config_preview`/`config_apply`).
9. **Protect a repository:** a `.agent-mcp.json`, plus `project check` in
   pre-commit.
10. **Day-to-day:**
    - the status line;
    - `runs --follow`;
    - `runs report` for usage;
    - `runs prune`;
    - `worktree clean`.

**"From real use" boxes** (GitHub `> [!TIP]` and `> [!WARNING]` alerts)
sit next to the step they belong to. Each box has a symptom, a cause and a
fix, with a link to the issue or PR. The candidates come from this
project's history; each is checked against its source before it is written
(§4):

| Situation | Source |
|---|---|
| agy auto-updated and the next run was refused until `doctor --probe` (the doctor deadlock fixed) | #29 and its plan |
| A Claude Code session kept an old server after an upgrade; it is now detected, and the session self-heals once idle | #28 |
| Codex 0.173 did not restart an exited stdio server ("Transport closed"); restart Codex sessions after a deploy | #28 PR notes |
| One research `ask` read about 587k input tokens; scope the prompt and name files | roadmap research |
| Plan and diff reviews by the other provider returned NOT READY with real bugs before merge (counts per PR) | #50–#57 PR bodies |
| A `.agent-mcp.json` typo refused every run; `project check` named the key | #57 live check |
| Two runs of one project at once, and how `max_concurrent_runs` in the project file stops it | #57 tests |

Model names appear as they did, dated (decision 3). An example: "Codex
`gpt-6.2-astra`, December 2026".

### 3. `README.md` refresh

- The opening paragraph and the diagram stay.
- "What you get" is rewritten as a short, accurate list:
  - the 11 tools (`run_batch` and `batch_status` are new);
  - the three kinds of run, the verdict, review chains, council review;
  - defaults and caps, per-project policy;
  - notifications, follow and the status line;
  - self-heal;
  - the skills and plugin.

  Each item gets one line.
- A new "Start here" section links `docs/onboarding.md` and
  `docs/showcase.md` first. The existing documentation list follows,
  with `docs/project-policy.md` added.

### 4. Real output and accuracy

- **Copied output only.** Sample output comes from real commands on
  `main`, run while writing. It is trimmed with `…` and has ids shortened.
  Private values (home paths, host names, account ids) are replaced with
  neutral ones (`~/src/app`, `<run-id>`).
- **Real numbers.** Every number in a "from real use" box (token counts,
  finding counts, versions) is copied from its cited issue, PR or plan.
  If a figure can't be found, the box says so or is dropped.
- **Reference gaps.** `docs/tools.md` and `docs/config.md` are checked
  against `outputSchemas` and `configSchema` (on `main`) for any shipped
  field the reference still misses. Only real gaps are fixed, in place.
- **`CHANGELOG.md`:** an Unreleased line for the new docs.

### 5. Out of scope

- Code changes, with one exception added at the owner's request on
  2026-12-04: the `project check` wording. A missing key (such as
  `backends.codex.enabled`) now prints `required` instead of `must be
  false`, with a test. This keeps the how-to's `project check` example
  true.
- A published web page (decision 1).
- Translated docs, videos and screenshots.

## Alternatives rejected

- **Fold the showcase into the README.** It would push the README past one
  screen. The README links the showcase instead.
- **Write invented "typical" scenarios.** The intent requires real ones.
  Invented examples drift from the code and can't be checked.
- **Generate docs from the schemas.** The reference docs are already
  hand-written and reviewed. A generator is more machinery than this
  change needs.

## Risks

- **Private details leaking into a public repository.** Mitigated by the
  grep check in Verification, and by neutral paths in every example.
- **Docs drift from the code.** Every example command is run on `main`
  while writing, and each section links the reference section that is
  kept current with the code.
- **Model names age quickly.** Each one is dated (decision 3).
- **No hosts are affected.** Docs only.

## Verification

- **Accuracy:**
  - every command and tool call in the showcase and how-to was run on
    `main` (ce79764 or later), and its output was copied;
  - every "from real use" figure matches its cited source.
- **Links:** every relative link and anchor resolves; checked with a small
  script over `docs/*.md` and `README.md`.
- **Mermaid:** every diagram renders on GitHub (checked in the PR preview).
- **Privacy:** this grep over the changed files finds nothing:

  ```bash
  git diff main -- README.md docs CHANGELOG.md | grep -nEi 'p620|razer|p510|olafkfreund|/home/|freundcloud|@[a-z0-9-]+\.(com|ai)|session_'
  ```

  The repository URL in `$schema` examples is the one allowed exception and
  is reviewed by hand.
- `npm run check` still passes (docs only; `test/package.test.ts` checks
  the published files).
- **Review:** one read-only diff review by a provider other than the
  writer, given the plan, the diff and the reviewer contract.
