---
status: approved
issue: none (owner-approved deep dive 2026-12-25)
intent: intent/2026-12-25-deep-dive-server.md
---

# Spec: the MCP surface tells callers the truth, and tells it cheaply

Line numbers are at 5b0a273.

## Design

### Cancelled calls (O1)

`answer()` in `src/server.ts:449-505` serves every tool. When `ctx.mcpReq.signal.aborted` is set, it neither takes the queued
notices nor marks its runs as reported. The run of a cancelled `run_start` or `run_batch` **keeps running**: it is supervised,
bounded by its timeout, listed by `runs_list`, and its notice is delivered later. A cancel that arrives after the reply was
built can still lose a notice; the SDK gives no delivery receipt.

### Connection loss (O2)

`serve()` creates the `StdioServerTransport` itself and passes it to `serveStdio(..., { transport })`. `serveStdio` returns only
`{ close }` and sets the transport's `onclose` itself, so ours is chained after that call and then runs `stop()`, which is
already safe to call twice. No length limit on `prompt` or `message`: the SDK refuses a line over 10 MiB before any tool
validation runs, so a limit cannot name that case, and below it a limit would refuse prompts that work today (9 MiB does).
With the stop in place such a line ends the server and cancels its runs, as any lost connection does.

### Configuration tools (O3)

- `supportsForm()` follows the SDK: `elicitation.form` is set, or neither `form` nor `url` is.
- `refresh()` forgets the file identities when a load fails, so each later refresh tries again. An invalid file is then parsed
  again on each check, which is cheap; the log keeps its one line.
- `prepareConfigApply()` and the guided form answer `invalid_config` for a `ConfigError`. In `writeConfigPreview()` a file that
  broke just before the write is `target_changed`. Any other error stays `internal_error`.

### Held confirmations (O4)

On the older protocol a waiting call stays parked under its request id, as today. On the 2026-07-28 protocol a round is parked
under its `requestState` nonce and released when that nonce is verified. The guided `config_preview` round has no nonce there
and keeps nothing on the server, so a reconnect interrupts nothing and it is not counted.

### Records from a newer version (O5)

One new function takes the keys the output schema does not know out of a reply before it is returned. It uses the schema's own
`unrecognized_keys` issues, so it covers every nested object and needs no list of keys. It logs one fixed line, once per tool,
and the server tests fail on that line, so a developer who forgets a schema entry still sees it. A `runs_list` row that still does not fit, for example with an unknown state, is left out and
counted in the log, as unreadable records are (#224). The other tools read one run and keep their error in that case.

### Error replies (O6)

- `run_status`, `run_result`, `run_send` and `run_cancel` set `isError` for every failure that did not come from their handler:
  `internal_error`, `server_exiting` and a thrown `deadline_exceeded`. `state` stays `failed`, because the schema requires it;
  the docs say that with `isError` it describes the call, not the run.
- `run_start` gains `field` next to `invalid_request`: a top-level key of the request schema, never caller text. It comes
  from the schema issue, or from the rule that refused: the `PolicyError` carries it in `detail`, as a routing refusal carries
  `floor`. A cause that is not one input field, such as a credential location that does not resolve, carries none.
- `run_start` and `run_batch` gain `config_error: "invalid_config"` and a text hint, like `stale_server`.

### Polling (O7)

- `until: "terminal"` without `after_event` returns `events: []` and sets `after_event` to the number of lines in the log. With a
  cursor, `0` included, events come as before. This replaces the event rule of spec 2026-12-03-30 (section 1) for calls
  without a cursor.
- Consecutive `message_delta` entries become one entry with `n`. The cursor and the limit of 100 still count log lines.
- The default mode still wakes on `message_delta`. Spec 2026-12-03-30 protects callers that show progress between events.
- A poll ends 300 ms before the tool deadline.
- A batch carries `result` only when it is `done`. `run_result` gives one answer earlier. This replaces "a final member carries
  `result`" in spec 2026-12-04-36.

### Waiting for any run (O8)

`until: "any"` waits as `terminal` does, and also answers when a notice of another run arrives or is already queued. The
existing `finished` array names the run. Spec 2026-12-03-30 deferred this until `until` proved insufficient. It is for parallel
implement steps: `run_batch` covers only one prompt for review or ask, and today the end of a faster run shows up to 50 s late.
Only runs of the same server count. With two such calls at once, one gets the notice and the other
answers without it.

### Event log reads (O9)

`describe()` takes a tail (file position and counters) that belongs to one waiting tool call, so each tick reads only new
lines and no cache needs cleaning. `events()` reads in chunks that let other work run. `poll()` keeps reading from the start of
each call: it does not block, and a cache there saves only processor time.

### Finding runs (O10)

`runs_list` gains `cwd`, `backend`, `kind` and the state `active` (every unfinished state). `cwd` matches as `runs news` does: a
run inside the directory, or in a worktree made from it. The default limit stays 50.

### Size of a change (O11)

Results gain `diff_size: { added, deleted, bytes, cut? }`, from `git diff --shortstat` over the same two trees and the stored
`diff.patch`. It is stored at the top level of the record, where older servers ignore it. A failed count leaves it out.

### Guidance (O12, O13)

`McpServer` gets `instructions` of at most 700 characters. The delegate skill's resume note says to use the created
worktree's path as `cwd`.

## Alternatives rejected

- **Cancel the run of a cancelled `run_start`.** A client timeout would then kill paid work.
- **List the known keys in `summary()` and `toResult()`.** It misses the nested objects and must be kept up by hand.
- **Loose output schemas.** They would publish `additionalProperties` and let unchecked store data out.
- **Make `state` optional in the four failure replies.** It changes a required output field.
- **Work out the refused field in `start()` from the inputs that were given.** It repeats the rules in a second place and
  names the wrong field when two of them are present or the cause is not an input.
- **A length limit on `prompt` and `message`.** See "Connection loss".
- **Stop waking on streamed text by default.** See O7.
- **`run_send` with `how: "resume"`.** Plan 2026-12-22-202 rejected addressing a session by run id.
- **A lower default limit or a `before` cursor for `runs_list`.** The first changes existing callers; the filters make the
  second unnecessary.
- **Line counts per file.** `--numstat -z` has a different record shape for renames and binary files; the total is enough.
- **A shorter text copy of the answer.** A client that reads only text would lose the answer.

## Risks

- A forgotten schema entry no longer fails the reply. The server tests fail on the log line instead, unless a test seeds
  such a record on purpose.
- A server that now stops on a closed transport ends its runs, also after one request line over 10 MiB. That is the
  documented behaviour for a lost client.
- agy might handle `instructions` badly. It is checked after the merge (O13); the rollback is one line.
- Callers that read events from `until: "terminal"` without a cursor, or answers from a running batch, see less. Both are
  documented, and the bundled skills do not use them. In a running batch a failed member's classified hint and a refused
  member's `floor` also wait for `done`; `reason` is there at once.
- `tools/list` grows by about 1.5 KB of output schemas, from about 40 KB.
- The structure package later moves this code; the new functions are separate to make that easy.

## Verification

- O1: server test that cancels a waiting `run_start` and a waiting `run_status`
- O2: raw process test with a closed stdout and with an 11 MiB line
- O3: server tests on both protocols, with one injected read failure
- O4: server test of `agents_list` right after a confirmation on the 2026-07-28 protocol
- O5: server test over seeded records with extra keys at each level and an unknown state
- O6: server tests of a damaged record, each bare field and an invalid config
- O7: run manager and server tests of polls and batches
- O8: server test with a slow and a fast run
- O9: run manager test that changes the already read part of the log
- O10: run manager and server tests of each filter
- O11: run manager test of an implement run, with a small and a cut diff
- O12: server test of the instructions; the skill's length test
- O13: after the merge and before the release, agy lists all tools
