---
status: approved
issue: GHSA-hmgf-c569-hxf2 (private advisory)
intent: intent/2026-12-23-policy-hardening.md
---

# Spec: the owner's policy applies when it changes, and secrets stay out of the logs

Local only, like the intent: this branch must not be pushed to the public repository. Line numbers are at aa1f9b8.

## Design

### Approved decisions carried from the intent

- Tracked in a private GitHub security advisory.
- The owner's confirmation shows the new values of `guard_probe` and `coder_markers`; the settings stay allowed in patches.
- O1 ships first, on its own.

### How it ships

Two parts, each with its own plan and approval: **A** is O1, **B** is O2 to O9. Both are prepared in the advisory's temporary
private fork and become public when they are merged. CI does not run in such a fork, so the full local check is the evidence
before the merge, and CI runs on `main` right after it.

### Config reload (O1, part A)

`readMtimes()` in `serve()` (`src/server.ts:914-954`) returns a string for each file instead of a time:

- `dev:ino:size:mtime:ctime` of the file a link leads to. Two Nix store files have the same modification time, but not the
  same inode; the change time covers a reused inode.
- `missing` when there is no file, which is allowed for `config.json`.
- `null` for any other error, which gives `invalid_config` as today.

`fileIdentity()` in `src/binary.ts` is not used, because it reports a missing and an unreadable file alike.

### What the owner confirms (O2)

- `prepareConfigApply()` also returns the new values of every changed `guard_probe` and `coder_markers` entry, and only the
  names of removed ones. The confirmation form (`src/server.ts:718-724`) and the terminal prompt
  (`src/commands.ts:544-548`) show them. They are in no preview, tool reply, stored preview or log.
- The recorded guard result gets a hash of the command. A result without that hash, or with another one, counts as missing.

### Secrets in event logs (O3)

- **Names:** the assignment pattern accepts up to 64 letters, digits, `_` or `-` before its keyword, so `GITHUB_TOKEN=`,
  `"access_token":` and `dbPassword:` match. The value must still have 16 characters, so ordinary text is left alone.
- **Pieces:** streamed text is held back up to the last line break and masked line by line. An open private key block is held
  until its end, or 16 KiB. A line over 4 KiB is released up to its last space.
- **Order:** any other event, and the end of the run, releases what is held first. A cancelled or failed run therefore keeps
  its last words. A server that is killed can lose the held part of the log, at most 16 KiB; the answer file is not affected.

### Folders and the agy guard (O4, O5)

- `resolveReadDirs()` refuses `/proc`, `/sys` and anything below them, and any folder that lies on such a file system under
  another path.
- The guard for agy's shell commands splits the command line into words and resolves each relative word against the command's
  working directory. A word that leads to a credential path or below it is denied, and so is a working directory there.
- No fixture in this repository shows which field agy sends for that directory. The plan starts by recording one real
  request. Without the field, the run's own `cwd` is used.
- `docs/security.md` says plainly that this guard reads text: variables, links, `cd` within the command and programs that
  open files themselves pass it. It is a safety net, not a sandbox.

### Nesting depth through herdr (O6)

The herdr probe passes a random `AGENT_MCP_DEPTH` and requires it back. A wrapper that loses it fails the probe, so agent-mcp
starts the backend directly, as with any failed probe, and `doctor` names this cause. Results recorded before this change do
not count, so the wrapper is used again only after the next `doctor` run.

### Routing (O7)

- `pick()`, `next()` and the dry-run preview get a ladder without the pairs whose model the role does not allow. Floors keep
  using the full ladder. If nothing is left, the answer is the existing `no_rung`, and `reasons` lists the skipped rungs.
- `rungOf()`: a rung without an effort matches only a run without one. An explicit effort that no rung names is off the
  ladder. With a floor that means the existing refusal `off_ladder`; without one the run goes on without a rung.

### Patches that would not load (O8)

Before a preview is accepted, the exact text that would be written is read back with the loader's own parser, which refuses
`__proto__` at any depth. If that fails, the answer is `invalid_patch`.

### Verifying a new backend version (O9)

**What the version check protects:** that agent-mcp still understands this CLI version. For tool rules it stands in for "this
version enforces them", together with a minimum version for Claude. Today one successful turn of a role without rules already
grants that trust to every role.

**Proposal:** the probe runs as `explorer`, but without MCP servers and therefore without tool rules. Nothing is left
unenforced during the probe, a version becomes verifiable whatever the role's rules are, and the bar for trust stays exactly
what it is today.

**Decision for the owner:** this does not prove enforcement for a new version. The stricter choice is a probe with a small
test MCP server whose forbidden tool must be refused, for each backend. It is more work and costs a model turn per version.
Recommended: the proposal now, and the stricter probe as its own task if wanted.

## Alternatives rejected

- Hashing the config files at each check: correct, but it reads them every two seconds for nothing.
- Refusing `guard_probe` and `coder_markers` in patches: it removes a documented feature.
- Masking only the finished text: the log would hold the secret until the run ends.
- Parsing shell commands fully: a large parser that variables and scripts still get around.
- Exempting the probe from the tool-rules check: the probe would then run with rules that are perhaps not enforced.

## Risks

- **O2:** the new value passes through the MCP client that shows the form. A client could pass that on to the model.
- **O3:** the wider pattern can mask a harmless long value after a name such as `page_token`. Logs appear line by line.
- **O5:** more harmless commands may be denied, when a relative word happens to lead to a credential path.
- **O6:** hosts with herdr start backends directly after the update, until `doctor` has run once.
- **O7:** a run with an explicit effort can become `off_ladder` where it was accepted before.

## Verification

Temporary HOME and state directories, and made-up secrets only.

- O1: a link moved to another file with the same time and size applies at the next call; a removed file, an unreadable file
  and a broken one keep today's behaviour.
- O2: form and prompt show the new values and never the old ones; previews, replies, stored files and logs hold neither; a
  changed command is probed again.
- O3: prefixed names; each kind of secret split at every position; cancel, failure and timeout in the middle of a line; a
  text of 1 MiB without line breaks stays fast; ordinary prose is unchanged.
- O4: `/proc`, `/proc/self`, `/sys` and links to them are refused.
- O5: relative paths, `..` and a working directory in a credential folder are denied; common build commands are allowed.
- O6: wrappers that keep, drop and change the variable.
- O7: a disallowed model on the picked rung, on the next one and on all; explicit, missing and unknown efforts with a floor.
- O8: `__proto__` at the top, nested, and in an array: refused, and the file is unchanged.
- O9: with rules on `explorer`, a new version of a fake backend is verified; the probe starts no MCP server; a run with rules
  on a version below the minimum is still refused.

## Amendments after the plan review (2026-12-23)

Codex reviewed the plan. These points replace what the sections above say on the same subject:

- **O1:** the files are also checked, without the two-second pause, by every call that starts or continues a run.
- **O2, where values are:** the stored preview holds the patch, as today, because the terminal needs it to apply the change. It
  is a private file of the owner, like the config. The new values are printed only on an interactive terminal that can
  confirm, never on redirected output. The hash of the guard command is compared everywhere the recorded result is used: at
  admission, in `agents_list` and in `doctor`.
- **O3, how text is held back:** streamed text is released up to the last line break that does not follow a label waiting for
  its value. Without such a break, 16 KiB are kept back once 32 KiB are held, because no recognised secret other than a
  private key is longer. Events that can arrive in the middle of a message, such as usage, pass by without releasing it. A
  killed server can lose at most 32 KiB of the log.
- **O6:** results recorded before this change are dropped for all backends at the first new record.
- **O8:** the project overlay is read with the loader's parser too.
- **O9:** the probe has no allowed MCP server. agy may still start servers from its own settings, as in every run without
  MCP; their tools are denied.
