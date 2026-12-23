---
status: approved
issue: none yet
author: olafkfreund
---

# Intent: the owner's policy applies when it changes, and secrets stay out of the logs

This file is local. The repository is public and SECURITY.md asks for private reports, so it has no issue and must not be
pushed until the owner chooses how to track it.

## Problem

All line numbers are at aa1f9b8.

1. **Policy changes are missed (high).** A config reload is detected by modification time only (`src/server.ts:914-954`).
   Files in the Nix store share one modification time, so a Home Manager switch that tightens the policy has no effect until
   the server restarts, and nothing reports it. `docs/config.md:14` promises a reload. Reproduced.
2. **The owner confirms without seeing the change.** For `guard_probe` and `coder_markers` the confirmation shows an empty
   diff (`src/configure.ts:135-141`, `src/server.ts:718-724`, `src/commands.ts:544-548`). `doctor --probe` later runs that
   command. A changed `guard_probe` also keeps the old command's cached pass (`src/doctor.ts:306`, `:340`). The empty diff is
   reproduced, the cached pass traced.
3. **Secrets in event logs.** The pattern for assignments misses names with a prefix, such as `GITHUB_TOKEN=` and
   `"access_token":` (`src/secrets.ts:13`). A secret split over streamed chunks matches nothing (`src/runs.ts:1100`). Both
   reproduced with made-up values.
4. **Read access that is too wide.** `read_dirs` accepts `/proc` (`src/policy.ts:296-327`), where the server's own
   environment is readable. Acceptance reproduced; whether agy then reads it is not verified.
5. **The agy command guard is weaker than documented.** It compares text, so relative paths to credentials pass
   (`src/backends/agy-acp.ts:108-114`, `:279-282`). `docs/security.md:451` lists other limits, not this one. Reproduced on the
   guard function only.
6. **The nesting limit through herdr.** The wrapper may drop `AGENT_MCP_DEPTH`, and the probe does not check it
   (`src/herdr.ts:44-113`). Read from the installed script, not run.
7. **Routing against policy.** A route can pick a model outside `allowed_models` and is then refused every time
   (`src/runs.ts:784-794`). A rung without an effort matches any effort, so a lower effort passes a floor
   (`src/routing.ts:27-33`). Both traced.
8. **A patch can make the config unreadable.** A nested `__proto__` key passes the check and is written, and the config then
   no longer loads (`src/configure.ts:257-269`, `src/config.ts:339-350`). It needs the owner's confirmation. Reproduced.
9. **The version probe can refuse itself.** `doctor --probe` runs as `explorer`. If that role has `child_mcp_tools`, a new
   backend version is refused as unverified (`src/doctor.ts:110`, `src/runs.ts:738-749`), so it can never be verified. Traced.

## Proposed outcome

- **O1.** A changed config applies at the next call, also when it is a link to a file with the same modification time.
- **O2.** The owner sees the exact new command or value before confirming it, and a changed guard command is probed anew.
- **O3.** Assignments to prefixed secret names are masked in event logs, also when the text arrives in pieces.
- **O4.** `read_dirs` refuses `/proc` and `/sys`.
- **O5.** The agy guard also checks the command's working directory, and the docs state plainly what it cannot stop.
- **O6.** `doctor` reports a wrapper that loses the nesting depth.
- **O7.** A route picks only models the role allows, and an explicit lower effort cannot pass as a higher rung.
- **O8.** No accepted patch produces a config that does not load.
- **O9.** A new backend version can be verified whatever tool rules the explorer role has, without weakening those rules.

## Affected users and systems

Every host whose config comes from Home Manager; owners who confirm config changes; everyone who keeps event logs.

## Constraints

- The preview an agent can see must stay redacted; only the owner's confirmation shows the new values, and never old ones.
- An unreadable config must stay different from a missing one: the first is an error, the second is allowed.
- Masking must not hide ordinary text or slow the event log, and must not lose the end of an interrupted answer.
- Event logs written before the change are not rewritten.

## Open questions

1. How should this be tracked: a private GitHub security advisory, an ordinary public issue, or local only until fixed?
   Recommended: a private advisory, as SECURITY.md describes.
2. For O2, show the new values or refuse these two settings in patches altogether? Recommended: show them, since refusing
   would remove a documented feature.
3. For O9, is one successful model turn without MCP servers enough to trust a version to enforce tool rules? That is what a
   probe proves today for roles without rules. No recommendation yet: the spec should look at what the version check protects.
4. Should O1 ship first on its own? Recommended: yes. It is small and affects every Home Manager host.
