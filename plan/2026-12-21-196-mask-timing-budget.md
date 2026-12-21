---
status: approved
issue: 196
tiers:
  1: "light — one test file, two changed lines, checked by node --test and npm run check"
reviewers:
  - codex-diff  # diff review (team policy: a provider other than the implementer; the manager implements)
files:
  - plan/2026-12-21-196-mask-timing-budget.md
  - test/secrets.test.ts
dependencies: []
---

# Plan: the 5 MiB secret-masking timing tests allow 2000 ms

## Why

`test/secrets.test.ts:60` checks that each 5 MiB hard input to `maskSecrets` (near-miss JWT segments,
`-----BEGIN` lines with no END, long `sk-` and `AKIA` runs) masks in under 500 ms. The budget guards
against a super-linear (ReDoS-style) pattern. On razer, inside the Nix build of agent-mcp 77c480b, the
private_key case took 527 ms and failed the build, so razer could only be deployed by copying p620's
build (nixos_config#3849). On an idle p620 the same case takes about 195 ms (three runs: 196, 192,
194 ms), so the budget leaves under 3× headroom against a slower host or a loaded build sandbox. p510
is likely to hit the same failure.

## Proposed outcome

- **O1.** Each 5 MiB hard-input timing test passes when the masking takes up to 2000 ms, and still
  fails above it.
- **O2.** The agent-mcp Nix package builds on razer from source, without a copied build.

## Design

Raise the budget from 500 ms to 2000 ms in the one test loop (the title and the assertion). 2000 ms is
about 10× p620's slowest case and almost 4× razer's failing run. A super-linear pattern on 5 MiB costs
orders of magnitude more than that (a quadratic scan of 5 MiB is about 10^13 steps), so the test still
catches the regression it was written for.

This changes a number in #174's approved spec and plan (spec/2026-12-17-174-event-log-secret-mask.md,
Verification: "each 5 MB ... in under 500 ms"). Those files are records of #174 and stay as they are;
this plan is the newer decision.

Alternatives rejected:

- **Skip the timing tests inside the Nix build** (an env flag). The build is where a slower host
  would first meet a slow pattern; skipping it there hides it, and it adds a flag for one test.
- **Compare 5 MiB time with 1 MiB time (a ratio test).** Robust to host speed, but more code, and two
  short measurements are noisier than one long one. Not worth it while a flat budget has 10× room.
- **Retry the test on failure.** Hides a real slowdown and makes the build slower.

Risk: a pattern that becomes slower but stays linear (say 4×) would no longer fail. That is a
performance change, not the ReDoS this test exists for.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 Each 5 MiB timing test passes up to 2000 ms and fails above it | `node --test test/secrets.test.ts` passes; the title and assertion say 2000; `npm run check` | pre-merge |
| O2 The agent-mcp package builds on razer from source | at the next nixos_config bump, `nix build` of the agent-mcp derivation on razer exits 0 | post-merge |

## Steps

1. `test/secrets.test.ts:60` and `:66`: change `500` to `2000` in the test title and in
   `assert.ok(elapsed < 500, ...)` → verify by `node --test test/secrets.test.ts` and `npm run check`.
   Deps: none.
   Traps: `npm run check` takes about 10 minutes on p620 (leaked processes slow /proc scans).
   Skills: none.

## Post-merge

1. At the next nixos_config agent-mcp bump, build the agent-mcp derivation on razer itself (not copied
   from p620), check the exit code, and tick O2 on #196.

## Tests

- `node --test test/secrets.test.ts` → all pass.
- `npm run check` → exit 0.

## Rollback

Revert the commit; the budget returns to 500 ms.

## Deviations

None yet.

## Evidence

- 1: 837e969
- 1: `node --test test/secrets.test.ts` → pass 8, fail 0
- 1: `npm run check` → exit 0; tests 996, pass 995, fail 0
- O1: `node --test test/secrets.test.ts` → pass 8, fail 0; the four 5 MiB cases take 26-208 ms against the 2000 ms budget
- O1: `node redos.mjs` (a naive `-----BEGIN ...-----[\s\S]*?-----END \1-----` regex on the test's private_key fixture) → 64/128/256/512 KiB take 9/34/134/526 ms, quadratic; about 53 s at 5 MiB, over 2000 ms from about 1 MiB

## Review triage

- codex-diff r1: 2 findings
- codex-diff r1 F1 the plan does not show that 2000 ms still catches the super-linear regression the test guards => fixed (measured a naive BEGIN..END block regex on the test's fixture: quadratic, about 53 s at 5 MiB; recorded under Evidence O1)
- codex-diff r1 F2 `npm run check` result not recorded => fixed (`npm run check` → exit 0, 996 tests, 0 failed; recorded under Evidence 1)
