import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { pinnedBinary } from "../binary.ts";
import type { Config } from "../config.ts";
import { childEnv } from "../policy.ts";
import { ACP_EFFORTS, ACP_IMPLEMENT_MODES, acpHandshake, acpTestedHandshake, parseServers, settingsChanges, settingsFingerprint, startAcp, workspaceServers } from "./agy-acp.ts";
import { launch, outcomeOf, type Launch } from "./transport.ts";
import { UnsupportedError, type Adapter, type BackendOutcome, type EventSink, type QuotaLaunch, type QuotaWindow, type RunSpec, type Usage } from "./types.ts";

export const agyTestedVersion = "1.5.18";

const exec = promisify(execFile);

type Result = {
  status: string;
  response?: string;
  error?: string;
  denied_actions?: unknown[];
  structured_output?: unknown;
  usage?: Usage;
};
type AgyEvent = {
  event?: string;
  conversation_id?: string;
  result?: Result;
  step_update?: {
    step_index: number;
    state: string;
    step_type: string;
    text_delta?: string;
    tool_name?: string;
    tool_info?: { parameters?: { ServerName?: string; ToolName?: string } };
  };
};

async function run(binary: () => string, argv: string[], options: Launch, timeout = 30_000): Promise<string> {
  const { stdout } = await exec(binary(), argv, { ...options, timeout, killSignal: "SIGKILL" });
  return stdout;
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

const QUOTA_MODELS = new Map<string, string[]>([
  ["gemini-weekly", ["gemini-"]],
  ["gemini-5h", ["gemini-"]],
  ["3p-weekly", ["claude-", "gpt-"]],
  ["3p-5h", ["claude-", "gpt-"]],
]);

function parseQuota(raw: string): QuotaWindow[] {
  const parsed = JSON.parse(raw) as {
    command?: { data?: { groups?: Array<{ buckets?: Array<Record<string, unknown>> }> } };
  };
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const id = bucket.id;
      if (typeof id !== "string") continue;
      const models = QUOTA_MODELS.get(id);
      if (!models) continue;
      const frac = bucket.remaining_fraction;
      if (typeof frac !== "number" || !Number.isFinite(frac) || frac < 0 || frac > 1) continue;
      const resetsAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
      windows.push({
        name: id,
        // Rounding must not turn a small rest into 100, which refuses runs.
        used_percent: frac === 0 ? 100 : Math.min(99.99, (1 - frac) * 100),
        ...(Number.isFinite(resetsAt) && { resets_at: resetsAt }),
        models,
      });
    }
  }
  return windows;
}

export function agyAdapter(config: Config): Adapter {
  const binary = pinnedBinary(config.backends.agy.binary ?? "agy");
  async function denyRules(spec: RunSpec): Promise<string[]> {
    const allowed = spec.child_mcp;
    if (allowed === "inherit") return [];
    // Spike (c): this also covers servers agy loads without listing them.
    if (!allowed.length) return ["mcp(*)"];
    try {
      // Fresh on every launch: a server added since the last run must be denied too.
      const listed = parseServers(await run(() => spec.binary ?? binary(), ["mcp", "list"], { cwd: spec.cwd, env: spec.env }));
      const servers = [...listed, ...await workspaceServers(spec.cwd)];
      // A name with rule syntax in it could widen or break its own deny rule.
      if (servers.some((name) => !/^[\w.-]+$/.test(name))) throw new Error("invalid MCP server name");
      return [...new Set(servers)].filter((name) => !allowed.includes(name)).map((name) => `mcp(${name}/*)`);
    } catch {
      throw new Error("agy MCP server discovery failed; the allowlist cannot be enforced");
    }
  }

  async function startTransport(spec: RunSpec, sink: EventSink) {
    if (spec.agent) {
      // Fresh on every launch: agents come and go while the server runs (#223).
      const agents = await run(() => spec.binary ?? binary(), ["agents"], { cwd: spec.cwd, env: spec.env }).then(lines).catch(() => {
        throw new Error("agy agent discovery failed");
      });
      // agy silently ignores an unknown name.
      if (!agents.includes(spec.agent)) throw new Error(`unknown agy agent: ${spec.agent}`);
    }
    // ACP: agent-mcp answers each permission request, including MCP calls (#87); --settings rules don't apply there.
    if (config.backends.agy.transport === "acp") return startAcp(spec, sink, config, spec.binary ?? binary());
    const deny = await denyRules(spec);
    const implement = spec.kind === "implement";
    const role = spec.role as keyof Config["roles"] | undefined;
    const argv = ["--input-format", "stream-json", "--output-format", "stream-json", "--model", spec.model];
    if (spec.effort) argv.push("--effort", spec.effort);
    if (spec.mode) argv.push("--mode", spec.mode);
    if (spec.sandbox === true) argv.push("--sandbox");
    if (spec.agent) argv.push("--agent", spec.agent);
    if (spec.resume_session) argv.push("--conversation", spec.resume_session);
    // No --json-schema: agy 1.5.20 wraps the model's whole reply into the schema's first string field
    // and appends that to the response. The schema goes in the first turn and the reply is parsed.
    if (deny.length) argv.push("--settings", JSON.stringify({ permissions: { deny } }));
    argv.push("--disable-slash-commands");
    // A5 (#23): review and ask run in plan mode with permissions skipped; the verdict's workspace checks are the backstop.
    if (!implement || (spec.mode !== "plan" && role && config.roles[role]?.agy?.permission_mode === "bypassPermissions")) {
      argv.push("--dangerously-skip-permissions");
    }
    // --print must be empty and last, or it takes the next flag as the prompt.
    argv.push("--print-timeout", `${spec.timeout_s}s`, "--print=");

    let sessionId = spec.resume_session;
    let result: Result | undefined;
    let usage: Result["usage"];
    let pending = false;
    let closing = false;
    let cancelled = false;
    let stderr = "";
    let transient: string | undefined;
    const denied: string[] = [];
    const queued: string[] = [];
    const tools = new Set<number>();
    /** The step of this turn that sent the last text. */
    let textStep: number | undefined;
    const env = { ...spec.env, ...(implement && { AGY_WORKTREE: spec.cwd }) };

    const options = { cwd: spec.cwd, env, run_id: spec.run_id, herdr: { config, label: "agy" } };
    const child = await launch<AgyEvent>(spec.binary ?? binary(), argv, options, sink, receive, (text) => {
      // Only the configured pattern is kept: stderr may name accounts or paths.
      stderr = (stderr + text).slice(-4096);
      transient ??= config.policy.transient_errors.find((pattern) => stderr.includes(pattern));
    });

    function write(content: string) {
      pending = true;
      // A turn that never answers must not report the previous turn's answer.
      result = undefined;
      textStep = undefined;
      child.stdin.write(`${JSON.stringify({ event: "user", message: { content } })}\n`);
    }

    function receive(message: AgyEvent) {
      const t = Date.now();
      if (message.event === "init") {
        sessionId = message.conversation_id ?? sessionId;
        sink({ t, type: "status", status: "init" });
      } else if (message.event === "step_update" && message.step_update) {
        const { step_index: index, state, step_type, text_delta, tool_name, tool_info } = message.step_update;
        if (text_delta) {
          sink({ t, type: "message_delta", text: text_delta, ...(index !== textStep && { first: true }) });
          textStep = index;
        }
        if (step_type !== "tool") return;
        const { ServerName, ToolName } = tool_info?.parameters ?? {};
        const name = ServerName && ToolName ? `${ServerName}/${ToolName}` : tool_name ?? "tool";
        const id = String(index);
        if (!tools.has(index)) {
          tools.add(index);
          sink({ t, type: "tool_call", name, id });
        }
        // A failed tool (including a deny rule) is not a failed run.
        if (state === "DONE" || state === "ERROR") sink({ t, type: "tool_result", name, id, ok: state === "DONE" });
      } else if (message.event === "result" && message.result) {
        // A result after the last one answers nothing.
        if (closing && !pending) return;
        result = message.result;
        pending = false;
        const actions = result.denied_actions ?? [];
        // A string would be walked character by character; other non-arrays already throw here.
        if (typeof actions === "string") throw new TypeError("denied_actions is not a list");
        for (const action of actions) {
          denied.push(typeof action === "string" ? action : JSON.stringify(action));
          // The print transport's entries are opaque: recorded as fixed values only (#123).
          sink({ t, type: "permission_denied", name: "unknown", kind: "other" });
        }
        if (result.usage) {
          usage = result.usage; // Outlives write(), which clears the result.
          const { input_tokens, output_tokens, total_tokens } = result.usage;
          sink({ t, type: "usage", usage: { input_tokens, output_tokens, total_tokens } });
        }
        if (closing) return;
        if (!cancelled && result.status === "SUCCESS" && queued.length) {
          write(queued.shift()!);
        } else {
          closing = true;
          child.shutdown();
        }
      }
    }

    // agy has no flag for appended system instructions, nor a native review.
    write([spec.instructions, spec.kind === "review" && spec.review_target && `Review target: ${spec.review_target}`,
      spec.output_schema && `Output JSON schema: ${JSON.stringify(spec.output_schema)}`, spec.prompt]
      .filter(Boolean).join("\n\n"));

    const done = outcomeOf(child, child.closed.then((exit): BackendOutcome => {
      const answered = !pending && !queued.length && result?.status === "SUCCESS";
      // A shutdown the server started counts as success.
      // Our signal, or the 143 a child that traps it exits with, counts; any other code the child chose is kept.
      const exit_code = answered && child.stoppedByUs(exit) ? 0 : exit.exit_code;
      const status = cancelled ? "cancelled" : answered && exit_code === 0 ? "succeeded" : "failed";
      const final_text = result?.response ?? "";
      let structured_output: unknown;
      if (spec.output_schema && status === "succeeded") {
        try {
          // agy has no native schema output and often fences its JSON.
          structured_output = JSON.parse(/^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(final_text)?.[1] ?? final_text);
        } catch {
          sink({ t: Date.now(), type: "warning", text: "agy final message is not valid JSON" });
        }
      }
      const error = status !== "failed" ? undefined
        : transient ?? result?.error ?? (answered ? "agy exited with an error" : "agy exited before the turn completed");
      if (error) sink({ t: Date.now(), type: "error", text: error });
      return {
        ...exit, exit_code, status, error, final_text, structured_output, denied_actions: denied,
        usage, session_id: sessionId,
      };
    }));

    return {
      pid: child.pid, sessionId: () => sessionId, done,
      async send(message: string, how: "steer" | "follow_up") {
        if (how === "steer") throw new UnsupportedError("steer is not supported by agy");
        if (closing || cancelled || !child.stdin.writable) throw new Error("run is not accepting input");
        if (pending) queued.push(message);
        else write(message);
      },
      async cancel() {
        if (!cancelled) {
          cancelled = true;
          child.signalGroup("SIGINT");
          const timer = setTimeout(child.terminate, 5_000).unref();
          void done.finally(() => clearTimeout(timer));
        }
        await done;
      },
    };
  }

  async function start(spec: RunSpec, sink: EventSink) {
    const home = spec.env.HOME;
    if (!home || !isAbsolute(home)) throw new Error("unsupported: agy needs an absolute HOME");
    const before = await settingsFingerprint(home);
    // Before startTransport, whose discovery already runs agy.
    const over = [...before].find(([, value]) => value === "over")?.[0];
    if (over) throw new Error(`unsupported: agy settings too large to verify: ${over}`);
    const reported = new Set<string>();
    // Each label is reported once, whichever check sees it first (#159).
    const check = async () => {
      const changes = await settingsFingerprint(home).then(after => settingsChanges(before, after)).catch(() => ["fingerprint"]);
      for (const label of changes) {
        if (reported.has(label)) continue;
        reported.add(label);
        sink({ t: Date.now(), type: "warning", text: `agy_settings_changed: ${label}` });
      }
      return reported.size > 0;
    };
    let handle: Awaited<ReturnType<typeof startTransport>>;
    try {
      handle = await startTransport(spec, sink);
    } catch (error) {
      // Agent or MCP server discovery ran agy before the start failed (#159).
      if (await check()) throw new Error("agy_settings_changed");
      throw error;
    }
    const done = handle.done.then(async (outcome): Promise<BackendOutcome> =>
      await check() ? { ...outcome, status: "failed", error: "agy_settings_changed" } : outcome);
    const discovery = "discovery" in handle ? handle.discovery : undefined;
    // RunManager calls this once it has stopped the process group, on every path (#159).
    const afterStop = async () => {
      await discovery;
      return await check() ? "agy_settings_changed" : undefined;
    };
    return { ...handle, done, afterStop };
  }

  const probeOptions = () => ({ env: childEnv(process.env, "agy", config, 0) });

  async function version(path?: string) {
    return run(() => path ?? binary(), ["--version"], probeOptions())
      .then((text) => /^\d+\.\d+\.\d+\S*$/.exec(text.trim())?.[0], () => undefined);
  }

  return {
    id: "agy",
    testedVersion: agyTestedVersion,
    binary,
    version,
    ...(config.backends.agy.transport === "acp" && {
      testedHandshake: acpTestedHandshake,
      async handshake(path?: string) {
        try {
          return await acpHandshake(path ?? binary(), probeOptions().env);
        } catch {
          return undefined;
        }
      },
    }),
    capabilities: (spec?: RunSpec) => ({
      steer: false, follow_up: true, resume: true, fork: config.backends.agy.transport === "acp", images: config.backends.agy.transport === "acp", compact: config.backends.agy.transport === "acp", native_review: false, output_schema: true, interrupt: true,
      // Print-mode deny rules cannot express an allow list, so tool rules are only enforced over ACP (#114).
      mcp_allowlist: config.backends.agy.transport === "print" && Object.keys(spec?.child_mcp_tools ?? {}).length
        ? "unenforced" : "enforced",
      credential_paths: config.backends.agy.transport === "acp" ? "partial" : "unenforced",
    }),
    async probe() {
      const found = await version();
      if (!found) return { available: false, problems: ["agy version check failed"] };
      return { available: true, version: found, auth: "unknown", problems: [] };
    },
    async describe() {
      // execFile errors carry the child's stderr, which may name accounts or paths.
      const [models, agents] = await Promise.all([
        run(binary, ["models"], probeOptions()), run(binary, ["agents"], probeOptions()),
      ]).catch(() => {
        throw new Error("agy model or agent discovery failed");
      });
      return {
        // Rows are "<id>\t<label>"; progress text has no tab.
        models: lines(models).filter((line) => line.includes("\t")).map((line) => line.split("\t")[0]),
        // ACP accepts only what it can enforce; print's lists are from `agy --help`.
        ...(config.backends.agy.transport === "acp"
          ? { efforts: [...ACP_EFFORTS], modes: [...ACP_IMPLEMENT_MODES, "plan"] }
          : { efforts: ["low", "medium", "high", "xhigh", "max"], modes: ["accept-edits", "auto", "plan"] }),
        agents: lines(agents),
      };
    },
    async quota(launch?: QuotaLaunch) {
      // execFile errors carry the child's stderr, which may name accounts or paths.
      try {
        const raw = await run(
          () => launch?.binary ?? binary(),
          ["usage", "--json"],
          launch ? { cwd: launch.cwd, env: launch.env } : probeOptions(),
          5_000,
        );
        return parseQuota(raw);
      } catch {
        throw new Error("agy quota check failed");
      }
    },
    start,
  };
}
