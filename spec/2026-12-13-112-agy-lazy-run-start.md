---
status: approved
issue: 112
intent: intent/2026-12-13-112-agy-lazy-run-start.md
---

# Spec: agy sessions can start agent-mcp runs again

The intent is approved with its proposed answers: a re-install removes `eager` from an existing `run_start`
entry, and agy's eager size limit is not investigated.

## Design

### `src/install.ts`

Two lists replace the single `eagerTools` (line 16):

- `agyTools`: the six tools, in today's order. It builds the `--allow-tools` rules (line 218), so
  `mcp(agent-mcp/run_start)` stays (O2).
- `eagerTools`: `agyTools` without `run_start`, with a one-line comment giving the reason: agy 1.5.29 drops an
  eager `run_start` and reaches a lazy one through `call_mcp_tool` (#112).

`agyEntry.tools` is built from `eagerTools`, so a new entry has five tools and no `run_start` key.

The merge at line 214 keeps the user's other tool entries and drops only `eager` from `run_start`:

```ts
const tools = { ...current?.tools, ...agyEntry.tools };
const runStart = tools.run_start;
if (isObject(runStart) && Object.hasOwn(runStart, "eager")) {
  const { eager: _dropped, ...rest } = runStart;
  // Replacing the value keeps the key's position; the key goes only when nothing else is left.
  if (Object.keys(rest).length) tools.run_start = rest;
  else delete tools.run_start;
}
```

A `run_start` entry without `eager` is left untouched, so a config already in the new shape is never rewritten.

`run_start: { eager: true }` disappears; `run_start: { eager: true, other: 1 }` becomes `{ other: 1 }`, and
key order elsewhere is unchanged. A `run_start` value that isn't an object is refused, like the other shape
checks before it (`expect(servers, …)`), so install never writes over something it doesn't understand.

A config already in the new shape gives `before === after`, so install reports "already up to date" (O1).

### Tests (`test/cli.test.ts`)

The test at line 913 changes:

- the written keys are the five eager tools, in order, and `tools.run_start` is absent (replaces line 936);
- a new case seeds `mcp_config.json` with today's six-tool entry plus `run_start: { eager: true, note: "x" }`
  and another tool entry `custom: { eager: true }`, runs `install agy --yes`, and expects `run_start` to be
  `{ note: "x" }`, `custom` kept, and the other five unchanged; a second run reports "already up to date";
- the existing `--allow-tools` assertions stay: seven rules, `mcp(agent-mcp/run_start)` among them (O2).

The refusal list at line 904 gets `{ "agent-mcp": { tools: { run_start: 1 } } }`.

### Docs and changelog

- `docs/install.md`: the `<!-- output: agy --allow-tools -->` block is regenerated from
  `agent-mcp install agy --allow-tools --print` (`test/package.test.ts:105` checks it). The paragraph after it
  gets one sentence: `run_start` is left lazy because agy drops it when eager; agy loads it on first use (O3).
- `CHANGELOG.md`, under Unreleased: "Fixed: `agent-mcp install agy` no longer marks `run_start` eager, and
  removes that setting from an existing entry; agy dropped the tool when it was eager (#112)."

### nixos_config

Not changed here. After the release, the nixos_config session mirrors the change in its agy entry for O4. I send
it the merged commit and the new entry shape.

## Alternatives rejected

- **Shrink `run_start` until agy accepts it eagerly.** A 963-byte version was dropped too, and the limit is
  unknown and may change between agy versions.
- **Only stop adding `eager`.** Existing installs, including the ones on the owner's machines, would keep the
  broken entry until edited by hand.
- **Remove every `eager` setting.** The other five tools work eagerly, and eager tools save agy a
  `call_mcp_tool` round trip.

## Risks

- A future agy version drops lazy tools or changes the `tools` format: `run_start` would then be unreachable.
  O4's live check and the existing agy probe catch it.
- A user who set `run_start` eager on purpose loses that setting on re-install. Accepted: it doesn't work in
  agy 1.5.29.
- The docs output check fails if the docs block isn't regenerated exactly; the test shows the diff.

## Verification

- O1: `node --test test/cli.test.ts`: the new entry has no `run_start`; the seeded entry loses only `eager`;
  the second run is "already up to date".
- O2: the same test: `--allow-tools` writes seven rules including `mcp(agent-mcp/run_start)`.
- O3: `node --test test/package.test.ts`: the documented output equals what install prints; reading the
  paragraph confirms the reason is stated.
- O4 (post-merge): after the release and nixos_config's change, an agy session on p620 calls `run_start` for
  a small `ask` run and gets its result; the run id and answer go in the issue checklist.
