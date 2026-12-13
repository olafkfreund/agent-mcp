---
status: approved
issue: 107
intent: intent/2026-12-13-107-shrink-credential-deny.md
---

# Spec: two deny rules per credential path instead of six

## Design

`claudeAdapter`'s `settings(spec)` (`src/backends/claude.ts:136-141`) writes, per credential path `p`:

```text
Read(//p)  Read(//p/**)  Edit(//p)  Edit(//p/**)  Write(//p)  Write(//p/**)
```

It will write:

```text
Read(//p)  Edit(//p)
```

That is 34 rules for the 17 defaults instead of 102. Each skill folder's deny rules go from four
(`Edit` and `Write`, both forms) to one, `Edit(//dir)`. The skill folders' `Read` allow rules stay as they are:
the probes below cover deny matching only. The `//` absolute form (#88) and the guard and tool-gate hooks are
unchanged.

Why this keeps the coverage. Probed on Claude 2.1.346 with `claude -p --permission-mode bypassPermissions
--setting-sources "" --settings <deny rules> --tools Read,Edit,Write`, in a scratch folder, with one rule per run:

| Probe | Rule | Call | Result |
| --- | --- | --- | --- |
| A | `Read(//f/**)` | Read file `f` | denied |
| B | `Read(//d)` | Read `d/secret` | denied |
| H | `Read(//d)` | Read `d/sub/deep/s` | denied |
| I | `Read(//d)` | Read sibling `dx/s` | allowed (no prefix overmatch) |
| G | `Read(//d)` | Write new `d/new2` | denied: "covered by a Read deny rule" |
| L | `Read(//f)` | Edit `f`, no prior read | denied: "covered by a Read deny rule" |
| C | `Edit(//d/**)` | Write new `d/new` | denied |
| D | `Edit(//f)` | Write `f` | denied |
| J | `Edit(//d)` | Write new `d/sub/deep/new` | denied |
| F | none | Read `f` | allowed (control) |

Claude's documentation says the same: a `Read` deny blocks the Edit and Write tools on that path, new files
included (Write since 2.1.228), but not NotebookEdit. An `Edit` rule covers every editing tool (Write,
NotebookEdit, MultiEdit). And `Write(path)` rules match nothing at all, so today's 34 `Write` rules already do
nothing.

`Read(//p)` covers reads, plus Glob and Grep as far as Claude applies Read rules to them, as today. `Edit(//p)`
covers NotebookEdit, which a `Read` rule doesn't. Together the two rules cover what the six do today. Bash
reads stay uncovered, as today (`partial`).

## Alternatives rejected

- **`Read(//p)` only (17 rules).** It covers Read, Edit and Write but not NotebookEdit. Adding one bare
  `NotebookEdit` deny (18 rules) would also block notebooks in the workspace for workers. That's a behaviour
  change, for about 16 rules' worth of tokens.
- **Keep both path forms.** `Read(//p)` already matches `p` and everything under it (probes B and H), so the
  `/**` copies double the count for nothing.
- **Directory-level rules (for example one `Read(//~/.config/**)`).** That would deny files children need, such
  as `~/.config` tools' own settings. It widens the deny and isn't wanted.
- **Leave plan mode off for reviews.** Plan mode is what keeps `review` and `ask` read-only. Out of scope.

## Risks

- A later Claude version could match `Read(//p)` differently for descendants. The version gate already refuses
  an unverified Claude version, and the live check in Verification is repeatable on each bump.
- The skill folders' `Read` allow rules aren't changed, so their readability is unchanged.
- Hosts: none directly. Every Claude run gets the smaller settings after the next release on p620 and razer.

## Verification

- O1:
  - `test/claude.test.ts`: the #88 test expects exactly `Read(//p)` and `Edit(//p)` per path, in that order, and
    for the defaults, two rules per default path.
  - The skill-folder test expects `Edit(//dir)` only.
  - Live, on p620: probes A, B, G, H, J and L above are repeated with the settings the adapter writes. A Claude
    run (a `kind: ask` through agent-mcp) is refused reading a default credential path that doesn't exist on the
    host, so a failed rule can't leak anything: the result is "denied", not "does not exist".
- O2: the same test counts the deny rules for the default list: 34, down from 102.
- O3: the #106 measurement is repeated with the run's real settings file before and after the change, with a
  one-word Haiku prompt, the lean read-only flags and plan mode. The input tokens of the first request (cache
  read plus creation plus uncached) are recorded for both.
