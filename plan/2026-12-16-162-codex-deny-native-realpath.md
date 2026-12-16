---
status: draft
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
- `nativeTarget` is not reused, because it fails on a dangling link.

## Done when

| Outcome | Proven by | When |
|---|---|---|
| O1 denied where the OS resolves it, through a link whose target has `..` after another link | new test, cases a and b, red before | pre-merge |
| O2 existing deny cases unchanged | #96 test and profile tests at `test/codex.test.ts:349-352` | pre-merge |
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
         const dir = denyTarget(dirname(path), hops + 1);
         return dir === undefined ? undefined : denyTarget(`${dir === "/" ? "" : dir}/${link}`, hops + 1);
       }
       ```

     - Add one doc-comment line: the OS's resolution (`realpathSync.native`), so a link target's `..` follows the
       link. Import `isAbsolute` if it is not already imported.
   - Test, next to the #96 test (`test/codex.test.ts:654`), name containing `#162`:
     - Layout in `fake.cwd`: folder `real/inner/`, link `hop → real/inner`, link `cred → hop/../secret`.
     - Case a: create `real/secret`. Case b: no `real/secret` (dangling).
     - For each case, start an implement run with `sandbox: "workspace-write"` and
       `credential_paths: [join(fake.cwd, "cred")]`. Read the profile's `filesystem` keys from the launch argv,
       as the #96 test does.
     - Assert the keys equal `[realpath(join(fake.cwd, "real", "secret"))]` (case b: the realpath of `real`,
       plus `/secret`), and that `join(fake.cwd, "secret")` is not among them.
   - Red: `git diff -- src > p; git checkout -q -- src; node --test --test-name-pattern="#162" test/codex.test.ts;
     git apply p` must fail both cases.
   → verify by `node --test --test-name-pattern="#162|#96" test/codex.test.ts` (all pass) and `npm run check`.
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
   - Record the run id and whether the argv's `permissions.agent-mcp` profile denies `<scratch>/real/secret`
     and not `<scratch>/secret`. Do not print other paths from the argv.
   → verify by the recorded argv check.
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

- `node --test --test-name-pattern="#162|#96" test/codex.test.ts` → all pass; the #162 cases fail on the old
  src.
- `npm run check` → all pass, none skipped.

## Rollback

Revert the PR's squash commit; `denyTarget` returns to the JS realpath.

## Deviations

None yet.

## Evidence

## Review triage
