---
status: draft
issue: 67
spec: spec/2026-12-09-67-runs-why-debug-log.md
tiers:
  1: standard # new module with file-mode and rotation logic, with its own tests
  2: standard # six catch sites in src/runs.ts, regression tests per site
  3: standard # new CLI subcommand reading the store, with tests
  4: light    # one no-leak test through the MCP server
  5: light    # docs and changelog
  6: heavy    # build, scratch checks, deployment
coders:
  1: agy      # independent (no deps, its own test file); owner asked for agy and Codex as implementers
  3: codex    # depends only on step 1's fixed format, so it can pass its own check; owner request. Codex is out of quota until 2026-12-10 23:52; if it still is, the manager does the step and the PR says so
reviewers:
  - codex     # plan review (team policy: steps above light)
  - agy       # plan review (owner request)
  - codex     # diff review: a provider other than the main implementer (the manager, Claude)
  - agy       # diff review (owner request); it reviews step 3 (Codex) and steps 2, 4, 5 (Claude); step 1 is its own, which Codex and the manager cover
files:
  - plan/2026-12-09-67-runs-why-debug-log.md
  - src/debuglog.ts            # new: debugLog() and readDebugLog()
  - src/runs.ts                # the six sites
  - src/commands.ts            # runs why
  - test/debuglog.test.ts      # new
  - test/runs.test.ts
  - test/cli.test.ts
  - test/server.test.ts
  - docs/tools.md
  - docs/security.md
  - CHANGELOG.md
dependencies: []
---

# Plan: `agent-mcp runs why <id>` and an owner-only debug log

- **Where:** worktree `/mnt/code/Source-home/GitHub/agent-mcp-67`, branch
  `feat/67-runs-why`, from `origin/main` 5b7cceb.
- **Who:**
  - step 1 goes to agy and step 3 to Codex, through `handoff` on
    agent-mcp;
  - the manager does steps 2, 4, 5 and 6, reviews each handoff, runs
    every check, writes the Evidence, and commits;
  - steps 1 and 3 run one at a time (one implement run per worktree).

## Decisions carried over from the approved spec

- **One log:** `<stateDir>/debug.log`, outside `runs/`. MCP resources
  read only named files inside `runs/<id>/` (`src/server.ts:667-692`).
- **Format:** one JSON line per entry, `{"t": <ms>, "site": "<name>",
  "run_id"?: "<id>", "error": "<class>: <message>"}`.
  - The message is the exception's `message`; a non-`Error` value is
    `String(value)`.
  - Never a stack, prompt, answer or request.
- **Writing:** `debugLog(stateDir, site, error, run_id?)` opens with
  `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW`, mode `0600`.
  - It never throws (best effort).
  - Before an append that would pass 1 MiB, it renames `debug.log` to
    `debug.log.1`, replacing any older copy.
- **Sites, with fixed names:** `admission`, `refusal_record`,
  `meta_write`, `adapter`, `review_chain` and `follow_review`. Reported
  `backend_error` text stays in the run's `error` events; it isn't
  copied.
- **Command:**
  - `agent-mcp runs why <id>` prints the record's `state`, `reason`,
    `error` and `hint`; then every `error` and `warning` event, with its
    time; then the debug entries for that run.
  - `agent-mcp runs why --last [n]` (default 10) prints the newest
    debug entries first.
  - Plain text, with logged and event text through `displayText`
    (`src/project.ts:47`).
  - An unknown id with no entries prints `no record and no debug
    entries for this run` and exits 1.
- **Never through MCP:** no reply, resource, progress message or
  `doctor` line reads the log. Tool replies keep their fixed codes.

## Steps

1. **`src/debuglog.ts`** (new) and **`test/debuglog.test.ts`** (new).
   - `export function debugLog(stateDir: string, site: string, error: unknown, run_id?: string): Promise<void>`.
   - `export async function readDebugLog(stateDir: string): Promise<DebugEntry[]>`
     reads `debug.log.1` then `debug.log`, oldest first. It skips lines
     that don't parse, and returns `[]` when neither file exists.
   - `export const DEBUG_LOG_LIMIT = 1024 * 1024`.
   - **Tests:**
     - an entry's exact shape;
     - mode `0600`;
     - a symlinked `debug.log` is not followed: nothing is written
       through it, and the call doesn't throw;
     - rotation past the limit keeps exactly one `debug.log.1`;
     - a state directory that can't be written doesn't throw;
     - `readDebugLog` order and the skipping of bad lines.
   - → verify by `node --test test/debuglog.test.ts` and `npx tsc --noEmit`.
   - Traps:
     - use `fs/promises` `open` with numeric flags from `node:fs`
       `constants`, as `src/project.ts` does;
     - no new dependency;
     - no home path in tests (use `mkdtemp`).
2. **`src/runs.ts`, the six sites.** Each calls
   `void debugLog(this.stateDir, "<site>", error, run_id)`, or awaits
   it where the code already awaits. The run's outcome, reply and
   record don't change.
   - **`admission`:** the catch at 912–915, before
     `return { reason: "preflight_failed" }`, only for a
     non-`PolicyError`.
   - **`refusal_record`:** the catch at 940.
   - **`meta_write`:** the `.catch` in `advise()` at 1042.
   - **`adapter`:** the catch at 1093.
   - **`review_chain`:** the catch at 1253; bind the error.
   - **`follow_review`:** `followReview(run).catch(...)` at 1120.
   - **Tests** (`test/runs.test.ts`):
     - an adapter whose `start` throws `new Error("SENTINEL-ADAPTER")`
       writes an `adapter` entry with the run id;
     - an adapter whose `capabilities()` throws during admission gives
       `preflight_failed` and an `admission` entry;
     - the reply carries neither sentinel;
     - one test each for `refusal_record` and `review_chain`, through
       the existing fault-injection patterns in that file.
     - `meta_write` and `follow_review` are best-effort paths; if no
       existing hook reaches them, the Deviations section says so and
       code review covers them.
   - → verify by `node --test test/runs.test.ts`.
   - Traps:
     - `run_id` exists before admission completes; pass it;
     - never log `request` or `prompt`.
3. **`src/commands.ts`: `runs why`.**
   - Extend the `runs` action check at line 344 to accept `why`, and
     update its usage text.
   - `why <id>` uses `manage({ reconcileOnStart: false })`,
     `manager.get(id)`, `manager.result(id)`, and `manager.events(id,
     0, <large>)` filtered to `error` and `warning`. It then prints
     `readDebugLog(stateDir())` entries with that `run_id`.
   - `why --last [n]` prints the newest `n` entries.
   - Each text goes through `displayText`, one line per item, with an
     ISO time.
   - **Tests** (`test/cli.test.ts`):
     - a failed run with an `error` event and a debug entry prints all
       three parts;
     - a refused run with no record prints its debug entries;
     - control characters print escaped;
     - `--last 2` prints the newest two first;
     - an unknown id exits 1 with the fixed text.
   - → verify by `node --test test/cli.test.ts`.
   - Traps:
     - the command must not start a server or reconcile runs;
     - never print the prompt or `final.md`.
4. **No-leak test** (`test/server.test.ts`):
   - write a debug entry holding `SENTINEL-DEBUG` for a real run id;
   - read every run resource template for that id, plus `run_status`,
     `run_result`, `runs_list` and `agents_list`;
   - assert the sentinel is absent.
   - → verify by `node --test test/server.test.ts`.
5. **Docs:**
   - `docs/tools.md`: `runs why` in the CLI list near `runs show`;
   - `docs/security.md`: the debug log under "Output hygiene" (what it
     holds, `0600`, CLI only, the 2 MiB bound) and under "What is not
     protected" (exception text can name accounts or paths);
   - `CHANGELOG.md`: an Unreleased "Added" entry.
   - → verify by `npm run check`.
6. **Ship:**
   - **Before merge:**
     - `npm run check` and `nix build` pass;
     - diff reviews by Codex and agy, each fresh and read-only, given
       the plan path, the diff and the reviewer contract (agy gets the
       diff pasted);
     - a scratch check with the built package: point `XDG_STATE_HOME`
       at a scratch directory, force a `preflight_failed` (for
       example a config naming a backend binary that is a directory),
       and read its cause with `runs why --last`;
     - read a real failed run with `runs why <id>`;
     - the PR goes green.
   - **After merge:**
     - bump nixos_config and check the herdr patch;
     - build p620, razer and p510 (agent-mcp bumps are pre-approved);
     - announce on the bus, switch, and post "Done".
   - → verify by the scratch output and `systemctl --failed`.

## Tests

`npm run check` passes, and `nix build` succeeds. The red runs: step
1's tests fail without the module, step 2's site tests and step 3's CLI
tests fail on the base.

## Rollback

Revert the merge and bump nixos_config back. `debug.log` and
`debug.log.1` can be deleted at any time.

## Evidence

None yet.

## Deviations

None yet.
