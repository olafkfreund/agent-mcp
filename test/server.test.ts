import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processIdentity } from "../src/policy.ts";
import { outputSchemas } from "../src/server.ts";
import type { FakeOptions } from "./fake-adapter.ts";
import { fakeBackend } from "./fake-adapter.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const replay = file("fixtures/agy/ask.ndjson");
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const fake = (id: string, extra: Partial<FakeOptions> = {}): FakeOptions => ({ id, args: ["--replay", replay], ...extra });
type Name = keyof typeof outputSchemas;
type Output = Record<string, any>;

async function setup(
  t: TestContext,
  { fakes = [fake("claude")], real = [] as string[], deadlineMs = 5_000, config = {} as Output, /** Backend binaries: flags for the fake backend, or a shell script body. */
    shims = {} as Record<string, string[] | string>,
    env = {} as Record<string, string>, mode = "legacy" as "legacy" | "auto", backendExtra = {} as Record<string, Output>,
    shutdownMs = undefined as number | undefined } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-server-"));
  const cwd = join(root, "workspace");
  const configDir = join(root, "config", "agent-mcp");
  await mkdir(cwd);
  await mkdir(configDir, { recursive: true });
  const backends: Output = {};
  for (const [id, args] of Object.entries(shims)) {
    const binary = join(root, id);
    const script = typeof args === "string" ? args
      : `export FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}\nexec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`;
    await writeFile(binary, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    backends[id] = { binary, enabled: true, ...backendExtra[id] };
  }
  const model = { claude: { model: "m" }, codex: { model: "m" }, agy: { model: "m" } };
  await writeFile(join(configDir, "config.json"), JSON.stringify({
    roles: { explorer: model, worker: model }, backends, ...config,
  }));
  const environment = {
    PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), ...env,
  };
  const options = { fakes, real, deadlineMs, progressMs: 50, shutdownMs };
  const transport = new StdioClientTransport({
    command: process.execPath, args: [file("fake-server.ts"), JSON.stringify(options)], env: environment, stderr: "pipe",
  });
  transport.stderr!.on("data", () => {});
  const client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode } });
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  /** Every message the client was shown, for the hygiene check. */
  const seen: string[] = [];
  /** The text content of the latest call: all a text-only client reads. */
  let latest = "";

  async function call(name: Name, input: Output = {}, progress?: Output[]): Promise<Output> {
    const result = await client.callTool({ name, arguments: input }, progress && {
      onprogress: (value) => { progress.push(value); seen.push(JSON.stringify(value)); },
    });
    seen.push(JSON.stringify(result));
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const [content] = result.content as { type: string; text: string }[];
    assert.equal(content.type, "text");
    latest = content.text;
    assert.ok(latest);
    // Only the two calls that carry a run's answer may go beyond one short line.
    if (name !== "run_start" && name !== "run_result") assert.ok(!latest.includes("\n") && latest.length < 300);
    return outputSchemas[name].parse(result.structuredContent) as Output;
  }
  const request = (backend = "claude", extra: Output = {}) =>
    ({ backend, kind: "ask", prompt: "PROMPT-TEXT", cwd, wait_s: 0, ...extra });
  async function finished(run_id: string) {
    for (let i = 0; i < 200; i++) {
      const result = await call("run_result", { run_id });
      if (result.reason !== "not_finished") return result;
      await sleep(25);
    }
    assert.fail("run did not finish");
  }
  async function read(uri: string) {
    const { contents } = await client.readResource({ uri });
    return JSON.parse((contents[0] as { text: string }).text);
  }
  return { root, cwd, client, tools, call, request, finished, read, seen, text: () => latest };
}

test("the seven tools carry exact annotations, output schemas and small input schemas", { timeout: 10_000 }, async (t) => {
  const { tools } = await setup(t);
  const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean) =>
    ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });
  assert.deepEqual(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations])), {
    agents_list: hints(true, false, true, true),
    run_start: hints(false, true, false, true),
    run_status: hints(true, false, true, false),
    run_result: hints(true, false, true, false),
    run_send: hints(false, true, false, true),
    run_cancel: hints(false, true, true, false),
    runs_list: hints(true, false, true, false),
  });
  // Gemini hides a tool whose schema has an object with no properties (agy, #8).
  const emptyObjects = (node: unknown): number => !node || typeof node !== "object" ? 0
    : Object.values(node).reduce((n: number, v) => n + emptyObjects(v),
      (node as { type?: unknown }).type === "object" && !Object.keys((node as { properties?: object }).properties ?? {}).length ? 1 : 0);
  for (const tool of tools) assert.equal(emptyObjects(tool.inputSchema.properties), 0, tool.name);
  // agy compiles patterns as Go RE2: no \0-style escapes (#10).
  // agy hides a tool whose schema uses any keyword Gemini lacks (#8, #10, #12, #15): allow-list them.
  const gemini = new Set(["$schema", "type", "properties", "required", "description", "enum", "default",
    "minimum", "maximum", "minLength", "maxLength", "items", "minItems", "maxItems", "format", "nullable", "anyOf"]);
  const keywords = (node: unknown, out: Set<string>): Set<string> => {
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        out.add(key);
        if (key === "properties") for (const child of Object.values(value as object)) keywords(child, out);
        else if (!["enum", "required", "default"].includes(key)) keywords(value, out);
      }
    }
    return out;
  };
  for (const tool of tools) {
    assert.deepEqual([...keywords(tool.inputSchema, new Set())].filter((k) => !gemini.has(k)), [], tool.name);
  }
  // agy 1.5.20 silently drops a tool whose declaration passes a size budget; ~1055 bytes loaded, ~1255 did not (#17).
  for (const tool of tools) {
    assert.ok((tool.description ?? "").length + JSON.stringify(tool.inputSchema).length <= 1000, tool.name);
  }
  for (const tool of tools) {
    assert.equal(tool.outputSchema?.type, "object", tool.name);
    assert.ok(JSON.stringify(tool.inputSchema).length < 3_000, `${tool.name} input schema is too large`);
  }
});

test("a run goes from start to result, resources and the list", { timeout: 15_000 }, async (t) => {
  // The modern protocol era; the other tests use the 2025 handshake.
  const server = await setup(t, { mode: "auto" });
  const listed = await server.call("agents_list");
  assert.deepEqual([listed.depth, listed.max_depth, listed.backends[0].id, listed.backends[0].models],
    [0, 2, "claude", ["fake-model"]]);
  assert.equal((await server.call("agents_list", { backend: "nope" })).reason, "backend_unavailable");

  const labels = { tier: "small.v1_preview-1", escalated_from: "retired-run_1" };
  const started = await server.call("run_start", server.request("claude", { ...labels, wait_s: 4 }));
  assert.equal(started.state, "succeeded");
  assert.equal(started.result.final_text, "ok\n");
  assert.deepEqual({ tier: started.result.tier, escalated_from: started.result.escalated_from }, labels);
  const { run_id } = started;
  // What a text-only caller gets: state, run id and the answer.
  assert.equal(server.text(), `succeeded, run_id: ${run_id}\nok\n`);
  const result = await server.call("run_result", { run_id });
  assert.equal(result.final_text, "ok\n");
  assert.deepEqual({ tier: result.tier, escalated_from: result.escalated_from }, labels);
  assert.equal(result.verdict.status, "succeeded");
  assert.equal(server.text(), `succeeded, run_id: ${run_id}\nok\n`);
  const status = await server.call("run_status", { run_id, wait_s: 0 });
  assert.equal(status.state, "succeeded");
  assert.ok(status.after_event > 0);
  assert.deepEqual((await server.call("run_status", { run_id, after_event: status.after_event, wait_s: 0 })).events, []);
  assert.equal((await server.call("run_cancel", { run_id })).state, "succeeded");
  assert.equal((await server.call("run_send", { run_id, message: "m", how: "follow_up" })).error, "run_finished");
  const { runs } = await server.call("runs_list", { state: "succeeded" });
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.equal(run.run_id, run_id);
  assert.equal(run.model, "m");
  assert.deepEqual({ tier: run.tier, escalated_from: run.escalated_from }, labels);
  assert.ok(!Object.hasOwn(run, "retried"));

  for (const [name, input] of [
    ["run_status", {}], ["run_result", {}], ["run_cancel", {}], ["run_send", { message: "m", how: "steer" }],
  ] as const) {
    for (const id of ["missing", "../escape"]) {
      assert.equal((await server.call(name, { run_id: id, ...input })).reason, "not_found");
    }
  }
  assert.equal((await server.call("run_start", server.request("nope"))).reason, "backend_unavailable");
  assert.equal((await server.call("run_start", server.request("claude", { kind: "implement" }))).state, "failed");

  const meta = await server.read(`agent-mcp://runs/${run_id}`);
  assert.equal(meta.verdict.status, "succeeded");
  assert.ok(!JSON.stringify(meta).includes("PROMPT-TEXT") && !("owner" in meta));
  const page = await server.read(`agent-mcp://runs/${run_id}/events`);
  assert.equal(page.events.length, page.total);
  const rest = await server.read(`agent-mcp://runs/${run_id}/events?after=1`);
  assert.equal(rest.events.length, page.total - 1);
  await assert.rejects(server.read("agent-mcp://runs/missing"));
  await assert.rejects(server.read(`agent-mcp://runs/${run_id}/events?after=-1`));

  // A long log is paged.
  const events = join(server.root, "state", "agent-mcp", "runs", run_id, "events.ndjson");
  await writeFile(events, `${JSON.stringify({ t: 1, type: "status", status: "x" })}\n`.repeat(150));
  const first = await server.read(`agent-mcp://runs/${run_id}/events`);
  assert.deepEqual([first.events.length, first.total, first.next], [100, 150, 100]);
  const last = await server.read(`agent-mcp://runs/${run_id}/events?after=100`);
  assert.deepEqual([last.events.length, last.next], [50, undefined]);

  const { prompts } = await server.client.listPrompts();
  assert.deepEqual(prompts.map(({ name }) => name).sort(), ["handoff", "second-opinion"]);
  for (const [name, args] of [["handoff", { task: "TASK-X" }], ["second-opinion", { target: "TASK-X" }]] as const) {
    const { messages } = await server.client.getPrompt({ name, arguments: args });
    const content = (messages[0].content as { text: string }).text;
    assert.match(content, /run_start[\s\S]*run_status[\s\S]*run_result[\s\S]*TASK-X/);
    if (name === "second-opinion") assert.match(content, /review_target only for a plain native review/);
  }
});

for (const [label, withProgress] of [["with", true], ["without", false]] as const) {
  test(`calls answer before the deadline for a slow spawn, full queue and slow cancel, ${label} a progress token`,
    { timeout: 15_000 }, async (t) => {
      const server = await setup(t, {
        deadlineMs: 700,
        fakes: [
          fake("claude", { startDelayMs: 60_000 }),
          fake("codex", { args: ["--replay", replay, "--sleep", "60000", "--ignore-term"], cancelDelayMs: 60_000 }),
        ],
        config: { policy: { max_concurrent_runs: 2 } },
      });
      const notes: Output[] = [];
      const timed = async (name: Name, input: Output) => {
        const from = Date.now();
        const output = await server.call(name, input, withProgress ? notes : undefined);
        // The cap plus the round trip.
        assert.ok(Date.now() - from < 1_500, `${name} took ${Date.now() - from} ms`);
        return output;
      };
      const from = Date.now();
      const immediate = await server.call("run_start", server.request("claude"));
      assert.ok(Date.now() - from < 1_000);
      assert.ok(immediate.run_id);

      const slowCancel = await timed("run_start", server.request("codex", { wait_s: 20 }));
      assert.equal(slowCancel.state, "running");
      const queued = await timed("run_start", server.request("claude", { wait_s: 20 }));
      assert.equal(queued.state, "queued");
      assert.equal((await timed("run_status", { run_id: queued.run_id, wait_s: 20 })).state, "queued");
      assert.equal((await timed("run_status", { run_id: slowCancel.run_id, after_event: 1_000, wait_s: 20 })).state, "running");
      await timed("agents_list", {});
      await timed("runs_list", {});
      assert.equal((await timed("run_result", { run_id: queued.run_id })).reason, "not_finished");
      assert.equal((await timed("run_send", { run_id: immediate.run_id, message: "m", how: "follow_up" })).error, "not_running");
      assert.equal((await timed("run_cancel", { run_id: slowCancel.run_id })).state, "cancelling");
      assert.equal((await timed("run_cancel", { run_id: queued.run_id })).state, "cancelled");
      if (withProgress) {
        assert.ok(notes.length >= 3, `${notes.length} progress notifications`);
        assert.ok(notes.every(({ message }) => /^\w+: waiting$/.test(message)));
      }
    });
}

async function recording(t: TestContext, name: string, records: object[]): Promise<string> {
  const trace = join(tmpdir(), `agent-mcp-${name}-${process.pid}.ndjson`);
  await writeFile(trace, records.map((line) => JSON.stringify(line)).join("\n"));
  t.after(() => rm(trace, { force: true }));
  return trace;
}

test("steer on agy is unsupported, and run_result carries the adapter's error", { timeout: 10_000 }, async (t) => {
  const hanging = await recording(t, "hanging", [
    { event: "init", conversation_id: "c" }, { note: { send: 1 } }, { note: "SIGINT" },
    { event: "result", result: { status: "ERROR", response: "" } }, { note: { exit: 1 } },
  ]);
  const failing = await recording(t, "failing",
    [{ event: "result", result: { status: "ERROR", response: "", error: "quota_exhausted" } }]);
  const server = await setup(t, {
    fakes: [fake("claude", { args: ["--replay", failing] })], real: ["agy"], shims: { agy: ["--agy", hanging] },
  });
  const { run_id } = await server.call("run_start", server.request("agy"));
  assert.ok((await server.call("run_status", { run_id, wait_s: 4 })).after_event);
  assert.equal((await server.call("run_send", { run_id, message: "m", how: "steer" })).error, "unsupported");
  assert.equal((await server.call("run_send", { run_id, message: "m", how: "follow_up" })).error, undefined);
  assert.equal((await server.call("run_cancel", { run_id })).state, "cancelled");

  const failed = await server.finished((await server.call("run_start", server.request("claude"))).run_id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "backend_error");
  assert.equal(failed.verdict.status, "failed");
});

test("no tool result or progress message carries secrets, account ids or transcript text", { timeout: 15_000 }, async (t) => {
  const secrets = ["SECRET-ENV-VALUE", "SECRET-STDERR", "ACCOUNT-ID-42", "TRANSCRIPT-TEXT"];
  const trace = join(tmpdir(), `agent-mcp-hygiene-${process.pid}.ndjson`);
  await writeFile(trace, [
    { note: { stderr: "SECRET-STDERR ACCOUNT-ID-42\n" } },
    { event: "init", conversation_id: "c", account: "ACCOUNT-ID-42" },
    { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "TRANSCRIPT-TEXT" } },
    { event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "run",
      tool_info: { output: "TRANSCRIPT-TEXT SECRET-ENV-VALUE" } } },
    { event: "result", result: { status: "SUCCESS", response: "done" } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  t.after(() => rm(trace, { force: true }));
  const server = await setup(t, {
    fakes: [], real: ["agy", "codex"],
    shims: {
      agy: ["--agy", trace, "--raw", "ACCOUNT-ID-42 TRANSCRIPT-TEXT"],
      // Every codex call fails after writing to stderr.
      codex: "echo SECRET-STDERR ACCOUNT-ID-42 >&2\necho \"$DUMMY_API_KEY\" SECRET-STDERR >&2\nexit 1",
    },
    env: { DUMMY_API_KEY: "SECRET-ENV-VALUE", EXTRA: "SECRET-ENV-VALUE" },
  });
  await server.call("agents_list");
  const progress: Output[] = [];
  const started = await server.call("run_start", server.request("agy", { wait_s: 4 }), progress);
  assert.equal(started.state, "succeeded");
  await server.call("run_start", server.request("codex", { wait_s: 4 }), progress);
  const { run_id } = started;
  await server.call("run_status", { run_id, wait_s: 0 }, progress);
  await server.call("run_result", { run_id });
  await server.call("run_send", { run_id, message: "m", how: "follow_up" });
  await server.call("run_cancel", { run_id }, progress);
  await server.call("runs_list");
  const shown = server.seen.join("\n") + JSON.stringify(await server.read(`agent-mcp://runs/${run_id}`));
  for (const secret of secrets) assert.ok(!shown.includes(secret), `${secret} leaked`);
  // The transcript is reachable through the events resource only.
  assert.match(JSON.stringify(await server.read(`agent-mcp://runs/${run_id}/events`)), /TRANSCRIPT-TEXT/);
});

test("serve speaks only protocol on stdout and exits when stdin closes", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-serve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const args of [["serve"], []]) {
    const child = spawn(process.execPath, [file("../src/cli.ts"), ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: root, XDG_STATE_HOME: join(root, "state") },
    });
    t.after(() => { child.kill("SIGKILL"); });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" },
    } })}\n`);
    await once(child.stdout, "data");
    child.stdin.end();
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const [reply] = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(reply.result.serverInfo.name, "agent-mcp");
    assert.equal(reply.result.serverInfo.version, JSON.parse(await readFile(file("../package.json"), "utf8")).version);
  }
});

test("closing the client stops the server's runs", { timeout: 15_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { args: ["--sleep", "60000"] })] });
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 0.5 }));
  await server.client.close();
  const meta = join(server.root, "state", "agent-mcp", "runs", run_id, "meta.json");
  let state = "";
  for (let i = 0; i < 100 && state !== "cancelled"; i++, await sleep(25)) {
    state = JSON.parse(await readFile(meta, "utf8")).state;
  }
  assert.equal(state, "cancelled");
});

test("backend errors reach a caller as fixed codes; the raw text stays in the event log", { timeout: 20_000 }, async (t) => {
  const agy = await recording(t, "agy-error", [{ event: "result",
    result: { status: "ERROR", response: "", error: "quota for ACCOUNT-ID-42 exhausted" } }]);
  const codex = await recording(t, "codex-error", [
    { type: "thread.started", thread_id: "c" }, { type: "turn.failed", error: { message: "account ACCOUNT-ID-42 refused" } },
  ]);
  const server = await setup(t, {
    fakes: [], real: ["agy", "codex"],
    shims: { agy: ["--agy", agy], codex: ["--codex", "--replay", codex, "--exit", "1"] },
    backendExtra: { codex: { profile_mode: "exec" } },
  });
  for (const backend of ["agy", "codex"]) {
    const started = await server.call("run_start", server.request(backend, { wait_s: 4 }));
    assert.equal(started.result.error, "backend_error");
    assert.equal((await server.call("run_result", { run_id: started.run_id })).error, "backend_error");
    assert.match(server.text(), /^failed, reason: \w+, error: backend_error, run_id: [\w-]+$/);
    assert.match(JSON.stringify(await server.read(`agent-mcp://runs/${started.run_id}/events`)), /ACCOUNT-ID-42/);
  }
  assert.ok(!server.seen.join().includes("ACCOUNT-ID-42"));
});

test("agents_list reports delegation and drops listings that are not names", { timeout: 20_000 }, async (t) => {
  const fakes = [fake("claude", { models: ["ok-model:1", "user@host/x", "ACCOUNT ID 42", "a\nb"] }), fake("codex")];
  const server = await setup(t, { fakes, config: { backends: { codex: { enabled: false } } } });
  const listed = await server.call("agents_list");
  assert.deepEqual(listed.backends[0].models, ["ok-model:1", "user@host/x"]);
  assert.deepEqual(listed.backends.map((b: Output) => [b.id, b.delegation_allowed, b.mcp_allowlist]),
    [["claude", true, "enforced"], ["codex", false, "enforced"]]);
  assert.equal(server.text(),
    "depth 0 of 2; claude available=true delegation_allowed=true; codex available=false delegation_allowed=false");

  const deep = await setup(t, { env: { AGENT_MCP_DEPTH: "2" } });
  assert.equal((await deep.call("agents_list")).backends[0].delegation_allowed, false);
});

test("agents_list reports the doctor state from the version gate and the probes file", { timeout: 20_000 }, async (t) => {
  // The shim answers 9.9.9, which agy was not tested on.
  const server = await setup(t, {
    fakes: [fake("claude")], real: ["agy"], shims: { agy: "[ \"$1\" = --version ] && echo 9.9.9" },
  });
  const states = async () => Object.fromEntries(
    (await server.call("agents_list")).backends.map((backend: Output) => [backend.id, backend.doctor]));
  assert.deepEqual(await states(), { agy: "unverified", claude: "verified" });
  const probes = join(server.root, "state", "agent-mcp", "probes.json");
  for (const [ok, version, expected] of [[false, "9.9.9", "failed"], [true, "9.9.9", "verified"], [true, "9.9.8", "unverified"]]) {
    await writeFile(probes, JSON.stringify({ agy: { version, ok, at: 0 } }));
    assert.equal((await states()).agy, expected);
  }
  await writeFile(probes, "{SENTINEL");
  assert.equal((await states()).agy, "unverified");
  assert.ok(!server.seen.join().includes("SENTINEL"));
});

test("progress is sent while any tool is held open", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { describeDelayMs: 300, sendDelayMs: 300, args: ["--sleep", "60000"] })] });
  const listing: Output[] = [];
  await server.call("agents_list", {}, listing);
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 0.2 }));
  const sending: Output[] = [];
  await server.call("run_send", { run_id, message: "m", how: "follow_up" }, sending);
  for (const [name, notes] of [["agents_list", listing], ["run_send", sending]] as const) {
    assert.ok(notes.length, `${name} sent no progress`);
    assert.equal(notes[0].message, `${name}: waiting`);
  }
  await server.call("run_cancel", { run_id });
});

test("invalid arguments never echo unknown keys or rejected values", { timeout: 20_000 }, async (t) => {
  const server = await setup(t);
  // An unknown key is dropped, not rejected.
  assert.equal((await server.call("runs_list", { "SENTINEL-KEY": "SENTINEL-VALUE" })).runs.length, 0);
  const ignored = await server.call("run_start", server.request("claude", { "SENTINEL-KEY": 1, wait_s: 4 }));
  assert.equal(ignored.state, "succeeded");
  assert.ok(!Object.hasOwn(ignored.result, "tier") && !Object.hasOwn(ignored.result, "escalated_from"));
  for (const input of [
    { kind: "SENTINEL-VALUE" }, { review_target: "SENTINEL-VALUE" }, { role: "SENTINEL-VALUE" },
    { wait_s: "SENTINEL-VALUE" }, { timeout_s: 1.5 }, { output_schema: "SENTINEL-VALUE" },
    { tier: "SENTINEL/VALUE" }, { escalated_from: "../SENTINEL" },
  ]) {
    const result = await server.client.callTool({ name: "run_start", arguments: server.request("claude", input) });
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.ok(!JSON.stringify(result).includes("SENTINEL"), JSON.stringify(result));
  }
  const how = await server.client.callTool({
    name: "run_send", arguments: { run_id: "x", message: "SENTINEL-VALUE", how: "SENTINEL-VALUE" },
  });
  assert.ok(how.isError && !JSON.stringify(how).includes("SENTINEL"));
});

test("a read past the deadline is not an unknown run, and run_status pages at 100 events", { timeout: 20_000 }, async (t) => {
  const late = await setup(t, { deadlineMs: 0 });
  for (const [name, input] of [
    ["run_status", {}], ["run_result", {}], ["run_cancel", {}], ["run_send", { message: "m", how: "steer" }],
  ] as const) {
    assert.equal((await late.call(name, { run_id: "any", ...input })).reason, "deadline_exceeded", name);
  }

  const server = await setup(t);
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 4 }));
  const events = join(server.root, "state", "agent-mcp", "runs", run_id, "events.ndjson");
  await writeFile(events, `${JSON.stringify({ t: 1, type: "status", status: "x" })}\n`.repeat(250));
  let cursor = 0;
  const pages: number[] = [];
  do {
    const page = await server.call("run_status", { run_id, after_event: cursor, wait_s: 0 });
    pages.push(page.events.length);
    cursor = page.after_event;
  } while (pages.at(-1));
  assert.deepEqual([pages, cursor], [[100, 100, 50, 0], 250]);
});

test("a run that ignores the stop is killed and recorded before the server exits", { timeout: 20_000 }, async (t) => {
  const capture = await mkdtemp(join(tmpdir(), "agent-mcp-stubborn-"));
  t.after(() => rm(capture, { recursive: true, force: true }));
  const server = await setup(t, {
    shutdownMs: 300,
    fakes: [
      fake("claude", { args: ["--capture", capture, "--ignore-term", "--sleep", "60000"], cancelDelayMs: 60_000 }),
      fake("codex", { startDelayMs: 60_000 }),
    ],
  });
  const stubborn = await server.call("run_start", server.request("claude", { wait_s: 1 }));
  const unspawned = await server.call("run_start", server.request("codex", { wait_s: 0.2 }));
  const pid = Number(await readFile(join(capture, "spawns"), "utf8"));
  t.after(() => { try { process.kill(-pid, "SIGKILL"); } catch {} });
  await server.client.close();
  for (const { run_id } of [stubborn, unspawned]) {
    const dir = join(server.root, "state", "agent-mcp", "runs", run_id);
    let meta: Output = {};
    for (let i = 0; i < 100 && meta.state !== "cancelled"; i++, await sleep(25)) {
      meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
    }
    assert.deepEqual([meta.state, meta.verdict.status], ["cancelled", "cancelled"]);
  }
  let alive = true;
  for (let i = 0; i < 100 && alive; i++, await sleep(25)) {
    alive = Boolean(processIdentity(pid)) && processIdentity(pid)!.state !== "Z";
  }
  assert.ok(!alive, "the child outlived the server");
});
