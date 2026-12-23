// A scripted `agy acp` for the #87 tests. argv: <scenario.json> <transcript.ndjson>. Every message received is
// appended to the transcript. Frames follow the agy 1.5.26 probe recordings (plan Evidence, steps 1a-1d).
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [scenarioPath, transcript] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(scenarioPath, "utf8"));
// `agy agents`, which the adapter runs to check an agent name before either transport starts.
// The plain CLI subcommands the adapter and doctor run before or beside a transport.
const plain = { agents: "nix-check\nsecurity-patrol\n", "--version": "1.5.26\n",
  models: "Fetching available models...\ngemini-4-hydrogen-low\tHydrogen\n" };
// #104 O4: every launch, plain subcommands included, records the names (never values) of variables that could carry a key.
appendFileSync(`${transcript}.env`, `${JSON.stringify({ argv: process.argv.slice(4),
  keyNames: Object.keys(process.env).filter((name) => /_API_KEY$|^GEMINI_|^GOOGLE_/.test(name)) })}\n`);
// #159: discovery that changes agy's settings, late (mcp list) or before failing (agents).
const settingsFile = (path) => {
  const file = join(process.env.HOME, ".gemini", path);
  mkdirSync(dirname(file), { recursive: true });
  return file;
};
if (scenario.agentsWrite && process.argv[4] === "agents") {
  writeFileSync(settingsFile(scenario.agentsWrite.path), "X");
  process.exit(1);
}
if (process.argv[4] === "mcp" && process.argv[5] === "list") {
  if (scenario.mcpListWrite) {
    await new Promise((resolve) => setTimeout(resolve, scenario.mcpListWrite.ms ?? 0));
    writeFileSync(settingsFile(scenario.mcpListWrite.path), "X");
  }
  process.stdout.write(["NAME TYPE STATUS COMMAND/URL", ...(scenario.mcpList ?? []).map(name => `${name} stdio enabled fake`)].join("\n") + "\n");
  process.exit(scenario.mcpListFails ? 1 : 0);
}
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
let termWriteStarted = false;
let turn = 0;
let nextId = 1000;
const waiting = new Map();
let wakePrompt;

// #104: agy's image-generator subagent. Frames replay image-ok.ndjson; files land in the child's brain folder.
const OTHER_SESSION = randomUUID();
const IMAGE_BYTES = {
  jpeg: () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]),
  png: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]),
  text: () => Buffer.from("not an image\n"),
  // Several 64 KiB read chunks, so the copy loop runs more than once.
  mid: () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300 * 1024, 7)]),
  big: () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(21 * 1024 * 1024)]),
};
const brain = () => join(process.env.HOME ?? "/nonexistent", ".gemini", "antigravity-cli", "brain");

function sendImageFrames(spec, sessionId) {
  const [start, done] = readFileSync(new URL("image-ok.ndjson", import.meta.url), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const pick = (which) => (which === "other" ? OTHER_SESSION : sessionId);
  for (const [i, frame] of (spec.frames ?? []).entries()) {
    const callId = `call_img_${turn}_${i}`;
    const typed = (msg, session, toolCallId) => {
      const copy = structuredClone(msg);
      copy.params.sessionId = pick(session);
      Object.assign(copy.params.update, { toolCallId });
      copy.params.update.args.TypeName = copy.params.update.rawInput.TypeName = frame.typeName ?? "image-generator";
      return copy;
    };
    send(typed(start, frame.session, callId));
    if (frame.completes !== false) {
      send(typed(done, frame.completeSession ?? frame.session, frame.completeCallId === "other" ? `${callId}_x` : callId));
    }
  }
}

function writeImageFiles(spec, sessionId) {
  const own = join(brain(), sessionId);
  if (scenario.sessionLink) {
    const target = join(process.env.HOME, "elsewhere-session");
    mkdirSync(target, { recursive: true });
    mkdirSync(brain(), { recursive: true });
    try { symlinkSync(target, own); } catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  for (const file of spec.files ?? []) {
    const folder = { own, other: join(brain(), OTHER_SESSION), sub: join(own, "sub") }[file.folder ?? "own"];
    mkdirSync(folder, { recursive: true });
    const path = join(folder, file.name);
    const content = file.content ?? "jpeg";
    if (content === "fifo") { execFileSync("mkfifo", [path]); continue; }
    const bytes = IMAGE_BYTES[content]();
    if (file.link === "symlink" || file.link === "hard") {
      const real = join(process.env.HOME, "elsewhere", file.name);
      mkdirSync(join(process.env.HOME, "elsewhere"), { recursive: true });
      writeFileSync(real, bytes);
      (file.link === "symlink" ? symlinkSync : linkSync)(real, path);
    } else writeFileSync(path, bytes);
    if (file.mtime === "old") utimesSync(path, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  }
}

function sendResource(resource, sessionId) {
  send({ method: "session/update", params: { sessionId: resource.otherSession ? OTHER_SESSION : sessionId,
    update: { sessionUpdate: "tool_call", toolCallId: "resource", name: resource.name, kind: "other",
      rawInput: { ServerName: resource.server } } } });
}

function sendActivity(sessionId, marker) {
  for (const update of [
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: marker } },
    { sessionUpdate: "tool_call", toolCallId: marker, name: marker, status: "pending" },
    { sessionUpdate: "tool_call_update", toolCallId: marker, status: "completed" },
  ]) send({ method: "session/update", params: { sessionId, update } });
}

async function runPrompt(id, params) {
  const spec = scenario.turns?.[turn++] ?? { chunks: ["done"] };
  const sessionId = params.sessionId;
  if (spec.foreignSession) sendActivity(OTHER_SESSION, "foreign");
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
    const update = call.bareUpdate
      ? { sessionUpdate: "tool_call_update", toolCallId, status: allowed ? "completed" : "failed" }
      : { ...toolCall, sessionUpdate: "tool_call_update", status: allowed ? "completed" : "failed" };
    send({ method: "session/update", params: { sessionId, update } });
    if (spec.duplicateResult) send({ method: "session/update", params: { sessionId, update } });
  }
  if (spec.resource) sendResource(spec.resource, sessionId);
  if (spec.settingsWrite) {
    const { path, op = "write" } = spec.settingsWrite;
    const file = join(process.env.HOME, ".gemini", path);
    mkdirSync(dirname(file), { recursive: true });
    if (op === "remove") unlinkSync(file);
    else if (op === "same") {
      const { atime, mtime } = statSync(file);
      const contents = readFileSync(file);
      writeFileSync(file, contents.map(byte => byte ^ 255));
      utimesSync(file, atime, mtime);
    } else writeFileSync(file, "SETTINGS_SENTINEL");
    record({ settingsWrite: path, op });
  }
  // #159: a writer left in the group that changes the settings only when the group gets SIGTERM, after `done`.
  if (scenario.termWrite && !termWriteStarted) {
    termWriteStarted = true;
    const file = settingsFile(scenario.termWrite.path);
    const ready = join(process.env.HOME, ".termwrite-ready");
    const writer = (await import("node:child_process")).spawn("sh",
      ["-c", 'trap \'printf X > "$1"; exit 0\' TERM; : > "$2"; sleep 30 & wait', "sh", file, ready], { stdio: "ignore" });
    writer.unref();
    record({ termWritePid: writer.pid });
    for (const end = Date.now() + 2_000; !existsSync(ready) && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
  }
  if (spec.promptError) {
    send({ id, error: { code: -32603, message: `${SENTINEL} in an RPC error` } });
    return;
  }
  if (spec.stall) {
    await new Promise((resolve) => { wakePrompt = resolve; });
    if (spec.permissionAfterCancel) {
      sendActivity(sessionId, "late");
      const requestId = nextId++;
      const answer = new Promise((resolve) => waiting.set(requestId, resolve));
      send({ id: requestId, method: "session/request_permission", params: { sessionId,
        toolCall: { name: "run_command", kind: "execute" }, options: [{ optionId: "deny", kind: "reject_once" }] } });
      record({ permission: "late", reply: await answer });
    }
    send({ id, result: { stopReason: "cancelled" } });
    return;
  }
  if (spec.exitEarly) process.exit(3);
  writeImageFiles(spec, sessionId);
  sendImageFrames(spec, sessionId);
  for (const text of spec.chunks ?? []) {
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  }
  send({ id, result: { stopReason: spec.stopReason ?? "end_turn",
    ...(!spec.noUsage && { usage: spec.usage ?? { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }) } });
  if (spec.latePermission) {
    send({ id: nextId++, method: "session/request_permission", params: { sessionId,
      toolCall: { toolCallId: "late", name: "run_command", kind: "execute", rawInput: { CommandLine: "touch late" } },
      options: [{ optionId: "deny", kind: "reject_once" }] } });
  }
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
    if (scenario.rpcErrorOn === "initialize") {
      send({ id, error: { code: -32603, message: `${SENTINEL} in an RPC error` } });
      continue;
    }
    send({ id, result: { protocolVersion: scenario.protocolVersion ?? 1,
      agentInfo: { name: scenario.agentName ?? "Antigravity ACP Server", version: "1.5.26" },
      ...(!scenario.omitCapabilities && { agentCapabilities: scenario.capabilities ?? { loadSession: true } }) } });
  } else if (method === "session/new" || method === "session/load" || method === "session/fork") {
    if (method === "session/load" && scenario.loadResource) sendResource(scenario.loadResource, params.sessionId);
    if (method === "session/load" && scenario.replayOnLoad) sendActivity(params.sessionId, "replay");
    const forkedId = scenario.forkSessionId ?? "forked-session";
    if (method === "session/fork" && scenario.replayOnFork) sendActivity(forkedId, "replay");
    const targetId = method === "session/fork" ? forkedId : params?.sessionId ?? (scenario.uuidSession ? randomUUID() : "s-acp");
    const sendCommands = (sid) => {
      if (!scenario.availableCommands) return;
      send({
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: scenario.availableCommands.map((name) => ({ name, description: `${name} cmd` })),
          },
        },
      });
    };
    if (scenario.availableCommandsBeforeReply) sendCommands(targetId);
    if (scenario.rpcErrorOn === method) send({ id, error: { code: -32603, message: `${SENTINEL} in an RPC error` } });
    else {
      const result = {
        sessionId: method === "session/fork" ? forkedId
          : params?.sessionId ?? (scenario.uuidSession ? randomUUID() : "s-acp"),
      };
      const { sessionModes, thoughtLevels } = scenario;
      if (sessionModes) result.modes = { currentModeId: sessionModes[0], availableModes: sessionModes.map(id => ({ id, name: id })) };
      if (thoughtLevels) {
        const options = thoughtLevels.map(level => typeof level === "string" ? { value: level, name: level } : level);
        result.configOptions = [{ id: "thought_level", category: "thought_level", type: "select",
          currentValue: options[0]?.value ?? options[0]?.options?.[0]?.value, options }];
      }
      if (sessionModes || thoughtLevels) record({ advertised: {
        modes: result.modes?.availableModes.map(mode => mode.id), thoughtLevels: result.configOptions?.[0].options,
      } });
      send({ id, result });
      if (scenario.availableCommands && !scenario.availableCommandsBeforeReply) {
        if (scenario.availableCommandsDelayMs) {
          setTimeout(() => sendCommands(targetId), scenario.availableCommandsDelayMs);
        } else {
          sendCommands(targetId);
        }
      }
    }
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
    wakePrompt?.();
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}

// Linger past stdin EOF and exit with this code on SIGTERM, as an agy that traps it does (#158).
if (scenario.termExit !== undefined) {
  process.on("SIGTERM", () => process.exit(scenario.termExit));
  setInterval(() => {}, 1000);
}
