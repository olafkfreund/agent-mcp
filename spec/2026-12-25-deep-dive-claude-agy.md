---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-claude-agy.md
---

# Spec: Claude and agy backend fixes

Line numbers are at 5b0a273.

## Design

### Claude (`src/backends/claude.ts`)

1. **Usage of a turn.** `result.usage` is used when any of its figures is above zero. Otherwise the figures are summed over
   the models in `model_usage_since_last_result`. If both are empty and the result is an error, the turn adds nothing.
   The recorded interrupt (`test/fixtures/claude/strict-mcp-interrupt.ndjson:19`) has zeros in the first and 38,366 input
   and 188 output tokens in the second.
2. **Withheld reply.** The answer is withheld whenever the last assistant message was classified and the run did not
   succeed. The manager needs no change: it stores what the adapter returns.
3. **API failures.** An error result without a sign-in or quota class gets the label
   `claude api error: <class> <status>`. The class is the last main-thread assistant `error` when it matches
   `^[a-z_]{1,40}$`; the status is `api_error_status` when it is an integer from 400 to 599. Either may be missing; with
   neither, today's `claude result: <subtype>` stays. No default pattern is added.
4. **Stale stderr match.** A result whose subtype starts with `error_max_` wins over a transient stderr match.
5. **Cancel in the echo wait.** The interrupt is still sent, then stdin is closed.
6. **Large schema.** Over 131,071 bytes of JSON, `start()` throws `UnsupportedError` before it writes any file.
7. **MCP inventory.** With an explicit allowlist and connectors off, servers in the init event that are neither
   allowlisted nor `disabled` give one warning, `mcp_inventory_unexpected: <names>`. The run goes on.
8. **Quota.** The last `rate_limit_event` per config directory is kept in memory: windows `five_hour` and `seven_day`
   only, numbers only. `quota()` returns windows that are at most one hour old and not yet reset, and rejects when there
   are none, which the manager already treats as unknown. A window reads 100 only when the event and the window both say
   `rejected` and its reset time is known; otherwise it is capped at 99.

### agy

9. **Command guard** (`agy-acp.ts:118-123`). `canonical()` still returns the longest parent that the system resolves,
   joined with the rest. It finds that parent by binary search over the same parents, not by trying them one at a time,
   and takes the rest as one slice. A parent that does not resolve makes every longer one fail too, so the search is
   exact and the answers do not change. A sketch took 3 ms for 30,000 path parts, where today's code takes 16 s.
10. **ACP outcome.** A failure that starts with `unsupported:` or `agy acp turn ended:` wins over a stderr match. The
    final text is cleared at the start of each turn. The numeric JSON-RPC error code goes to `debug.log`.
11. **ACP warnings and modes.** A failed `agy mcp list` gives the fixed warning `mcp_discovery_failed`; the empty server
    list stays. `plan` is accepted for implement runs and is read-only: its permission requests are answered as for an
    ask, and the first prompt carries the no-shell note. An image that an earlier turn delivered is skipped silently.
12. **Settings over the bound.** `start()` refuses with `unsupported: agy settings too large to verify: <label>`
    before agent discovery and before any launch.
13. **Print transport.** A result after the run's last one is ignored. The last reported usage survives a turn that never
    answers.

### Shared

14. **`cached_input_tokens`** is a new optional usage field: the part of `input_tokens` read from the prompt cache. Claude,
    Codex and agy ACP fill it. The result schema and `runs report` carry it like the other fields.
15. **`binary`** must be a bare name, an absolute path or start with `~/`.
16. **`doctor --probe`** does not record a model probe that ended in `quota_exhausted`, `auth_required`, `timed_out` or
    `backend_unavailable`. The check still fails.

## Decisions

- **Usage source.** `result.usage` stays first. Whether `model_usage_since_last_result` includes earlier work on a
  resumed session is not recorded, so it is used only where the first source is empty.
- **No retry default for Claude.** Claude Code retries overloads itself. The label only makes an owner's pattern work.
- **`transient` in agy print stays first** (`agy.ts:225`). The text it would yield to is `result.error`, which is
  backend text. Only ACP has fixed failure texts of its own, so there is nothing to put first on print.
- **MCP inventory warns, it does not fail the run.** The CLI's help says built-in servers are outside
  `--strict-mcp-config`. If one is loaded by default, failing would stop every Claude run. The live check that would allow
  a refusal is under Deferred.
- **`~/` stays valid for `binary`.** The verdict asked to refuse it, but `loadConfig` expands it (`src/config.ts:404-406`)
  and `test/config.test.ts:75` relies on that. Only relative paths with a slash are refused. A config that has one
  stops loading as a whole; until now it loaded and that backend failed every run. The changelog says so.
- **Doctor keeps recording a generic failure.** `test/cli.test.ts:422` pins that `backend_failed` is recorded for an
  explicit probe. This changes one sentence of the #124 spec ("`doctor --probe` behave exactly as today") for the four
  causes that say nothing about the version.
- **Doctor's ACP probe is unchanged.** There a missing result admits runs with a warning (#126), so not recording a
  failure would weaken the gate. agy never yields the quota or sign-in class.
- **The schema limit applies to Claude only.** A general limit would refuse requests that Codex and agy accept.
- **`unsupported:` for the settings bound.** It is the code `agy.ts:255` already uses for an unusable environment, and it
  needs no new public code.
- **`plan` on ACP is read-only for implement runs too.** agy asks before each command in `plan` (#87 probe), and
  agent-mcp answers as it does for an ask: no shell command, no delegation, MCP calls by the allowlist. A caller who
  passes `mode: "plan"` asks for less than the role allows (`docs/tools.md:119`), and on the print transport `plan`
  never gets `--dangerously-skip-permissions` (`agy.ts:125`), so both transports now mean the same.
- **Claude quota replaces a recorded statement.** `plan/2026-12-22-201-quota.md:59` says Claude has no `quota`. Its
  rule for 100 (only when the backend would really refuse) is kept.

## Alternatives rejected

- Prefer the per-model figures always: it would add subagent tokens, but its meaning on a resumed session is unproven.
- `failure ?? transient` on agy ACP: most failures there are generic transport errors that must stay retryable.
- Clear the stderr match at the first answer: stderr and stdout are separate pipes, so their order is not reliable.
- Drop `plan` from agy's `describe()`: it is the mode review and ask use, and an earlier plan decided to list it.
- A cap on the length of a command line: it would deny commands that are allowed today.
- Skip the system call for a path of 4,096 characters or more, as the review proposed: glibc's `realpath` resolves
  such a path when `.` or repeated slashes keep the real name short (checked on glibc 2.44 with Node 24). With the
  skip, `inspect ./././…/alias/file` (3,000 times `./`, `alias` a link into a credential folder) is allowed; today it
  is denied.
- Answer an implement run's commands in `plan` by the `accept-edits` rule: the run could then change files through the
  shell although the caller asked for `plan`.
- Cost in USD in usage: rejected in `spec/2026-12-01-6-tier-usage-report.md:48-50`; that decision stands.

## Deferred

Each needs one live turn, which this work may not start.

- **Refuse a run on an unexpected Claude MCP server** (claude-probes:10, second half). Check: one Claude ask on the tested
  version with `child_mcp: []`; its event log must have no `mcp_inventory_unexpected` warning. Then turn the warning into
  an abort with that code.
- **agy thought tokens** (agy:9). Check: `node scripts/agy-acp-probe.ts default <folder>` with a scratch
  `XDG_STATE_HOME`, plus one ask that answers with one known word. If `outputTokens` is `thoughtTokens` plus a few tokens,
  drop the addition at `agy-acp.ts:686`. It reverses decision 5 of the #142 spec, so the owner must agree.
- **agy steer** (agy:10). Check: during a long ACP turn send `session/cancel`, wait for stop reason `cancelled`, then send
  `session/prompt` in the same session. Note whether it is accepted and what state an open tool call is left in.
- **agy sign-in class** (agy:11). Check: a real signed-out agy ACP run; read `agy acp error code` in `debug.log`, which
  design 10 adds. Map a code only once it has been seen.
- **Sum of usage over print turns** (gap-usage-accounting-e2e:4, second half). Check: one print run with a follow-up that
  answers. If the second result's `input_tokens` does not include the first turn's, sum them.

## Risks

- A record with `cached_input_tokens` read by a server of an older version fails that server's strict result schema. It
  lasts until the old server restarts. The "server" package loosens those schemas.
- The guard change touches a security check. The existing guard test keeps its cases, and it gains lines that the
  rejected shortcut would allow, long ones included. All of them have the same answer before and after.
- One recorded `rate_limit_event` shows `utilization: 0.13` and `allowed` on both levels. That the figure is a fraction
  and that a used-up window says `rejected` are read from that sample. A wrong guess shows a wrong percentage or never
  refuses; it cannot refuse a run by mistake. The post-merge check compares the figure with Claude's own.
- `plan` for an implement run on ACP was never run live. The mode itself is the one every review and ask uses.
- A stale `rejected` quota window could refuse Claude runs for up to an hour after the owner buys more quota.
  `quota_check: false` turns the check off.
- The Claude class names and the shape of a real 529 are not recorded. The label copies whatever checked token arrives.

## Verification

- O1: `test/claude.test.ts`, the second turn of the recorded fixture, and a zero result without per-model figures.
- O2: `test/claude.test.ts`, `test/codex.test.ts`, `test/agy-acp.test.ts`, `test/runs.test.ts` and `test/cli.test.ts`.
- O3: `test/claude.test.ts`, signed-out fixture with `--term-exit` and a cancel after the reply.
- O4: `test/claude.test.ts` and `test/agy-acp.test.ts`, each with a pattern on stderr.
- O5: `test/claude.test.ts`, a cancel in the echo wait that ends within 2 s.
- O6: `test/claude.test.ts`, a 131,072-byte schema and an init event with a foreign server.
- O7: `test/claude.test.ts`, recorded and rejected windows, age, reset and a second config directory.
- O8: `test/config.test.ts` and `test/cli.test.ts`.
- O9: `test/agy-acp.test.ts`, 30,000 components within 2 s, and guard answers for short and long paths through a link.
- O10: `test/agy-acp.test.ts`, including a denied command in an implement run in `plan`.
- O11: `test/agy-acp.test.ts`, 2,001 entries: refused, and no agy process started.
- O12: `test/agy.test.ts`.
