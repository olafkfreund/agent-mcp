// on_finish (#40): the owner's command for a finished run, run without a shell, with fixed fields only.
import { spawn } from "node:child_process";

export type Fields = { run_id: string; backend: string; kind: string; state: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = ["implement", "review", "ask"];
const STATES = ["succeeded", "failed", "cancelled", "timed_out"];
// Enough for notify-send to reach the desktop session; nothing else of the server's environment.
const ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"];

/** The four facts a notification may carry, each from a closed set or a checked pattern; anything else is `?`. */
export function fields(
  meta: { run_id: string; state: string; request?: { backend?: unknown; kind?: unknown } },
  backends: ReadonlySet<string>,
): Fields {
  const backend = meta.request?.backend;
  const kind = meta.request?.kind;
  return {
    run_id: UUID.test(meta.run_id) ? meta.run_id : "?",
    backend: typeof backend === "string" && /^[a-z]{1,16}$/.test(backend) && backends.has(backend) ? backend : "?",
    kind: typeof kind === "string" && KINDS.includes(kind) ? kind : "?",
    state: STATES.includes(meta.state) ? meta.state : "?",
  };
}

/** The command's argv with {run_id}, {backend}, {kind} and {state} replaced; no other expansion. */
export function argv(template: readonly string[], f: Fields): string[] {
  return template.map((part) => part.replaceAll("{run_id}", f.run_id).replaceAll("{backend}", f.backend)
    .replaceAll("{kind}", f.kind).replaceAll("{state}", f.state));
}

/** The command's whole environment: an allowlist from the server's, plus the four fields. */
export function env(f: Fields, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept = Object.fromEntries(ENV_KEYS.flatMap((key) => source[key] === undefined ? [] : [[key, source[key]!]]));
  // A bare command name is looked up in PATH: an empty or relative entry would resolve inside a checkout.
  if (kept.PATH !== undefined) kept.PATH = kept.PATH.split(":").filter((dir) => dir.startsWith("/")).join(":");
  return {
    ...kept,
    AGENT_MCP_RUN_ID: f.run_id, AGENT_MCP_BACKEND: f.backend, AGENT_MCP_KIND: f.kind, AGENT_MCP_STATE: f.state,
  };
}

// Runs in its own detached process, so the deadline holds after the server exits. It starts the command in a
// new process group, waits for the group to empty, kills the whole group (TERM, then KILL 2 s later) at the
// deadline, and exits 0 for success, 1 for a non-zero exit, 2 for a timeout, 3 when the command can't start.
const SUPERVISOR = `
const { spawn } = require("node:child_process");
const timeoutMs = Number(process.argv[1]);
const command = JSON.parse(process.argv[2]);
let code = 0;
let child;
try {
  child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", env: process.env });
} catch {
  process.exit(3);
}
const group = (signal) => { try { process.kill(-child.pid, signal); return true; } catch { return false; } };
child.on("error", () => process.exit(3));
child.on("exit", (status, signal) => { if (status !== 0 || signal) code = 1; });
const deadline = Date.now() + timeoutMs;
const poll = setInterval(() => {
  if (child.pid === undefined) return;
  if (!group(0)) { clearInterval(poll); process.exit(code); }
  if (Date.now() >= deadline) {
    clearInterval(poll);
    group("SIGTERM");
    setTimeout(() => { group("SIGKILL"); process.exit(2); }, 2000);
  }
}, 50);
`;

/**
 * Starts the owner's on_finish command for one finished run, supervised, and returns at once. A spawn error,
 * a non-zero exit or a timeout logs one fixed line; nothing ever reaches a run, a reply or a verdict.
 */
export function runOnFinish(
  command: readonly string[], f: Fields, timeoutS: number,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): void {
  let logged = false;
  const failed = () => {
    if (logged) return;
    logged = true;
    log("agent-mcp: on_finish failed");
  };
  try {
    const supervisor = spawn(process.execPath, ["-e", SUPERVISOR, String(timeoutS * 1000), JSON.stringify(argv(command, f))], {
      detached: true, stdio: "ignore", env: env(f), cwd: "/",
    });
    supervisor.on("error", failed);
    supervisor.on("exit", (status) => { if (status !== 0) failed(); });
    supervisor.unref();
  } catch {
    failed();
  }
}
