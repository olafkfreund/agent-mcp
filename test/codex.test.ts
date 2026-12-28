import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { codexAdapter, codexTestedVersion } from "../src/backends/codex.ts";
import { launch, outcomeOf, readLines } from "../src/backends/transport.ts";
import { UnsupportedError, type Adapter, type BackendOutcome, type RunEvent, type RunHandle, type RunSpec } from "../src/backends/types.ts";
import { configSchema, stateDir } from "../src/config.ts";
import { processIdentity } from "../src/owner.ts";
import { recordHerdr } from "../src/probes.ts";
import { RunManager } from "../src/runs.ts";
import { fakeBackend, HELD_STDOUT } from "./fake-adapter.ts";

type Message = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
type RecordLine = { t: number; dir: string; msg: Message | string };
const ndjson = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const fixture = (name: string) => ndjson<RecordLine>(readFileSync(new URL(`fixtures/codex/${name}.ndjson`, import.meta.url), "utf8"));
const written = (lines: RecordLine[], method: string) => lines.findIndex(({ dir, msg }) => dir === "out" &&
  typeof msg === "object" && msg.method === method);
const recorded = fixture("ask-schema-review");
const firstTurn = written(recorded, "turn/start");
const secondTurn = firstTurn + 1 + written(recorded.slice(firstTurn + 1), "turn/start");
const review = written(recorded, "review/start");
const modelList = written(recorded, "model/list");
const threadStart = written(recorded, "thread/start");
const initialize = recorded.slice(0, modelList);
const setup = [...initialize, ...recorded.slice(threadStart, firstTurn)];
const first = recorded.slice(firstTurn, secondTurn);
const second = recorded.slice(secondTurn, review);
const approvals = fixture("approvals");
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };

async function harness(
  t: TestContext,
  records: RecordLine[] = [],
  { mode = "app-server", approvalTimeoutMs, discoveryTimeoutMs, startLimits, fakeFlags = [], execEvents, settings = {}, reply }: {
    mode?: "app-server" | "exec";
    approvalTimeoutMs?: number;
    discoveryTimeoutMs?: number;
    startLimits?: { initializeMs: number; threadMs: number };
    fakeFlags?: string[];
    execEvents?: object[];
    settings?: Record<string, unknown>;
    reply?: (cwd: string) => Promise<Record<string, unknown>>;
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-codex-"));
  const handles: RunHandle[] = [];
  t.after(async () => {
    await Promise.all(handles.map((handle) => handle.cancel()));
    await rm(cwd, { force: true, recursive: true });
  });
  const replyPatch = reply ? await reply(cwd) : undefined;
  const binary = join(cwd, "codex");
  const trace = join(cwd, "fixture.ndjson");
  const normalized = records.map((record) => {
    if (record.dir !== "in" || typeof record.msg !== "object" || !record.msg.result || typeof record.msg.result !== "object") {
      return record;
    }
    const result = record.msg.result as Record<string, unknown>;
    if (!("thread" in result) || !("cwd" in result)) return record;
    const next: Record<string, unknown> = { ...result, cwd, approvalPolicy: "never" };
    delete next.sandbox;
    if (replyPatch) {
      for (const [key, value] of Object.entries(replyPatch)) {
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
    }
    return { ...record, msg: { ...record.msg, result: next } };
  });
  const fixtureLines = execEvents ?? normalized;
  await writeFile(trace, fixtureLines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const args = ["--codex", "--capture", cwd, execEvents ? "--replay" : "--jsonrpc", trace, ...fakeFlags];
  await writeFile(binary, `#!/bin/sh\nexport FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}\nexec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"\n`,
    { mode: 0o700 });
  const config = configSchema.parse({ backends: { codex: { ...settings, binary, profile_mode: mode } } });
  const adapter = codexAdapter(config, { approvalTimeoutMs, discoveryTimeoutMs, startLimits });
  const spec: RunSpec = {
    kind: "ask", cwd, runDir: cwd, prompt: "Test prompt", model: "gpt-6-luna", effort: "low",
    timeout_s: 5, env: { PATH: process.env.PATH ?? "", HOME: cwd, AGENT_MCP_DEPTH: "2" },
    child_mcp: ["allowed", "nested"], depth: 2, sandbox: "read-only",
  };
  const events: RunEvent[] = [];
  return {
    adapter, spec, cwd, events,
    exists: (name: string) => existsSync(join(cwd, name)),
    read: (name: string) => readFile(join(cwd, name), "utf8"),
    async argv() { return ndjson<string[]>(await this.read("argv.ndjson")); },
    async messages() { return ndjson<Message>(await this.read("stdin.ndjson")); },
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

test("Codex ask negotiates schema output, logs noise and shuts down on EOF", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...first], { fakeFlags: ["--noise"] });
  const handle = await fake.start({ output_schema: schema });
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.exit_code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.final_text, '{"answer":"ok"}');
  assert.deepEqual(result.structured_output, { answer: "ok" });
  assert.ok(result.session_id);
  assert.equal(handle.sessionId(), result.session_id);
  assert.ok(fake.events.some((event) => event.type === "message_delta"));
  assert.ok(fake.events.some((event) => event.type === "usage"));
  assert.ok(fake.events.some((event) => event.type === "warning" && event.text === "ignored a non-JSON output line"));
  assert.ok(!JSON.stringify(fake.events).includes("warning: not JSON"));
  assert.equal(await fake.read("eof"), "stdin closed\n");
  const [, argv] = await fake.argv();
  assert.deepEqual(argv.slice(0, 2), ["-c", "forced_login_method=chatgpt"]);
  assert.deepEqual(argv.slice(-3), ["app-server", "--listen", "stdio://"]);
  assert.ok(!argv.includes("-p"));
  assert.ok(argv.includes("mcp_servers.blocked.enabled=false"));
  assert.ok(argv.includes("mcp_servers.wrapper.enabled=false"));
  const disable = argv.indexOf("--disable");
  assert.ok(disable >= 0 && disable < argv.indexOf("app-server"));
  assert.equal(argv[disable + 1], "apps");
  assert.ok(!argv.includes("features.apps=false"));
  assert.ok(!argv.some((arg) => /mcp_servers\.(allowed|nested)\.enabled=false/.test(arg)));
  assert.ok(argv.includes('mcp_servers.nested.env.AGENT_MCP_DEPTH="2"'));
  assert.ok(argv.includes('mcp_servers.wrapper.env.AGENT_MCP_DEPTH="2"'));
  assert.equal(fake.adapter.capabilities().mcp_allowlist, "enforced");
  // #88: blocked but unsignalled, except full access, which can't carry the deny profile.
  assert.equal(fake.adapter.capabilities().credential_paths, "partial");
  assert.equal(fake.adapter.capabilities({ ...fake.spec, kind: "ask", sandbox: "danger-full-access" }).credential_paths, "partial");
  assert.equal(fake.adapter.capabilities({ ...fake.spec, kind: "implement", sandbox: "danger-full-access" }).credential_paths,
    "unenforced");
  const messages = await fake.messages();
  assert.deepEqual(messages[0].params, { clientInfo: { name: "agent-mcp", version: "0.0.0" }, capabilities: null });
  const thread = messages.find(({ method }) => method === "thread/start")?.params;
  assert.equal(thread?.model, "gpt-6-luna");
  assert.deepEqual(thread?.config, {});
  const turn = messages.find(({ method }) => method === "turn/start")?.params;
  assert.deepEqual(turn?.input, [{ type: "text", text: fake.spec.prompt, text_elements: [] }]);
  assert.deepEqual(turn?.outputSchema, schema);
  assert.equal(turn?.effort, "low");

  const inheriting = await fake.start({ child_mcp: "inherit", env: { ...fake.spec.env, AGENT_MCP_DEPTH: "4" } });
  assert.equal((await inheriting.done).status, "succeeded");
  const calls = await fake.argv();
  const isList = (args: string[]) => args.includes("mcp") && args.includes("list");
  // Rediscovered for every launch (A1: a server added later must be disabled too).
  assert.equal(calls.filter(isList).length, 2);
  const launched = calls.filter((args) => !isList(args));
  assert.ok(!launched[1].some((arg) => arg.endsWith(".enabled=false")));
  // Codex Apps stays on under inherit (#148); the multi-agent --disable flags are #145's.
  assert.ok(!launched[1].some((arg, i) => arg === "--disable" && launched[1][i + 1] === "apps"));
  assert.ok(launched[1].includes('mcp_servers.nested.env.AGENT_MCP_DEPTH="4"'));
  // Only the restricted run checked the thread inventory; the inherit run sent none (#146).
  assert.equal((await fake.messages()).filter(({ method }) => method === "mcpServerStatus/list").length, 1);
});

test("Codex runs native review and refuses a review target with a schema before spawning", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...recorded.slice(review)]);
  const spec = { kind: "review", review_target: "uncommitted", role: "reviewer", instructions: "Review only." } as const;
  await assert.rejects(fake.start({ ...spec, output_schema: schema }), UnsupportedError);
  assert.ok(!fake.exists("spawns"));
  const result = await (await fake.start(spec)).done;
  assert.equal(result.status, "succeeded");
  assert.match(result.final_text, /f\.txt/);
  const messages = await fake.messages();
  assert.deepEqual(messages.find(({ method }) => method === "review/start")?.params?.target, { type: "uncommittedChanges" });
  assert.deepEqual(messages.find(({ method }) => method === "thread/start")?.params, {
    cwd: fake.cwd, model: "gpt-6-luna", sandbox: "read-only", approvalPolicy: "never", ephemeral: false,
    developerInstructions: "Review only.",
    config: {
      "memories.use_memories": false, "memories.generate_memories": false,
      review_model: "gpt-6-luna", model_reasoning_effort: "low",
    },
  });
  assert.ok(fake.events.some((event) => event.type === "tool_call"));
  assert.ok(fake.events.some((event) => event.type === "tool_result" && event.ok));
});

for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
  for (const [web, web_search] of [[true, "live"], [false, "disabled"]] as const) {
    test(`Codex sends web_search=${web_search} on ${method}`, async (t) => {
      const lines = setup.map((record) => record.dir === "out" && typeof record.msg === "object"
        && record.msg.method === "thread/start" ? { ...record, msg: { ...record.msg, method } } : record);
      const fake = await harness(t, [...lines, ...first]);
      const session = method === "thread/fork" ? "01a22c96-0000-7000-8000-000000000000" : "01a22c96-5d43-7732-b8f8-e96864819707";
      const result = await (await fake.start({
        web, ...(method !== "thread/start" && { resume_session: session }), ...(method === "thread/fork" && { fork: true }),
      })).done;
      assert.equal(result.status, "succeeded");
      assert.deepEqual((await fake.messages()).find((message) => message.method === method)?.params?.config, { web_search });
    });
  }
}

test("Codex runs a native review with a custom target and no effort", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...recorded.slice(review)]);
  assert.equal((await (await fake.start({ kind: "review", effort: undefined, web: false })).done).status, "succeeded");
  const messages = await fake.messages();
  assert.deepEqual(messages.find(({ method }) => method === "review/start")?.params?.target, {
    type: "custom", instructions: fake.spec.prompt,
  });
  const config = messages.find(({ method }) => method === "thread/start")?.params?.config;
  assert.ok(config && typeof config === "object" && "review_model" in config);
  assert.equal(config.review_model, "gpt-6-luna");
  assert.equal("web_search" in config && config.web_search, "disabled");
  assert.equal(Object.hasOwn(config, "model_reasoning_effort"), false);
});

test("A Codex review with a schema and no target runs as an ordinary read-only turn", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...first]);
  const result = await (await fake.start({ kind: "review", role: "reviewer", output_schema: schema })).done;
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.structured_output, { answer: "ok" });
  const messages = await fake.messages();
  assert.ok(!messages.some(({ method }) => method === "review/start"));
  const thread = messages.find(({ method }) => method === "thread/start")?.params;
  assert.equal(thread?.sandbox, "read-only");
  assert.equal(thread?.model, "gpt-6-luna");
  assert.deepEqual(thread?.config, { "memories.use_memories": false, "memories.generate_memories": false });
  const turn = messages.find(({ method }) => method === "turn/start")?.params;
  assert.deepEqual(turn?.outputSchema, schema);
  assert.equal(turn?.effort, "low");
});

test("Codex review ignores the other turn id in turn/started, whatever arrives first", { timeout: 20_000 }, async (t) => {
  const lines = recorded.slice(review);
  const started = lines.findIndex((line) => line.dir === "in" && (line.msg as Message).method === "turn/started");
  // turn/started before the review/start reply: the adapter used to keep its (other) turn id and never finished.
  const reordered = [lines[0], lines[started], ...lines.slice(1, started), ...lines.slice(started + 1)];
  const fake = await harness(t, [...setup, ...reordered]);
  const result = await (await fake.start({ kind: "review", review_target: "uncommitted", role: "reviewer" })).done;
  assert.equal(result.status, "succeeded");
  assert.match(result.final_text, /f\.txt/);
});

test("Codex steers the active turn and interrupts it", { timeout: 20_000 }, async (t) => {
  const lines = fixture("steer-interrupt");
  const firstStart = written(lines, "turn/start");
  const secondStart = firstStart + 1 + written(lines.slice(firstStart + 1), "turn/start");
  const fake = await harness(t, [...lines.slice(0, firstStart), ...lines.slice(secondStart)]);
  let ready!: () => void;
  const active = new Promise<void>((resolve) => { ready = resolve; });
  const handle = await fake.start({}, (event) => {
    if (event.type === "message_delta") ready();
  });
  await assert.rejects(handle.send("too early", "steer"), UnsupportedError);
  await active;
  await handle.send("stop at five", "steer");
  await handle.cancel();
  assert.equal((await handle.done).status, "cancelled");
  const messages = await fake.messages();
  const steer = messages.find(({ method }) => method === "turn/steer")!;
  const interrupt = messages.find(({ method }) => method === "turn/interrupt")!;
  assert.equal(steer.params?.expectedTurnId, "01a22c98-6aca-7a01-a024-0957476084f6");
  assert.equal(interrupt.params?.turnId, steer.params.expectedTurnId);
  assert.deepEqual(steer.params?.input, [{ type: "text", text: "stop at five", text_elements: [] }]);
});

test("Codex sends images on the initial turn, queues a follow-up, and keeps the last answer", { timeout: 20_000 }, async (t) => {
  const turn = [...first];
  const delta = turn.findIndex(({ msg }) => typeof msg === "object" && msg.method === "item/agentMessage/delta");
  turn.splice(delta + 1, 0,
    { t: 0, dir: "out", msg: { id: 91, method: "turn/steer" } },
    { t: 0, dir: "in", msg: { id: 91, result: {} } },
  );
  const fake = await harness(t, [...setup, ...turn, ...second]);
  let followUp: Promise<void> | undefined;
  const images = [{ mime: "image/png", data: "iVBORw0KGgo=" }, { mime: "image/jpeg", data: "/9j/" }] satisfies RunSpec["images"];
  const handle = await fake.start({ images }, (event) => {
    if (event.type === "message_delta" && !followUp) {
      followUp = handle.send("Follow-up", "follow_up").then(() => handle.send("Continue", "steer"));
    }
  });
  const result = await handle.done;
  await followUp;
  assert.equal(result.status, "succeeded");
  assert.match(result.final_text, /read-only/);
  const messages = await fake.messages();
  const turns = messages.filter(({ method }) => method === "turn/start");
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0].params?.input, [
    { type: "text", text: fake.spec.prompt, text_elements: [] },
    { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
    { type: "image", url: "data:image/jpeg;base64,/9j/" },
  ]);
  assert.deepEqual(turns[1].params?.input, [{ type: "text", text: "Follow-up", text_elements: [] }]);
  assert.deepEqual(messages.find(({ method }) => method === "turn/steer")?.params?.input,
    [{ type: "text", text: "Continue", text_elements: [] }]);
});

test("Codex marks the first text of each message, also when the one before it never completed", { timeout: 20_000 }, async (t) => {
  const at = first.findIndex(({ msg }) => typeof msg === "object" && msg.method === "item/agentMessage/delta");
  const { msg } = first[at];
  assert.ok(typeof msg === "object");
  const delta = (itemId: string, text: string) => ({ ...first[at], msg: { ...msg, params: { ...msg.params as object, itemId, delta: text } } });
  const fake = await harness(t, [...setup, ...first.slice(0, at), delta("x", "a"), delta("x", "b"), delta("y", "c"), delta("y", "d"), ...first.slice(at)]);
  assert.equal((await (await fake.start()).done).status, "succeeded");
  assert.deepEqual(fake.events.flatMap((event) => event.type === "message_delta" ? [[event.text, event.first ?? false]] : []).slice(0, 4),
    [["a", true], ["b", false], ["c", true], ["d", false]]);
});

test("Codex advertises images for app-server turns that accept them", async (t) => {
  const { adapter, spec } = await harness(t);
  assert.equal(adapter.capabilities(spec).images, true);
  assert.equal(adapter.capabilities({ ...spec, kind: "implement" }).images, true);
  assert.equal(adapter.capabilities({ ...spec, kind: "review" }).images, false);
  assert.equal(adapter.capabilities({ ...spec, kind: "review", output_schema: schema }).images, true);
  const exec = await harness(t, [], { mode: "exec" });
  assert.equal(exec.adapter.capabilities(exec.spec).images, false);
});

test("deep dive refusal: Codex capability answers follow the run's shape", async (t) => {
  for (const mode of ["app-server", "exec"] as const) {
    const { adapter, spec } = await harness(t, [], { mode });
    const app = mode === "app-server";
    const answer = (extra: Partial<RunSpec>) => {
      const { steer, resume, output_schema, images } = adapter.capabilities({ ...spec, ...extra });
      return { steer, resume, output_schema, images };
    };
    const turn = { steer: app, resume: true, output_schema: true, images: app };
    const native = { steer: false, resume: app, output_schema: true, images: false };
    assert.deepEqual(answer({}), turn);
    assert.deepEqual(answer({ output_schema: schema }), turn);
    assert.deepEqual(answer({ kind: "review" }), native);
    assert.deepEqual(answer({ kind: "review", output_schema: schema }), turn);
    assert.deepEqual(answer({ kind: "review", review_target: "uncommitted" }), { ...native, output_schema: false });
    assert.deepEqual(adapter.capabilities(), adapter.capabilities(spec));
  }
});

test("deep dive steer: a Codex native review refuses a steer and sends none", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...recorded.slice(review)]);
  let steer: Promise<unknown> | undefined;
  const handle = await fake.start({ kind: "review" }, (event) => {
    if (event.type === "message") steer ??= handle.send("Steer", "steer").catch((error: unknown) => error);
  });
  assert.equal((await handle.done).status, "succeeded");
  assert.ok((await steer) instanceof UnsupportedError);
  assert.ok((await fake.messages()).every(({ method }) => method !== "turn/steer"));
});

test("Codex requests a service tier and warns once if the thread uses another tier", { timeout: 20_000 }, async (t) => {
  for (const serviceTier of ["priority", "default"]) {
    const fake = await harness(t, [...setup, ...first], { reply: async () => ({ serviceTier }) });
    const result = await (await fake.start({ service_tier: "priority" })).done;
    assert.equal(result.status, "succeeded");
    assert.equal((await fake.messages()).find(({ method }) => method === "thread/start")?.params?.serviceTier, "priority");
    assert.deepEqual(fake.events.flatMap((event) => event.type === "warning" ? [event.text] : []),
      serviceTier === "priority" ? [] : ["Codex service tier differs from the requested tier"]);
  }
});

test("Codex resumes with the current sandbox and warns about malformed structured output", { timeout: 20_000 }, async (t) => {
  const lines = [...setup, ...second].map((record) => {
    if (record.dir === "out" && typeof record.msg === "object" && record.msg.method === "thread/start") {
      return { ...record, msg: { ...record.msg, method: "thread/resume" } };
    }
    return record;
  });
  const fake = await harness(t, lines);
  const session = "01a22c96-5d43-7732-b8f8-e96864819707";
  const result = await (await fake.start({
    kind: "implement", resume_session: session, sandbox: "workspace-write", instructions: "Current role.", output_schema: schema,
    service_tier: "default",
  })).done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.session_id, session);
  assert.equal(result.structured_output, undefined);
  assert.ok(fake.events.some((event) => event.type === "warning" && /valid JSON/.test(event.text)));
  const messages = await fake.messages();
  const resume = messages.find(({ method }) => method === "thread/resume")!;
  assert.deepEqual(resume.params, {
    threadId: session, cwd: fake.cwd, sandbox: "workspace-write", approvalPolicy: "never",
    model: "gpt-6-luna", serviceTier: "default", developerInstructions: "Current role.", config: {}, excludeTurns: true,
  });
  assert.equal(messages.find(({ method }) => method === "turn/start")?.params?.effort, "low");
});

test("Codex forks into the current worktree and reports only the new thread", { timeout: 20_000 }, async (t) => {
  const source = "01a22c96-0000-7000-8000-000000000000";
  const forkId = "01a22c96-5d43-7732-b8f8-e96864819707";
  const forkSetup = setup.map((record) => record.dir === "out" && typeof record.msg === "object"
    && record.msg.method === "thread/start" ? { ...record, msg: { ...record.msg, method: "thread/fork" } } : record);
  const spec = { resume_session: source, fork: true } as const;

  await t.test("uses the new settings and counts usage from the fork", async (st) => {
    const priorUsage = (threadId: string, inputTokens: number): RecordLine => ({
      t: 0, dir: "in", msg: { method: "thread/tokenUsage/updated", params: {
        threadId, turnId: "previous", tokenUsage: { total: { inputTokens, outputTokens: 5, totalTokens: inputTokens + 5 } },
      } },
    });
    const fake = await harness(st, [
      ...forkSetup.slice(0, -1),
      priorUsage(source, 1_000), priorUsage(forkId, 100), forkSetup.at(-1)!,
      first[0], priorUsage(source, 2_000), priorUsage(forkId, 50), ...first.slice(1),
    ], { reply: async (cwd) => ({ sandbox: { type: "workspaceWrite", networkAccess: false, writableRoots: [cwd] } }) });
    assert.equal(fake.adapter.capabilities().fork, true);
    assert.equal(fake.adapter.capabilities({ ...fake.spec, profile: "test" }).fork, false);
    const handle = await fake.start({
      ...spec, kind: "implement", sandbox: "workspace-write", instructions: "Fork role.", service_tier: "default",
    });
    const result = await handle.done;
    assert.equal(result.status, "succeeded");
    assert.equal(result.session_id, forkId);
    assert.equal(handle.sessionId(), forkId);
    const messages = await fake.messages();
    assert.deepEqual(messages.find(({ method }) => method === "thread/fork")?.params, {
      threadId: source, cwd: fake.cwd, sandbox: "workspace-write", approvalPolicy: "never", model: "gpt-6-luna",
      serviceTier: "default", developerInstructions: "Fork role.", config: {}, excludeTurns: true, ephemeral: false,
    });
    for (const method of ["mcpServerStatus/list", "turn/start"]) {
      assert.equal(messages.find((msg) => msg.method === method)?.params?.threadId, forkId);
    }
    assert.deepEqual(result.usage, { input_tokens: 26_988, output_tokens: 10, total_tokens: 26_998 });
    assert.deepEqual(fake.events.flatMap((event) => event.type === "usage" ? [event.usage] : []), [result.usage]);
  });

  await t.test("rejects the source id in the reply", async (st) => {
    const fake = await harness(st, [...forkSetup, ...first], { reply: async () => ({ thread: { id: source } }) });
    const handle = await fake.start(spec);
    const result = await handle.done;
    assert.equal(result.status, "failed");
    assert.equal(result.error, "effective_settings_mismatch: thread");
    assert.equal(result.session_id, undefined);
    assert.equal(handle.sessionId(), undefined);
    assert.ok(!(await fake.messages()).some(({ method }) => method === "turn/start"));
  });

  await t.test("cancels while the fork reply is pending", async (st) => {
    const fake = await harness(st, [...forkSetup.slice(0, -1), first[0]]);
    const handle = await fake.start(spec);
    while (!(fake.exists("stdin.ndjson") && (await fake.messages()).some(({ method }) => method === "thread/fork"))) {
      await sleep(10, undefined, { signal: st.signal });
    }
    assert.equal(handle.sessionId(), undefined);
    await handle.cancel();
    const result = await handle.done;
    assert.equal(result.status, "cancelled");
    assert.equal(result.session_id, undefined);
    assert.ok(!(await fake.messages()).some(({ method }) => method === "turn/interrupt" || method === "turn/start"));
  });
});

test("Codex compacts before the first turn (#209)", { timeout: 30_000 }, async (t) => {
  const threadId = "01a22c96-5d43-7732-b8f8-e96864819707";
  const source = "01a22c96-0000-7000-8000-000000000000";
  const turnId = "compact-turn";
  const spec = { compact: true, resume_session: threadId } as const;
  const line = (dir: string, msg: Message): RecordLine => ({ t: 0, dir, msg });
  const notify = (method: string, params: object) => line("in", { method, params: { threadId, ...params } });
  const turn = (method: string, status: string) => notify(method, { turn: { id: turnId, status } });
  const usage = (inputTokens: number, outputTokens: number) => notify("thread/tokenUsage/updated", {
    turnId, tokenUsage: { total: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } },
  });
  const start = line("out", { id: 100, method: "thread/compact/start" });
  const reply = line("in", { id: 100, result: {} });
  const started = turn("turn/started", "inProgress");
  const compacted = notify("item/completed", { turnId, item: { id: "compact-item", type: "contextCompaction" } });
  const completed = turn("turn/completed", "completed");
  const sessionSetup = (fork = false) => setup.map((record) => record.dir === "out" && typeof record.msg === "object"
    && record.msg.method === "thread/start" ? { ...record, msg: { ...record.msg, method: fork ? "thread/fork" : "thread/resume" } } : record);
  const turnRequests = async (fake: Awaited<ReturnType<typeof harness>>) => (await fake.messages())
    .filter(({ method }) => method && /^(thread\/(resume|fork|compact\/start)|turn\/start|review\/start)$/.test(method));

  await t.test("early completion, late usage, and compaction output", async (st) => {
    const fake = await harness(st, [...sessionSetup(), start, started, usage(1_000, 10), compacted,
      notify("item/agentMessage/delta", { turnId, delta: "compaction text" }),
      notify("item/completed", { turnId, item: { id: "message", type: "agentMessage", text: "compaction text" } }),
      notify("item/started", { turnId, item: { id: "tool", type: "commandExecution" } }),
      line("in", { id: "compact-approval", method: "item/commandExecution/requestApproval" }),
      line("out", { id: "compact-approval" }), completed, reply,
      first[0], usage(2_000, 12),
      notify("item/agentMessage/delta", { turnId, delta: "late compaction text" }), ...first.slice(1, -1),
      usage(2_000, 12), first.at(-1)!,
    ]);
    assert.equal(fake.adapter.capabilities().compact, true);
    assert.equal(fake.adapter.capabilities({ ...fake.spec, profile: "test" }).compact, false);
    const result = await (await fake.start(spec)).done;
    assert.equal(result.status, "succeeded");
    assert.equal(result.final_text, '{"answer":"ok"}');
    assert.deepEqual(result.denied_actions, []);
    assert.deepEqual(result.usage, { input_tokens: 25_088, output_tokens: 3, total_tokens: 25_091 });
    assert.deepEqual(fake.events.flatMap((event) => event.type === "usage" ? [event.usage] : []), [result.usage]);
    assert.equal(fake.events.filter((event) => event.type === "status" && event.status === "compacted").length, 1);
    assert.ok(!JSON.stringify(fake.events).includes("compaction text"));
    assert.ok(!fake.events.some((event) => event.type === "tool_call" || event.type === "permission_denied"));
    const requests = await turnRequests(fake);
    assert.deepEqual(requests.map(({ method }) => method), ["thread/resume", "thread/compact/start", "turn/start"]);
    assert.deepEqual(requests[1].params, { threadId });
    assert.deepEqual((await fake.messages()).find(({ id }) => id === "compact-approval")?.result, { decision: "decline" });
  });

  await t.test("native review on the fork", async (st) => {
    const fake = await harness(st, [...sessionSetup(true), start, reply,
      line("in", { method: "turn/completed", params: { threadId: source, turn: { id: "source-turn", status: "failed" } } }),
      started, compacted, completed, ...recorded.slice(review)]);
    const result = await (await fake.start({ ...spec, resume_session: source, fork: true, kind: "review" })).done;
    assert.equal(result.status, "succeeded");
    const requests = await turnRequests(fake);
    assert.deepEqual(requests.map(({ method }) => method), ["thread/fork", "thread/compact/start", "review/start"]);
    assert.equal(requests[0].params?.threadId, source);
    assert.deepEqual(requests[1].params, { threadId });
    assert.equal(requests[2].params?.threadId, threadId);
  });

  for (const status of ["failed", "interrupted", "request rejected"]) {
    await t.test(status, async (st) => {
      const end = status === "request rejected"
        ? [line("in", { id: 100, error: { message: "refused" } })]
        : [reply, started, turn("turn/completed", status)];
      const fake = await harness(st, [...sessionSetup(), start, ...end, first[0]]);
      const result = await (await fake.start(spec)).done;
      assert.equal(result.status, "failed");
      assert.equal(result.error, "session compaction failed");
      assert.deepEqual((await turnRequests(fake)).map(({ method }) => method), ["thread/resume", "thread/compact/start"]);
      assert.ok(!fake.events.some((event) => event.type === "status" && event.status === "compacted"));
    });
  }

  for (const how of ["turn/completed", "error"]) {
    await t.test(`quota used up during compaction, told by ${how}`, async (st) => {
      const error = { message: "SECRET-TEXT", codexErrorInfo: "usageLimitExceeded", additionalDetails: null };
      const end = how === "error" ? line("in", { method: how, params: { threadId, turnId, willRetry: false, error } })
        : line("in", { method: how, params: { threadId, turn: { id: turnId, items: [], status: "failed", error } } });
      const fake = await harness(st, [...sessionSetup(), start, reply, started, end, first[0]]);
      const result = await (await fake.start(spec)).done;
      assert.deepEqual([result.status, result.error, result.failure], ["failed", "session compaction failed", "quota_exhausted"]);
      assert.deepEqual((await turnRequests(fake)).map(({ method }) => method), ["thread/resume", "thread/compact/start"]);
    });
  }

  await t.test("app-server exits during compaction", async (st) => {
    const fake = await harness(st, [...sessionSetup(), start, reply, started, first[0]]);
    const handle = await fake.start(spec);
    while (!(fake.exists("stdin.ndjson") && (await fake.messages()).some(({ method }) => method === "thread/compact/start"))) {
      await sleep(10, undefined, { signal: st.signal });
    }
    assert.ok(handle.pid);
    process.kill(handle.pid, "SIGTERM");
    const result = await handle.done;
    assert.equal(result.status, "failed");
    assert.equal(result.error, "session compaction failed");
    assert.deepEqual((await turnRequests(fake)).map(({ method }) => method), ["thread/resume", "thread/compact/start"]);
  });

  // The replay prints a warning immediately before each inbound line. Act on either side of turn/started.
  const beforeStarted = sessionSetup().filter(({ dir }) => dir === "in").length + 2;
  for (const afterStarted of [false, true]) {
    await t.test(`cancel ${afterStarted ? "after" : "before"} the compaction turn id`, async (st) => {
      const fake = await harness(st, [...sessionSetup(), start, reply, started, compacted,
        line("out", { id: 101, method: "turn/interrupt" }), line("in", { id: 101, result: {} }),
        turn("turn/completed", "interrupted"), first[0],
      ], { fakeFlags: ["--noise"] });
      let warnings = 0;
      let cancellation: Promise<void> | undefined;
      const handle = await fake.start(spec, (event) => {
        if (event.type === "warning" && ++warnings === beforeStarted + Number(afterStarted)) cancellation = handle.cancel();
      });
      const result = await handle.done;
      assert.equal(result.status, "cancelled");
      assert.equal(result.error, undefined);
      assert.ok(cancellation);
      await cancellation;
      const messages = await fake.messages();
      assert.deepEqual(messages.filter(({ method }) => method === "turn/interrupt").map(({ params }) => params),
        [{ threadId, turnId }]);
      assert.deepEqual((await turnRequests(fake)).map(({ method }) => method), ["thread/resume", "thread/compact/start"]);
    });
  }

  await t.test("refuses steer and queues follow-up during compaction", async (st) => {
    const fake = await harness(st, [...sessionSetup(), start, reply, started, compacted, completed, ...first, ...second],
      { fakeFlags: ["--noise"] });
    let warnings = 0;
    let steer: Promise<unknown> | undefined;
    let followUp: Promise<void> | undefined;
    const handle = await fake.start(spec, (event) => {
      if (event.type !== "warning" || ++warnings !== beforeStarted + 1) return;
      steer = handle.send("Steer", "steer").catch((error: unknown) => error);
      followUp = handle.send("Follow-up", "follow_up");
    });
    assert.equal((await handle.done).status, "succeeded");
    assert.ok((await steer) instanceof UnsupportedError);
    assert.ok(followUp);
    await followUp;
    const requests = await turnRequests(fake);
    assert.deepEqual(requests.map(({ method }) => method), ["thread/resume", "thread/compact/start", "turn/start", "turn/start"]);
    assert.deepEqual(requests.slice(2).map(({ params }) => (params?.input as { text: string }[] | undefined)?.[0].text),
      ["Test prompt", "Follow-up"]);
  });
});

test("Codex resumes a native review with the current model and effort", { timeout: 20_000 }, async (t) => {
  const lines = [...setup, ...recorded.slice(review)].map((record) => {
    if (record.dir === "out" && typeof record.msg === "object" && record.msg.method === "thread/start") {
      return { ...record, msg: { ...record.msg, method: "thread/resume" } };
    }
    return record;
  });
  const fake = await harness(t, lines);
  const session = "01a22c96-5d43-7732-b8f8-e96864819707";
  const result = await (await fake.start({ kind: "review", resume_session: session })).done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.session_id, session);
  const resume = (await fake.messages()).find(({ method }) => method === "thread/resume")?.params;
  assert.deepEqual(resume?.config, { review_model: "gpt-6-luna", model_reasoning_effort: "low" });
});

const credentials = ["/c/a", '/c/q"b\\', "/c/del\x7f"];
const denyAll = { "/c/a": "deny", '/c/q"b\\': "deny", "/c/del\x7f": "deny" };

test("Codex app-server replaces the sandbox with a credential profile, read-only for a review (#88)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...recorded.slice(review)]);
  const result = await (await fake.start({
    kind: "review", review_target: "uncommitted", role: "reviewer", sandbox: "workspace-write", credential_paths: credentials,
  })).done;
  assert.equal(result.status, "succeeded");
  const params = (await fake.messages()).find(({ method }) => method === "thread/start")?.params;
  assert.ok(params && !Object.hasOwn(params, "sandbox"));
  assert.deepEqual(params.config, {
    "memories.use_memories": false, "memories.generate_memories": false,
    default_permissions: "agent-mcp", permissions: { "agent-mcp": { extends: ":read-only", filesystem: denyAll } },
    review_model: "gpt-6-luna", model_reasoning_effort: "low",
  });
});

test("Codex app-server resume carries the same credential profile, :workspace for workspace-write (#88)", { timeout: 20_000 }, async (t) => {
  const lines = [...setup, ...second].map((record) => {
    if (record.dir === "out" && typeof record.msg === "object" && record.msg.method === "thread/start") {
      return { ...record, msg: { ...record.msg, method: "thread/resume" } };
    }
    return record;
  });
  const fake = await harness(t, lines);
  const session = "01a22c96-5d43-7732-b8f8-e96864819707";
  await (await fake.start({ kind: "implement", resume_session: session, sandbox: "workspace-write", credential_paths: credentials })).done;
  const params = (await fake.messages()).find(({ method }) => method === "thread/resume")?.params;
  assert.ok(params && !Object.hasOwn(params, "sandbox"));
  assert.deepEqual(params.config, {
    default_permissions: "agent-mcp", permissions: { "agent-mcp": { extends: ":workspace", filesystem: denyAll } },
  });
});

test("Codex passes the overlay and the XDG folders to agent-mcp's own MCP entry", { timeout: 20_000 }, async (t) => {
  const list = JSON.stringify([
    { name: "nested", transport: { type: "stdio", command: "/bin/agent-mcp", env: null } },
    { name: "agent_mcp", transport: { type: "stdio", command: "node", args: ["/src/cli.ts", "serve"] } },
    { name: "agent-mcp", transport: { type: "stdio", command: "agent-mcp", env: { AGENT_MCP_CONFIG: "/own.json" } } },
    { name: "allowed", transport: { type: "stdio", command: "server" } },
  ]);
  const fake = await harness(t, [...setup, ...first], { fakeFlags: ["--mcp-list", list] });
  const handle = await fake.start({ child_mcp: "inherit", env: {
    ...fake.spec.env, AGENT_MCP_CONFIG: '/o/"a"\x7f.json', XDG_CONFIG_HOME: "/c", XDG_STATE_HOME: "/s", XDG_RUNTIME_DIR: "/r",
  } });
  assert.equal((await handle.done).status, "succeeded");
  const argv = (await fake.argv()).filter((args) => !args.includes("list")).at(-1)!;
  const overlay = 'AGENT_MCP_CONFIG="/o/\\"a\\"\\u007f.json"';
  const folders = ['XDG_CONFIG_HOME="/c"', 'XDG_STATE_HOME="/s"'];
  const expected = (name: string, values: string[]) => values.map((value) => `mcp_servers.${name}.env.${value}`);
  assert.deepEqual(argv.filter((arg) => arg.startsWith("mcp_servers.")), [
    ...expected("nested", ['AGENT_MCP_DEPTH="2"', overlay, ...folders]),
    ...expected("agent_mcp", ['AGENT_MCP_DEPTH="2"', overlay, ...folders]),
    // The entry's own env wins.
    ...expected("agent-mcp", ['AGENT_MCP_DEPTH="2"', ...folders]),
  ]);
});

test("an HTTP server named agent-mcp gets no env override", { timeout: 20_000 }, async (t) => {
  const list = JSON.stringify([{ name: "agent-mcp", transport: { type: "streamable_http", url: "http://127.0.0.1:1/mcp" } }]);
  const fake = await harness(t, [...setup, ...first], { fakeFlags: ["--mcp-list", list] });
  assert.equal((await (await fake.start({ child_mcp: "inherit" })).done).status, "succeeded");
  const argv = (await fake.argv()).filter((args) => !args.includes("list")).at(-1)!;
  assert.deepEqual(argv.filter((arg) => arg.startsWith("mcp_servers.")), []);
});

test("a record Codex's handler cannot take fails that run only, on both transports (#224)", { timeout: 20_000 }, async (t) => {
  // Records after the app server's last turn are ignored before anything handles them, so it has no case after success.
  for (const [mode, type] of [["exec", "message"], ["exec", "usage"], ["app-server", "message"]] as const) {
    const fake = mode === "exec" ? await harness(t, [], { mode, execEvents }) : await harness(t, [...setup, ...first]);
    let thrown = false;
    const handle = await fake.start({}, (event) => {
      if (event.type !== type || thrown) return;
      thrown = true;
      throw new Error("SENTINEL transient");
    });
    const outcome = await handle.done;
    const label = `${mode}, ${type}`;
    assert.deepEqual([outcome.status, outcome.error, outcome.diagnostic],
      ["failed", "backend_event_unhandled", "Error: SENTINEL transient"], label);
    assert.ok(outcome.session_id, label);
    assert.equal(outcome.session_id, handle.sessionId(), label);
    assert.equal(fake.events.filter((event) => event.type === "error" && event.text === "backend_event_unhandled").length, 1, label);
    assert.ok(!JSON.stringify(fake.events).includes("SENTINEL"), label);
  }
});

test("launch handles no record after one it could not handle, and stops the child (#224)", { timeout: 20_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-codex-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const events: RunEvent[] = [];
  const seen: unknown[] = [];
  const child = await launch<unknown>("/bin/sh", ["-c", "echo '{\"n\":1}'; echo '{\"n\":2}'; echo noise; exec sleep 60"],
    { cwd, env: { PATH: process.env.PATH ?? "" } }, (event) => { events.push(event); }, (message) => {
      seen.push(message);
      throw new Error("SENTINEL");
    });
  assert.equal((await child.closed).signal, "SIGTERM");
  assert.deepEqual(seen, [{ n: 1 }]);
  assert.deepEqual(events.map((event) => "text" in event && event.text), ["backend_event_unhandled"]);
});

test("a turn/completed with status failed and no error ends the run failed with its turn status", { timeout: 20_000 }, async (t) => {
  const completed = first[20].msg as Message & { params: { threadId: string; turn: Record<string, unknown> } };
  const msg = { ...completed, params: { ...completed.params, turn: { ...completed.params.turn, status: "failed", error: null } } };
  const fake = await harness(t, [...setup, ...first.slice(0, 8), { t: 0, dir: "in", msg }]);
  const outcome = await (await fake.start()).done;
  assert.deepEqual([outcome.status, outcome.error], ["failed", "Codex turn status: failed"]);
});

test("launch runs the binary itself when the wrapper's interpreter is missing", { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "agent-mcp-codex-"));
  const saved = { HERDR_ENV: process.env.HERDR_ENV, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { force: true, recursive: true });
  });
  Object.assign(process.env, { HERDR_ENV: "1", XDG_STATE_HOME: home });
  const wrapper = join(home, "herdr-run");
  await writeFile(wrapper, `#!${join(home, "no-interpreter")}\n`, { mode: 0o700 });
  await recordHerdr(stateDir(process.env), wrapper, "probe-interpreter", true);
  const warnings = t.mock.method(process.stderr, "write", () => true);
  const seen: unknown[] = [];
  const config = configSchema.parse({ herdr: { enabled: true, wrapper } });
  const child = await launch<unknown>("/bin/sh", ["-c", "echo '{\"n\":1}'"],
    { cwd: home, env: { PATH: process.env.PATH ?? "" }, herdr: { config, label: "probe-interpreter" } },
    () => {}, (message) => seen.push(message));
  assert.equal((await child.closed).exit_code, 0);
  assert.deepEqual(seen, [{ n: 1 }]);
  assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes("the wrapper was not found")));
});

test("deep dive guard: a completion deferred behind an approval reply fails that run only", { timeout: 20_000 }, async (t) => {
  const request = approvals[8].msg as Message;
  const fake = await harness(t, [
    ...approvals.slice(0, 8),
    { t: 8, dir: "note", msg: "pause stdin" },
    // Larger than the pipe, so the reply's write is still pending when the turn completes.
    { t: 8, dir: "in", msg: { ...request, id: "x".repeat(1024 * 1024) } },
    { t: 9, dir: "in", msg: { method: "turn/completed", params: { threadId: "approval-thread", turn: {
      id: "approval-turn", items: [], status: "failed", error: { message: "boom", codexErrorInfo: null, additionalDetails: null } } } } },
  ]);
  let thrown = false;
  const handle = await fake.start({}, (event) => {
    if (event.type !== "error" || thrown) return;
    thrown = true;
    throw new Error("SENTINEL deferred");
  });
  // Unguarded, the run would never end.
  const stop = setTimeout(() => process.kill(-handle.pid!, "SIGKILL"), 5_000);
  const outcome = await handle.done.finally(() => clearTimeout(stop));
  assert.deepEqual([outcome.status, outcome.error, outcome.diagnostic],
    ["failed", "backend_event_unhandled", "Error: SENTINEL deferred"]);
  assert.deepEqual(outcome.denied_actions, ["item/commandExecution/requestApproval"]);
});

test("deep dive guard: readLines gives up on a line over the limit and reads nothing after it", async () => {
  const read = async (...chunks: string[]) => {
    const seen: string[] = [];
    let tooLong = 0;
    const stream = Readable.from(chunks.map((chunk) => Buffer.from(chunk)), { objectMode: false });
    readLines(stream, (line) => seen.push(line), () => { tooLong++; }, 5);
    await new Promise((resolve) => stream.once("close", resolve));
    return { seen, tooLong };
  };
  // The limit is per line, and a line of exactly the limit passes.
  assert.deepEqual(await read("12345\n123", "45\n1"), { seen: ["12345", "12345", "1"], tooLong: 0 });
  assert.deepEqual(await read("ok\n123", "456", "789\nlater\n", "1234567\nlast"), { seen: ["ok"], tooLong: 1 });
  assert.deepEqual(await read("ok\n123456\nlater\n"), { seen: ["ok"], tooLong: 1 });
});

test("deep dive guard: launch stops a child whose output line never ends", { timeout: 40_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-codex-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const events: RunEvent[] = [];
  const seen: unknown[] = [];
  const child = await launch<unknown>("/bin/sh", ["-c", "head -c 70000000 /dev/zero | tr '\\0' x; exec sleep 60"],
    { cwd, env: { PATH: process.env.PATH ?? "" } }, (event) => { events.push(event); }, (message) => seen.push(message));
  t.after(() => child.signalGroup("SIGKILL"));
  const closed = await Promise.race([child.closed, sleep(20_000, "still open" as const, { ref: false })]);
  assert.deepEqual(closed, { exit_code: null, signal: "SIGTERM" });
  assert.deepEqual(seen, []);
  assert.deepEqual(events.map((event) => "text" in event && event.text), ["backend_event_unhandled"]);
  assert.match(String(child.unhandled()?.error), /output line too long/);
});

test("Codex exec passes the credential profile instead of --sandbox; full access and an empty list keep it (#88)",
  { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { mode: "exec", execEvents });
  const cases: [Partial<RunSpec>, string][] = [
    [{ kind: "ask", sandbox: "danger-full-access", credential_paths: credentials }, ":read-only"],
    [{ kind: "implement", sandbox: "workspace-write", credential_paths: credentials }, ":workspace"],
    [{ kind: "implement", sandbox: "danger-full-access", credential_paths: credentials }, "danger-full-access"],
    [{ kind: "implement", sandbox: "workspace-write", credential_paths: [] }, "workspace-write"],
  ];
  for (const [spec, expected] of cases) {
    assert.equal((await (await fake.start(spec)).done).status, "succeeded");
    const argv = (await fake.argv()).filter((args) => !args.includes("list")).at(-1)!;
    assert.ok(!argv.some((arg) => arg.startsWith("sandbox_mode")));
    if (!expected.startsWith(":")) {
      const execIndex = argv.indexOf("exec");
      assert.deepEqual(argv.slice(execIndex, execIndex + 3), ["exec", "--sandbox", expected]);
      assert.ok(!argv.some((arg) => arg.startsWith("default_permissions") || arg.startsWith("permissions.")));
      continue;
    }
    assert.ok(!argv.includes("--sandbox"));
    assert.ok(argv.includes('default_permissions="agent-mcp"'));
    const profile = argv.find((arg) => arg.startsWith("permissions.agent-mcp="));
    assert.equal(profile, `permissions.agent-mcp={extends="${expected}",filesystem={"/c/a"="deny","/c/q\\"b\\\\"="deny","/c/del\\u007f"="deny"}}`);
    // TOML needs DEL escaped; JSON.stringify leaves it raw (#88 review).
    assert.ok(!profile!.includes("\x7f"));
    // The quoted keys are TOML basic strings: JSON's escaping reads them back to the same paths.
    assert.deepEqual([...profile!.matchAll(/("(?:[^"\\]|\\.)*")="deny"/g)].map((m) => JSON.parse(m[1])), credentials);
  }
});

test("Codex declines each approval and rejects unsupported server methods", { timeout: 20_000 }, async (t) => {
  const lines = [...approvals];
  lines.splice(14, 0,
    { t: 14, dir: "in", msg: { id: 4, method: "unknown/request" } },
    { t: 14, dir: "out", msg: { id: 4 } },
  );
  const fake = await harness(t, lines, { fakeFlags: ["--exit", "7"] });
  const result = await (await fake.start()).done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.exit_code, 0);
  assert.deepEqual(result.denied_actions, [
    "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
  ]);
  const replies = (await fake.messages()).filter(({ method }) => !method);
  assert.deepEqual(replies, [
    { jsonrpc: "2.0", id: "command-approval", result: { decision: "decline" } },
    { jsonrpc: "2.0", id: "file-approval", result: { decision: "decline" } },
    { jsonrpc: "2.0", id: "permissions-approval", result: { permissions: {}, scope: "turn" } },
    { jsonrpc: "2.0", id: 4, error: { code: -32601, message: "Method not supported" } },
  ]);
  assert.equal(await fake.read("eof"), "stdin closed\n");
});

test("Codex fails a run when an approval answer cannot be written in time", { timeout: 20_000 }, async (t) => {
  const request = approvals[8].msg as Message;
  const fake = await harness(t, [
    ...approvals.slice(0, 8),
    { t: 8, dir: "note", msg: "pause stdin" },
    { t: 8, dir: "in", msg: { ...request, id: "x".repeat(1024 * 1024) } },
    ...approvals.slice(14, 16),
  ], { approvalTimeoutMs: 25 });
  const result = await (await fake.start()).done;
  assert.equal(result.status, "failed");
  assert.equal(result.error, "approval_unanswered");
  assert.ok(fake.events.some((event) => event.type === "error" && event.text === "approval_unanswered"));
});

test("Codex sends SIGTERM if app-server stays open after EOF", { timeout: 9_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...first], { fakeFlags: ["--sleep", "15000"] });
  const result = await (await fake.start()).done;
  assert.equal(await fake.read("eof"), "stdin closed\n");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.exit_code, 0);
  assert.equal(result.status, "succeeded");
});

const execEvents = [
  { type: "thread.started", thread_id: "exec-session" },
  { type: "item.completed", item: { type: "agent_message", text: "Exec answer" } },
  { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } },
];

test("Codex exec supports a plain-directory ask, resume, and native review", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { mode: "exec", execEvents });
  assert.equal(fake.adapter.capabilities().steer, false);
  assert.equal(fake.adapter.capabilities().interrupt, false);
  assert.equal(fake.adapter.capabilities().fork, false);
  assert.equal(fake.adapter.capabilities().compact, false);
  await assert.rejects(fake.start({ resume_session: "source", fork: true }), UnsupportedError);
  const handle = await fake.start({ profile: "test" });
  await assert.rejects(handle.send("steer", "steer"), UnsupportedError);
  const ask = await handle.done;
  assert.equal(ask.status, "succeeded");
  assert.equal(ask.final_text, "Exec answer");
  assert.equal(ask.structured_output, undefined);
  assert.equal(await fake.read("stdin.ndjson"), "Test prompt\n");
  assert.ok(!fake.exists("schema.json"));
  const resumed = await fake.start({ resume_session: ask.session_id, profile: "test", service_tier: "priority", web: true });
  assert.equal((await resumed.done).status, "succeeded");
  const reviewed = await fake.start({ kind: "review", review_target: "base:main", profile: "test", web: false });
  assert.equal((await reviewed.done).status, "succeeded");
  const calls = await fake.argv();
  const [discovery, first, second, third] = [calls[0], ...calls.filter((args) => !args.includes("list"))];
  assert.deepEqual(discovery.slice(-5), ["-p", "test", "mcp", "list", "--json"]);
  assert.deepEqual(first.slice(first.indexOf("exec"), first.indexOf("--json")),
    ["exec", "--sandbox", "read-only", "-p", "test", "-C", fake.cwd]);
  assert.ok(!first.includes("--"));
  assert.deepEqual(second.slice(second.indexOf("resume"), second.indexOf("--json")), ["resume"]);
  assert.deepEqual(second.slice(second.indexOf("--")), ["--", "exec-session", "-"]);
  assert.deepEqual(third.slice(-2), ["--base", "main"]);
  assert.ok(!third.includes("--"));
  assert.equal(third[third.indexOf('review_model="gpt-6-luna"') - 1], "-c");
  assert.ok(!first.some((arg) => arg.startsWith("review_model=")));
  assert.ok(!second.some((arg) => arg.startsWith("review_model=")));
  assert.ok(!first.some((arg) => arg.startsWith("service_tier=")));
  assert.ok(!first.some((arg) => arg.startsWith("web_search=")));
  assert.equal(second[second.indexOf('web_search="live"') - 1], "-c");
  assert.equal(third[third.indexOf('web_search="disabled"') - 1], "-c");
  const override = second.indexOf('service_tier="priority"');
  assert.ok(override > 0);
  assert.equal(second[override - 1], "-c");
  for (const argv of [first, second, third]) {
    assert.deepEqual(argv.slice(0, 2), ["-c", "forced_login_method=chatgpt"]);
    assert.equal(argv[argv.indexOf('model_reasoning_effort="low"') - 1], "-c");
    assert.ok(argv.includes("--skip-git-repo-check"));
    const execIndex = argv.indexOf("exec");
    assert.deepEqual(argv.slice(execIndex, execIndex + 3), ["exec", "--sandbox", "read-only"]);
    assert.ok(!argv.some((arg) => arg.startsWith("sandbox_mode")));
    assert.ok(argv.includes(join(fake.cwd, "last.md")));
    assert.ok(!argv.includes("--output-schema"));
    assert.ok(!argv.includes("app-server"));
  }
});

test("Codex exec never asks a git from a relative PATH entry about the checkout", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { mode: "exec", execEvents });
  await writeFile(join(fake.cwd, "git"), "#!/bin/sh\ntouch git-ran\n", { mode: 0o700 });
  const handle = await fake.start({ env: { ...fake.spec.env, PATH: `.:${process.env.PATH}` } });
  assert.equal((await handle.done).status, "succeeded");
  assert.ok(!fake.exists("git-ran"));
});

test("A Codex exec review with a schema runs as a plain exec turn", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { mode: "exec", execEvents: [
    { type: "item.completed", item: { type: "agent_message", text: '{"answer":"ok"}' } },
    ...execEvents.slice(-1),
  ] });
  const outcome = await (await fake.start({ kind: "review", role: "reviewer", output_schema: schema })).done;
  assert.deepEqual(outcome.structured_output, { answer: "ok" });
  const [, args] = await fake.argv();
  assert.ok(!args.includes("review"));
  assert.ok(!args.some((arg) => arg.startsWith("review_model=")));
  assert.equal(args[args.indexOf("--output-schema") + 1], join(fake.cwd, "schema.json"));
  assert.equal(args.at(-1), "-");
  assert.equal(await fake.read("stdin.ndjson"), "Test prompt\n");
});

test("Codex exec reports command items as tool events", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { mode: "exec", execEvents: [
    { type: "item.started", item: { id: "item_1", type: "command_execution", command: "cat f", status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "cat f", status: "completed" } },
    { type: "item.started", item: { id: "item_2", type: "command_execution", command: "false", status: "in_progress" } },
    { type: "item.completed", item: { id: "item_2", type: "command_execution", command: "false", status: "failed" } },
    { type: "item.completed", item: { id: "item_3", type: "reasoning", text: "thinking" } },
    { type: "item.started", item: { id: "item_4", type: "mcp_tool_call", server: "docs", tool: "search", status: "in_progress" } },
    { type: "item.completed", item: { id: "item_4", type: "mcp_tool_call", server: "docs", tool: "search", status: "completed" } },
    { type: "item.completed", item: { id: "item_5", type: "web_search", query: "x" } },
    ...execEvents,
  ] });
  assert.equal((await (await fake.start()).done).status, "succeeded");
  const tools = fake.events.filter((event) => event.type === "tool_call" || event.type === "tool_result")
    .map(({ t: _t, ...event }) => event);
  assert.deepEqual(tools, [
    { type: "tool_call", name: "commandExecution", id: "item_1" },
    { type: "tool_result", name: "commandExecution", id: "item_1", ok: true },
    { type: "tool_call", name: "commandExecution", id: "item_2" },
    { type: "tool_result", name: "commandExecution", id: "item_2", ok: false },
    { type: "tool_call", name: "docs/search", id: "item_4" },
    { type: "tool_result", name: "docs/search", id: "item_4", ok: true },
    { type: "tool_result", name: "webSearch", id: "item_5", ok: true },
  ]);
});

test("A Codex profile selects exec and can pass a schema file", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { execEvents: [
    { type: "item.completed", item: { type: "agent_message", text: '{"answer":"ok"}' } },
    ...execEvents.slice(-1),
  ] });
  assert.equal(fake.adapter.capabilities({ ...fake.spec, profile: "test" }).steer, false);
  const outcome = await (await fake.start({ profile: "test", output_schema: schema })).done;
  assert.deepEqual(outcome.structured_output, { answer: "ok" });
  assert.deepEqual(JSON.parse(await fake.read("schema.json")), schema);
  const [, args] = await fake.argv();
  assert.equal(args[args.indexOf("--output-schema") + 1], join(fake.cwd, "schema.json"));
});

test("Codex probe initializes and describe reads the model catalog without starting a turn", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, recorded.slice(0, threadStart));
  assert.deepEqual(await fake.adapter.probe(), { available: true, version: "0.178.0", auth: "unknown", problems: [] });
  const description = await fake.adapter.describe();
  assert.ok(description.models.includes("gpt-6-luna"));
  assert.ok(description.efforts.includes("low"));
  assert.deepEqual(description.model_tiers?.["gpt-6-luna"], ["priority"]);
  assert.deepEqual(description.model_efforts?.["gpt-6.2-sol"], {
    supported: ["low", "medium", "high", "xhigh", "max", "ultra"],
    default: "low",
  });
  assert.deepEqual(description.model_efforts?.["gpt-6-luna"], {
    supported: ["low", "medium", "high", "xhigh", "max"],
    default: "medium",
  });
  assert.deepEqual((await fake.messages()).map(({ method }) => method), ["initialize", "initialized", "initialize", "initialized", "model/list"]);
});

test("deep dive inspection: a process the app-server left in its group is stopped",
  { timeout: 20_000, skip: process.platform !== "linux" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-codex-"));
  const pidFile = join(dir, "grandchild");
  const alive = (pid: number) => !["Z", undefined].includes(processIdentity(pid)?.state);
  t.after(async () => {
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    if (alive(pid)) process.kill(pid, "SIGKILL");
    await rm(dir, { force: true, recursive: true });
  });
  // The sleep gives the grandchild time to write its pid. It ignores SIGTERM, so only the group's SIGKILL ends it.
  const fake = await harness(t, recorded.slice(0, threadStart), { fakeFlags: ["--grandchild", pidFile, "--sleep", "1000"] });
  assert.ok((await fake.adapter.describe()).models.includes("gpt-6-luna"));
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(pid > 1);
  assert.equal(alive(pid), false, "the grandchild outlived the inspection");

  // As `agent-mcp doctor` awaits it: at top level, with nothing else holding the event loop (Node exits with 13 otherwise).
  await rm(pidFile);
  const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { codexAdapter } from ${url("../src/backends/codex.ts")};
    import { configSchema } from ${url("../src/config.ts")};
    const config = configSchema.parse({ backends: { codex: { binary: process.argv[1], profile_mode: "app-server" } } });
    console.log((await codexAdapter(config).describe()).models.join());`, join(fake.cwd, "codex")]);
  assert.match(stdout, /gpt-6-luna/);
  const second = Number(readFileSync(pidFile, "utf8"));
  assert.ok(second > 1);
  assert.equal(alive(second), false, "the grandchild outlived the top-level inspection");
});

test("Codex quota reads ordinary windows in the probe and launch contexts without exposing account data", async (t) => {
  const read: RecordLine = { t: 0, dir: "out", msg: { id: 2, method: "account/rateLimits/read" } };
  const primary = { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1798388598 };
  const secondary = { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798388600 };
  const rateLimits = { primary, secondary, planType: "private-plan", credits: { balance: "private-balance" } };
  const result = { accountId: "private-account", rateLimits, rateLimitsByLimitId: { other: rateLimits } };
  const withReply = (reply: object) => harness(t, [...initialize, read, { t: 0, dir: "in", msg: { id: 2, ...reply } }]);
  const probe = await withReply({ result: { ...result, ordinaryUsageAllowed: true } });
  const weekly = { name: "weekly", used_percent: 99, resets_at: 1798388598000 };
  const fiveHours = { name: "5h", used_percent: 12, resets_at: 1798388600000 };
  assert.deepEqual(await probe.adapter.quota!(), [weekly, fiveHours]);
  assert.deepEqual((await probe.messages()).map(({ method }) => method), ["initialize", "initialized", "account/rateLimits/read"]);

  const fake = await withReply({ result: { ...result, ordinaryUsageAllowed: false } });
  const cwd = join(fake.cwd, "launch");
  const binary = join(fake.cwd, "launch-codex");
  const env = { ...fake.spec.env, CODEX_HOME: join(fake.cwd, "launch-home") };
  await mkdir(cwd);
  await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' "$CODEX_HOME" > observed-home\nexec ${quote(fake.adapter.binary())} "$@"\n`,
    { mode: 0o700 });
  assert.deepEqual(await fake.adapter.quota!({ binary, cwd, env }), [{ ...weekly, used_percent: 100 }, fiveHours]);
  assert.equal(await readFile(join(cwd, "observed-home"), "utf8"), env.CODEX_HOME + "\n");

  for (const primary of [
    { windowDurationMins: 300, resetsAt: 1798388598 },
    { ...secondary, windowDurationMins: "300" },
    { ...secondary, resetsAt: null },
  ]) {
    const invalid = await withReply({ result: { rateLimits: { primary, secondary: { ...secondary, windowDurationMins: 42 } } } });
    assert.deepEqual(await invalid.adapter.quota!(), [{ ...fiveHours, name: "42m" }]);
  }

  const failed = await withReply({ error: { code: -32603, message: "private-account private-plan private-balance" } });
  await assert.rejects(failed.adapter.quota!(), { message: "Codex quota read failed" });
});

test("Codex discovery and launch never pass a trust override, in either mode (#62)", { timeout: 20_000 }, async (t) => {
  for (const mode of ["app-server", "exec"] as const) {
    const fake = await harness(t, mode === "exec" ? undefined : [...setup, ...first],
      { mode, execEvents: mode === "exec" ? execEvents : undefined });
    assert.equal((await (await fake.start()).done).status, "succeeded", mode);
    const calls = await fake.argv();
    assert.equal(calls.length, 2, `${mode}: discovery and launch`);
    assert.ok(!calls.flat().some((arg) => arg.includes("trust_level") || arg.startsWith("projects.")), mode);
  }
});

test("A Codex exec review with a schema can resume a session; without one it still can't (#62)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [], { mode: "exec", execEvents: [
    { type: "item.completed", item: { type: "agent_message", text: '{"answer":"ok"}' } },
    ...execEvents.slice(-1),
  ] });
  const session = "01a22c98-6aca-7a01-a024-0957476084f6";
  const outcome = await (await fake.start({ kind: "review", role: "reviewer", output_schema: schema, resume_session: session })).done;
  assert.equal(outcome.status, "succeeded");
  const [, args] = await fake.argv();
  assert.deepEqual(args.slice(args.indexOf("resume"), args.indexOf("--json")), ["resume"]);
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", session, "-"]);
  assert.ok(!args.includes("review"));
  assert.ok(args.includes("--output-schema"));
  await assert.rejects(fake.start({ kind: "review", role: "reviewer", resume_session: session }), UnsupportedError);
});

async function launchScript(t: TestContext, script: string) {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-launch-"));
  const pidFile = join(dir, "held.pid");
  await writeFile(join(dir, "run.sh"), script);
  const events: RunEvent[] = [];
  const received: unknown[] = [];
  const child = await launch<unknown>("/bin/sh", [join(dir, "run.sh")],
    { cwd: dir, env: { PATH: process.env.PATH ?? "", PIDFILE: pidFile } }, (event) => events.push(event), (m) => received.push(m));
  t.after(async () => {
    // Only a descendant that is still alive keeps this group in use; then the group is ours to kill.
    const held = Number(await readFile(pidFile, "utf8").catch(() => "0"));
    let alive = false;
    try { alive = held > 0 && process.kill(held, 0); } catch { /* gone */ }
    if (alive) try { process.kill(-child.pid!, "SIGKILL"); } catch { /* the group is gone */ }
    await rm(dir, { recursive: true, force: true });
  });
  const closed = await Promise.race([child.closed, sleep(4_000, "still open" as const, { ref: false })]);
  return { closed, events, received };
}

test("launch stops waiting for a leftover that holds stdout, after reading what it wrote in the grace (#63)", { timeout: 10_000, skip: process.platform !== "linux" }, async (t) => {
  const { closed, events, received } = await launchScript(t, HELD_STDOUT);
  assert.deepEqual(closed, { exit_code: 0, signal: null });
  assert.deepEqual(received, [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(events.filter((event) => "text" in event && event.text === "output_held_open").map((event) => event.type), ["warning"]);
});

test("launch adds no warning when the output closes with the process (#63)", { timeout: 10_000 }, async (t) => {
  const { closed, events, received } = await launchScript(t, `printf '%s\\n' '{"a":1}'\nexit 0\n`);
  assert.deepEqual(closed, { exit_code: 0, signal: null });
  assert.deepEqual(received, [{ a: 1 }]);
  assert.equal(events.some((event) => "text" in event && event.text === "output_held_open"), false);
});

test("backend output is split on \\n only, whatever the chunks (#221)", async () => {
  const lines = async (...chunks: (string | Uint8Array)[]) => {
    const seen: string[] = [];
    const stream = Readable.from(chunks.map((chunk) => Buffer.from(chunk)), { objectMode: false });
    readLines(stream, (line) => seen.push(line), () => assert.fail("no line is too long"));
    await new Promise((resolve) => stream.once("close", resolve));
    return seen;
  };
  assert.deepEqual(await lines("a\u2028b\u2029c\nd\n"), ["a\u2028b\u2029c", "d"]);
  const [head, tail] = [Buffer.from("x\u2028").subarray(0, 2), Buffer.from("x\u2028").subarray(2)];
  assert.deepEqual(await lines(head, tail, "y\n"), ["x\u2028y"]);
  assert.deepEqual(await lines("a\r", "\nb\r\n"), ["a", "b"]);
  assert.deepEqual(await lines("on", "e\ntw", "o\nthr", "ee"), ["one", "two", "three"]);
  assert.deepEqual(await lines("a\n\nb\n"), ["a", "", "b"]);
  assert.deepEqual(await lines(), []);
});

test("an answer with U+2028 and U+2029 in the last, unterminated record is the run's answer (#221)", { timeout: 20_000 }, async (t) => {
  const { events, received } = await launchScript(t, `printf '{"a":"x\\342\\200\\250y\\342\\200\\251z"}'\nexit 0\n`);
  assert.deepEqual(received, [{ a: "x\u2028y\u2029z" }]);
  assert.deepEqual(events, []);
  const text = "Verdict: REJECT.\u2028It deletes data.\u2029Stop.";
  const fake = await harness(t, [], { mode: "exec", execEvents: [
    { type: "item.completed", item: { id: "0", type: "agent_message", text: "Let me look." } },
    { type: "item.completed", item: { id: "1", type: "agent_message", text } },
    { type: "turn.completed", usage: {} },
  ] });
  const outcome = await (await fake.start()).done;
  assert.equal(outcome.status, "succeeded");
  assert.equal(outcome.final_text, text);

  // The answer as the last bytes before the exit, with no newline: read before the run settles.
  const last = await harness(t, [], { mode: "exec", execEvents: [] });
  const records = [{ type: "turn.completed", usage: {} }, { type: "item.completed", item: { id: "0", type: "agent_message", text } }];
  await writeFile(join(last.cwd, "out"), records.map((record) => JSON.stringify(record)).join("\n"));
  const binary = join(last.cwd, "codex");
  await rename(binary, `${binary}.fake`);
  // Only the run itself is replaced; the calls before it still reach the fake.
  await writeFile(binary, `#!/bin/sh\ncase " $* " in *" exec "*) exec cat ${quote(join(last.cwd, "out"))};; esac\nexec ${quote(`${binary}.fake`)} "$@"\n`,
    { mode: 0o700 });
  const ended = await (await last.start()).done;
  assert.equal(ended.status, "succeeded");
  assert.equal(ended.final_text, text);
});

test("Codex classifies sign-in and quota failures from codexErrorInfo, in each handler (#89)", { timeout: 60_000 }, async (t) => {
  const started = first.slice(0, 8);
  const completed = first[20].msg as Message & { params: { threadId: string; turn: Record<string, unknown> } };
  const ids = { threadId: completed.params.threadId, turnId: completed.params.turn.id as string };
  const line = (msg: object): RecordLine => ({ t: 0, dir: "in", msg: msg as Message });
  const turnFailed = (codexErrorInfo: unknown) => line({ method: "turn/completed", params: {
    threadId: ids.threadId, turn: { ...completed.params.turn, status: "failed",
      error: { message: "auth_required SENTINEL_ACCOUNT", codexErrorInfo, additionalDetails: null } } } });
  const errorNote = (codexErrorInfo: unknown, willRetry: boolean) => line({ method: "error", params: {
    ...ids, willRetry, error: { message: "auth_required SENTINEL_ACCOUNT", codexErrorInfo, additionalDetails: null } } });
  const run = async (records: RecordLine[]) => (await (await (await harness(t, [...setup, ...records])).start()).done);

  for (const [info, failure] of [["unauthorized", "auth_required"], ["usageLimitExceeded", "quota_exhausted"],
    ["sessionBudgetExceeded", "quota_exhausted"], ["rateLimitExceeded", "quota_exhausted"],
    ["apiKeySpendLimitExceeded", "quota_exhausted"], ["projectSpendLimitExceeded", "quota_exhausted"],
    ["organizationSpendLimitExceeded", "quota_exhausted"], ["gatewaySpendLimitExceeded", "quota_exhausted"],
    // The shape a signed-out app-server sends (live check, codex-cli 0.172).
    [{ httpConnectionFailed: { httpStatusCode: 401 } }, "auth_required"],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, undefined], [{ httpConnectionFailed: { httpStatusCode: null } }, undefined],
    ["serverOverloaded", undefined], [null, undefined]] as const) {
    const viaTurn = await run([...started, turnFailed(info)]);
    assert.equal(viaTurn.status, "failed");
    assert.equal(viaTurn.failure, failure, `turn/completed ${JSON.stringify(info)}`);
    const viaError = await run([...started, errorNote(info, false)]);
    assert.equal(viaError.status, "failed");
    assert.equal(viaError.failure, failure, `error ${JSON.stringify(info)}`);
  }

  // A retried rate limit that then succeeds is no failure at all.
  const retried = await run([...started, errorNote("rateLimitExceeded", true),
    errorNote({ responseStreamDisconnected: { httpStatusCode: 401 } }, true), ...first.slice(8)]);
  assert.equal(retried.status, "succeeded");
  assert.equal(retried.failure, undefined);
});

test("Codex exec classifies only the final 401 turn failure (#89)", { timeout: 30_000 }, async (t) => {
  const reconnect = { type: "error", message: "Reconnecting... 1/5 (unexpected status 401 Unauthorized: Missing bearer)" };
  const failed = (message: string) => [{ type: "thread.started", thread_id: "x" }, reconnect,
    { type: "error", message }, { type: "turn.failed", error: { message } }];
  const run = async (events: object[], flags: string[] = []) =>
    (await (await (await harness(t, [], { mode: "exec", execEvents: events, fakeFlags: flags })).start()).done);

  const unauthorized = await run(failed("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"), ["--exit", "1"]);
  assert.equal(unauthorized.status, "failed");
  assert.equal(unauthorized.failure, "auth_required");
  const forbidden = await run(failed("unexpected status 403 Forbidden: nope"), ["--exit", "1"]);
  assert.equal(forbidden.failure, undefined);
  const literal = await run(failed("auth_required"), ["--exit", "1"]);
  assert.equal(literal.failure, undefined);
  // Reconnects that end in success.
  const recovered = await run([{ type: "thread.started", thread_id: "x" }, reconnect, ...execEvents.slice(1)]);
  assert.equal(recovered.status, "succeeded");
  assert.equal(recovered.failure, undefined);
  assert.equal(recovered.error, undefined);
  assert.equal(unauthorized.error, "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header");
});

test("deep dive exec usage: total_tokens is the sum, and a missing count gives no usage", { timeout: 20_000 }, async (t) => {
  const full = await harness(t, [], { mode: "exec", execEvents });
  assert.deepEqual((await (await full.start()).done).usage, { input_tokens: 10, output_tokens: 2, total_tokens: 12 });
  const cached = await harness(t, [], { mode: "exec", execEvents: [...execEvents.slice(0, -1),
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 7, output_tokens: 2 } }] });
  assert.deepEqual((await (await cached.start()).done).usage, { input_tokens: 10, output_tokens: 2, total_tokens: 12, cached_input_tokens: 7 });
  const partial = await harness(t, [], { mode: "exec",
    execEvents: [...execEvents.slice(0, -1), { type: "turn.completed", usage: { input_tokens: 10 } }] });
  assert.equal((await (await partial.start()).done).usage, undefined);
  assert.ok(!partial.events.some((event) => event.type === "usage"));
});

test("deep dive retries: the app-server reports retried errors as one warning", { timeout: 20_000 }, async (t) => {
  const completed = first[20].msg as Message & { params: { threadId: string; turn: { id: string } } };
  const retry: RecordLine = { t: 0, dir: "in", msg: { method: "error", params: { threadId: completed.params.threadId,
    turnId: completed.params.turn.id, willRetry: true,
    error: { message: "SENTINEL_RETRY", codexErrorInfo: null, additionalDetails: null } } } as Message };
  const fake = await harness(t, [...setup, ...first.slice(0, 8), retry, retry, ...first.slice(8)]);
  assert.equal((await (await fake.start()).done).status, "succeeded");
  assert.equal(fake.events.filter((event) => event.type === "warning" && event.text === "backend_retrying").length, 1);
  assert.ok(!fake.events.some((event) => event.type === "error"));
});

// Item shapes are from the pinned ThreadItem.ts and SubAgentActivityKind.ts, not from a recording.
test("deep dive sub-agents: activity and collab calls show as events (shapes from the types)", { timeout: 20_000 }, async (t) => {
  const completed = first[20].msg as Message & { params: { threadId: string; turn: { id: string } } };
  const item = (method: "item/started" | "item/completed", value: Record<string, unknown>): RecordLine => ({ t: 0, dir: "in",
    msg: { method, params: { threadId: completed.params.threadId, turnId: completed.params.turn.id, item: value } } as Message });
  const call = { id: "collab", type: "collabAgentToolCall", tool: "spawnAgent" };
  const activity = (id: string, kind: string, agentPath: string) =>
    item("item/completed", { id, type: "subAgentActivity", kind, agentPath, agentThreadId: "child" });
  const fake = await harness(t, [...setup, ...first.slice(0, 8),
    item("item/started", { ...call, status: "inProgress" }), item("item/completed", { ...call, status: "completed" }),
    activity("a1", "started", "/root/scout"), activity("a2", "completed", "bad name\n!"), ...first.slice(8)]);
  assert.equal((await (await fake.start()).done).status, "succeeded");
  assert.deepEqual(fake.events.flatMap((event) => event.type === "subagent"
    || ((event.type === "tool_call" || event.type === "tool_result") && event.name === call.type)
    ? [{ ...event, t: 0 }] : []), [
    { t: 0, type: "tool_call", name: call.type, id: "collab" },
    { t: 0, type: "tool_result", name: call.type, id: "collab", ok: true },
    { t: 0, type: "subagent", name: "/root/scout", status: "started" },
    { t: 0, type: "subagent", name: "unknown", status: "completed" },
  ]);
});

test("deep dive retries: exec has an error event only when the run failed", { timeout: 20_000 }, async (t) => {
  const reconnect = { type: "error", message: "Reconnecting... 1/5" };
  const recovered = await harness(t, [], { mode: "exec", execEvents: [execEvents[0]!, reconnect, ...execEvents.slice(1)] });
  assert.equal((await (await recovered.start()).done).status, "succeeded");
  assert.ok(recovered.events.some((event) => event.type === "warning" && event.text === "backend_error_reported"));
  assert.ok(!recovered.events.some((event) => event.type === "error"));

  const failed = await harness(t, [], { mode: "exec", fakeFlags: ["--exit", "1"],
    execEvents: [execEvents[0]!, reconnect, { type: "error", message: "gave up" }] });
  const result = await (await failed.start()).done;
  assert.equal(result.status, "failed");
  assert.equal(result.error, "gave up");
  const errors = failed.events.filter((event) => event.type === "error");
  assert.deepEqual(errors.map((event) => event.type === "error" && event.text), ["gave up"]);
  assert.equal(failed.events.at(-1), errors[0]);
});

test("Codex denies a symlinked credential path at its real target; bwrap can't mount on a symlink (#96)", { timeout: 20_000 },
  async (t) => {
    const fake = await harness(t, [], { mode: "exec", execEvents });
    const base = await realpath(fake.cwd);
    const real = join(fake.cwd, "real-npmrc");
    await writeFile(real, "token");
    await symlink(real, join(fake.cwd, "npmrc"));
    await symlink("gone", join(fake.cwd, "dangling"));
    await symlink("/dev/null", join(fake.cwd, "devnull"));
    await symlink("loop", join(fake.cwd, "loop"));
    await mkdir(join(fake.cwd, "persist"));
    await symlink(join(fake.cwd, "persist"), join(fake.cwd, "config"));
    const paths = [
      join(fake.cwd, "npmrc"), join(fake.cwd, "absent"), join(fake.cwd, "dangling"), real,
      join(fake.cwd, "devnull"), join(fake.cwd, "loop"), join(fake.cwd, "config", "gh", "hosts.yml"),
    ];
    const denied = async (credential_paths: string[]) => {
      assert.equal((await (await fake.start({ kind: "ask", credential_paths })).done).status, "succeeded");
      const argv = (await fake.argv()).filter((args) => !args.includes("list")).at(-1)!;
      const profile = argv.find((arg) => arg.startsWith("permissions.agent-mcp="));
      return profile && [...profile.matchAll(/("(?:[^"\\]|\\.)*")="deny"/g)].map((m) => JSON.parse(m[1]));
    };
    // A symlink resolves to its target (listed once), an absent path stays, a dangling symlink is denied at its target,
    // an absent path behind a symlinked ancestor resolves through it, and /dev/null and a loop are left out.
    assert.deepEqual(await denied(paths), [
      await realpath(real), join(base, "absent"), join(base, "gone"), join(base, "persist", "gh", "hosts.yml"),
    ]);
    // Nothing left to deny keeps the plain sandbox mode.
    assert.equal(await denied([join(fake.cwd, "devnull"), join(fake.cwd, "loop")]), undefined);
  });

// #162: deny targets resolve the way the OS does. Layout: real/inner/, hop -> real/inner, cred -> hop/../secret, so the
// OS reads cred as real/secret, where a lexical `..` gives <root>/secret.
async function denyCase(t: TestContext, layout: (cwd: string) => Promise<string>) {
  const fake = await harness(t, [], { mode: "exec", execEvents });
  const credential = await layout(fake.cwd);
  const done = await (await fake.start({ kind: "implement", sandbox: "workspace-write", credential_paths: [credential] })).done;
  assert.equal(done.status, "succeeded");
  const argv = (await fake.argv()).filter((args) => !args.includes("list")).at(-1)!;
  const profile = argv.find((arg) => arg.startsWith("permissions.agent-mcp="));
  const keys = profile ? [...profile.matchAll(/("(?:[^"\\]|\\.)*")="deny"/g)].map((m) => JSON.parse(m[1]) as string) : [];
  return { keys, root: await realpath(fake.cwd) };
}
const hopLayout = (secret: boolean) => async (cwd: string) => {
  await mkdir(join(cwd, "real", "inner"), { recursive: true });
  await symlink("real/inner", join(cwd, "hop"));
  await symlink("hop/../secret", join(cwd, "cred"));
  if (secret) await writeFile(join(cwd, "real", "secret"), "");
  return join(cwd, "cred");
};
for (const [label, secret] of [["a: target present", true], ["b: target dangling", false]] as const) {
  test(`#162 case ${label}: a link whose target has .. after another link is denied where the OS resolves it`,
    { timeout: 20_000 }, async (t) => {
      const { keys, root } = await denyCase(t, hopLayout(secret));
      assert.deepEqual(keys, [join(root, "real", "secret")]);
      assert.ok(!keys.includes(join(root, "secret")));
    });
}
test("#162 case c: a link whose text ends in / is read as the link itself", { timeout: 20_000 }, async (t) => {
  const { keys, root } = await denyCase(t, async (cwd) => {
    await symlink("future", join(cwd, "alias"));
    await symlink("alias/", join(cwd, "cred2"));
    return join(cwd, "cred2");
  });
  assert.deepEqual(keys, [join(root, "future")]);
});
test("#162 case d: a path 41 missing components deep is still denied", { timeout: 20_000 }, async (t) => {
  const parts = Array.from({ length: 41 }, (_, i) => `a${i + 1}`);
  const { keys, root } = await denyCase(t, async (cwd) => join(cwd, ...parts));
  assert.deepEqual(keys, [join(root, ...parts)]);
});

// #114: tool rules. The fake answers mcpServerStatus/list from its own file, outside the replay.
type Row = Record<string, unknown>;
const row = (tools: string[], extra: Row = {}): Row => ({
  name: "allowed", tools: Object.fromEntries(tools.map((name) => [name, { name, inputSchema: {} }])), toolsError: null,
  pluginId: null, environmentId: null, runtimeStatus: null, ...extra,
});
const page = (data: Row[], nextCursor: string | null = null) => ({ data, nextCursor });
const isList = (args: string[]) => args.includes("mcp") && args.includes("list");
const enabledArg = (argv: string[]) => argv.find((arg) => arg.startsWith("mcp_servers.allowed.enabled_tools="));

async function ruled(
  t: TestContext, status: { server?: Record<string, unknown[]>; thread?: unknown[] }, records = [...setup, ...first],
  options: { fakeFlags?: string[]; mode?: "app-server" | "exec" } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-codex-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "status.json");
  await writeFile(file, JSON.stringify(status));
  return harness(t, records, { discoveryTimeoutMs: 5_000, ...options, fakeFlags: ["--mcp-status", file, ...options.fakeFlags ?? []] });
}

test("Codex tool rules: the positive enabled_tools list from the discovered catalog, and a tool_rules event (#114)",
  { timeout: 60_000 }, async (t) => {
    const cases: [object, string[], string[]][] = [
      // The owner's own config narrowed the catalog: allow * keeps search out.
      [{ allow: ["*"] }, ["get", "recent", "status"], ["get", "recent", "status"]],
      [{ block: ["search"] }, ["get", "recent", "search", "status"], ["get", "recent", "status"]],
      [{ allow: ["get*"] }, ["get", "recent", "status"], ["get"]],
      [{ allow: ["a.b"] }, ["a.b", "c"], ["a.b"]],
    ];
    for (const [rule, catalog, expected] of cases) {
      const fake = await ruled(t, { server: { allowed: [page([row(catalog)])] }, thread: [page([row(expected)])] });
      const result = await (await fake.start({ child_mcp_tools: { allowed: rule } as RunSpec["child_mcp_tools"] })).done;
      assert.equal(result.status, "succeeded", JSON.stringify(rule));
      const launched = (await fake.argv()).filter((args) => !isList(args));
      assert.equal(launched.length, 2, "one discovery and one run");
      assert.equal(enabledArg(launched[1]), `mcp_servers.allowed.enabled_tools=${JSON.stringify(expected)}`);
      assert.ok(!launched[1].some((arg) => arg.includes("disabled_tools")));
      assert.deepEqual(fake.events.filter((event) => event.type === "tool_rules").map(({ t: _t, ...event }) => event),
        [{ type: "tool_rules", name: "allowed", tools: expected }]);
    }
  });

test("Codex tool discovery runs in the run's launch context and follows pagination (#114)", { timeout: 30_000 }, async (t) => {
  const fake = await ruled(t, {
    server: { allowed: [page([], "1"), page([row(["get", "status"])])] },
    thread: [page([row(["status"], { name: "nested" })], "1"), page([row(["status"])])],
  });
  // A pinned binary that marks each launch, so the discovery is seen to use spec.binary.
  const pinned = join(fake.cwd, "pinned");
  await writeFile(pinned, `#!/bin/sh\necho x >> ${quote(join(fake.cwd, "pinned.log"))}\nexec ${quote(join(fake.cwd, "codex"))} "$@"\n`, { mode: 0o700 });
  const result = await (await fake.start({ binary: pinned, child_mcp_tools: { allowed: { allow: ["status"] } } })).done;
  assert.equal(result.status, "succeeded");
  assert.equal((await fake.read("pinned.log")).trim().split("\n").length, 3, "mcp list, discovery and run");
  const [, discovery, run] = await fake.argv();
  assert.deepEqual(discovery.slice(0, 2), ["-c", "forced_login_method=chatgpt"]);
  assert.ok(discovery.includes("mcp_servers.blocked.enabled=false"), "the overrides built so far");
  assert.deepEqual(discovery.slice(-3), ["app-server", "--listen", "stdio://"]);
  assert.equal(enabledArg(run), 'mcp_servers.allowed.enabled_tools=["status"]');
  const cwds = ndjson<string>(await fake.read("cwd.ndjson"));
  assert.equal(cwds[1], await realpath(fake.cwd));
  const asks = (await fake.messages()).filter(({ method }) => method === "mcpServerStatus/list");
  assert.deepEqual(asks.map(({ params }) => params), [
    { serverName: "allowed", detail: "toolsAndAuthOnly" }, { serverName: "allowed", detail: "toolsAndAuthOnly", cursor: "1" },
    { threadId: result.session_id, detail: "toolsAndAuthOnly" }, { threadId: result.session_id, detail: "toolsAndAuthOnly", cursor: "1" },
  ]);
});

test("deep dive discovery: one app-server answers for every server with tool rules", { timeout: 60_000 }, async (t) => {
  const rules = { allowed: { allow: ["get"] }, nested: { block: ["search"] } } as RunSpec["child_mcp_tools"];
  const nested = (tools: string[], extra: Row = {}) => row(tools, { name: "nested", ...extra });
  const allowed = [page([row(["get", "status"])])];
  const fake = await ruled(t, {
    server: { allowed, nested: [page([], "1"), page([nested(["recent", "search"])])] },
    thread: [page([row(["get"]), nested(["recent"])])],
  });
  const result = await (await fake.start({ child_mcp_tools: rules })).done;
  assert.equal(result.status, "succeeded");
  const launched = (await fake.argv()).filter((args) => args.includes("app-server"));
  assert.equal(launched.length, 2, "one discovery and one run");
  assert.ok(!launched[0].some((arg) => arg.includes("enabled_tools")));
  assert.deepEqual(launched[1].filter((arg) => arg.includes("enabled_tools")),
    ['mcp_servers.allowed.enabled_tools=["get"]', 'mcp_servers.nested.enabled_tools=["recent"]']);
  // A bad answer for the last server still refuses the run, whatever the first one said.
  const refusals: [string, unknown[]][] = [
    ["missing row", [page([])]],
    ["another server's row", [page([row(["recent"])])]],
    ["toolsError", [page([nested([], { toolsError: "failed" })])]],
    ["pluginId", [page([nested(["recent"], { pluginId: "p" })])]],
    ["environmentId", [page([nested(["recent"], { environmentId: "e" })])]],
    ["error reply", [{ error: "unknown method" }]],
  ];
  for (const [label, pages] of refusals) {
    const refused = await ruled(t, { server: { allowed, nested: pages } });
    await assert.rejects(refused.start({ child_mcp_tools: rules }), /^Error: tool_rules_unenforced/, label);
    assert.ok(!(await refused.messages()).some(({ method }) => method === "thread/start"), label);
  }
});

test("Codex refuses tool rules it cannot enforce before any turn starts (#114)", { timeout: 60_000 }, async (t) => {
  const refusals: [string, { server?: Record<string, unknown[]> }, Partial<RunSpec>?, string[]?][] = [
    ["toolsError", { server: { allowed: [page([row([], { toolsError: "failed" })])] } }],
    ["missing row", { server: { allowed: [page([])] } }],
    ["two rows", { server: { allowed: [page([row(["a"]), row(["b"])])] } }],
    ["malformed tools", { server: { allowed: [page([{ ...row([]), tools: ["a"] }])] } }],
    ["timeout", { server: { allowed: ["hang"] } }],
    ["error reply", { server: { allowed: [{ error: "unknown method" }] } }],
    ["pluginId", { server: { allowed: [page([row(["a"], { pluginId: "p" })])] } }],
    ["environmentId", { server: { allowed: [page([row(["a"], { environmentId: "e" })])] } }],
    ["codex_apps", {}, { child_mcp: ["allowed", "codex_apps"], child_mcp_tools: { codex_apps: { allow: ["a"] } } }],
    ["not in mcp list", {}, { child_mcp: ["allowed", "ghost"], child_mcp_tools: { ghost: { allow: ["a"] } } }],
    ["mcp list fails", {}, undefined, ["--mcp-list", "not json", "--exit", "1"]],
  ];
  for (const [label, status, spec, flags] of refusals) {
    const fake = await ruled(t, status, undefined, { fakeFlags: flags });
    await assert.rejects(fake.start({ child_mcp_tools: { allowed: { allow: ["*"] } }, ...spec }), /^Error: tool_rules_unenforced/, label);
    const messages = fake.exists("stdin.ndjson") ? await fake.messages() : [];
    assert.ok(!messages.some(({ method }) => method === "thread/start" || method === "turn/start"), label);
  }
});

test("Codex checks the thread's own MCP inventory before the first turn, on start and resume (#114)", { timeout: 60_000 }, async (t) => {
  const discovered = { allowed: [page([row(["get", "status"])])] };
  const failing: [string, unknown[]][] = [
    ["tool outside the list", [page([row(["status", "search"])])]],
    ["environmentId", [page([row(["status"], { environmentId: "e" })])]],
    ["pluginId", [page([row(["status"], { pluginId: "p" })])]],
    ["failed catalog", [page([row([], { toolsError: "gone" })])]],
    ["missing row", [page([])]],
  ];
  for (const native of [false, true]) {
    for (const [label, thread] of failing) {
      const fake = await ruled(t, { server: discovered, thread }, native ? [...setup, ...recorded.slice(review)] : undefined);
      const result = await (await fake.start({ child_mcp_tools: { allowed: { allow: ["status"] } },
        ...(native && { kind: "review", review_target: "uncommitted", role: "reviewer" }) })).done;
      assert.equal(result.status, "failed", label);
      assert.match(result.error ?? "", /^tool_rules_unenforced/, label);
      const methods = (await fake.messages()).map(({ method }) => method);
      assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"), label);
    }
  }
  // An empty list may have no row; a resumed thread is checked too.
  const empty = await ruled(t, { server: discovered, thread: [page([])] });
  const result = await (await empty.start({ child_mcp_tools: { allowed: { allow: ["nothing*"] } } })).done;
  assert.equal(result.status, "succeeded");
  assert.ok((await empty.argv()).at(-1)!.includes("mcp_servers.allowed.enabled_tools=[]"));
  const resumed = [...setup, ...second].map((record) => record.dir === "out" && typeof record.msg === "object"
    && record.msg.method === "thread/start" ? { ...record, msg: { ...record.msg, method: "thread/resume" } } : record);
  const resume = await ruled(t, { server: discovered, thread: [page([row(["search"])])] }, resumed);
  const resumedResult = await (await resume.start({
    resume_session: "01a22c96-5d43-7732-b8f8-e96864819707", child_mcp_tools: { allowed: { allow: ["status"] } },
  })).done;
  assert.match(resumedResult.error ?? "", /^tool_rules_unenforced/);
  assert.ok(!(await resume.messages()).some(({ method }) => method === "turn/start"));
});

test("Codex exec mode cannot enforce tool rules; no rules means no tool discovery (#114, #146)", { timeout: 30_000 }, async (t) => {
  const fake = await harness(t, [...setup, ...first]);
  const rules = { allowed: { allow: ["status"] } };
  assert.equal(fake.adapter.capabilities({ ...fake.spec, child_mcp_tools: rules }).mcp_allowlist, "enforced");
  assert.equal(fake.adapter.capabilities({ ...fake.spec, profile: "p", child_mcp_tools: rules }).mcp_allowlist, "unenforced");
  assert.equal(fake.adapter.capabilities({ ...fake.spec, profile: "p" }).mcp_allowlist, "enforced");
  const exec = await harness(t, [], { mode: "exec" });
  assert.equal(exec.adapter.capabilities({ ...exec.spec, child_mcp_tools: rules }).mcp_allowlist, "unenforced");
  assert.equal(exec.adapter.capabilities(exec.spec).mcp_allowlist, "enforced");
  const result = await (await fake.start()).done;
  assert.equal(result.status, "succeeded");
  assert.equal((await fake.argv()).length, 2, "mcp list and the run only");
  const asks = (await fake.messages()).filter(({ method }) => method === "mcpServerStatus/list");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].params?.threadId, result.session_id);
  assert.equal(Object.hasOwn(asks[0].params ?? {}, "serverName"), false);
  assert.ok(!fake.events.some((event) => event.type === "tool_rules"));
});

test("Codex fails restricted start, resume and native review on an unexpected MCP server before the turn (#146)",
  { timeout: 60_000 }, async (t) => {
    const resumed = [...setup, ...second].map((record) => record.dir === "out" && typeof record.msg === "object"
      && record.msg.method === "thread/start" ? { ...record, msg: { ...record.msg, method: "thread/resume" } } : record);
    const thread = [
      page([row([])], "1"),
      page([row([], { name: "blocked" }), row([], { name: "bad name!" })]),
    ];
    const cases: [string, RecordLine[], Partial<RunSpec>][] = [
      ["start", [...setup, ...first], {}],
      ["resume", resumed, { resume_session: "01a22c96-5d43-7732-b8f8-e96864819707" }],
      ["native review", [...setup, ...recorded.slice(review)], { kind: "review", review_target: "uncommitted", role: "reviewer" }],
    ];
    for (const [label, records, overrides] of cases) {
      const fake = await ruled(t, { thread }, records);
      const result = await (await fake.start(overrides)).done;
      assert.equal(result.status, "failed", label);
      assert.equal(result.error, "mcp_inventory_unexpected", label);
      assert.ok(result.diagnostic?.includes("blocked"), label);
      assert.ok(!result.diagnostic?.includes("bad name!"), label);
      assert.ok(!result.error.includes("blocked") && !result.error.includes("bad name!"), label);
      const eventText = JSON.stringify(fake.events);
      assert.ok(!eventText.includes("blocked") && !eventText.includes("bad name!"), label);
      const methods = (await fake.messages()).map(({ method }) => method);
      assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"), label);
    }
  });

test("Codex fails restricted runs with mcp_inventory_unexpected when the thread inventory is unreadable (#146)",
  { timeout: 60_000 }, async (t) => {
    const discovered = { allowed: [page([row(["get", "status"])])] };
    const cases: [string, unknown[], { maxThreadAsks?: number }?][] = [
      ["error reply", [{ error: "unknown method" }]],
      ["malformed page", [{ data: "x", nextCursor: null }]],
      ["malformed row", [page([{ ...row([]), tools: ["a"] }])]],
      ["repeated cursor", [page([row(["status"])], "0")]],
      ["empty cursor", [page([row(["status"])], ""), page([row(["status"])])], { maxThreadAsks: 1 }],
      ["timeout", ["hang"]],
      ["child exit", ["exit"]],
    ];
    for (const withRules of [false, true]) {
      for (const [label, thread, extra] of cases) {
        const tag = `${label} (${withRules ? "ruled" : "unruled"})`;
        const fake = await ruled(t, { ...(withRules && { server: discovered }), thread });
        const result = await (await fake.start(withRules ? { child_mcp_tools: { allowed: { allow: ["status"] } } } : {})).done;
        assert.equal(result.status, "failed", tag);
        assert.equal(result.error, "mcp_inventory_unexpected", tag);
        const messages = await fake.messages();
        const methods = messages.map(({ method }) => method);
        assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"), tag);
        if (extra?.maxThreadAsks !== undefined) {
          const threadAsks = messages.filter(({ method, params }) => method === "mcpServerStatus/list" && Boolean(params?.threadId));
          assert.equal(threadAsks.length, extra.maxThreadAsks, tag);
        }
      }
    }
  });

test("Codex inherit runs with tool rules keep the tool-rule check without allow-list or deadline (#146)",
  { timeout: 60_000 }, async (t) => {
    const discovered = { allowed: [page([row(["get", "status"])])] };
    const spec: Partial<RunSpec> = { child_mcp: "inherit", child_mcp_tools: { allowed: { allow: ["status"] } } };

    const badTool = await ruled(t, { server: discovered, thread: [page([row(["status", "search"])])] });
    const badResult = await (await badTool.start(spec)).done;
    assert.equal(badResult.status, "failed");
    assert.match(badResult.error ?? "", /^tool_rules_unenforced/);
    assert.ok(!(await badTool.messages()).some(({ method }) => method === "turn/start"));

    const extraServer = await ruled(t, {
      server: discovered,
      thread: [page([row(["status"]), row([], { name: "blocked" })])],
    });
    assert.equal((await (await extraServer.start(spec)).done).status, "succeeded");

    const slow = await ruled(t, {
      server: discovered,
      thread: [{ ...page([row(["status"])]), delayMs: 6_000 }],
    });
    assert.equal((await (await slow.start(spec)).done).status, "succeeded");
    assert.ok((await slow.messages()).some(({ method }) => method === "turn/start"));
  });

test("Codex MCP inventory allow-list and disabled stdio server exemption (#146)", { timeout: 60_000 }, async (t) => {
  // Empty allow-list rejects any reported server.
  const emptyList = await ruled(t, { thread: [page([row([])])] });
  const emptyResult = await (await emptyList.start({ child_mcp: [] })).done;
  assert.equal(emptyResult.status, "failed");
  assert.equal(emptyResult.error, "mcp_inventory_unexpected");
  assert.ok(!(await emptyList.messages()).some(({ method }) => method === "turn/start"));

  // Explicitly allowed codex_apps succeeds.
  const withApps = await ruled(t, { thread: [page([row([]), row([], { name: "codex_apps" })])] });
  assert.equal((await (await withApps.start({ child_mcp: ["allowed", "codex_apps"] })).done).status, "succeeded");

  // codex_apps is class A (absent when disabled), never exempt even with runtimeStatus "disabled".
  const disabledApps = await ruled(t, { thread: [page([row([]), row([], { name: "codex_apps", runtimeStatus: "disabled" })])] });
  const disabledAppsResult = await (await disabledApps.start({ child_mcp: ["allowed"] })).done;
  assert.equal(disabledAppsResult.status, "failed");
  assert.equal(disabledAppsResult.error, "mcp_inventory_unexpected");

  // A stdio server agent-mcp disabled ("blocked") with runtimeStatus "disabled" is exempt.
  const disabledStdio = await ruled(t, { thread: [page([row([]), row([], { name: "blocked", runtimeStatus: "disabled" })])] });
  assert.equal((await (await disabledStdio.start()).done).status, "succeeded");

  // The same "disabled" runtimeStatus on a server not disabled by agent-mcp ("ghost") fails.
  const ghost = await ruled(t, { thread: [page([row([]), row([], { name: "ghost", runtimeStatus: "disabled" })])] });
  const ghostResult = await (await ghost.start()).done;
  assert.equal(ghostResult.status, "failed");
  assert.equal(ghostResult.error, "mcp_inventory_unexpected");
  assert.ok(!(await ghost.messages()).some(({ method }) => method === "turn/start"));

  // "disabled" was confirmed live for stdio and streamable_http only: a disabled HTTP server is exempt, and a
  // disabled server of any other (or no) transport is not, even reporting "disabled".
  for (const [transport, expected] of [[{ type: "streamable_http", url: "http://127.0.0.1:1/mcp" }, "succeeded"],
    [{ type: "sse", url: "http://127.0.0.1:1/sse" }, "failed"], [{ command: "server" }, "failed"]] as const) {
    const list = JSON.stringify([{ name: "allowed", transport: { type: "stdio", command: "server" } }, { name: "remote", transport }]);
    const fake = await ruled(t, { thread: [page([row([]), row([], { name: "remote", runtimeStatus: "disabled" })])] },
      undefined, { fakeFlags: ["--mcp-list", list] });
    const result = await (await fake.start()).done;
    assert.equal(result.status, expected, JSON.stringify(transport));
    if (expected === "failed") {
      assert.equal(result.error, "mcp_inventory_unexpected");
      assert.ok(!(await fake.messages()).some(({ method }) => method === "turn/start"));
    }
  }

  // A disabled stdio server reporting "connected" fails.
  const connected = await ruled(t, { thread: [page([row([]), row([], { name: "blocked", runtimeStatus: "connected" })])] });
  const connectedResult = await (await connected.start()).done;
  assert.equal(connectedResult.status, "failed");
  assert.equal(connectedResult.error, "mcp_inventory_unexpected");
  assert.ok(!(await connected.messages()).some(({ method }) => method === "turn/start"));
});

test("Codex records each declined approval by method and kind, and never its params (#123)", { timeout: 20_000 }, async (t) => {
  const lines = [...approvals];
  const sent = { threadId: "approval-thread", turnId: "approval-turn", reason: "code SENT", message: "Enter SENT" };
  lines.splice(14, 0,
    { t: 14, dir: "in", msg: { id: "exec", method: "execCommandApproval",
      params: { conversationId: "approval-thread", callId: "c", command: ["cat", "/run/secrets/SENT"], cwd: "/test", ...sent } } },
    { t: 14, dir: "out", msg: { id: "exec", result: { decision: "abort" } } },
    { t: 14, dir: "in", msg: { id: "patch", method: "applyPatchApproval",
      params: { conversationId: "approval-thread", callId: "p", fileChanges: { "/srv/SENT": {} }, ...sent } } },
    { t: 14, dir: "out", msg: { id: "patch", result: { decision: "abort" } } },
    { t: 14, dir: "in", msg: { id: "elicit", method: "mcpServer/elicitation/request",
      params: { serverName: "SENT", ...sent } } },
    { t: 14, dir: "out", msg: { id: "elicit", result: { action: "decline", content: null, _meta: null } } },
  );
  const fake = await harness(t, lines, { fakeFlags: ["--exit", "7"] });
  const result = await (await fake.start()).done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.denied_actions.length, 6);
  const denials = fake.events.filter((event) => event.type === "permission_denied")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, type: _type, ...event }) => event);
  assert.deepEqual(denials, [
    { name: "item/commandExecution/requestApproval", kind: "command" },
    { name: "item/fileChange/requestApproval", kind: "path" },
    { name: "item/permissions/requestApproval", kind: "permissions" },
    { name: "execCommandApproval", kind: "command" },
    { name: "applyPatchApproval", kind: "patch" },
    { name: "mcpServer/elicitation/request", kind: "elicitation" },
  ]);
  assert.ok(!JSON.stringify(fake.events).includes("SENT"));
  assert.ok(!JSON.stringify(fake.events).includes("printf example"));
});

test("Codex throttles and deduplicates file counts, flushes on completion and resets on follow-up (#206)", { timeout: 20_000 }, async (t) => {
  const started = (record: RecordLine) => (record.msg as Message).method === "turn/started";
  const index = first.findIndex(started);
  const followUpIndex = second.findIndex(started);
  const params = (first[index].msg as Message).params!;
  const followUp = (second[followUpIndex].msg as Message).params!.turn as { id: string };
  const ids = { threadId: params.threadId, turnId: (params.turn as { id: string }).id };
  const diff = (text: string, extra: object = {}): RecordLine => ({
    t: 0, dir: "in", msg: { method: "turn/diff/updated", params: { ...ids, diff: text, ...extra } },
  });
  const header = "diff --git a/f b/f";
  const fake = await harness(t, [
    ...setup, ...first.slice(0, index + 1),
    diff(header, { threadId: "wrong" }), diff(header, { turnId: undefined }),
    diff(`${header}\n+diff --git ignored\r\ndiff --git a/g b/g`),
    ...Array.from({ length: 12 }, (_, i) => diff(i % 2 ? header : "")),
    diff(`${header}\n${header}\n${header}`),
    { t: 0, dir: "out", msg: { method: "turn/steer", id: 90 } },
    { t: 0, dir: "in", msg: { id: 90, result: { turnId: ids.turnId } } },
    diff(header),
    ...first.slice(index + 1),
    ...second.slice(0, followUpIndex + 1),
    diff("", { turnId: followUp.id }), diff(`${header}\n${header}`),
    ...second.slice(followUpIndex + 1),
  ]);
  let proceed: Promise<void> | undefined;
  const handle = await fake.start({}, (event) => {
    if (event.type === "diff" && event.files === 3) {
      proceed = handle.send("Follow-up", "follow_up").then(() => handle.send("Continue", "steer"));
    }
  });
  assert.equal((await handle.done).status, "succeeded");
  assert.ok(proceed);
  await proceed;
  const diffs = fake.events.filter((event) => event.type === "diff");
  assert.deepEqual(diffs.map((event) => event.files), [2, 3, 1, 0]);
  assert.ok(diffs[1].t - diffs[0].t >= 4_950);
  assert.ok(fake.events.indexOf(diffs[3]) < fake.events.findLastIndex((event) => event.type === "message"));
  assert.doesNotMatch(JSON.stringify(fake.events), /diff --git/);
});

test("Codex native review takes final_text from exitedReviewMode and preserves follow-up answers (#141)", { timeout: 20_000 }, async (t) => {
  const reviewText = "The only change appends `b` to `f.txt`. No repository code or tests consume the file, and no documented constraint is violated.";
  const reviewSlice = recorded.slice(review);
  const isCompletedAgentMsg = (record: RecordLine) => record.dir === "in" && typeof record.msg === "object"
    && record.msg.method === "item/completed"
    && (record.msg.params?.item as { type?: string } | undefined)?.type === "agentMessage";

  // Review item only (trailing agentMessage completed item removed).
  const reviewOnly = await harness(t, [...setup, ...reviewSlice.filter((record) => !isCompletedAgentMsg(record))]);
  const onlyResult = await (await reviewOnly.start({ kind: "review", review_target: "uncommitted", role: "reviewer" })).done;
  assert.equal(onlyResult.status, "succeeded");
  assert.equal(onlyResult.final_text, reviewText);

  // Both present with distinct trailing agentMessage text: final_text stays reviewText, both message events emit in order.
  const distinct = reviewSlice.map((record) => {
    if (!isCompletedAgentMsg(record)) return record;
    const item = record.msg as Message;
    return {
      ...record,
      msg: {
        ...item,
        params: { ...item.params, item: { ...(item.params?.item as object), text: "Trailing agent message." } },
      },
    };
  });
  const both = await harness(t, [...setup, ...distinct]);
  const bothResult = await (await both.start({ kind: "review", review_target: "uncommitted", role: "reviewer" })).done;
  assert.equal(bothResult.status, "succeeded");
  assert.equal(bothResult.final_text, reviewText);
  assert.deepEqual(
    both.events.flatMap((event) => (event.type === "message" ? [event.text] : [])),
    [reviewText, "Trailing agent message."],
  );

  // Native review followed by a queued ordinary follow-up: final_text is the follow-up's answer.
  const withFollowUp = await harness(t, [...setup, ...reviewSlice.slice(0, -2), ...second]);
  let sentFollowUp: Promise<void> | undefined;
  const handle = await withFollowUp.start({ kind: "review", review_target: "uncommitted", role: "reviewer" }, (event) => {
    if (event.type === "tool_call" && !sentFollowUp) sentFollowUp = handle.send("Follow-up", "follow_up");
  });
  const followUpResult = await handle.done;
  await sentFollowUp;
  assert.equal(followUpResult.status, "succeeded");
  assert.match(followUpResult.final_text, /read-only/);
});

test("Codex native review keeps usage reported before its start reply is handled (#141 review r5)", async (t) => {
  const slice = recorded.slice(recorded.findIndex((record, index) => index >= 60 && record.dir === "out"
    && typeof record.msg === "object" && record.msg.method === "review/start"));
  const reply = slice[1];
  const completed = slice.findIndex((record) => record.dir === "in" && typeof record.msg === "object"
    && record.msg.method === "turn/completed");
  const turnId = ((slice[completed].msg as Message).params as { turn: { id: string } }).turn.id;
  const total = { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 0, totalTokens: 1_050 };
  const usage: RecordLine = { ...slice[completed], msg: { jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: {
    threadId: ((slice[completed].msg as Message).params as { threadId: string }).threadId, turnId,
    tokenUsage: { total, last: total, modelContextWindow: null } } } as Message };
  const replay = await harness(t, [...setup, slice[0], ...slice.slice(2, completed), usage, slice[completed], reply,
    ...slice.slice(completed + 1)]);
  const result = await (await replay.start({ kind: "review", review_target: "uncommitted", role: "reviewer" })).done;
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.usage, { input_tokens: 1_000, output_tokens: 50, total_tokens: 1_050, cached_input_tokens: 0 });
});

test("Codex reports per-run usage on resumed threads using the resume report baseline (#141)", { timeout: 20_000 }, async (t) => {
  const session = "01a22c96-5d43-7732-b8f8-e96864819707";
  const resumeRecords = (records: RecordLine[]) => records.map((record) => (
    record.dir === "out" && typeof record.msg === "object" && record.msg.method === "thread/start"
      ? { ...record, msg: { ...record.msg, method: "thread/resume" } }
      : record
  ));
  const resumeReport = recorded[25]; // ask-schema-review.ndjson:26 (first turn's id and total 27,103)
  const secondTurnTotal = { input_tokens: 92_396, output_tokens: 100, total_tokens: 92_496, cached_input_tokens: 39_552 };

  // Resumed setup + second with a resume report after turn/start (while active.id is unset): 92,496 - 27,103 = 65,393.
  const resumed = await harness(t, resumeRecords([...setup, second[0], resumeReport, ...second.slice(1)]));
  const resumedResult = await (await resumed.start({ resume_session: session })).done;
  assert.equal(resumedResult.status, "succeeded");
  assert.deepEqual(resumedResult.usage, { input_tokens: 65_308, output_tokens: 85, total_tokens: 65_393, cached_input_tokens: 39_552 });
  assert.equal(resumed.events.filter((event) => event.type === "usage").length, 2);

  // Resume report arriving right after the thread/resume reply, before startTurn (while active is unset): same result.
  const beforeStart = await harness(t, resumeRecords([...setup, resumeReport, ...second]));
  const beforeStartResult = await (await beforeStart.start({ resume_session: session })).done;
  assert.equal(beforeStartResult.status, "succeeded");
  assert.deepEqual(beforeStartResult.usage, { input_tokens: 65_308, output_tokens: 85, total_tokens: 65_393, cached_input_tokens: 39_552 });
  assert.equal(beforeStart.events.filter((event) => event.type === "usage").length, 2);

  // Resumed without a resume report leaves usage undefined and emits no usage event.
  const noReport = await harness(t, resumeRecords([...setup, ...second]));
  const noReportResult = await (await noReport.start({ resume_session: session })).done;
  assert.equal(noReportResult.status, "succeeded");
  assert.equal(noReportResult.usage, undefined);
  assert.ok(!noReport.events.some((event) => event.type === "usage"));

  // Resumed with a report of total 51,865 (steer-interrupt.ndjson:35), then line 53's repeated update as this run's own turn -> 0/0/0.
  const steerLines = fixture("steer-interrupt");
  const steerFirstStart = written(steerLines, "turn/start");
  const steerSecondStart = steerFirstStart + 1 + written(steerLines.slice(steerFirstStart + 1), "turn/start");
  const steerReport = steerLines[34];
  const interrupted = await harness(t, resumeRecords([...steerLines.slice(0, steerFirstStart), steerReport, ...steerLines.slice(steerSecondStart)]));
  let ready!: () => void;
  const active = new Promise<void>((resolve) => { ready = resolve; });
  const interruptHandle = await interrupted.start(
    { resume_session: "01a22c97-570d-7f83-97bc-aef8588b96b1" },
    (event) => { if (event.type === "message_delta") ready(); },
  );
  await active;
  await interruptHandle.send("stop at five", "steer");
  await interruptHandle.cancel();
  const interruptResult = await interruptHandle.done;
  assert.equal(interruptResult.status, "cancelled");
  assert.deepEqual(interruptResult.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_input_tokens: 0 });

  // Codex diff review r4: usage belongs to a turn by id, not by arrival order.
  const priorUpdate = (turnId: string, extra: number): RecordLine => {
    const msg = resumeReport.msg as Message;
    const tokenUsage = msg.params?.tokenUsage as { total: Record<string, number> };
    return { ...resumeReport, msg: { ...msg, params: { ...msg.params, turnId, tokenUsage: { ...tokenUsage,
      total: { ...tokenUsage.total, inputTokens: tokenUsage.total.inputTokens + extra,
        totalTokens: tokenUsage.total.totalTokens + extra } } } } };
  };
  // Two earlier turns report while this run's start reply is pending: the later total is the baseline.
  const twoPrior = await harness(t, resumeRecords([...setup, second[0], resumeReport, priorUpdate("prior-b", 1_000),
    ...second.slice(1)]));
  const twoPriorResult = await (await twoPrior.start({ resume_session: session })).done;
  assert.deepEqual(twoPriorResult.usage, { input_tokens: 64_308, output_tokens: 85, total_tokens: 64_393, cached_input_tokens: 39_552 });
  // Codex diff review r5: the older of two earlier reports arriving last does not lower the baseline.
  const reversed = await harness(t, resumeRecords([...setup, second[0], priorUpdate("prior-b", 1_000), resumeReport,
    ...second.slice(1)]));
  const reversedResult = await (await reversed.start({ resume_session: session })).done;
  assert.deepEqual(reversedResult.usage, { input_tokens: 64_308, output_tokens: 85, total_tokens: 64_393, cached_input_tokens: 39_552 });
  // A late update for the resumed earlier turn, after this run's first own update, does not move the baseline.
  const isOwnUsage = (record: RecordLine) => record.dir === "in" && typeof record.msg === "object"
    && record.msg.method === "thread/tokenUsage/updated";
  const firstOwn = second.findIndex(isOwnUsage);
  const late = await harness(t, resumeRecords([...setup, resumeReport, ...second.slice(0, firstOwn + 1),
    priorUpdate(((resumeReport.msg as Message).params as { turnId: string }).turnId, -1_000), ...second.slice(firstOwn + 1)]));
  const lateResult = await (await late.start({ resume_session: session })).done;
  assert.deepEqual(lateResult.usage, { input_tokens: 65_308, output_tokens: 85, total_tokens: 65_393, cached_input_tokens: 39_552 });

  // Codex diff review r5: a stale own snapshot arriving after a newer one does not rewind usage.
  const lastOwn = second.findLastIndex(isOwnUsage);
  const stale = await harness(t, [...setup, ...second.slice(0, lastOwn + 1), second[firstOwn],
    ...second.slice(lastOwn + 1)]);
  const staleResult = await (await stale.start()).done;
  assert.deepEqual(staleResult.usage, secondTurnTotal);

  // Same second-turn slice on a new thread reports total as-is (all-zero baseline).
  const fresh = await harness(t, [...setup, ...second]);
  const freshResult = await (await fresh.start()).done;
  assert.equal(freshResult.status, "succeeded");
  assert.deepEqual(freshResult.usage, secondTurnTotal);

  // An update giving a negative field sets outcome.usage = undefined and emits no usage event for it.
  const isUsage = (record: RecordLine) => record.dir === "in" && typeof record.msg === "object"
    && record.msg.method === "thread/tokenUsage/updated";
  const secondUsageIdx = second.findLastIndex(isUsage);
  const negativeSecond = second.map((record, index) => {
    if (index !== secondUsageIdx) return record;
    const msg = record.msg as Message;
    const tokenUsage = msg.params?.tokenUsage as { total: Record<string, number> };
    return {
      ...record,
      msg: {
        ...msg,
        params: {
          ...msg.params,
          tokenUsage: { ...tokenUsage, total: { ...tokenUsage.total, outputTokens: 10 } },
        },
      },
    };
  });
  const negative = await harness(t, resumeRecords([...setup, resumeReport, ...negativeSecond]));
  const negativeResult = await (await negative.start({ resume_session: session })).done;
  assert.equal(negativeResult.status, "succeeded");
  assert.equal(negativeResult.usage, undefined);
  assert.equal(negative.events.filter((event) => event.type === "usage").length, 1);
});

// thread/start needs no login (step 1): a result, or an error about the login; any other error is a regression.
type ThreadReply = { id?: number; result?: unknown; error?: { message?: string } };
const threadStartParsed = (reply: ThreadReply | undefined) =>
  reply !== undefined && (reply.result !== undefined || /not logged in/i.test(reply.error?.message ?? ""));

test("the #148 thread/start check takes a result or a login error, never another error", () => {
  assert.equal(threadStartParsed({ id: 2, result: { thread: { id: "t" } } }), true);
  assert.equal(threadStartParsed({ id: 2, error: { message: "Not logged in" } }), true);
  assert.equal(threadStartParsed({ id: 2, error: { message: "invalid params: unknown field sandbox" } }), false);
  assert.equal(threadStartParsed({ id: 2, error: {} }), false);
  assert.equal(threadStartParsed(undefined), false);
});

const canRunRealCodex = (() => {
  try {
    const out = execFileSync("codex", ["--version"], { encoding: "utf8", timeout: 5_000 });
    if (/^codex-cli\s+(\S+)/.exec(out.trim())?.[1] !== codexTestedVersion) return false;
    execFileSync("unshare", ["-rn", "true"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
})();

test("Codex real binary parses adapter argv in an isolated environment (#148)", { timeout: 60_000, skip: !canRunRealCodex }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-codex-148-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const codexHome = join(root, "codex");
  await mkdir(homeDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(join(codexHome, "config.toml"), [
    "[mcp_servers.allowed]", 'command = "true"', "",
    "[mcp_servers.blocked]", 'command = "true"', "",
    "[mcp_servers.nested]", 'command = "true"', "",
    "[mcp_servers.wrapper]", 'command = "true"', "",
  ].join("\n"));

  const fake = await harness(t, [], { mode: "exec", execEvents });
  execFileSync("git", ["init", "-q"], { cwd: fake.cwd });
  const credFile = join(fake.cwd, "cred");
  await writeFile(credFile, "secret\n");
  assert.equal((await (await fake.start({
    kind: "implement", sandbox: "workspace-write", credential_paths: [credFile],
    instructions: "x", effort: "low", child_mcp: [],
  })).done).status, "succeeded");
  assert.equal((await (await fake.start({
    kind: "review", role: "reviewer", review_target: "uncommitted",
  })).done).status, "succeeded");
  assert.equal((await (await fake.start({ kind: "ask" })).done).status, "succeeded");
  const execArgvs = (await fake.argv()).filter((args) => !isList(args));
  assert.equal(execArgvs.length, 3);
  const [argvA, argvB, argvC] = execArgvs;

  const appFake = await ruled(t, { server: { allowed: [page([row(["a"])])] }, thread: [page([row(["a"])])] });
  assert.equal((await (await appFake.start({ child_mcp_tools: { allowed: { allow: ["a"] } } })).done).status, "succeeded");
  const argvE = (await appFake.argv()).filter((args) => !isList(args)).at(-1)!;
  assert.ok(argvE.some((arg) => arg.startsWith("mcp_servers.allowed.enabled_tools=")));

  const env = { PATH: process.env.PATH ?? "", HOME: homeDir, CODEX_HOME: codexHome };
  const runIsolated = (argv: string[], stdin?: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile("unshare", ["-rn", "codex", ...argv], { env, timeout: 30_000, encoding: "utf8" }, (err, stdout, stderr) => {
      const code = err && "code" in err && typeof err.code === "number" ? err.code : err ? null : 0;
      resolve({ code, stdout, stderr });
    });
    child.stdin?.end(stdin);
  });

  const notLoggedIn = "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.";
  for (const [label, argv, stdin] of [
    ["(a) implement", argvA, "Test prompt\n"],
    ["(b) review", argvB, undefined],
    ["(c) ask", argvC, "Test prompt\n"],
  ] as const) {
    const { code, stdout, stderr } = await runIsolated(argv, stdin);
    // A timeout or signal gives null: only a real non-zero exit counts.
    assert.ok(typeof code === "number" && code !== 0, `${label}: expected a non-zero exit, got ${String(code)}`);
    assert.ok(stderr.includes(notLoggedIn), `${label}: expected not-logged-in error, got stderr: ${stderr}`);
    assert.ok(!/unexpected argument|unrecognized|unknown option|invalid value/i.test(stderr), `${label}: unexpected flag error: ${stderr}`);
    for (const line of stdout.split("\n").filter(Boolean)) {
      const event = JSON.parse(line) as { type?: string };
      assert.ok(event.type !== "thread.started" && !event.type?.startsWith("turn."), `${label}: unexpected stdout event: ${line}`);
    }
  }

  const runAppServer = (argv: string[]) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let buf = "";
    let sentThreadStart = false;
    const child = execFile("unshare", ["-rn", "codex", ...argv], { env, timeout: 30_000, encoding: "utf8" }, (err) => {
      if (err && (err as { killed?: boolean }).killed) reject(err);
      else resolve({ stdout, stderr });
    });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      buf += chunk;
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id === 1 && !sentThreadStart) {
          sentThreadStart = true;
          child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
          child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread/start", params: { ephemeral: false } }) + "\n");
        } else if (msg.id === 2) {
          child.stdin?.end();
        }
      }
    });
    child.stdin?.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { clientInfo: { name: "agent-mcp", version: "0.1.0" }, capabilities: null },
    }) + "\n");
  });
  const resE = await runAppServer(argvE);
  assert.ok(!/unexpected argument|unrecognized|unknown option|invalid value/i.test(resE.stderr), `(e) app-server: unexpected flag error: ${resE.stderr}`);
  const replies = resE.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as ThreadReply);
  const initReply = replies.find((msg) => msg.id === 1);
  assert.ok(initReply?.result !== undefined, `(e) app-server: expected initialize result, got: ${resE.stdout}`);
  const threadReply = replies.find((msg) => msg.id === 2);
  assert.ok(
    threadStartParsed(threadReply),
    `(e) app-server: expected thread/start reply or not-logged-in error, got stdout: ${resE.stdout}, stderr: ${resE.stderr}`,
  );
});

test("Codex disables multi-agent features on both transports unless allow_delegate is true (#145)", { timeout: 20_000 }, async (t) => {
  const expected = ["multi_agent", "multi_agent_v2"];
  for (const mode of ["app-server", "exec"] as const) {
    const fake = await harness(t, mode === "exec" ? undefined : [...setup, ...first],
      { mode, execEvents: mode === "exec" ? execEvents : undefined });
    for (const allowDelegate of [undefined, false, true] as const) {
      const overrides: Partial<RunSpec> = allowDelegate === undefined ? {} : { allow_delegate: allowDelegate };
      const label = `${mode} allow_delegate=${String(allowDelegate)}`;
      assert.equal((await (await fake.start(overrides)).done).status, "succeeded", label);
      const calls = await fake.argv();
      const discovery = calls.filter((args) => args.includes("list")).at(-1)!;
      assert.ok(!discovery.includes("--disable"), `${label}: mcp list takes no overrides`);
      const argv = calls.filter((args) => !args.includes("list")).at(-1)!;
      const subcommand = argv.indexOf(mode);
      assert.ok(subcommand > 0, `${label}: missing ${mode}`);
      const disabled: string[] = [];
      for (let i = 0; i < argv.length; i++) {
        // `--disable apps` is #148's Codex Apps switch, not a multi-agent feature.
        if (argv[i] !== "--disable" || argv[i + 1] === "apps") continue;
        assert.ok(i + 1 < subcommand, `${label}: --disable must appear before ${mode}`);
        disabled.push(argv[i + 1]);
      }
      assert.deepEqual(disabled, allowDelegate === true ? [] : expected, label);
    }
  }
});

test("Codex proceeds when effective settings match or are absent, and rejects a mismatched profile sandbox (#147)",
  { timeout: 60_000 }, async (t) => {
    const readOnlyReply = async () => ({ sandbox: { type: "readOnly", networkAccess: false } });
    const workspaceReply = (type: "workspaceWrite" | "readOnly") => async (cwd: string) => {
      await mkdir(join(cwd, "sub"));
      return {
        sandbox: {
          type, writableRoots: [join(cwd, "sub"), join(cwd, "sub", "missing")],
          networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
        },
      };
    };

    const okCases: [string, Partial<RunSpec>, (cwd: string) => Promise<Record<string, unknown>>][] = [
      ["read-only ask", {}, readOnlyReply],
      ["read-only ask with credential profile", { credential_paths: credentials }, readOnlyReply],
      ["workspace-write implement with credential profile",
        { kind: "implement", sandbox: "workspace-write", credential_paths: credentials }, workspaceReply("workspaceWrite")],
      ["symlinked cwd", {}, async (cwd) => {
        await symlink(cwd, join(cwd, "self"));
        return { cwd: join(cwd, "self"), sandbox: { type: "readOnly", networkAccess: false } };
      }],
      ["all checked fields absent", {}, async () => ({ cwd: undefined, approvalPolicy: undefined, sandbox: undefined })],
    ];
    for (const [label, spec, reply] of okCases) {
      await t.test(label, async (st) => {
        const fake = await harness(st, [...setup, ...first], { reply });
        const result = await (await fake.start(spec)).done;
        assert.equal(result.status, "succeeded", label);
        assert.ok((await fake.messages()).some(({ method }) => method === "turn/start"), label);
      });
    }

    await t.test("workspace-write profile rejects readOnly reply", async (st) => {
      const fake = await harness(st, [...setup, ...first], { reply: workspaceReply("readOnly") });
      const result = await (await fake.start({ kind: "implement", sandbox: "workspace-write", credential_paths: credentials })).done;
      assert.equal(result.status, "failed");
      assert.match(result.error ?? "", /^effective_settings_mismatch: sandbox$/);
      const methods = (await fake.messages()).map(({ method }) => method);
      assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"));
    });
  });

test("Codex fails before the first turn on mismatched or malformed effective settings (#147)", { timeout: 60_000 }, async (t) => {
  const workspaceSpec: Partial<RunSpec> = { kind: "implement", sandbox: "workspace-write" };
  const workspaceSandbox = (writableRoots: unknown) => ({
    sandbox: { type: "workspaceWrite", writableRoots, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  });
  const cases: [string, string, Partial<RunSpec>, (cwd: string, st: TestContext) => Promise<Record<string, unknown>>][] = [
    ["networkAccess true on readOnly", "sandbox.networkAccess", {},
      async () => ({ sandbox: { type: "readOnly", networkAccess: true } })],
    ["approvalPolicy on-request", "approvalPolicy", {},
      async () => ({ approvalPolicy: "on-request", sandbox: { type: "readOnly", networkAccess: false } })],
    ["approvalPolicy malformed", "approvalPolicy", {},
      async () => ({ approvalPolicy: 7, sandbox: { type: "readOnly", networkAccess: false } })],
    ["cwd another directory", "cwd", {}, async (_cwd, st) => {
      const other = await mkdtemp(join(tmpdir(), "agent-mcp-codex-other-"));
      st.after(() => rm(other, { recursive: true, force: true }));
      return { cwd: other, sandbox: { type: "readOnly", networkAccess: false } };
    }],
    ["cwd relative path", "cwd", {},
      async (cwd) => ({ cwd: relative(process.cwd(), cwd), sandbox: { type: "readOnly", networkAccess: false } })],
    ["workspaceWrite asked, readOnly replied", "sandbox", workspaceSpec,
      async () => ({ sandbox: { type: "readOnly", networkAccess: false } })],
    ["externalSandbox", "sandbox", {},
      async () => ({ sandbox: { type: "externalSandbox", networkAccess: "restricted" } })],
    ["sandbox missing type", "sandbox", {},
      async () => ({ sandbox: { networkAccess: false } })],
    ["writableRoots tmpdir", "sandbox.writableRoots", workspaceSpec,
      async () => workspaceSandbox([tmpdir()])],
    ["writableRoots relative", "sandbox.writableRoots", workspaceSpec,
      async () => workspaceSandbox(["sub"])],
    ["writableRoots with a .. part", "sandbox.writableRoots", workspaceSpec,
      async (cwd) => workspaceSandbox([join(cwd, "sub") + "/.."])],
    ["cwd with a .. part", "cwd", {},
      async (cwd) => ({ cwd: `${cwd}/sub/..`, sandbox: { type: "readOnly", networkAccess: false } })],
    ["thread id malformed", "thread", {},
      async () => ({ thread: { id: 7 }, sandbox: { type: "readOnly", networkAccess: false } })],
    ["writableRoots missing descendant under symlink outside cwd", "sandbox.writableRoots", workspaceSpec, async (cwd, st) => {
      const outside = await mkdtemp(join(tmpdir(), "agent-mcp-codex-outside-"));
      st.after(() => rm(outside, { recursive: true, force: true }));
      await symlink(outside, join(cwd, "out"));
      return workspaceSandbox([join(cwd, "out", "missing")]);
    }],
    ["writableRoots link whose target's .. leaves cwd", "sandbox.writableRoots", workspaceSpec, async (cwd, st) => {
      const outside = await mkdtemp(join(tmpdir(), "agent-mcp-codex-outside-"));
      st.after(() => rm(outside, { recursive: true, force: true }));
      await mkdir(join(outside, "deep", "dir"), { recursive: true });
      await symlink(join(outside, "deep", "dir"), join(cwd, "jump"));
      // Node's realpath folds `jump/..` to cwd; the OS follows `jump` first and lands in outside/deep.
      await symlink("jump/..", join(cwd, "esc"));
      return workspaceSandbox([join(cwd, "esc")]);
    }],
    ["writableRoots dangling link with a trailing slash", "sandbox.writableRoots", workspaceSpec, async (cwd) => {
      await symlink(join(tmpdir(), "agent-mcp-codex-absent", "target"), join(cwd, "dangling"));
      return workspaceSandbox([`${join(cwd, "dangling")}/`]);
    }],
    ["writableRoots a dangling link reached through //", "sandbox.writableRoots", workspaceSpec, async (cwd) => {
      await symlink(join(tmpdir(), "agent-mcp-codex-absent", "target"), join(cwd, "dangling"));
      return workspaceSandbox([`${join(cwd, "dangling")}//missing`]);
    }],
    ["writableRoots a file named with a trailing slash", "sandbox.writableRoots", workspaceSpec, async (cwd) => {
      await writeFile(join(cwd, "plain"), "");
      return workspaceSandbox([`${join(cwd, "plain")}/`]);
    }],
    ["cwd with a trailing slash", "cwd", {},
      async (cwd) => ({ cwd: `${cwd}/`, sandbox: { type: "readOnly", networkAccess: false } })],
    ["writableRoots a FIFO in cwd", "sandbox.writableRoots", workspaceSpec, async (cwd) => {
      execFileSync("mkfifo", [join(cwd, "fifo")]);
      return workspaceSandbox([join(cwd, "fifo")]);
    }],
    ["writableRoots unresolvable symlink loop", "sandbox.writableRoots", workspaceSpec, async (cwd) => {
      await symlink("loop", join(cwd, "loop"));
      return workspaceSandbox([join(cwd, "loop", "x")]);
    }],
  ];

  for (const [label, field, spec, makeReply] of cases) {
    await t.test(label, async (st) => {
      const fake = await harness(st, [...setup, ...first], { reply: (cwd) => makeReply(cwd, st) });
      const result = await (await fake.start(spec)).done;
      assert.equal(result.status, "failed", label);
      assert.match(result.error ?? "", new RegExp(`^effective_settings_mismatch: ${field.replaceAll(".", "\\.")}$`), label);
      const methods = (await fake.messages()).map(({ method }) => method);
      assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"), label);
    });
  }
});

test("Codex checks effective settings on thread/resume before the first turn (#147)", { timeout: 60_000 }, async (t) => {
  const session = "01a22c96-5d43-7732-b8f8-e96864819707";
  const lines = [...setup, ...first].map((record) => (
    record.dir === "out" && typeof record.msg === "object" && record.msg.method === "thread/start"
      ? { ...record, msg: { ...record.msg, method: "thread/resume" } }
      : record
  ));

  await t.test("matching resume succeeds", async (st) => {
    const fake = await harness(st, lines, { reply: async () => ({ sandbox: { type: "readOnly", networkAccess: false } }) });
    const result = await (await fake.start({ resume_session: session })).done;
    assert.equal(result.status, "succeeded");
    assert.ok((await fake.messages()).some(({ method }) => method === "turn/start"));
  });

  await t.test("resume answered with another thread fails before turn", async (st) => {
    const fake = await harness(st, lines, { reply: async () => ({ thread: { id: "01a22c96-0000-7000-8000-000000000000" } }) });
    const result = await (await fake.start({ resume_session: session })).done;
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /^effective_settings_mismatch: thread$/);
    const methods = (await fake.messages()).map(({ method }) => method);
    assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"));
    assert.deepEqual(fake.events.filter((event) => event.type === "status").map(({ status }) => status), ["init"]);
  });

  await t.test("mismatched resume fails before turn", async (st) => {
    const fake = await harness(st, lines, { reply: async () => ({ sandbox: { type: "readOnly", networkAccess: true } }) });
    const result = await (await fake.start({ resume_session: session })).done;
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /^effective_settings_mismatch: sandbox\.networkAccess$/);
    const methods = (await fake.messages()).map(({ method }) => method);
    assert.ok(!methods.includes("turn/start") && !methods.includes("review/start"));
  });
});

test("Codex records safe effective model and provider in an init status event (#147)", { timeout: 30_000 }, async (t) => {
  await t.test("safe model and provider", async (st) => {
    const fake = await harness(st, [...setup, ...first], { reply: async () => ({ sandbox: { type: "readOnly", networkAccess: false } }) });
    const result = await (await fake.start()).done;
    assert.equal(result.status, "succeeded");
    const statuses = fake.events.filter((event) => event.type === "status")
      // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
      .map(({ t: _, type: _type, ...event }) => event);
    assert.deepEqual(statuses, [{ status: "init", model: "gpt-6-luna", provider: "openai" }]);
  });

  await t.test("unsafe model is omitted", async (st) => {
    const fake = await harness(st, [...setup, ...first], {
      reply: async () => ({ model: "bad model\n", sandbox: { type: "readOnly", networkAccess: false } }),
    });
    const result = await (await fake.start()).done;
    assert.equal(result.status, "succeeded");
    const statuses = fake.events.filter((event) => event.type === "status")
      // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
      .map(({ t: _, type: _type, ...event }) => event);
    assert.deepEqual(statuses, [{ status: "init", provider: "openai" }]);
    assert.equal(Object.hasOwn(statuses[0], "model"), false);
  });
});

test("deep dive start: a Codex that does not answer fails the run as backend_start_timeout", { timeout: 20_000 }, async (t) => {
  // The never-sent line keeps the fake alive and silent after it has read the request.
  const never: RecordLine = { t: 0, dir: "out", msg: { method: "never/sent" } };
  for (const [records, startLimits] of [
    [initialize.slice(0, 1), { initializeMs: 200, threadMs: 10_000 }],
    [[...initialize, recorded[threadStart]!], { initializeMs: 10_000, threadMs: 200 }],
  ] as const) {
    const fake = await harness(t, [...records, never], { startLimits });
    const result = await (await fake.start()).done;
    assert.equal(result.status, "failed");
    assert.match(String(result.error), /^backend_start_timeout/);
  }
});

test("deep dive listing: a probe shares a model listing that is under way", { timeout: 20_000 }, async (t) => {
  // The sleep keeps the listing open until --version has answered.
  const fake = await harness(t, recorded.slice(0, threadStart), { fakeFlags: ["--sleep", "1000"] });
  const sessions = async () => (await fake.messages()).filter(({ method }) => method === "initialize").length;
  const [probe] = await Promise.all([fake.adapter.probe(), fake.adapter.describe()]);
  assert.equal(probe.available, true);
  assert.equal(await sessions(), 1);
  assert.equal((await fake.adapter.probe()).available, true);
  assert.equal(await sessions(), 2);
});

test("outcomeOf checks what the backend reported", async () => {
  const good: BackendOutcome = {
    status: "succeeded", exit_code: 0, signal: null, final_text: "answer", denied_actions: ["x"], session_id: "s-1",
    structured_output: { a: 1 }, usage: { total_tokens: 1 },
  };
  const check = (fields: object) =>
    outcomeOf({ unhandled: () => undefined }, Promise.resolve({ ...good, ...fields } as BackendOutcome));
  assert.deepEqual(await check({}), good);
  assert.deepEqual(await check({ session_id: undefined, error: undefined }), { ...good, session_id: undefined, error: undefined });

  for (const [name, value] of [["final_text", 1], ["error", {}], ["denied_actions", "rm"], ["denied_actions", [1]]] as const) {
    const out = await check({ [name]: value });
    assert.deepEqual([out.status, out.error, out.final_text, out.structured_output, out.session_id, out.usage],
      ["failed", "backend_event_unhandled", "", undefined, "s-1", good.usage], name);
    assert.ok(Array.isArray(out.denied_actions) && out.denied_actions.every((item) => typeof item === "string"), name);
    assert.match(out.diagnostic!, new RegExp(name));
  }
  assert.equal((await check({ final_text: 1, error: "cleanup_failed" })).error, "cleanup_failed");

  for (const session_id of [123, "-x", ""]) {
    const out = await check({ session_id });
    assert.deepEqual([out.status, out.session_id, out.final_text], ["succeeded", undefined, "answer"]);
    assert.match(out.diagnostic!, /session_id/);
  }

  const nested = (levels: number) => JSON.parse("[".repeat(levels) + "]".repeat(levels));
  assert.ok((await check({ structured_output: nested(200) })).structured_output);
  const deep = await check({ structured_output: nested(201) });
  assert.deepEqual([deep.status, deep.structured_output], ["succeeded", undefined]);
  assert.match(deep.diagnostic!, /structured_output/);
});

test("Codex exec outcomes that are too deep or carry a numeric thread id keep the rest", { timeout: 30_000 }, async (t) => {
  const run = async (thread_id: unknown, text: string, output_schema?: Record<string, unknown>) => {
    const fake = await harness(t, [], { mode: "exec", execEvents: [
      { type: "thread.started", thread_id },
      { type: "error", message: 5 },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } },
    ] });
    const adapter: Adapter = {
      ...fake.adapter, start: (spec, sink) => fake.adapter.start({ ...spec, env: { ...spec.env, ...fake.spec.env } }, sink),
    };
    const manager = new RunManager({
      config: configSchema.parse({
        backends: { codex: { enabled: true, profile_mode: "exec" } }, roles: { explorer: { codex: { model: "fake-model" } } },
      }),
      adapters: new Map([["codex", adapter]]), stateDir: join(fake.cwd, "manager"), reconcileOnStart: false,
    });
    const done = await manager.start(
      { backend: "codex", kind: "ask", prompt: "test", cwd: fake.cwd, wait_s: 15, ...(output_schema && { output_schema }) },
      { deadlineAt: Date.now() + 20_000 });
    assert.ok("result" in done && done.result, JSON.stringify(done));
    return { state: done.state, result: done.result, reason: done.reason };
  };

  const deep = await run("thread-1", "[".repeat(6000) + "]".repeat(6000), { type: "array" });
  assert.deepEqual([deep.state, deep.reason, deep.result.session_id], ["failed", "schema_mismatch", "thread-1"]);
  assert.equal(deep.result.usage?.output_tokens, 2);

  const numbered = await run(123, "done");
  assert.deepEqual([numbered.state, numbered.result.session_id], ["succeeded", undefined]);
});

test("A helper command that ignores SIGTERM is killed at its time limit", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const stubborn = join(fake.cwd, "stubborn");
  await writeFile(stubborn, "#!/bin/sh\ntrap '' TERM\nexec sleep 60\n", { mode: 0o700 });
  const began = Date.now();
  await fake.start({ binary: stubborn }).catch(() => {});
  assert.ok(Date.now() - began < 15_000, `start() took ${Date.now() - began} ms`);
});

/** Puts a git first in PATH that hangs on the calls whose arguments match `pattern`. */
async function hangingGit(t: TestContext, pattern: string) {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-git-"));
  const PATH = process.env.PATH;
  t.after(async () => {
    process.env.PATH = PATH;
    await rm(bin, { force: true, recursive: true });
  });
  await writeFile(join(bin, "git"), `#!/bin/sh\ncase "$*" in ${pattern}) exec sleep 20 ;; esac\nPATH=${quote(PATH ?? "")} exec git "$@"\n`, { mode: 0o700 });
  process.env.PATH = `${bin}:${PATH}`;
}

test("Codex exec does not start when git does not answer, and skips the check only outside a repository (#245)", { timeout: 40_000 }, async (t) => {
  const outside = await harness(t, [], { mode: "exec", execEvents: [] });
  await (await outside.start({ child_mcp: [] })).done;
  assert.ok((await outside.argv()).some((argv) => argv.includes("--skip-git-repo-check")));
  const fake = await harness(t, [], { mode: "exec", execEvents: [] });
  await hangingGit(t, "*--is-inside-work-tree*");
  const began = Date.now();
  await assert.rejects(fake.start({ child_mcp: [] }), { reason: "git_timeout" });
  const took = Date.now() - began;
  assert.ok(took < 15_000, `${took} ms`);
  assert.equal((await fake.argv().catch(() => [])).some((argv) => argv.includes("exec") && !argv.includes("--version")), false);
});
