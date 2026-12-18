---
status: approved
issue: 192
tiers:
  1: "light — one test file, about 10 changed lines, checked by node --test and npm run check"
reviewers:
  - codex-diff  # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-18-192-offline-pins-reason.md
  - test/offline-pins.test.ts
dependencies: []
---

# Plan: the offline fetch test checks why the wrong-digest fetch failed

## Why

`test/offline-pins.test.ts` ("offline fetch extracts only after the archive digest matches") checks the
wrong-digest fetch only by its non-zero exit and a missing binary. Any failure satisfies both: in the Nix
build sandbox `curl` was missing, `scripts/offline-fetch.sh` exited 127, and that half of the test passed
without testing the digest check. The same false pass was fixed in the CI step by codex-diff r1 F1 of #177.

## Proposed outcome

- **O1.** The wrong-digest case passes only when the fetch failed on the digest: its stderr contains
  `did NOT match`, and the destination folder was never created.
- **O2.** A missing `curl` fails the test with a message naming `curl`, instead of passing half of it.

## Design

In the test, after the wrong-digest `fetchArchive`, assert `result.stderr` matches `/did NOT match/` and
`existsSync(dest)` is false (the script creates `dest` only after `sha256sum -c`). Before the first fetch,
check `curl --version` with `spawnSync`; if it fails, `assert.fail("offline-fetch.sh needs curl")`. A skip
was rejected: the Nix build now provides curl (nixos_config #3833), and a skip would hide a missing tool in
CI. No change to the script.

Risk: none outside the test; the script and CI job are unchanged.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 The wrong-digest case passes only on a digest failure | `node --test test/offline-pins.test.ts`, and a red run with `curl` hidden from `PATH` | pre-merge |
| O2 A missing curl fails with a message naming curl | the same red run: the test fails with `offline-fetch.sh needs curl` | pre-merge |

## Steps

1. test/offline-pins.test.ts:19-42: add the `curl` precheck, the `did NOT match` stderr assertion and the
   `existsSync(dest)` check → verify by `node --test test/offline-pins.test.ts`, then with `PATH` limited
   to a folder holding only `node`, `sh`, `tar` and `sha256sum` links (no curl) it must fail with the curl
   message; then `npm run check`.
   Deps: none
   Traps: the fetch script is `#!/bin/sh`, run directly by `spawnSync`; keep `sh`, `tar` and `sha256sum`
   on the red-run `PATH`.
   Skills: none

## Tests

- `node --test test/offline-pins.test.ts` → 2 pass.
- Red: the same with curl hidden → 1 fail, `offline-fetch.sh needs curl`.
- `npm run check` → exit 0.

## Rollback

Revert the commit; only the test changes.

## Deviations

None yet.

## Evidence

## Review triage
