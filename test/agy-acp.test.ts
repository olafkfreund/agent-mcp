import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agyAdapter } from "../src/backends/agy.ts";
import { answerPermission, handshakeOf } from "../src/backends/agy-acp.ts";
import type { RunEvent, RunHandle, RunSpec } from "../src/backends/types.ts";
import { configSchema } from "../src/config.ts";

const fakeAcp = new URL("fixtures/agy/fake-acp.mjs", import.meta.url).pathname;
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const ndjson = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const command = (commandLine: string) => ({ name: "run_command", kind: "execute", rawInput: { CommandLine: commandLine } });
const mcp = (server: string) => ({ name: "call_mcp_tool", kind: "execute", rawInput: { ServerName: server, ToolName: "echo", Arguments: {} } });

async function harness(t: TestContext, scenario: object) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-acp-"));
  const handles: RunHandle[] = [];
  t.after(async () => {
    await Promise.all(handles.map((handle) => handle.cancel()));
    await rm(cwd, { force: true, recursive: true });
  });
  const binary = join(cwd, "agy");
  const transcript = join(cwd, "transcript.ndjson");
  await writeFile(join(cwd, "scenario.json"), JSON.stringify(scenario));
  await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fakeAcp)} ${quote(join(cwd, "scenario.json"))} ${quote(transcript)} "$@"\n`,
    { mode: 0o700 });
  const config = configSchema.parse({ backends: { agy: { binary, transport: "acp" } } });
  const adapter = agyAdapter(config);
  const spec: RunSpec = {
    kind: "ask", cwd, runDir: cwd, prompt: "Test prompt", model: "gemini-4-hydrogen-low", role: "worker",
    timeout_s: 7, env: { PATH: process.env.PATH ?? "", HOME: cwd, AGENT_MCP_DEPTH: "1" }, child_mcp: ["allowed"], depth: 1,
  };
  const events: RunEvent[] = [];
  return {
    adapter, spec, cwd, events,
    async transcript() { return existsSync(transcript) ? ndjson<any>(await readFile(transcript, "utf8")) : []; },
    async start(overrides: Partial<RunSpec> = {}) {
      const handle = await adapter.start({ ...spec, ...overrides }, (event) => { events.push(event); });
      handles.push(handle);
      return handle;
    },
  };
}

test("answerPermission: review and ask allow only listed MCP servers; implement also allows commands (#87)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const ask = (toolCall: object, kind: RunSpec["kind"] = "ask", childMcp: RunSpec["child_mcp"] = ["allowed"]) =>
    answerPermission(kind, { toolCall, options }, childMcp);
  for (const line of ["git log -3", "touch x", "cat a; rm b", "git log | sh"]) {
    assert.deepEqual(ask(command(line)).answer, { outcome: { outcome: "selected", optionId: "deny" } }, line);
    assert.deepEqual(ask(command(line), "review").answer.outcome, { outcome: "selected", optionId: "deny" });
  }
  assert.equal(ask(command("touch x"), "implement").allowed, true);
  assert.equal(ask(mcp("allowed")).allowed, true);
  assert.equal(ask(mcp("other")).allowed, false);
  assert.equal(ask(mcp("other"), "ask", "inherit").allowed, true);
  assert.equal(ask(mcp("bad name/x"), "ask", "inherit").allowed, false);
  assert.equal(ask({ name: "call_mcp_tool", kind: "execute", rawInput: {} }).allowed, false);
  assert.equal(ask({ name: "write_file", kind: "edit" }, "implement").allowed, false);
  // Malformed requests and missing options: cancelled, which agy takes as a refusal.
  assert.deepEqual(answerPermission("implement", { toolCall: command("ls") }, []).answer, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(answerPermission("implement", null, []).answer, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(answerPermission("implement", { toolCall: command("ls"), options: [{ optionId: "deny", kind: "reject_once" }] }, [])
    .answer, { outcome: { outcome: "cancelled" } });
  assert.equal(ask({ name: "x; rm", kind: "execute" }).name, "tool");
  assert.equal(handshakeOf({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server" } }), "acp-1");
  assert.equal(handshakeOf({ protocolVersion: 2, agentInfo: { name: "Antigravity ACP Server" } }), undefined);
  assert.equal(handshakeOf({ protocolVersion: 1, agentInfo: { name: "Other" } }), undefined);
});

test("agy acp review: startup order and values, the prompt, denials by name, events and usage (#87)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("git log -3"), command("touch x"), mcp("allowed"), mcp("other")],
    chunks: ["```json\n", "{\"answer\":\"ok\"}", "\n```"] }] });
  const schema = { type: "object", properties: { answer: { type: "string" } } };
  const out = await (await fake.start({ kind: "review", review_target: "uncommitted", instructions: "Be brief.",
    output_schema: schema, mode: "accept-edits", effort: "low", agent: "nix-check", sandbox: true })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.structured_output, { answer: "ok" });
  assert.deepEqual(out.denied_actions, ["run_command", "run_command", "call_mcp_tool"]);
  assert.deepEqual(out.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110 });
  assert.equal(out.session_id, "s-acp");
  const lines = await fake.transcript();
  assert.deepEqual(lines[0].argv, ["acp", "--agent", "nix-check", "--sandbox"]);
  const methods = lines.map((line) => line.method).filter(Boolean);
  assert.deepEqual(methods, ["initialize", "session/new", "session/set_mode", "session/set_model", "session/set_config_option", "session/prompt"]);
  const byMethod = (method: string) => lines.find((line) => line.method === method).params;
  // review always runs in plan mode, whatever the caller asked.
  assert.equal(byMethod("session/set_mode").modeId, "plan");
  assert.equal(byMethod("session/set_model").modelId, "gemini-4-hydrogen-low");
  assert.deepEqual(byMethod("session/set_config_option"), { sessionId: "s-acp", configId: "thought_level", value: "low" });
  const text = byMethod("session/prompt").prompt[0].text;
  assert.ok(text.includes("Be brief.") && text.includes("Review target: uncommitted") && text.includes("Output JSON schema") && text.includes("Test prompt"));
  const replies = lines.filter((line) => line.permission).map((line) => line.reply.result.outcome.optionId);
  assert.deepEqual(replies, ["deny", "deny", "allow", "deny"]);
  assert.ok(fake.events.some((event) => event.type === "tool_call" && event.name === "run_command"));
  assert.ok(fake.events.some((event) => event.type === "tool_result" && event.name === "call_mcp_tool" && event.ok));
  assert.ok(!JSON.stringify(fake.events).includes("touch x"), "command text never reaches events");
});

test("agy acp implement allows commands, refuses auto mode and unknown effort before spawning (#87)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("touch x")], chunks: ["done"] }] });
  const out = await (await fake.start({ kind: "implement" })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.denied_actions, []);
  const lines = await fake.transcript();
  assert.equal(lines.find((line) => line.method === "session/set_mode").params.modeId, "accept-edits");
  await assert.rejects(fake.start({ kind: "implement", mode: "auto" }), /mode auto is not supported/);
  await assert.rejects(fake.start({ effort: "max" }), /effort max is not supported/);
});

test("agy acp sends no prompt after a failed handshake or set_mode, and keeps agy's text out (#87)", { timeout: 30_000 }, async (t) => {
  for (const scenario of [{ protocolVersion: 2 }, { agentName: "Other" }, { failSetMode: true }, { rpcErrorOn: "session/new", stderrSentinel: true }]) {
    const fake = await harness(t, scenario);
    const out = await (await fake.start()).done;
    assert.equal(out.status, "failed", JSON.stringify(scenario));
    const lines = await fake.transcript();
    assert.ok(!lines.some((line) => line.method === "session/prompt"), `no prompt for ${JSON.stringify(scenario)}`);
    assert.ok(!JSON.stringify(out).includes("SENTINEL_SECRET"));
    assert.ok(!JSON.stringify(fake.events).includes("SENTINEL_SECRET"));
    assert.match(out.error ?? "", /^agy acp (handshake failed|request failed: session\/(new|set_mode))$/);
  }
});

test("agy acp follow-up, resume, cancel and an early exit (#87)", { timeout: 30_000 }, async (t) => {
  const followed = await harness(t, { turns: [{ permissions: [command("ls")], chunks: ["first"] }, { chunks: ["second"] }] });
  const handle = await followed.start();
  await handle.send("again", "follow_up");
  const out = await handle.done;
  assert.equal(out.status, "succeeded", out.error);
  assert.equal(out.final_text, "second");
  assert.deepEqual(out.usage, { input_tokens: 200, output_tokens: 20, total_tokens: 220 });
  await assert.rejects(handle.send("x", "steer"), /steer is not supported/);

  const resumed = await harness(t, {});
  assert.equal((await (await resumed.start({ resume_session: "old-session" })).done).session_id, "old-session");
  const load = (await resumed.transcript()).find((line) => line.method === "session/load");
  assert.equal(load?.params.sessionId, "old-session");

  const stalled = await harness(t, { turns: [{ stall: true }] });
  const running = await stalled.start();
  for (let i = 0; i < 100 && !(await stalled.transcript()).some((line) => line.method === "session/prompt"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const started = Date.now();
  await running.cancel();
  assert.equal((await running.done).status, "cancelled");
  assert.ok(Date.now() - started < 8_000);
  assert.ok((await stalled.transcript()).some((line) => line.method === "session/cancel"));

  const exited = await harness(t, { turns: [{ exitEarly: true }] });
  const gone = await (await exited.start()).done;
  assert.equal(gone.status, "failed");
  assert.match(gone.error ?? "", /^agy (acp request failed: session\/prompt|exited before the turn completed)$/);
});
