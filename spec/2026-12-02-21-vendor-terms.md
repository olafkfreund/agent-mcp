---
status: approved
issue: 21
intent: intent/2026-12-02-21-vendor-terms.md
---

# Spec: Vendor terms before v0.1.0

## Design

All three backends are on by default and use the subscription login the
user made in each CLI. Users are told what each vendor's terms say, in the
README and in `doctor`, with Claude marked as the unclear case.

### 1. agy on by default

- `src/config.ts:44-45`: drop the agy `enabled` override and its comment,
  so agy uses the shared `backend` default (`enabled: true`).
- `schema/config.schema.json`: regenerate with `npm run schema`.
- `examples/config.example.json:73-75`: agy `enabled: true` (or drop the
  override to match claude and codex; whichever the file does for them).
- `test/config.test.ts:47`: assert `true`.
- `docs/config.md` `enabled`: "Defaults to `true`." Keep the vendor-terms
  link for every backend, not only agy.
- `docs/security.md:158`: replace "agy is off by default because of
  Google's terms" with a pointer to the README section.

Turning a backend **on** stays "loosening" in the guided-setup classifier
(no change); turning one off stays "safe".

### 2. README "Vendor terms" rewrite (`README.md:114-133`)

Keep the opening paragraph (not affiliated; runs the unmodified official
CLI under the user's own login; never reads, stores or forwards
credentials; no sharing, reselling or proxying; the user is responsible;
not legal advice). Change the date to 2026-12-02. Then one bullet per
vendor with short verified quotes and links:

- **Claude Code (unclear for automation).** Allowed: "an end user …
  signing in to the unmodified Claude Code binary with their own Claude
  subscription". Not allowed: third-party developers that "route requests
  through Free, Pro, Max, or Ultra plan credentials on behalf of their
  users"; products "should use API key authentication". Anthropic may
  enforce "without prior notice". Guidance: use it with your own login,
  for your own work; do not offer it to others or run it as a service.
  [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- **Codex.** ChatGPT sign-in is supported; OpenAI recommends API keys for
  automation and limits ChatGPT-login automation to "trusted private
  automation", not public or open-source repository CI. agent-mcp always
  uses the ChatGPT login (`forced_login_method=chatgpt`); use it on your
  own machine, not on shared runners.
  [authentication](https://learn.chatgpt.com/docs/auth),
  [CI/CD auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth)
- **agy.** Google's terms permit running the unmodified harness through
  its supported interfaces, including "calling it as a tool or subagent
  from another harness, using the Antigravity CLI in headless mode". They
  forbid using Antigravity credentials such as OAuth tokens inside
  third-party software, acting as a raw model proxy, and sharing, pooling
  or reselling access.
  [Antigravity terms](https://antigravity.google/terms)

Keep the closing release gate line unchanged ("Before any public release,
written confirmation is sought from each vendor.").

Quotes are limited to what was verified on the live pages on 2026-12-02.
The OpenAI CI/CD lines were read from a page summary, so they are
paraphrased, not quoted.

### 3. `doctor` points to the terms (`src/doctor.ts`)

For each enabled backend that `doctor` checks, add one `terms` check
after `login`:

| Backend | Status | Message |
|---|---|---|
| claude | `warn` | `subscription use by other agents is unclear under Anthropic's terms; see README#vendor-terms` |
| codex | `ok` | `ChatGPT login: personal use on your own machine; see README#vendor-terms` |
| agy | `ok` | `headless use as a subagent is permitted by Google's terms; see README#vendor-terms` |
| other | none | |

A static table in `doctor.ts`; no network access. A `warn` does not
change `doctor`'s exit code (warnings never fail today; keep that).

### 4. Guided setup

`skills/agent-mcp-configure/SKILL.md`: when a preview turns a backend on,
tell the person to read the README's vendor terms for it first. No code
change in `configure.ts` (no output-schema change, so the agy tool-size
budget is untouched).

### 5. Changelog

`CHANGELOG.md` under Unreleased: agy on by default; vendor terms
rewritten; `doctor` prints a `terms` line per backend.

## Alternatives rejected

- **Claude off by default:** the owner decided to keep it on and warn.
- **API-key mode for any backend:** the owner uses subscriptions only.
  Out of scope.
- **A `terms` field in `config_preview` output:** grows a tool schema
  near agy's 1 KB budget for little gain over the skill text.
- **Fetching the terms pages from `doctor`:** network access and brittle
  parsing in a health check.
- **A config flag to accept the terms:** friction with no enforcement
  value; the docs and `doctor` line carry the message.

## Risks

- **Existing users get agy turned on** after upgrading if agy is
  installed. A run only starts when asked for agy; `doctor` shows it. The
  changelog says so.
- **Terms change again.** The README carries the check date; the quotes
  are short and linked.
- **The owner's machines:** nixos_config sets `agy.enabled =
  team.agyTarget` explicitly, so the new default changes nothing there
  until the follow-up sets `agyTarget = true`.
- **A test asserting the agy default or the doctor output** breaks;
  updated in the same step.

## Verification

- `npm run check` passes (typecheck and all tests), including:
  - `test/config.test.ts`: agy enabled by default;
  - a doctor test: each backend gets a `terms` line with the statuses
    above, and the exit code is unchanged by the claude `warn`;
  - the existing tool size test still passes (no schema change).
- `npm run schema` leaves `git diff schema/` matching the default change
  only.
- `node dist/cli.js doctor` on the owner's machine, with agy enabled by
  an overlay, prints the three `terms` lines.
- README links resolve (spot-checked).

## Follow-up (not in this spec)

nixos_config: its own issue to set `agyTarget = true` in
`modules/programs/agent-team.nix`, then bump the agent-mcp pin, switch
p620, and run `agent-mcp doctor --probe --backend agy` so agy can take
implement steps. p510 and razer need the owner's OK.
