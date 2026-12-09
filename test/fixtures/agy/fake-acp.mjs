// A scripted `agy acp` for the #87 tests. argv: <scenario.json> <transcript.ndjson>. Every message received is
// appended to the transcript. Frames follow the agy 1.5.26 probe recordings (plan Evidence, steps 1a-1d).
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [scenarioPath, transcript] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
// `agy agents`, which the adapter runs to check an agent name before either transport starts.
// The plain CLI subcommands the adapter and doctor run before or beside a transport.
const plain = { agents: "nix-check\nsecurity-patrol\n", "--version": "1.5.26\n",
  models: "Fetching available models...\ngemini-4-hydrogen-low\tHydrogen\n", mcp: "NAME TYPE STATUS COMMAND/URL\n" };
if (Object.hasOwn(plain, process.argv[4] ?? "")) {
  process.stdout.write(plain[process.argv[4]]);
  process.exit(0);
}
const record = (entry) => appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const SENTINEL = "SENTINEL_SECRET";
if (scenario.stderrSentinel) process.stderr.write(`${SENTINEL} on stderr\n`);
// Like real agy, leave a process in the group after exiting, which the run manager must stop.
if (scenario.lingerChild && process.argv[4] === "acp") (await import("node:child_process")).spawn("sleep", ["30"], { stdio: "ignore" }).unref();
record({ argv: process.argv.slice(4), pid: process.pid });

let modeSet = false;
let turn = 0;
let cancelled = false;
let nextId = 1000;
const waiting = new Map();
let wakePrompt;

async function runPrompt(id, params) {
  const spec = scenario.turns?.[turn++] ?? { chunks: ["done"] };
  const sessionId = params.sessionId;
  for (const call of spec.permissions ?? []) {
    const toolCallId = `call_${nextId}`;
    const toolCall = { sessionUpdate: "tool_call", toolCallId, name: call.name, kind: call.kind, status: "pending",
      title: call.title ?? call.name, rawInput: call.rawInput ?? {} };
    send({ method: "session/update", params: { sessionId, update: toolCall } });
    const requestId = nextId++;
    const answer = new Promise((resolve) => waiting.set(requestId, resolve));
    send({ id: requestId, method: "session/request_permission", params: call.malformed ? { sessionId }
      : { sessionId, toolCall, options: call.options ?? [
        { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    const reply = await answer;
    record({ permission: call.name, reply });
    const allowed = reply?.result?.outcome?.outcome === "selected" && reply.result.outcome.optionId === "allow";
    send({ method: "session/update", params: { sessionId,
      update: { ...toolCall, sessionUpdate: "tool_call_update", status: allowed ? "completed" : "failed" } } });
  }
  if (spec.stall) {
    await new Promise((resolve) => { wakePrompt = resolve; });
    send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  if (spec.exitEarly) process.exit(3);
  for (const text of spec.chunks ?? []) {
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  }
  send({ id, result: { stopReason: spec.stopReason ?? "end_turn",
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } } });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  record(msg);
  // Scenario hooks for the #87 review: a bare response, a slow reply, a permission request before the prompt.
  if (msg.method && scenario.bareResponseOn === msg.method) {
    send({ id: msg.id });
    continue;
  }
  if (msg.method && scenario.delayOn === msg.method) await new Promise((resolve) => setTimeout(resolve, scenario.delayMs ?? 2000));
  if (msg.method === "session/set_mode" && scenario.earlyPermission) {
    const requestId = nextId++;
    const answer = new Promise((resolve) => waiting.set(requestId, resolve));
    send({ id: requestId, method: "session/request_permission", params: { sessionId: msg.params.sessionId,
      toolCall: { toolCallId: "early", name: "run_command", kind: "execute", rawInput: { CommandLine: "touch early" } },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
    void answer.then((reply) => record({ permission: "early", reply }));
  }
  if (msg.method === undefined && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg);
    waiting.delete(msg.id);
    continue;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    if (scenario.silent) continue;
    send({ id, result: { protocolVersion: scenario.protocolVersion ?? 1,
      agentInfo: { name: scenario.agentName ?? "Antigravity ACP Server", version: "1.5.26" }, agentCapabilities: { loadSession: true } } });
  } else if (method === "session/new" || method === "session/load") {
    if (scenario.rpcErrorOn === method) send({ id, error: { code: -32603, message: `${SENTINEL} in an RPC error` } });
    else send({ id, result: { sessionId: params?.sessionId ?? "s-acp" } });
  } else if (method === "session/set_mode") {
    if (scenario.failSetMode) send({ id, error: { code: -32602, message: "bad mode" } });
    else { modeSet = true; send({ id, result: {} }); }
  } else if (method === "session/set_model" || method === "session/set_config_option") {
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    if (!modeSet) {
      record({ violation: "prompt_before_mode" });
      send({ id, error: { code: -32600, message: "no mode" } });
    } else void runPrompt(id, params);
  } else if (method === "session/cancel") {
    cancelled = true;
    wakePrompt?.();
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
void cancelled;
