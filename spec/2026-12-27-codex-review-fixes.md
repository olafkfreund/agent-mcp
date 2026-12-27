---
status: approved
issue: none
intent: intent/2026-12-27-codex-review-fixes.md
---

# Spec: fix what the Codex review of 0.3.0 found

## Design

Recovery (`src/runs.ts`, `src/orphans.ts`, `src/usage.ts`):

- **D1.** `reapOne()` reads the record again, now that the owner is known to be gone. A final or missing record gets no
  signal. A record of an earlier boot gets none either: its processes ended with that boot.
- **D2.** `taggedSessions()` reads the process identity before and after the environment and the leader, and takes the
  sample only when both are the same process.
- **D3.** `loggedUsage()` opens without blocking or following a link, and reads regular files only.

Worktrees (`src/worktrees.ts`, `src/worktree-patches.ts`):

- **D4.** Preview and confirm check the state directory itself as well as its patch folder.
- **D5.** The clean journal lists the links this confirm removes. Recovery puts back the missing ones and never replaces
  what is there. The field is optional, so older journals still parse.
- **D6.** Link targets are compared as bytes.

Children and credentials (`src/policy.ts`, `src/backends/`, `src/secrets.ts`, `src/commands.ts`):

- **D7.** A relative `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is resolved once, against the server's folder.
- **D8.** In agy's plan mode an image call has no exception: it is judged as in a read-only run.
- **D9.** A checkout whose path git prints on several lines is refused.
- **D10.** One to 16 spaces may follow `Basic` and `Bearer`.
- **D11.** An empty `--cwd`, `--read-dir` or `--image` is a usage error.

Bounds (`src/policy.ts`, `src/project-filter.ts`, `src/server.ts`, `src/label-transfer.ts`, `src/backends/codex.ts`):

- **D12.** The lock release uses `readLockOwner()`, which reads at most 1 KiB.
- **D13.** Worktree records are read 16 at a time.
- **D14.** A status poll takes its finish waiter back when it ends.
- **D15.** A label import streams its input; a line over the record limit is dropped while it is read, and counted.
- **D16.** The size check on an imported label uses the bytes the writer would append.
- **D17.** The ten newest labels are chosen by date; file order breaks ties.
- **D18.** After a Codex inspection ends, its group is signalled on Linux only, where its identity can be checked.

## Alternatives rejected

- D9, reading each path with its own git call: three processes per run for a path nobody uses.
- D18, another identity source on macOS: agent-mcp has none there, and a wrong signal is worse than a left helper.

## Risks

- D1 could leave a process of a crashed run alive if a boot id were wrong. Records without one keep today's path.
- D15 can stop halfway on a read error. Labels already added stay, and the import can be repeated.

## Verification

- O1: tests for D1 to D3. O2: tests for D4 to D6. O3: tests for D7 to D11.
- O4: tests for D14 and D15; D12, D13 and D18 by reading and the existing tests. O5: tests for D16 and D17.
