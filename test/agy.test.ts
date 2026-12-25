import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agyAdapter } from "../src/backends/agy.ts";
import { UnsupportedError, type Adapter, type RunEvent, type RunHandle, type RunSpec } from "../src/backends/types.ts";
import { configSchema } from "../src/config.ts";
import { RunManager } from "../src/runs.ts";
import { fakeAdapter, fakeBackend } from "./fake-adapter.ts";

const ndjson = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const fixture = (name: string) => ndjson<any>(readFileSync(new URL(`fixtures/agy/${name}.ndjson`, import.meta.url), "utf8"));
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const answer = (response: string, extra: object = {}) =>
  ({ event: "result", result: { status: "SUCCESS", response, ...extra } });

async function harness(
  t: TestContext,
  records: object[] = fixture("ask"),
  { fakeFlags = [], role = {} }: { fakeFlags?: string[]; role?: object } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-agy-"));
  const handles: RunHandle[] = [];
  t.after(async () => {
    await Promise.all(handles.map((handle) => handle.cancel()));
    await rm(cwd, { force: true, recursive: true });
  });
  const binary = join(cwd, "agy");
  const trace = join(cwd, "fixture.ndjson");
  await writeFile(trace, records.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const args = ["--capture", cwd, "--agy", trace, ...fakeFlags];
  await writeFile(binary, `#!/bin/sh\nprintf %s "$AGY_WORKTREE" > ${quote(join(cwd, "worktree"))}\nexport FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}\nexec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"\n`,
    { mode: 0o700 });
  const config = configSchema.parse({
    // The stream-json fixtures here exercise the print transport (#87).
    backends: { agy: { binary, transport: "print" } },
    roles: { worker: { agy: { model: "fake-model", ...role } } },
  });
  const adapter = agyAdapter(config);
  const spec: RunSpec = {
    kind: "ask", cwd, runDir: cwd, prompt: "Test prompt", model: "fake-model", role: "worker", mode: "plan",
    timeout_s: 7, env: { PATH: process.env.PATH ?? "", HOME: cwd, AGENT_MCP_DEPTH: "1" },
    child_mcp: ["allowed"], depth: 1,
  };
  const events: RunEvent[] = [];
  const read = (name: string) => readFile(join(cwd, name), "utf8");
  return {
    adapter, spec, cwd, events, read,
    exists: (name: string) => existsSync(join(cwd, name)),
    /** The argv of each agent run, without the discovery calls. */
    async runs() { return ndjson<string[]>(await read("argv.ndjson")).filter((argv) => argv.includes("--print=")); },
    async turns() { return ndjson<{ event: string; message: { content: string } }>(await read("stdin.ndjson")); },
    async start(overrides: Partial<RunSpec> = {}, event?: (event: RunEvent) => void) {
      const handle = await adapter.start({ ...spec, ...overrides }, (value) => {
        events.push(value);
        event?.(value);
      });
      handles.push(handle);
      return handle;
    },
  };
}
const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

test("agy ask maps argv and stdin, and closes stdin after the result", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const handle = await fake.start({ instructions: "Answer only.", effort: "low", sandbox: true });
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.exit_code, 0);
  assert.equal(result.final_text, "ok\n");
  assert.equal(result.session_id, "9e32a423-015e-4018-b8fd-d3c0e426d6ef");
  assert.equal(handle.sessionId(), result.session_id);
  assert.equal(result.usage?.total_tokens, 28773);
  assert.equal(await fake.read("eof"), "stdin closed\n");
  assert.deepEqual(await fake.turns(), [{ event: "user", message: { content: "Answer only.\n\nTest prompt" } }]);
  assert.deepEqual((await fake.runs())[0], [
    "--input-format", "stream-json", "--output-format", "stream-json", "--model", "fake-model", "--effort", "low",
    "--mode", "plan", "--sandbox", "--settings", '{"permissions":{"deny":["mcp(blocked/*)"]}}',
    "--disable-slash-commands", "--dangerously-skip-permissions", "--print-timeout", "7s", "--print=",
  ]);
  for (const type of ["status", "message_delta", "usage"]) assert.ok(fake.events.some((event) => event.type === type));
  assert.equal(await fake.read("worktree"), "");
  await assert.rejects(handle.send("late", "follow_up"), /not accepting input/);
});

test("agy resume, agent, inherit and review target follow the current spec", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, fixture("ask"), { role: { permission_mode: "bypassPermissions" } });
  const result = await (await fake.start({
    kind: "review", review_target: "base:main", resume_session: "abc", agent: "known-agent", child_mcp: "inherit",
  })).done;
  assert.equal(result.status, "succeeded");
  const [argv] = await fake.runs();
  assert.equal(valueOf(argv, "--conversation"), "abc");
  assert.equal(valueOf(argv, "--agent"), "known-agent");
  assert.equal(valueOf(argv, "--mode"), "plan");
  assert.ok(!argv.includes("--settings"));
  assert.ok(argv.includes("--dangerously-skip-permissions"));
  assert.equal((await fake.turns())[0].message.content, "Review target: base:main\n\nTest prompt");
});

test("agy read-only kinds always skip permissions; implement only when its role asks, and marks the worktree", { timeout: 20_000 }, async (t) => {
  const plain = await harness(t);
  await (await plain.start({ kind: "implement", mode: "accept-edits" })).done;
  assert.ok(!(await plain.runs())[0].includes("--dangerously-skip-permissions"));
  assert.equal(await plain.read("worktree"), plain.cwd);

  const asking = await harness(t, fixture("ask"), { role: { permission_mode: "bypassPermissions" } });
  await (await asking.start({ kind: "implement", mode: "accept-edits" })).done;
  await (await asking.start({ kind: "implement", mode: "plan" })).done;
  const [skip, planned] = await asking.runs();
  assert.ok(skip.includes("--dangerously-skip-permissions"));
  assert.ok(!planned.includes("--dangerously-skip-permissions"));
  assert.equal(skip.at(-1), "--print=");
});

test("agy denies workspace MCP servers too, rereads the list each run, and denies all for an empty allowlist", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  await mkdir(join(fake.cwd, ".agents"));
  await writeFile(join(fake.cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { local: {} } }));
  await (await fake.start()).done;
  await (await fake.start()).done;
  await (await fake.start({ child_mcp: [] })).done;
  const runs = await fake.runs();
  assert.deepEqual(JSON.parse(valueOf(runs[0], "--settings")).permissions.deny, ["mcp(blocked/*)", "mcp(local/*)"]);
  assert.deepEqual(JSON.parse(valueOf(runs[2], "--settings")).permissions.deny, ["mcp(*)"]);
  const calls = ndjson<string[]>(await fake.read("argv.ndjson"));
  assert.equal(calls.filter((argv) => argv[0] === "mcp").length, 2);
});

test("agy refuses an unreadable MCP list or an unknown agent before starting a turn", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, fixture("ask"), { fakeFlags: ["--mcp-list", "Error: boom"] });
  await assert.rejects(fake.start(), /allowlist cannot be enforced/);
  await assert.rejects(fake.start({ agent: "nope" }), /unknown agy agent: nope/);
  assert.deepEqual(await fake.runs(), []);
  assert.equal((await (await fake.start({ child_mcp: "inherit" })).done).status, "succeeded");

  const broken = await harness(t);
  await mkdir(join(broken.cwd, ".agents"));
  await writeFile(join(broken.cwd, ".agents", "mcp_config.json"), "{");
  await assert.rejects(broken.start(), /allowlist cannot be enforced/);
});

test("agy returns structured output and warns when it is not JSON", { timeout: 20_000 }, async (t) => {
  const schema = { type: "object" };
  for (const [last, expected] of [
    [answer('{"a":1}'), { a: 1 }],
    [answer('```json\n{"c":3}\n```'), { c: 3 }],
    // agy's own structured_output wraps the reply text; it is ignored in favour of the reply.
    [answer('{"b":2}', { structured_output: { answer: '{"b":2}' } }), { b: 2 }],
    [answer("prose"), undefined],
  ] as const) {
    const fake = await harness(t, [last]);
    const result = await (await fake.start({ output_schema: schema })).done;
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.structured_output, expected);
    assert.ok(!(await fake.runs())[0].includes("--json-schema"));
    assert.match((await fake.turns())[0].message.content, /Output JSON schema: \{"type":"object"\}/);
    assert.equal(fake.events.some((event) => event.type === "warning"), expected === undefined);
  }
});

test("agy reports a denied MCP tool without failing the run, and logs noise", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, fixture("mcp-deny"), { fakeFlags: ["--noise"] });
  const result = await (await fake.start()).done;
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.denied_actions, []);
  assert.deepEqual(fake.events.filter((event) => event.type === "tool_call" || event.type === "tool_result")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, ...event }) => event), [
    { type: "tool_call", name: "llm-index/status", id: "2" },
    { type: "tool_result", name: "llm-index/status", id: "2", ok: false },
  ]);
  assert.ok(fake.events.some((event) => event.type === "warning" && event.text === "ignored a non-JSON output line"));
  assert.ok(!JSON.stringify(fake.events).includes("warning: not JSON"));
});

test("agy passes denied actions through", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [answer("no", { denied_actions: ["command(rm)", { tool: "write" }] })]);
  const result = await (await fake.start()).done;
  assert.deepEqual(result.denied_actions, ["command(rm)", '{"tool":"write"}']);
  // #123: the print transport's entries are opaque, so each is recorded as fixed values only.
  const denials = fake.events.filter((event) => event.type === "permission_denied")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, ...event }) => event);
  assert.deepEqual(denials, [{ type: "permission_denied", name: "unknown", kind: "other" }, { type: "permission_denied", name: "unknown", kind: "other" }]);
});

test("agy queues a follow-up until the result, and refuses steer", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { event: "init", conversation_id: "c" }, answer("one"),
    { note: { send: 2 } }, answer("two"),
  ]);
  const handle = await fake.start();
  await assert.rejects(handle.send("now", "steer"), UnsupportedError);
  await handle.send("again", "follow_up");
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.final_text, "two");
  assert.deepEqual((await fake.turns()).map(({ message }) => message.content), ["Test prompt", "again"]);
});

test("agy marks the first text of each answer and of each step", { timeout: 20_000 }, async (t) => {
  const text = (step_index: number, text_delta: string) =>
    ({ event: "step_update", step_update: { step_index, state: "ACTIVE", step_type: "agent_response", text_delta } });
  const fake = await harness(t, [
    { note: { send: 1 } }, { event: "init", conversation_id: "c" }, text(1, "a"), text(1, "b"), text(2, "c"), answer("one"),
    { note: { send: 2 } }, text(2, "d"), text(2, "e"), answer("two"),
  ]);
  const handle = await fake.start();
  await handle.send("again", "follow_up");
  assert.equal((await handle.done).status, "succeeded");
  assert.deepEqual(fake.events.flatMap((event) => event.type === "message_delta" ? [[event.text, event.first ?? false]] : []),
    [["a", true], ["b", false], ["c", true], ["d", true], ["e", false]]);
});

const usage = { input_tokens: 2, output_tokens: 3, total_tokens: 5 };

test("agy does not report an earlier answer when a follow-up never answers", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, answer("one", { usage }), { note: { send: 2 } }, { note: { exit: 1, now: true } },
  ]);
  const handle = await fake.start();
  await handle.send("again", "follow_up");
  const result = await handle.done;
  assert.equal(result.status, "failed");
  assert.equal(result.final_text, "");
  assert.deepEqual(result.usage, usage);
});

test("agy ignores a second result after the last one", { timeout: 20_000 }, async (t) => {
  for (const late of [answer("late", { usage }), { event: "result", result: { status: "ERROR", response: "", usage } }]) {
    const fake = await harness(t, [answer("one", { usage }), late]);
    const result = await (await fake.start()).done;
    assert.equal(result.status, "succeeded");
    assert.equal(result.final_text, "one");
    assert.equal(fake.events.filter((event) => event.type === "usage").length, 1);
  }
});

test("agy review target only prefixes review runs", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  await (await fake.start({ kind: "ask", review_target: "uncommitted", instructions: undefined })).done;
  assert.equal((await fake.turns())[0].message.content, "Test prompt");
});

test("agy describe hides discovery stderr", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-agy-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const binary = join(dir, "agy");
  await writeFile(binary, "#!/bin/sh\necho SENTINEL-user@example >&2\nexit 1\n", { mode: 0o700 });
  const adapter = agyAdapter(configSchema.parse({ backends: { agy: { binary } } }));
  await assert.rejects(adapter.describe(), (error: Error) => !error.message.includes("SENTINEL"));
});

test("agy cancel interrupts the group and reports cancelled", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, fixture("multiturn-sigint"));
  let counting!: () => void;
  const secondTurn = new Promise<void>((resolve) => { counting = resolve; });
  let usages = 0;
  const handle = await fake.start({}, (event) => {
    if (event.type === "usage" && ++usages === 1) counting();
  });
  await handle.send("Count.", "follow_up");
  await secondTurn;
  await handle.cancel();
  const result = await handle.done;
  assert.equal(result.status, "cancelled");
  assert.equal(result.exit_code, 1);
  assert.equal(usages, 2);
});

test("agy keeps only a configured transient error from stderr", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { stderr: "user@example: error connecting to sandbox server\n" } }, { note: { exit: 1 } },
    { event: "result", result: { status: "ERROR", response: "" } },
  ]);
  const handle = await fake.start();
  // The fake exits once its stdin closes, which the ERROR result triggers.
  const result = await handle.done;
  assert.equal(result.status, "failed");
  assert.equal(result.exit_code, 1);
  assert.equal(result.error, "connecting to sandbox server");
});

test("agy agents are read again at every start (#223)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const [binary, agents] = [join(fake.cwd, "agy"), join(fake.cwd, "agents")];
  await rename(binary, `${binary}.fake`);
  await writeFile(binary, `#!/bin/sh\nif [ "$1" = agents ]; then exec cat ${quote(agents)}; fi\nexec ${quote(`${binary}.fake`)} "$@"\n`, { mode: 0o700 });
  const started = async (agent: string) => (await (await fake.start({ agent })).done).status;
  await writeFile(agents, "one\n");
  assert.equal(await started("one"), "succeeded");
  await assert.rejects(fake.start({ agent: "two" }), /unknown agy agent: two/);
  await writeFile(agents, "two\n");
  assert.equal(await started("two"), "succeeded");
  await assert.rejects(fake.start({ agent: "one" }), /unknown agy agent: one/);
  await rm(agents);
  await assert.rejects(fake.start({ agent: "two" }), /agy agent discovery failed/);
});

test("agy probe and describe read the CLI", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  assert.deepEqual(await fake.adapter.probe(), { available: true, version: "1.5.18", auth: "unknown", problems: [] });
  const info = await fake.adapter.describe();
  assert.deepEqual(info.models, ["fake-model"]);
  assert.deepEqual(info.agents, ["known-agent", "update"]);
});

test("agy capabilities mark print transport unenforced with child_mcp_tools and enforced otherwise (#114)", async (t) => {
  const fake = await harness(t);
  const rules = { "llm-index": { allow: ["status"] } };
  assert.equal(fake.adapter.capabilities().mcp_allowlist, "enforced");
  assert.equal(fake.adapter.capabilities(fake.spec).mcp_allowlist, "enforced");
  assert.equal(fake.adapter.capabilities({ ...fake.spec, child_mcp_tools: rules }).mcp_allowlist, "unenforced");
  const acp = agyAdapter(configSchema.parse({ backends: { agy: { binary: fake.adapter.binary(), transport: "acp" } } }));
  assert.equal(acp.capabilities().mcp_allowlist, "enforced");
  assert.equal(acp.capabilities({ ...fake.spec, child_mcp_tools: rules }).mcp_allowlist, "enforced");
});

test("agy print detects a settings change during the turn", async t => {
  const fake = await harness(t);
  const config = join(fake.cwd, ".gemini/config");
  await mkdir(config, { recursive: true });
  const outcome = await (await fake.start({}, () => {
    if (fake.events.length === 1) writeFileSync(join(config, "hooks.json"), "SETTINGS_SENTINEL");
  })).done;
  assert.equal(await fake.read(".gemini/config/hooks.json"), "SETTINGS_SENTINEL");
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "agy_settings_changed");
});

test("a record agy's print handler cannot take fails the run, and the settings check still runs (#224)", { timeout: 20_000 }, async (t) => {
  for (const type of ["status", "usage"] as const) {
    const fake = await harness(t);
    let thrown = false;
    const handle = await fake.start({}, (event) => {
      if (event.type !== type || thrown) return;
      thrown = true;
      throw new Error("SENTINEL transient");
    });
    const outcome = await handle.done;
    assert.deepEqual([outcome.status, outcome.error, outcome.diagnostic, outcome.session_id],
      ["failed", "backend_event_unhandled", "Error: SENTINEL transient", "9e32a423-015e-4018-b8fd-d3c0e426d6ef"], type);
    assert.equal(fake.events.filter((event) => event.type === "error" && event.text === "backend_event_unhandled").length, 1, type);
    assert.ok(!JSON.stringify(fake.events).includes("SENTINEL"), type);
    assert.equal(await handle.afterStop!(), undefined, type);
  }
});

test("a malformed record is not retried, whatever the transient patterns say, and the run beside it succeeds (#224)",
  { timeout: 30_000 }, async (t) => {
    // Recorded as a success before the handler reaches the list it cannot read.
    const fake = await harness(t, [{ event: "init", conversation_id: "print-session" }, answer("done", { denied_actions: 5 })]);
    const start = fake.adapter.start;
    const print: Adapter = { ...fake.adapter, start: (spec, sink) => start({ ...spec, env: { ...spec.env, ...fake.spec.env } }, sink) };
    const stateDir = join(fake.cwd, "manager");
    const healthy = fakeAdapter({ args: ["--replay", new URL("fixtures/agy/ask.ndjson", import.meta.url).pathname, "--sleep", "500"] });
    const manager = new RunManager({
      config: configSchema.parse({
        backends: { agy: { enabled: true, transport: "print" }, codex: { enabled: true } },
        roles: { explorer: { agy: { model: "fake-model" }, codex: { model: "fake-model" } } },
        policy: { transient_errors: ["backend_event_unhandled", "is not iterable"] },
      }), adapters: new Map([["agy", print], ["codex", healthy]]), stateDir, reconcileOnStart: false,
    });
    const request = { kind: "ask" as const, prompt: "test", cwd: fake.cwd, wait_s: 15 };
    const deadline = () => ({ deadlineAt: Date.now() + 20_000 });
    const [broken, beside] = await Promise.all([
      manager.start({ ...request, backend: "agy" }, deadline()), manager.start({ ...request, backend: "codex" }, deadline()),
    ]);
    assert.equal(beside.state, "succeeded", JSON.stringify(beside));
    assert.ok("result" in broken && broken.result, JSON.stringify(broken));
    assert.deepEqual([broken.state, broken.result.error, broken.result.session_id], ["failed", "backend_event_unhandled", "print-session"]);
    assert.equal((await fake.runs()).length, 1, "one launch only");
    const entries = (await readFile(join(stateDir, "debug.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(entries.filter((entry) => /is not iterable/.test(entry.error)).length, 1);
  });

test("#159 agy reports each settings change once, from done or afterStop", async t => {
  const fake = await harness(t);
  const config = join(fake.cwd, ".gemini/config");
  await mkdir(config, { recursive: true });
  const handle = await fake.start({}, () => {
    if (fake.events.length === 1) writeFileSync(join(config, "hooks.json"), "SETTINGS_SENTINEL");
  });
  assert.equal((await handle.done).error, "agy_settings_changed");
  assert.equal(await handle.afterStop!(), "agy_settings_changed");
  const warnings = () => fake.events.filter(e => e.type === "warning" && e.text.startsWith("agy_settings_changed: "));
  assert.equal(warnings().length, 1);

  const clean = await harness(t);
  const quiet = await clean.start();
  assert.equal((await quiet.done).error, undefined);
  assert.equal(await quiet.afterStop!(), undefined);
  assert.equal(clean.events.filter(e => e.type === "warning" && e.text.startsWith("agy_settings_changed")).length, 0);
});

for (const home of [undefined, "relative"]) {
  test(`agy refuses HOME=${home} before launch`, async t => {
    const fake = await harness(t);
    const env = { ...fake.spec.env };
    if (home) env.HOME = home;
    else delete env.HOME;
    await assert.rejects(fake.start({ env }), /unsupported: agy needs an absolute HOME/);
    assert.equal(fake.exists("argv.ndjson"), false);
  });
}

for (const [code, status] of [[143, "succeeded"], [1, "failed"]] as const) {
  test(`#158 agy print: a finished turn whose child exits ${code} on our SIGTERM ends ${status}`, { timeout: 20_000 }, async (t) => {
    const fake = await harness(t, fixture("ask"), { fakeFlags: ["--term-exit", String(code)] });
    const result = await (await fake.start()).done;
    assert.equal(result.status, status);
    assert.equal(result.exit_code, code === 143 ? 0 : 1);
  });
}

test("#158 agy print: a child that exits 143 by itself, with no SIGTERM, still fails", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, fixture("ask"), { fakeFlags: ["--exit", "143"] });
  const result = await (await fake.start()).done;
  assert.equal(result.status, "failed");
  assert.equal(result.exit_code, 143);
});

test("agy quota parses known windows, skips unknown ids and invalid fractions, and drops invalid reset times", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-agy-quota-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const binary = join(dir, "agy");
  const payload = {
    status: "SUCCESS",
    response: "...",
    command: {
      name: "usage",
      data: {
        description: "...",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.978, reset_time: "2026-12-28T09:16:06Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "not-a-date" },
              { id: "gemini-user@example.invalid", window: "weekly", remaining_fraction: 0.5 },
              { id: "gemini-weekly", remaining_fraction: 1.5 },
              { id: "gemini-5h", remaining_fraction: -0.1 },
              { id: "gemini-5h", remaining_fraction: "0.5" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-22T04:03:33Z" },
            ],
          },
        ],
      },
    },
  };
  await writeFile(binary, `#!/bin/sh\nif [ "$1" = "usage" ] && [ "$2" = "--json" ]; then\n  printf '%s\\n' ${quote(JSON.stringify(payload))}\n  exit 0\nfi\nexit 1\n`, { mode: 0o700 });
  const adapter = agyAdapter(configSchema.parse({ backends: { agy: { binary } } }));
  const windows = await adapter.quota!();
  assert.deepEqual(windows, [
    { name: "gemini-weekly", used_percent: (1 - 0.978) * 100, resets_at: Date.parse("2026-12-28T09:16:06Z"), models: ["gemini-"] },
    { name: "gemini-5h", used_percent: 100, models: ["gemini-"] },
    { name: "3p-weekly", used_percent: 0, models: ["claude-", "gpt-"] },
    { name: "3p-5h", used_percent: 75, resets_at: Date.parse("2026-12-22T04:03:33Z"), models: ["claude-", "gpt-"] },
  ]);
});

test("agy quota uses launch binary, env and cwd", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-agy-quota-launch-"));
  const launchCwd = join(dir, "launch-cwd");
  await mkdir(launchCwd, { recursive: true });
  t.after(() => rm(dir, { force: true, recursive: true }));
  const configBinary = join(dir, "agy-config");
  const launchBinary = join(dir, "agy-launch");
  await writeFile(configBinary, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await writeFile(
    launchBinary,
    `#!/bin/sh\npwd > ${quote(join(dir, "seen-cwd"))}\nprintf '%s' "$AGY_QUOTA_MARKER" > ${quote(join(dir, "seen-env"))}\nprintf '%s\\n' '{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0}]}]}}}'\n`,
    { mode: 0o700 },
  );
  const adapter = agyAdapter(configSchema.parse({ backends: { agy: { binary: configBinary } } }));
  const windows = await adapter.quota!({
    binary: launchBinary,
    cwd: launchCwd,
    env: { PATH: process.env.PATH ?? "", AGY_QUOTA_MARKER: "launch-env-ok" },
  });
  assert.deepEqual(windows, [{ name: "gemini-5h", used_percent: 100, models: ["gemini-"] }]);
  assert.equal((await readFile(join(dir, "seen-cwd"), "utf8")).trim(), launchCwd);
  assert.equal(await readFile(join(dir, "seen-env"), "utf8"), "launch-env-ok");
});

test("agy quota rejects bad JSON or failing command without leaking child output", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-agy-quota-err-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const badJsonBinary = join(dir, "agy-bad-json");
  await writeFile(badJsonBinary, "#!/bin/sh\necho SENTINEL_STDOUT\nexit 0\n", { mode: 0o700 });
  const badJsonAdapter = agyAdapter(configSchema.parse({ backends: { agy: { binary: badJsonBinary } } }));
  await assert.rejects(badJsonAdapter.quota!(), (error: Error) => !error.message.includes("SENTINEL_STDOUT"));

  const failBinary = join(dir, "agy-fail");
  await writeFile(failBinary, "#!/bin/sh\necho SENTINEL_STDERR >&2\nexit 1\n", { mode: 0o700 });
  const failAdapter = agyAdapter(configSchema.parse({ backends: { agy: { binary: failBinary } } }));
  await assert.rejects(failAdapter.quota!(), (error: Error) => !error.message.includes("SENTINEL_STDERR"));
});

test("agy quota never rounds a small rest up to used up", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-agy-quota-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const binary = join(dir, "agy");
  const reply = { command: { data: { groups: [{ buckets: [{ id: "gemini-5h", remaining_fraction: 1e-18 }] }] } } };
  await writeFile(binary, `#!/bin/sh\necho '${JSON.stringify(reply)}'\n`, { mode: 0o755 });
  const adapter = agyAdapter(configSchema.parse({ backends: { agy: { binary } } }));
  assert.equal((await adapter.quota!())[0].used_percent, 99.99);
});

test("agy print: a denial list that is not a list is a record that cannot be handled", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [{ event: "init", conversation_id: "print-session" }, answer("done", { denied_actions: "rm" })]);
  const outcome = await (await fake.start()).done;
  assert.deepEqual([outcome.status, outcome.error, outcome.denied_actions], ["failed", "backend_event_unhandled", []]);
  assert.ok(!fake.events.some((event) => event.type === "permission_denied"));
});
