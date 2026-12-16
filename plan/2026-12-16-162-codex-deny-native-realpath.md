---
status: approved
issue: 162
spec: spec/2026-12-16-162-codex-deny-native-realpath.md
tiers:
  1: "heavy — security: where the sandbox denies credential paths; a red test proves the miss"
  2: "heavy — security: live sandbox profile on p620, the only check against the real Codex"
  3: "light — doc comment and changelog"
reviewers:
  - codex-plan  # plan review (team policy)
  - codex-diff  # diff review: the manager (Claude) implements; Codex did not
files:
  - plan/2026-12-16-162-codex-deny-native-realpath.md
  - src/backends/codex.ts     # denyTarget
  - test/codex.test.ts
  - CHANGELOG.md
dependencies: []
---

# Plan: Codex credential deny targets resolve paths the way the OS does

Approved decisions (spec):

- `denyTarget` (`src/backends/codex.ts:166-184`) keeps its four outcomes: an existing file or folder at its
  real path; an absent path under its resolved ancestors; a dangling link at its target; a loop, an
  unreachable path or a device left out.
- Only two lexical steps change:
  - the existing-path step uses `realpathSync.native` instead of `realpathSync`;
  - the dangling-link step resolves the link's folder through `denyTarget` first, then appends the link text by
    string concatenation, not `join` or `resolve`, so the next `.native` call applies its `..` the OS way.
- An absolute link target recurses directly.
- The missing-tail step (`join(real, basename(path))`) is unchanged; a `..` under a missing folder keeps today's
  answer (a documented limit).
- On entry, trailing slashes are stripped and an all-slashes path stays `/` (`path.replace(/\/+$/, "") || "/"`;
  a JavaScript `$` without `m` is the end of the input, so a name ending in a newline is covered), so a link text
  ending in `/` is read as the link itself.
- `hops` counts only links followed (link-target recursion); the `dirname` walks keep `hops`, since they
  shorten the path. More than 40 missing components no longer drop the deny rule.
- `nativeTarget` is not reused, because it fails on a dangling link.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 denied where the OS resolves it, through a link whose target has `..` after another link | new test, cases a and b, red before | pre-merge |
| O2 existing deny cases unchanged; a trailing-slash link and a deep missing path are denied | #96 test; profile tests at `test/codex.test.ts:349-352`; the new cases c and d | pre-merge |
| O3 check passes; live profile on p620 denies the native target | `npm run check`; step 2 argv | pre-merge |

## Steps

1. `src/backends/codex.ts:166-184` and `test/codex.test.ts`.
   - Code:
     - `realpathSync(path)` becomes `realpathSync.native(path)`.
     - The `if (link !== undefined)` line becomes:

       ```ts
       if (link !== undefined) {
         if (isAbsolute(link)) return denyTarget(link, hops + 1);
         // Not join/resolve: they fold the link's `..` before the OS follows the links in front of it (#162).
         const dir = denyTarget(dirname(path), hops);
         return dir === undefined ? undefined : denyTarget(`${dir === "/" ? "" : dir}/${link}`, hops + 1);
       }
       ```

     - First line of the body: `path = path.replace(/\/+$/, "") || "/";` (Linux follows a final link before a
       trailing `/`).
     - `hops + 1` only on the two link-target recursions (`denyTarget(link, …)` and the concatenated path); the
       two `dirname` recursions pass `hops` unchanged.
     - Add doc-comment lines: the OS's resolution (`realpathSync.native`), so a link target's `..` follows the
       link; `hops` counts links. Import `isAbsolute` if it is not already imported.
   - Test, next to the #96 test (`test/codex.test.ts:654`), name containing `#162`:
     - Layout in `fake.cwd`: folder `real/inner/`, link `hop → real/inner`, link `cred → hop/../secret`.
     - Case a: create `real/secret`. Case b: no `real/secret` (dangling).
     - Case c: links `cred2 → alias/` and `alias → future`, with no `future`.
     - Case d: a path 41 missing components deep under `fake.cwd` (`a1/a2/…/a41`).
     - Each case is its own `test()` or `t.test()`, so each reports separately. Let `root` be
       `await realpath(fake.cwd)`.
     - For each case, start an implement run with `sandbox: "workspace-write"` and that case's single credential
       path. Read the profile's `filesystem` keys from the launch argv, as the #96 test does, and assert they
       equal exactly the expected list:

       | Case | `credential_paths` | Expected keys |
       |---|---|---|
       | a | `fake.cwd/cred`, `real/secret` present | `root/real/secret` |
       | b | `fake.cwd/cred`, `real/secret` absent | `root/real/secret` |
       | c | `fake.cwd/cred2` | `root/future` |
       | d | `fake.cwd/a1/…/a41` | `root/a1/…/a41` |

       In a and b, also assert that `root/secret` is not a key.
   - Red first: write the tests, then run `node --test --test-name-pattern="#162" test/codex.test.ts` before
     editing `src`.
     - Cases a, b and d must each fail on their assertion; record each failure.
     - Case c passes before (the old `resolve` dropped the slash); it guards the new code.
     - Then edit `src`.
   → verify by `node --test --test-name-pattern="#162|#96" test/codex.test.ts` (all pass, cases a-d included)
   and `npm run check`.
   Deps: none
   Traps:
   - Use string concatenation as above; any `join` or `resolve` on the link text brings the bug back.
   - The test reads only scratch files under `fake.cwd`, never a real credential.
   - Keep `hops` on every recursion.
   Skills: none
2. Live, on p620 (scratch state and config under the session scratchpad; no deploy):
   - Build the same `real/inner`, `hop` and `cred` layout in a scratch folder, with `real/secret` an empty file.
   - In a scratch `XDG_CONFIG_HOME` config, set `policy.credential_paths: [<scratch>/cred]` and
     `policy.extra_credential_paths: []`.
   - Set `backends.codex.binary` to an argv-recording wrapper (as in #148 step 7) and `profile_mode: "exec"`.
   - Run one `node src/cli.ts run --backend codex --kind ask --role reviewer --effort low --prompt "Reply with
     exactly: ok"` in a linked scratch worktree.
   - Record the run id and its terminal state, which must be `succeeded`: the wrapper logs argv before Codex
     runs, so the argv alone does not show Codex accepted the profile.
   - From that run's exec argv, record whether the `permissions.agent-mcp` profile denies
     `<scratch>/real/secret` and not `<scratch>/secret`. Do not print other paths from the argv.
   → verify by the run's `succeeded` state and the recorded argv check, for the same run id.
   Deps: 1
   Traps:
   - Never put a real credential path in the scratch config.
   - Never read `~/.codex/auth.json`; the live run uses the real `CODEX_HOME` unchanged.
   Skills: none
3. `CHANGELOG.md` under Unreleased: `- Security: Codex credential deny targets follow symlinks the way the OS
   does, so a link whose target holds `..` after another link is denied at its real location (#162).`
   → verify by `grep -n "#162" CHANGELOG.md`.
   Deps: 1
   Traps: none
   Skills: none

## Post-merge

1. Deploy with the next nixos_config bump on p620 and razer (owner's OK).

## Tests

- `node --test --test-name-pattern="#162|#96" test/codex.test.ts` → all pass. On the old src, cases a, b and d
  fail and case c passes.
- `npm run check` → all pass, none skipped.

## Rollback

Revert the PR's squash commit; `denyTarget` returns to the JS realpath.

## Deviations

- Not a code deviation, recorded for review: with the approved trailing-slash strip, a configured credential
  path that names a regular file with a trailing `/` (`~/.npmrc/`) is now denied at the file. Before, Linux's
  ENOTDIR left it out of the profile. This widens the deny list only, toward what the owner configured.

## Evidence
- 1 red: `node --test --test-name-pattern="#162" test/codex.test.ts` (old src) → 3 fail, 1 pass: a and b denied `<cwd>/secret` instead of `<cwd>/real/secret`; d denied nothing; c passed
- 1: `node --test --test-name-pattern="#162|#96" test/codex.test.ts` → 5 pass, 0 fail
- 1: case c with the trailing-slash strip removed → `node --test --test-name-pattern="#162 case c" test/codex.test.ts` → 1 fail (the guard works)
- O1: `node --test --test-name-pattern="#162 case" test/codex.test.ts` → cases a and b deny `<root>/real/secret`, not `<root>/secret`
- O2: `node --test --test-name-pattern="#162|#96" test/codex.test.ts` → the #96 test and cases c and d pass
- 1: `npm run check` → 788 pass, 0 fail, 0 skipped
- 2: live on p620, scratch state, config and credential layout (no real credential): run e7ee60f2, Codex exec ask → `succeeded`; its exec argv's `permissions.agent-mcp` profile denies one path, `<scratch>/f/real/secret`, and not `<scratch>/f/secret`
- O3: run e7ee60f2 → `succeeded`, profile denies the native target only
- 3: `grep -n "#162" CHANGELOG.md` → 6:  after another link is denied at its real location (#162).

## Review triage
- codex-plan r1: 3 findings
- codex-plan r1 F1 [blocker] a link whose text ends in `/` (`cred → alias/`, `alias → future` dangling) would be denied at `alias`, not `future`: Linux follows a final link before a trailing slash => fixed (spec amended: strip trailing slashes on entry; case c)
- codex-plan r1 F2 the 40-hop guard also counts missing components, so a deep missing path got no deny rule => fixed (spec amended: hops count links only; case d)
- codex-plan r1 F3 the red command's exit status was masked by `git apply`, and it checked out all of src => fixed (tests written and run red before editing src, one test per case)
- codex-plan r2: 4 findings
- codex-plan r2 F1 [blocker] case c cannot be red: the old `resolve` also dropped the trailing slash => fixed (spec and plan: case c is a regression guard, green before and after)
- codex-plan r2 F2 [blocker] the strip regex `(?<=.)\/+$` misses a name ending in a newline => fixed (`replace(/\/+$/, "") || "/"`)
- codex-plan r2 F3 [blocker] cases c and d reused case a's input and expected key => fixed (a per-case table of inputs and exact expected keys)
- codex-plan r2 F4 both code snippets still passed `hops + 1` on the `dirname` walk => fixed (`hops` unchanged in spec and plan)
- codex-plan r3: 2 findings
- codex-plan r3 F1 [blocker] the live check could pass with Codex rejecting the profile: the wrapper logs argv before Codex runs => fixed (step 2 requires the same run id to end `succeeded`)
- codex-plan r3 F2 `## Tests` still said every #162 case fails on the old src => fixed (a, b, d red; c green)
- codex-diff r1: 1 finding
- codex-diff r1 F1 a configured file path with a trailing `/` (Linux: ENOTDIR, left out before) is now denied at the file => rejected: the approved spec strips on entry because "must be a directory" adds nothing for a deny target; the change only widens the deny list toward the configured credential (fail-safe); noted in Deviations
