---
status: approved
issue: 35
intent: intent/2026-12-04-35-review-chains.md
---

# Spec: Review chains after implement

Decisions from intent review (all suggestions accepted):

1. One reviewer backend, `review_by: "<backend>"`.
2. The reviewer's backend must differ from the implementer's.
3. One round, no automatic fixing.
4. The reviewer gets the `implement` prompt, the stored diff and a fixed
   reviewer contract; no implementer output.
5. No Claude plugin Stop-hook here (#37).
6. A failed review leaves the `implement` verdict unchanged.

## Design

### 1. Input

`runRequestSchema` (`src/runs.ts:28`) gains `review_by: name.optional()`.
In `RunManager.prepare` (`src/runs.ts:393`), before the version gate, so a
mistake costs no model turn:

| Reason | When |
|---|---|
| `review_unsupported` | `review_by` with a kind other than `implement` |
| `review_same_backend` | `review_by` equals `backend` |
| `review_backend_unavailable` | `review_by` names no adapter, or a backend with `enabled: false` |

Fixed text, no echo of the input. The reviewer's version gate and guards are
not checked here: they run when the review starts (section 3), against the
binary that will actually run.

`meta.request` records `review_by`.

### 2. A new non-terminal state: `reviewing`

The intent's "one `run_start` plus one wait" needs the `implement` run to
stay unfinished while its review runs. Otherwise `run_status` with
`until: "terminal"` (#30) returns as soon as the implementer stops, and the
caller has to wait a second time.

So `RunState` gains `reviewing`, between `running` and the terminal states:

- `finish()` (`src/runs.ts:642`) computes and stores the `implement` verdict,
  diff and result exactly as today. If a review starts (section 3), the
  persisted `state` is `reviewing` and `meta.verdict` already holds the
  `implement` verdict. Otherwise the state is the verdict's, as today.
- When the review run ends, the `implement` run's state becomes its own
  verdict's status (`succeeded`), and `meta.review` gets the review's
  outcome (section 4). The `implement` verdict itself never changes.
- `terminal()`, the server's `state` enum (`src/server.ts:30`) and the
  unfinished lists at `src/server.ts:398` and `:413` include `reviewing`
  as non-terminal.
- The worktree lock is held until the review ends, so no other `implement`
  can change the tree the reviewer is reading. `run.release` moves from
  `finish()` to the end of the review.
- `run_cancel` on a `reviewing` run cancels the review; the `implement` run
  then ends with its verdict and a cancelled review.
- `run_send` on a `reviewing` run answers `run_finished`: the implementer is
  done.
- **Reconcile** (`src/runs.ts:1048`): a `reviewing` record whose owner is
  gone ends with its stored verdict's status, not `failed`, and its review
  as `{ state: "failed", reason: "server_exited" }`. The review run itself
  is reconciled like any run.

### 3. Starting the review

At the end of `finish()`, when `review_by` is set:

- **Skip** when the `implement` verdict isn't `succeeded` or there is no
  stored diff (`has_diff`). The run ends as today, with
  `review: { state: "skipped", reason: "implement_not_succeeded" | "no_diff" }`.
- Otherwise call `this.prepare()` with:
  - `backend: review_by`, `kind: "review"`, `role: "reviewer"`;
  - `cwd`: the `implement` run's resolved `cwd` (the worktree), so the
    reviewer can read surrounding code;
  - `timeout_s`: the policy default;
  - `prompt`: section 5.

  `prepare` runs every normal check: depth (the server's own depth, so the
  review adds no delegation level), version gate, guards, the read-only
  verdict. The review waits in the same queue and counts against
  `max_concurrent_runs`.
- A refused review (for example `backend_unverified`) ends the `implement`
  run at once with `review: { run_id, state: "failed", reason }`.
- The review's `meta` records `review_of: <implement run_id>`, so
  `runs_list` shows the link both ways.

### 4. Result

`toResult` (`src/runs.ts:834`) and the `runResult` output schema gain:

```json
"review": {
  "run_id": "…", "backend": "codex", "state": "succeeded",
  "reason": "…", "final_text": "…", "truncated": true
}
```

- `final_text` is the reviewer's answer, cut at `policy.max_result_chars`
  like any result; `truncated` and `run_result` on the review's `run_id` give
  the rest.
- `run_id`, `backend` and `final_text` are absent for a skipped review.
- `run_start`'s immediate reply and `run_status` carry the state
  (`reviewing`) and, once known, `review.run_id`.

### 5. The reviewer's prompt

A new `reviewPrompt(task, diff, files)` in `src/roles.ts`, next to
`roleContract`. Its fixed text:

- You review a change another agent made for the task below. The diff is
  the change; the working directory holds the rest of the code.
- Check the diff against the task: bugs, missing pieces, security, tests.
- For each finding give severity (`important`, `nit`), file and line, what
  is wrong and a concrete failure scenario. Say what you could not check.
- Your findings are advice; they approve nothing. Do not modify anything.

Then the `implement` prompt under `## Task`, the changed file list and the
diff under `## Diff` in a fenced block.

Size: the diff is cut at 96 KiB and the task at 16 KiB, with a note that
says so; the reviewer reads the changed files for the rest. agy takes the
prompt as one argument, and Linux caps a single argument at 128 KiB.

The reviewer never sees the implementer's `final_text`, events or session.

### 6. Schema budget

`run_start`'s description plus input schema is 988 of the 1000 bytes agy
accepts (#17, `test/server.test.ts:199`). `review_by` publishes as
`{"type":"string"}` (+30 bytes; `prepare` still checks it). To pay for it:

- the description becomes `Start a subagent run; waits up to wait_s for its
  result.` (−14);
- `resume_session` publishes as `{"type":"string"}` without `minLength`
  (−14); `runRequestSchema` still requires it non-empty.

That gives 990 bytes. The existing test is the check, and the fixture
(`test/fixtures/tool-input-schemas.json`) is regenerated.

### 7. Docs and skills

- `docs/tools.md`: `review_by`, the three refusals, the `reviewing` state
  and the `review` result field.
- `docs/security.md`: the reviewer is read-only, sees the diff and task
  only, and runs under the normal gate and guards.
- `skills/agent-mcp-delegate/SKILL.md`: pass `review_by` with a provider
  other than the implementer's instead of a manual diff review.
- `CHANGELOG.md`.
- The `handoff` skill in nixos_config follows in the deploy PR.

## Alternatives rejected

- **Leaving the `implement` run terminal and linking the review.** Needs a
  second wait on the review's `run_id`; misses the intent's one-wait
  outcome.
- **Codex's native `review_target: "uncommitted"`.** It drops the prompt
  (#32), so the reviewer would never see the task, and it works for Codex
  only.
- **Giving the reviewer only a path to the diff resource.** Backends can't
  read `agent-mcp://` resources; the diff has to be in the prompt.
- **Structured findings through `output_schema`.** Useful for the council
  (#36), where findings are merged. One reviewer's prose is enough here,
  and it avoids per-backend schema quirks.
- **Releasing the worktree lock when the implementer stops.** Another
  `implement` could then change files the reviewer is reading.

## Risks

- **Quota.** Each chained review spends a second provider's turn. Opt-in
  only.
- **Longer runs.** An `implement` run now ends after its review. Callers
  that poll with `until: "terminal"` simply wait longer; callers that
  hard-code the old non-terminal list see the new `reviewing` state. The
  bundled skills and the server's own lists are updated.
- **A reviewer that hangs** holds the worktree lock until its timeout.
  `run_cancel` on the `implement` run frees it.
- **Truncated diffs.** A change over 96 KiB is reviewed partly from the
  files; the note tells the reviewer.
- **Server restart mid-review.** Reconcile ends the `implement` run with
  its own verdict, so the change is never reported as failed.
- **Hosts:** p620, razer and p510 after deploy. Nothing changes for a
  caller that doesn't pass `review_by`.

## Verification

- `npm run check` with new tests (fake backends):
  - `implement` with `review_by` succeeds → state `reviewing`, then
    `succeeded`, with `review.state: "succeeded"` and the reviewer's text;
    the reviewer's prompt holds the task and the diff, not the
    implementer's answer;
  - the three refusals, each before any backend starts;
  - `implement` fails → `review.state: "skipped"`; no review run;
  - the reviewer is refused, fails, times out or changes a file → the
    `implement` verdict stays `succeeded`, `review` carries the reason;
  - `run_cancel` while `reviewing` cancels the review and ends the
    `implement` run with its verdict;
  - the lock is held until the review ends;
  - reconcile of a `reviewing` record with a dead owner;
  - a diff over 96 KiB is cut with the note;
  - the schema budget test and the regenerated fixture.
- `nix build`.
- Live on p620 after deploy: an `implement` on Claude with
  `review_by: "codex"` in a scratch worktree; one `run_status` with
  `until: "terminal"` returns both. The roadmap metric: tool calls per
  delegated review, from 5+ to 2.
