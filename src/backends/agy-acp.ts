// agy over the Agent Client Protocol (#87): `agy acp` speaks JSON-RPC 2.0 on stdio, and agent-mcp answers every
// permission request agy sends. Probed on agy 1.5.26: shell commands and MCP tool calls ask; workspace edits don't.
import { homedir, tmpdir } from "node:os";
import type { Config } from "../config.ts";
import { launch } from "./codex.ts";
import { UnsupportedError, type BackendOutcome, type EventSink, type RunHandle, type RunSpec, type Usage } from "./types.ts";

/** The handshake agent-mcp was tested with; the gate compares this, not the CLI version (#87). */
export const acpTestedHandshake = "acp-1";
export const ACP_PROTOCOL = 1;
export const ACP_AGENT_NAME = "Antigravity ACP Server";
/** agy's `thought_level` config option values (probe 1c). */
export const ACP_EFFORTS = ["low", "medium", "high", "xhigh"];
/** Implement modes in which agy still asks before commands and MCP calls; `auto` may not ask, so it is refused. */
export const ACP_IMPLEMENT_MODES = ["accept-edits", "default"];
/** ACP's stop reasons; anything else is reported as "other", so agy's text never reaches an error. */
const ACP_STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];

type Id = number | string;
type Message = { jsonrpc?: string; id?: Id; method?: string; params?: any; result?: any; error?: unknown };
type ToolCall = { toolCallId?: unknown; name?: unknown; kind?: unknown; status?: unknown; rawInput?: any };
type Option = { optionId?: unknown; kind?: unknown };
export type PermissionAnswer = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };

const safeName = /^[\w.-]{1,64}$/;
const nameOf = (call: ToolCall | undefined) => typeof call?.name === "string" && safeName.test(call.name) ? call.name : "tool";

/**
 * The answer to one `session/request_permission` (#87). review and ask: only MCP calls to a listed server are allowed.
 * implement: shell commands are allowed too. Anything unparsed, unlisted or without the needed option is denied.
 */
/**
 * True when a command line names a credential path, written expanded or from home as ~, $HOME or ${HOME} (#88).
 * shortcut: a substring match; a symlink or another variable that reaches the path is not caught.
 */
function namesCredential(line: string, paths: string[], home: string): boolean {
  return paths.some((path) => {
    const rest = path === home ? "" : path.startsWith(home + "/") ? path.slice(home.length) : undefined;
    const homes = ["~", "$HOME", "${HOME}", '"$HOME"', '"${HOME}"'];
    return [path, ...rest === undefined ? [] : homes.map((form) => form + rest)].some((form) => line.includes(form));
  });
}

export function answerPermission(
  kind: RunSpec["kind"], params: unknown, childMcp: RunSpec["child_mcp"], credentialPaths: string[] = [], home = homedir(),
): { answer: PermissionAnswer; allowed: boolean; name: string } {
  const request = params && typeof params === "object" ? params as { toolCall?: ToolCall; options?: unknown } : {};
  const call = request.toolCall && typeof request.toolCall === "object" ? request.toolCall : undefined;
  const name = nameOf(call);
  let allowed = false;
  if (call?.name === "call_mcp_tool") {
    const server = call.rawInput?.ServerName;
    allowed = typeof server === "string" && safeName.test(server) && (childMcp === "inherit" || childMcp.includes(server));
  } else if (kind === "implement" && call?.name === "run_command" && call.kind === "execute") {
    const line = call.rawInput?.CommandLine;
    allowed = typeof line === "string" && !namesCredential(line, credentialPaths, home);
  }
  const options = Array.isArray(request.options) ? request.options as Option[] : [];
  const offered = (kind: string) => options.find((item) => item?.kind === kind && typeof item.optionId === "string");
  const allow = offered("allow_once");
  const reject = offered("reject_once");
  // A request agy does not let us refuse is not answered: cancelled, which agy treats as a refusal.
  if (!reject || (allowed && !allow)) return { answer: { outcome: { outcome: "cancelled" } }, allowed: false, name };
  return { answer: { outcome: { outcome: "selected", optionId: (allowed ? allow! : reject).optionId as string } }, allowed, name };
}

/** The handshake value for the gate: `acp-1` when agy answers `initialize` as tested, else undefined. */
export function handshakeOf(result: unknown): string | undefined {
  const value = result as { protocolVersion?: unknown; agentInfo?: { name?: unknown } } | undefined;
  return value?.protocolVersion === ACP_PROTOCOL && value.agentInfo?.name === ACP_AGENT_NAME ? acpTestedHandshake : undefined;
}

/** The first prompt, as the print transport writes it (agy has no appended system instructions). */
export function firstPrompt(spec: RunSpec): string {
  return [spec.instructions, spec.kind === "review" && spec.review_target && `Review target: ${spec.review_target}`,
    spec.output_schema && `Output JSON schema: ${JSON.stringify(spec.output_schema)}`, spec.prompt]
    .filter(Boolean).join("\n\n");
}

export const INITIALIZE_PARAMS = {
  protocolVersion: ACP_PROTOCOL,
  // agy ignores these, but it is told the truth: agent-mcp serves no files or terminals.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
};

/**
 * The gate's no-turn handshake (#87): `initialize` only, no session. Returns `acp-1` when agy answers as tested, else
 * undefined. The process group is killed after the answer or after `limitMs`.
 */
export async function acpHandshake(binary: string, env: Record<string, string>, limitMs = 10_000): Promise<string | undefined> {
  let answer: (result: unknown) => void = () => {};
  const reply = new Promise<unknown>((resolve) => { answer = resolve; });
  let child: Awaited<ReturnType<typeof launch<Message>>>;
  try {
    child = await launch<Message>(binary, ["acp"], { cwd: tmpdir(), env }, () => {}, (message) => {
      if (message.id === 1 && message.method === undefined) answer(message.error === undefined ? message.result : undefined);
    });
  } catch {
    return undefined;
  }
  const timer = setTimeout(() => answer(undefined), limitMs);
  void child.closed.then(() => answer(undefined));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE_PARAMS })}\n`);
  const result = await reply;
  clearTimeout(timer);
  child.signalGroup("SIGKILL");
  return handshakeOf(result);
}

export async function startAcp(spec: RunSpec, sink: EventSink, config: Config, binary: string): Promise<RunHandle> {
  const implement = spec.kind === "implement";
  const mode = implement ? spec.mode ?? "accept-edits" : "plan";
  if (implement && !ACP_IMPLEMENT_MODES.includes(mode)) throw new UnsupportedError(`mode ${mode} is not supported by agy acp`);
  if (spec.effort && !ACP_EFFORTS.includes(spec.effort)) throw new UnsupportedError(`effort ${spec.effort} is not supported by agy acp`);

  const argv = ["acp"];
  if (spec.agent) argv.push("--agent", spec.agent);
  if (spec.sandbox === true) argv.push("--sandbox");

  let sessionId = spec.resume_session;
  let next = 1;
  let cancelled = false;
  let closing = false;
  let answered = false;
  let prompting = false;
  let failure: string | undefined;
  let transient: string | undefined;
  let stderr = "";
  let turnText = "";
  let finalText = "";
  let usage: Usage | undefined;
  let cancelTimer: NodeJS.Timeout | undefined;
  const denied: string[] = [];
  const queued: string[] = [];
  const tools = new Set<string>();
  const pending = new Map<Id, { method: string; resolve: (value: any) => void; reject: (error: Error) => void }>();
  const env = { ...spec.env, ...(implement && { AGY_WORKTREE: spec.cwd }) };

  const child = await launch<Message>(binary, argv, { cwd: spec.cwd, env, herdr: { config, label: "agy" } }, sink, receive, (text) => {
    // Only the configured pattern is kept: stderr may name accounts or paths.
    stderr = (stderr + text).slice(-4096);
    transient ??= config.policy.transient_errors.find((pattern) => stderr.includes(pattern));
  });

  function write(message: object) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  function request<T>(method: string, params: object): Promise<T> {
    const id = next++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { method, resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error && pending.delete(id)) reject(new Error(`agy acp request failed: ${method}`));
      });
    });
  }

  function receive(message: Message) {
    const t = Date.now();
    if (message.id !== undefined && typeof message.method === "string") {
      // A request from agy. Its text never reaches events: only the decision and the tool name.
      if (message.method === "session/request_permission") {
        // Only during this run's own turn: before the prompt, after a cancel or for another session, nothing is allowed.
        const live = prompting && !closing && !cancelled && message.params?.sessionId === sessionId;
        const decided = answerPermission(spec.kind, message.params, spec.child_mcp, spec.credential_paths);
        const { answer, allowed, name } = live ? decided
          : { answer: { outcome: { outcome: "cancelled" } } as PermissionAnswer, allowed: false, name: decided.name };
        if (!allowed) {
          denied.push(name);
          sink({ t, type: "warning", text: `denied ${name}` });
        }
        write({ id: message.id, result: answer });
      } else {
        write({ id: message.id, error: { code: -32601, message: "Method not supported" } });
      }
      return;
    }
    if (message.id !== undefined) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      // agy's error text is never kept: fixed text only.
      // A response with neither an error nor a result is not a success.
      if (message.error !== undefined || !("result" in message)) waiter.reject(new Error(`agy acp request failed: ${waiter.method}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method !== "session/update") return;
    const update = message.params?.update;
    if (!update || typeof update !== "object") return;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      turnText += update.content.text;
      sink({ t, type: "message_delta", text: update.content.text });
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const call = update as ToolCall;
      const id = typeof call.toolCallId === "string" ? call.toolCallId.slice(0, 128) : undefined;
      if (!id) return;
      const name = nameOf(call);
      if (!tools.has(id)) {
        tools.add(id);
        sink({ t, type: "tool_call", name, id });
      }
      if (call.status === "completed" || call.status === "failed") sink({ t, type: "tool_result", name, id, ok: call.status === "completed" });
    }
  }

  async function prompt(text: string) {
    turnText = "";
    const result = await request<{ stopReason?: unknown; usage?: Record<string, unknown> }>("session/prompt",
      { sessionId, prompt: [{ type: "text", text }] });
    const add = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
    const input = (usage?.input_tokens ?? 0) + add(result?.usage?.inputTokens);
    const output = (usage?.output_tokens ?? 0) + add(result?.usage?.outputTokens);
    usage = { input_tokens: input, output_tokens: output, total_tokens: input + output };
    sink({ t: Date.now(), type: "usage", usage });
    finalText = turnText;
    const stop = ACP_STOP_REASONS.find((reason) => reason === result?.stopReason) ?? "other";
    if (stop !== "end_turn") throw new Error(`agy acp turn ended: ${stop}`);
  }

  const flow = (async () => {
    const init = await request<unknown>("initialize", INITIALIZE_PARAMS);
    if (!handshakeOf(init)) throw new Error("agy acp handshake failed");
    const session = await request<{ sessionId?: unknown }>(spec.resume_session ? "session/load" : "session/new",
      { ...(spec.resume_session && { sessionId: spec.resume_session }), cwd: spec.cwd, mcpServers: [] });
    if (!spec.resume_session) {
      if (typeof session?.sessionId !== "string") throw new Error("agy acp request failed: session/new");
      sessionId = session.sessionId;
    }
    sink({ t: Date.now(), type: "status", status: "init" });
    await request("session/set_mode", { sessionId, modeId: mode });
    await request("session/set_model", { sessionId, modelId: spec.model });
    if (spec.effort) await request("session/set_config_option", { sessionId, configId: "thought_level", value: spec.effort });
    // A cancel during startup sends no prompt.
    if (cancelled) return;
    prompting = true;
    await prompt(firstPrompt(spec));
    while (!cancelled && queued.length) await prompt(queued.shift()!);
    answered = !cancelled;
  })().catch((error: unknown) => {
    failure = error instanceof Error ? error.message : "agy acp failed";
  }).finally(() => {
    closing = true;
    child.shutdown();
  });

  const done = child.closed.then(async (exit): Promise<BackendOutcome> => {
    await flow;
    clearTimeout(cancelTimer);
    for (const [, waiter] of pending) waiter.reject(new Error(`agy acp request failed: ${waiter.method}`));
    pending.clear();
    // A shutdown the server started counts as success; an exit code the child chose is kept.
    const exit_code = answered && child.terminated() && exit.signal ? 0 : exit.exit_code;
    const status = cancelled ? "cancelled" : answered && exit_code === 0 ? "succeeded" : "failed";
    let structured_output: unknown;
    if (spec.output_schema && status === "succeeded") {
      try {
        // agy has no native schema output and often fences its JSON.
        structured_output = JSON.parse(/^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(finalText)?.[1] ?? finalText);
      } catch {
        sink({ t: Date.now(), type: "warning", text: "agy final message is not valid JSON" });
      }
    }
    const error = status !== "failed" ? undefined
      : transient ?? failure ?? (answered ? "agy exited with an error" : "agy exited before the turn completed");
    if (error) sink({ t: Date.now(), type: "error", text: error });
    return {
      ...exit, exit_code, status, error, final_text: finalText,
      structured_output, denied_actions: denied, usage, session_id: sessionId,
    };
  });
  // A child that exits mid-request must not leave the flow waiting forever.
  void child.closed.then(() => {
    for (const [, waiter] of pending) waiter.reject(new Error(`agy acp request failed: ${waiter.method}`));
    pending.clear();
  });

  return {
    pid: child.pid, sessionId: () => sessionId, done,
    async send(message: string, how: "steer" | "follow_up") {
      if (how === "steer") throw new UnsupportedError("steer is not supported by agy");
      if (closing || cancelled || !child.stdin.writable) throw new Error("run is not accepting input");
      // Sent after the current turn, as on the print transport.
      queued.push(message);
    },
    async cancel() {
      if (!cancelled) {
        cancelled = true;
        if (sessionId && child.stdin.writable) write({ method: "session/cancel", params: { sessionId } });
        cancelTimer = setTimeout(child.terminate, 5_000);
        cancelTimer.unref();
      }
      await done;
    },
  };
}
