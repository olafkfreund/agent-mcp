---
status: approved
issue: 162
intent: intent/2026-12-16-162-codex-deny-native-realpath.md
---

# Spec: Codex credential deny targets resolve paths the way the OS does

## Design

`denyTarget(path, hops)` in `src/backends/codex.ts:166-184` keeps its shape and its four outcomes. Only the
two lexical steps change:

1. **Existing path.** `realpathSync(path)` becomes `realpathSync.native(path)` (realpath(3): each link is
   followed before a later `..` is applied, as the OS does when Codex opens the file). The file-or-directory
   check is unchanged.
2. **Dangling link.** Today `denyTarget(resolve(dirname(path), link))`. `resolve` folds a `..` in `link` against
   the link's *unresolved* folder. New: resolve the link's folder first, then append the link text without
   normalising it, so the next `realpathSync.native` call applies its `..` the OS way:

   ```ts
   if (link !== undefined) {
     if (isAbsolute(link)) return denyTarget(link, hops + 1);
     const dir = denyTarget(dirname(path), hops + 1);
     return dir === undefined ? undefined : denyTarget(`${dir === "/" ? "" : dir}/${link}`, hops + 1);
   }
   ```

   (String concatenation on purpose: `join` and `resolve` normalise `..`.)
3. **Missing tail** (`join(real, basename(path))`, a path that does not exist and is not a link) is unchanged.
   The resolved prefix is already real, and `basename` is one component. If that component is `..` under a
   missing folder, the OS cannot resolve it today either. Folding it against the resolved prefix assumes the
   folder will be created as a plain directory, which is the same answer as now. This is a documented limit,
   not a change.

The doc comment above `denyTarget` gains one line: resolution is the OS's (`realpathSync.native`), so a link
target's `..` follows the link. `nativeTarget` (#147) is not reused: it fails on a dangling link, but a deny
target must still name the link's target, which may appear mid-run.

## Alternatives rejected

- **Reuse `nativeTarget`.** It returns `undefined` for a dangling link. That would drop a deny the code keeps
  today on purpose (#96: the target may be created mid-run).
- **Resolve once at config load.** Credential targets can change between runs (a link retargeted). The adapter
  already resolves per run, which is the right moment.
- **Deny both the lexical and the native path.** It would add a rule for a path the OS never opens, and it
  could deny an unrelated file that happens to sit at the lexical location.

## Risks

- A link chain that the JS realpath resolved and `.native` refuses: realpath(3) fails with ELOOP after the
  kernel's limit (40), close to the existing `hops > 40` guard. Either way the path is left out, as now.
- `realpathSync.native` error codes differ slightly from the JS version (for example ENOTDIR against ENOENT).
  The code treats every non-ENOENT error as "unreachable, leave out", as now. The existing #96 test covers
  the dangling, device and plain-link cases on both.
- Linux only; the sandbox is Linux only (bwrap). No host change beyond the next deploy on p620 and razer.

## Verification

- O1: a new test in `test/codex.test.ts`, next to the #96 test, with scratch folders `real/inner/`, a link
  `hop → real/inner` and a credential link `cred → hop/../secret`.
  - The OS resolves `cred` to `real/secret`. The old code resolved it to `<root>/secret`.
  - Case a: `real/secret` exists, and the profile denies `real/secret`.
  - Case b: `real/secret` is missing (a dangling link), and the profile still denies `real/secret`.
  - Both cases are red against the old code.
- O2: the existing #96 test is unchanged and passes: a plain symlink to its real file, a dangling link at its
  target, `/dev/null` left out. So are the profile tests at `test/codex.test.ts:349-352`.
- O3: `npm run check`; one live restricted Codex exec run on p620 (scratch state, scratch credential files,
  never a real credential's contents). Its credential list holds the `cred` link from O1, and the recorded
  argv shows the profile denying the native target.
