---
status: approved
issue: 33
author: olafkfreund
---

# Intent: Run housekeeping

## Problem

The run store only grows, a long answer is returned whole, and a caller can't
see what an `implement` run changed without opening the worktree.

1. **Nothing is ever pruned.** Every run leaves a directory under
   `~/.local/state/agent-mcp/runs/` (`meta.json`, `events.ndjson`,
   `final.md`). On p620 today: 530 directories, 22 MB, all from the last
   three days. The roadmap measured 414 a few hours earlier. Listing and
   `report` read every record, so they slow down as the store grows.
2. **Result text has no size limit.** `run_result`, `run_start`'s inline
   result and (since #30) a terminal `run_status` return `final_text` in
   full, in both structured content and the text fallback. A runaway
   answer fills the caller's context.
3. **The diff isn't available.** A finished `implement` run reports only
   `changed_files` (status and path), computed from two `git write-tree`
   snapshots (`src/runs.ts:199-215`, `src/policy.ts:232-234`). Those tree
   objects are unreferenced, so `git gc` eventually deletes them. To
   review the change, the caller must inspect the worktree itself, which
   may have moved on since.

## Proposed outcome

- Old finished runs are removed automatically after a configurable number
  of days. Runs that are queued, running or cancelling are never removed.
- A result's text in tool replies is capped at a configurable size, with
  `truncated: true` when it was cut. The full text is still kept on disk.
- A new resource `agent-mcp://runs/{id}/diff` returns the change an
  `implement` run made, as a unified diff.
- All three are visible in `docs/tools.md` and `docs/config.md`.

## Affected users and systems

- agent-mcp: `src/config.ts` (policy), `src/runs.ts` (store, result,
  snapshots), `src/server.ts` (resources, output schemas), the CLI if a
  prune command is added, and docs.
- Every client that reads results, and `agent-mcp runs` and `report`, which
  read the store.
- p620, razer and p510 after deploy. On first start, pruning would delete
  existing old runs.

## Constraints

- Never delete a run that isn't terminal, or a directory another server
  still owns (`owner`/`server_id`, shared store, `src/runs.ts`).
- Never follow symlinks or delete outside the runs directory.
- A diff can contain secrets from the worktree. Store it like the
  transcript (mode 0600, private run directory), and never put it in tool
  replies, only in the resource.
- Output hygiene (`docs/security.md` §10) still holds: truncation must not
  change what kinds of data a reply carries.
- Config is hot-reloaded (#29). New policy keys must reload like the rest,
  and an invalid value keeps the previous config.

## Open questions

1. **Retention default.** Suggestion: `retain_days: 30`, where `0` means
   keep forever.
2. **When pruning runs.** Suggestion: at server start and then once a day,
   plus an `agent-mcp runs prune` command for doing it by hand.
3. **The full text when the reply is truncated.** Suggestion: add an
   `agent-mcp://runs/{id}/final` resource next to `.../diff`. Otherwise a
   truncated answer can only be read from the file system.
4. **Diff: store it at run end, or compute it when asked?** Computing it
   from the two tree ids fails once `git gc` removes them. Suggestion:
   write `diff.patch` at the end of each `implement` run that changed
   files, capped at 1 MiB with a `truncated` marker.
5. **Size cap default.** Suggestion: `max_result_chars: 20000` per reply.
