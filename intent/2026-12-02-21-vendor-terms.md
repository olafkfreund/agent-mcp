---
status: draft
issue: 21
author: olafkfreund
---

# Intent: Vendor terms before v0.1.0

## Problem

The README's "Vendor terms" section was written on 2026-11-30, and two
parts of it are now wrong or incomplete:

- **agy.** The README says Google's terms treat third-party access as a
  breach. The current Antigravity terms say that running the unmodified
  harness through its supported interfaces, including "calling it as a
  tool or subagent from another harness, using the Antigravity CLI in
  headless mode", is permitted. Still forbidden: using Antigravity OAuth
  tokens inside third-party software, acting as a raw model proxy, and
  sharing or reselling access.
- **Claude.** Anthropic's legal page allows "an end user … signing in to
  the unmodified Claude Code binary with their own Claude subscription".
  The same page forbids third-party developers to "route requests through
  Free, Pro, Max, or Ultra plan credentials on behalf of their users", and
  says products should use API keys. Another agent driving `claude -p` on
  the user's subscription may fall on either side of that line. Yet the
  Claude backend is on by default in the public config.
- **Codex.** OpenAI recommends API keys for automation. It supports
  ChatGPT login and limits that workflow to private, trusted use.

A public release (npm, the MCP registry) must not ship defaults or docs
that push users into the unclear case without telling them.

## Proposed outcome

- The README states each vendor's current terms with verified quotes,
  links and the date checked. It says plainly what agent-mcp does and
  does not do with credentials.
- **Claude is off by default** in the public defaults, as agy already is.
  Turning it on is a deliberate step, and the docs say when the
  subscription use is the clear case (your own login, for yourself).
- **Codex keeps using the ChatGPT subscription login** (owner decision).
  agent-mcp still strips API keys for every backend and still forces
  `forced_login_method=chatgpt`. The docs describe it as personal use on
  your own machine, not shared runners or public-repo CI.
- Users are warned where it matters, not only in the README: `doctor`
  and the guided setup point to the vendor terms when Claude or agy is
  turned on.
- The owner's setup is unchanged and keeps using subscription logins for
  all three backends: the owner overlay and the nixos_config module turn
  Claude on explicitly.

## Affected users and systems

- agent-mcp: `src/config.ts` (default), `schema/config.schema.json`,
  `examples/*.json`, `README.md`, `docs/config.md`, `docs/security.md`,
  the guided-setup classifier (turning a backend on is already
  "loosening"), tests, `CHANGELOG.md`.
- nixos_config: `home/development/agent-mcp.nix` must set
  `backends.claude.enabled = true` **before** the agent-mcp pin is bumped,
  or Claude stops working as a target on p620 (and razer, p510).
- New public users: Claude needs one config change to use.

## Constraints

- Subscription logins only; no API-key mode for any backend in this task.
- No change to credential handling: never read, store or forward tokens.
- The owner's rule that only the owner runs agy stays as it is (no owner
  decision to change it). agy stays off by default.
- The README's release gate ("written confirmation is sought from each
  vendor") stays as it is (no owner decision to change it).
- Not legal advice; say so.
- p510 needs the owner's OK before any build or deploy.

## Open questions

None. API-key mode for Claude is out of scope (a later issue if wanted).
