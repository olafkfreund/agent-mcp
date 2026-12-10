// Optional spawning through a herdr wrapper: `<wrapper> <label> <command> [args…]`.
import { spawn } from "node:child_process";
import { stateDir, type Config } from "./config.ts";
import { stripSecrets } from "./policy.ts";
import { readProbesOrEmpty } from "./probes.ts";

const warned = new Set<string>();
// What herdr-run reads to find its pane or terminal; the child environment allow-list drops them.
const wrapperVariables = ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_BIN_PATH", "HC_TERMINAL_ID"];

const herdrEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(wrapperVariables.flatMap((name) => env[name] === undefined ? [] : [[name, env[name]]]));

export function herdrWarn(label: string, why: string): void {
  const message = `agent-mcp: spawning ${label} directly, not through herdr: ${why}\n`;
  // Once for each backend and reason.
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(message);
}

/** How to wrap a run's command, or undefined to spawn it directly. */
export function herdrWrap(config: Config, label: string, env: NodeJS.ProcessEnv = process.env) {
  const { enabled, wrapper } = config.herdr;
  if (!enabled) return;
  if (env.HERDR_ENV !== "1" && !env.HC_TERMINAL_ID) {
    return herdrWarn(label, "not running inside herdr or the Herdr app");
  }
  const probe = readProbesOrEmpty(stateDir(env)).herdr;
  if (probe?.wrapper !== wrapper || probe.labels[label] !== true) {
    return herdrWarn(label, "the stdio probe has not passed (agent-mcp doctor)");
  }
  return { command: wrapper, args: [label], env: herdrEnv(env) };
}

const sentinel = "agent-mcp-herdr-probe";
// Echoes the line back with the command's process group, using shell builtins only.
const report = 'read -r line; read -r _ _ _ _ group _ </proc/$$/stat; printf "%s %s\\n" "$line" "$group"';

/**
 * Passes only if a line written to the wrapped command comes back, undecorated, while stdin is still
 * open, and the command runs in the wrapper's process group: cancellation and reaping signal only that.
 */
export function probeHerdr(
  wrapper: string, label: string, env: Record<string, string>, timeoutMs = 20_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(wrapper, [label, "/bin/sh", "-c", report], {
      env: stripSecrets({ ...env, ...herdrEnv(process.env) }), detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    let timedOut = false;
    const signal = (name: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, name);
      } catch {}
    };
    const timers = [setTimeout(() => {
      timedOut = true;
      signal("SIGTERM");
      timers.push(setTimeout(() => {
        signal("SIGKILL");
        // A process that left the group may still hold the pipe.
        timers.push(setTimeout(() => child.stdout.destroy(), 1_000));
      }, 1_000));
    }, timeoutMs)];
    let done = false;
    const finish = (passed: boolean) => {
      if (done) return;
      done = true;
      for (const timer of timers) clearTimeout(timer);
      child.stdin.destroy();
      resolve(passed);
    };
    child.on("error", () => finish(false));
    // Waits for the exit, so no probe process is left behind.
    child.on("close", (code) => finish(!timedOut && code === 0 && output === `${sentinel} ${child.pid}\n`));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (text: string) => { output = (output + text).slice(0, 4096); });
    child.stdin.write(`${sentinel}\n`);
  });
}
