---
status: approved
issue: 21
spec: spec/2026-12-02-21-vendor-terms.md
coders:
  1: claude   # agy default: mechanical config, schema, docs and one test
  2: claude   # doctor terms line: a static table and a test
  3: claude   # README, skill and changelog wording
tiers:
  1: light     # mechanical: one default, a generated schema, docs, one assertion; npm run check covers it
  2: standard  # small new logic in doctor with a regression test
  3: light     # documentation only
reviewers:
  - codex     # plan review (team policy default when Claude is the manager)
  - codex     # diff review: Claude implements every step, so Codex reviews the diff
files:
  - plan/2026-12-02-21-vendor-terms.md
  - src/config.ts
  - schema/config.schema.json
  - examples/config.example.json
  - test/config.test.ts
  - docs/config.md
  - docs/security.md
  - src/doctor.ts
  - test/cli.test.ts
  - test/server.test.ts
  - docs/install.md
  - README.md
  - skills/agent-mcp-configure/SKILL.md
  - CHANGELOG.md
dependencies: []
---

# Plan: Vendor terms before v0.1.0

## Approved decisions (from the spec; implement without reopening them)

- All three backends (`claude`, `codex`, `agy`) are **on by default** and
  use the subscription login the user made in each CLI. No API-key mode.
  Credential handling does not change: API-key variables are still
  stripped from every child, and Codex still gets
  `-c forced_login_method=chatgpt`.
- Guided setup classifier unchanged: turning a backend on is
  "loosening", off is "safe". No tool schema changes (agy's 1 KB tool
  budget stays untouched).
- README "Vendor terms" is rewritten with the verified quotes below,
  dated 2026-12-02, keeping the opening paragraph's meaning (not
  affiliated; unmodified official CLI under the user's own login; never
  reads, stores or forwards credentials; no sharing, reselling or
  proxying; user responsible; not legal advice) and the closing line
  "Before any public release, written confirmation is sought from each
  vendor." unchanged.
- `doctor` prints one static `terms` check per enabled backend (no
  network):

  | Backend | Status | Message |
  |---|---|---|
  | claude | `warn` | `subscription use by other agents is unclear under Anthropic's terms; see README#vendor-terms` |
  | codex | `ok` | `ChatGPT login: personal use on your own machine; see README#vendor-terms` |
  | agy | `ok` | `headless use as a subagent is permitted by Google's terms; see README#vendor-terms` |
  | other | no line | |

  Warnings never change `doctor`'s exit code (as today).
- The configure skill tells the person to read the vendor terms before a
  preview turns a backend on. No `configure.ts` change.

### Verified quotes (use only these; do not add others)

- Anthropic, https://code.claude.com/docs/en/legal-and-compliance:
  - allowed: "an end user … signing in to the unmodified Claude Code
    binary with their own Claude subscription"
  - not allowed: third-party developers may not "route requests through
    Free, Pro, Max, or Ultra plan credentials on behalf of their users"
  - products "should use API key authentication"
  - Anthropic may enforce "without prior notice"
- Google, https://antigravity.google/terms: permitted: "calling it as a
  tool or subagent from another harness, using the Antigravity CLI in
  headless mode". Forbidden (paraphrase): using Antigravity credentials
  such as OAuth tokens inside third-party software; acting as a raw
  model proxy; sharing, pooling or reselling access.
- OpenAI, https://learn.chatgpt.com/docs/auth and
  https://learn.chatgpt.com/docs/auth/ci-cd-auth: **paraphrase only**:
  ChatGPT sign-in is supported; OpenAI recommends API keys for
  automation and limits ChatGPT-login automation to trusted private use,
  not public or open-source repository CI.

## Steps

Each step ends with `npm run check` passing. Workers never stage,
commit, push or deploy; the manager commits each step.

1. **agy on by default.**
   - `src/config.ts:44-45`: delete the comment and the
     `.extend({ enabled: z.boolean().default(false) })`, leaving
     `agy: backend.prefault({}),`.
   - `npm run schema` to regenerate `schema/config.schema.json`.
   - `examples/config.example.json:73-75`: `"enabled": true` for agy
     (claude and codex in that file already say `true`).
   - `test/config.test.ts:47`: `assert.equal(config.backends.agy.enabled, true);`
     and drop the "Google's terms: opt-in only" comment.
   - `docs/config.md:124-128` (`enabled`): "Defaults to `true`. See the
     [vendor terms](../README.md#vendor-terms) for each backend." Keep
     the safe/loosening sentence.
   - `docs/security.md:156-158`: "See the
     [README](../README.md#vendor-terms)." (drop the agy-off sentence).

   → Verify: `npm run check`; `git diff schema/` shows only the agy
   `enabled` default changing; `grep -rn "off by default" README.md docs src`
   returns nothing about agy outside step 3's README rewrite.

   - `test/server.test.ts:290-292` ("configuration apply refuses delegated
     or managed targets"): its patch turns agy on, which is now a no-op on
     the effective config. Start that test's config with
     `backends.agy.enabled: false` so the patch is still a real
     enablement (loosening) that delegated and managed callers cannot
     apply.

   Traps: the schema is generated, never hand-edited. Other tests that
   build a config with agy (grep `agy` in `test/`) must be checked;
   `test/server.test.ts:171` sets flags explicitly and is fine.

2. **`doctor` terms line.**
   - `src/doctor.ts`: a module-level
     `const terms = new Map<string, [Check["status"], string]>([...])`
     holding the table above (a `Map`, so a backend named like an
     `Object.prototype` property gets no line). In the per-backend loop,
     right after the `login` check (`src/doctor.ts:137-139`, outside the
     `if (version)` so it prints even when the binary is missing), add
     `const note = terms.get(backend); if (note) add("terms", ...note);`.
     Disabled backends `continue` earlier and get no line.
   - `test/cli.test.ts`:
     - the doctor test at line 134: assert `passing.terms` is `ok` with
       the codex message;
     - the Claude doctor test at line 194 (tested version, subscription
       login): assert `terms` is `warn` with the claude message;
     - a new subprocess case using `exec` (line 265): `doctor --backend
       claude --json` with the tested-version, subscription-login fake
       Claude binary and a config where the claude `terms` warning is the
       only non-`ok` check that matters (no `fail`); assert exit code 0.
       Keep the existing failure-exit assertion near line 260;
     - agy: a fake agy binary answering `--version` with the tested
       version; assert `terms` is `ok` with the agy message.

   → Verify: `npm run check`; `node --test test/cli.test.ts`.

   Traps: `passing` asserts every check is `ok` for codex, so codex's
   line must be `ok`. No network calls. Keep messages exactly as in the
   table. The exit rule at `src/commands.ts:65` (exit 1 only on `fail`)
   stays unchanged.

3. **README, skill and changelog.**
   - `README.md:114-133`: rewrite "Vendor terms" per the approved
     decisions and verified quotes: one bullet each for Claude Code
     (unclear for automation; use it with your own login for your own
     work; do not offer it to others or run it as a service), Codex
     (always the ChatGPT login via `forced_login_method=chatgpt`; your
     own machine, not shared runners or public-repo CI), agy (permitted
     as a headless subagent; never extracts tokens or proxies). Date
     2026-12-02. Keep the closing release-gate line.
   - `skills/agent-mcp-configure/SKILL.md`: one sentence: when a preview
     turns a backend on, ask the person to read that backend's entry in
     the README's vendor terms first.
   - `CHANGELOG.md` under Unreleased: **replace** the bullet at line 36
     ("agy is off by default …") with: agy is on by default (existing
     users with agy installed get it after upgrading; without agy
     installed, an unfiltered `agent-mcp doctor` now reports a `fail` for
     its binary and exits 1, so set `backends.agy.enabled: false` if you
     do not use agy); vendor terms rewritten; `doctor` prints a `terms`
     line per backend.
   - `docs/install.md:42-46` (doctor section): add `terms` to the list
     of checks, and one bullet: a backend whose CLI is not installed is a
     failure; turn it off with `backends.<name>.enabled: false`.

   → Verify: `npm run check` (the package test reads skills); the
   manager opens each of the four vendor URLs and confirms it reaches
   the intended page; no owner hostnames, emails or secret paths.

   Traps: quote only the verified text above; OpenAI lines are
   paraphrased, with no quotation marks (including "trusted private
   automation"). SKILL.md stays client-neutral. `scripts/e2e.ts:66`
   rejects any `fail` line from `doctor`; do not weaken that.

## Tests

- `npm run check`: typecheck and all `node --test` suites pass,
  including the tool-size test (unchanged schemas).
- `npm run schema && git diff --exit-code schema/` after step 1 commits.
- Manager, on the owner's machine: `node dist/cli.js doctor` after
  `npm run build`, with an overlay enabling agy, shows the three `terms`
  lines.

## Rollback

Revert the PR. Owner machines are unaffected until the nixos_config
follow-up: nixos_config sets `agy.enabled = team.agyTarget` explicitly.

## Follow-up (not in this plan)

nixos_config issue: `agyTarget = true` in
`modules/programs/agent-team.nix`, bump the agent-mcp pin, switch p620,
then `agent-mcp doctor --probe --backend agy`. p510 and razer need the
owner's OK.

## Deviations

None yet.
