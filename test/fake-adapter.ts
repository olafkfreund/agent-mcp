// An Adapter over fake-backend.ts. It understands the agy fixtures' stream-json shape.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { UnsupportedError, type Adapter, type Capabilities, type QuotaWindow } from "../src/backends/types.ts";

export const fakeBackend = fileURLToPath(new URL("fake-backend.ts", import.meta.url));

export interface FakeOptions {
  id?: string;
  capabilities?: Partial<Capabilities>;
  /** fake-backend.ts flags; fixture and capture paths must be absolute. */
  args?: string[];
  startDelayMs?: number;
  /** Spawns the child, then never returns its handle: the server cannot record the run's process group. */
  holdAfterSpawn?: boolean;
  cancelDelayMs?: number;
  sendDelayMs?: number;
  describeDelayMs?: number;
  versionDelayMs?: number;
  models?: string[];
  /** Each listing names its one model by its number: "listing-1", "listing-2". */
  numberListings?: boolean;
  modelTiers?: Record<string, string[]>;
  modelEfforts?: Record<string, { supported: string[]; default?: string }>;
  killAfterMs?: number;
  /** Windows as data, or a function where the test shares the process. */
  quota?: QuotaWindow[] | Adapter["quota"];
  /** A tool_call event with this name, sent when the run starts (#66). */
  toolCall?: string;
}

export function fakeAdapter(options: FakeOptions = {}): Adapter {
  const capabilities: Capabilities = {
    steer: true,
    follow_up: true,
    resume: true,
    fork: true,
    images: true,
    compact: true,
    native_review: false,
    output_schema: true,
    interrupt: false,
    mcp_allowlist: "enforced",
    credential_paths: "partial",
    ...options.capabilities,
  };
  let listings = 0;
  return {
    id: options.id ?? "fake",
    testedVersion: "0.0.0",
    binary: () => process.execPath,
    async version() {
      if (options.versionDelayMs) await sleep(options.versionDelayMs, undefined, { ref: false });
      return "0.0.0";
    },
    probe: async () => ({ available: true, version: "0.0.0", auth: "subscription", problems: [] }),
    async describe() {
      if (options.describeDelayMs) await sleep(options.describeDelayMs, undefined, { ref: false });
      return {
        models: options.numberListings ? [`listing-${++listings}`] : options.models ?? ["fake-model"],
        efforts: ["low"],
        modes: [],
        agents: [],
        ...(options.modelTiers !== undefined && { model_tiers: options.modelTiers }),
        ...(options.modelEfforts !== undefined && { model_efforts: options.modelEfforts }),
      };
    },
    ...(options.quota && { quota: typeof options.quota === "function" ? options.quota : async () => options.quota as QuotaWindow[] }),
    capabilities: () => capabilities,
    async start(spec, sink) {
      if (options.startDelayMs) await sleep(options.startDelayMs, undefined, { ref: false });
      if (options.toolCall) sink({ t: Date.now(), type: "tool_call", name: options.toolCall });
      const child = spawn(process.execPath, [fakeBackend, ...(options.args ?? [])], {
        cwd: spec.cwd,
        env: { ...spec.env, ...(spec.run_id && { AGENT_MCP_RUN_ID: spec.run_id }) },
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let sessionId = spec.resume_session;
      let result: Record<string, any> | undefined;
      let cancelled = false;

      createInterface({ input: child.stdout }).on("line", (line) => {
        let event: Record<string, any>;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.event === "init") sessionId = event.conversation_id;
        const delta = event.step_update?.text_delta;
        if (delta) sink({ t: Date.now(), type: "message_delta", text: delta });
        if (event.event === "result") {
          result = event.result;
          child.stdin.end();
        }
      });
      await once(child, "spawn");
      if (options.holdAfterSpawn) await new Promise(() => {});
      const done = once(child, "close").then(([code, signal]) => ({
        status: cancelled
          ? ("cancelled" as const)
          : code === 0 && result?.status === "SUCCESS"
            ? ("succeeded" as const)
            : ("failed" as const),
        exit_code: code as number | null,
        signal: signal as string | null,
        final_text: String(result?.response ?? ""),
        structured_output: result?.structured_output,
        denied_actions: (result?.denied_actions ?? []).map(String),
        usage: result?.usage,
        session_id: sessionId,
        error: result?.error,
      }));
      // The child may exit before reading its input.
      child.stdin.on("error", () => {});
      const write = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
      write({ prompt: spec.prompt, read_dirs: spec.read_dirs });

      const signalGroup = (signal: NodeJS.Signals) => {
        if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, signal);
      };
      return {
        pid: child.pid,
        sessionId: () => sessionId,
        done,
        async send(message, how) {
          if (!capabilities[how]) throw new UnsupportedError(`${how} is not supported`);
          if (options.sendDelayMs) await sleep(options.sendDelayMs, undefined, { ref: false });
          if (!child.stdin.writable) throw new Error("run is not accepting input");
          write({ how, message });
        },
        async cancel() {
          cancelled = true;
          if (options.cancelDelayMs) await sleep(options.cancelDelayMs, undefined, { ref: false });
          signalGroup("SIGTERM");
          const timer = setTimeout(() => signalGroup("SIGKILL"), options.killAfterMs ?? 10_000).unref();
          await done;
          clearTimeout(timer);
        },
      };
    },
  };
}

/** A leader that exits while a descendant keeps its stdout open, and writes one more line within the grace (#63). */
export const HELD_STDOUT = `printf '%s\\n' '{"a":1}'
( while kill -0 $$ 2>/dev/null; do sleep 0.05; done; printf '%s\\n' '{"b":2}'; sleep 30 ) &
echo $! > "$PIDFILE"
sleep 0.5
exit 0
`;
