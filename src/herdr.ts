// Optional spawning through a herdr wrapper: `<wrapper> <label> <command> [args…]`.
import { randomInt } from "node:crypto";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { resolveOnPath } from "./binary.ts";
import { stateDir, type Config } from "./config.ts";
import { stripSecrets } from "./secrets.ts";
import { readProbesOrEmpty } from "./probes.ts";

const warned = new Set<string>();
// What herdr-run reads to find its pane or terminal; the child environment allow-list drops them.
const wrapperVariables = ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_BIN_PATH", "HC_TERMINAL_ID"];

const herdrEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(wrapperVariables.flatMap((name) => env[name] === undefined ? [] : [[name, env[name]]]));

// Spawning a bare name would also search relative PATH entries, inside the current folder.
const wrapperPath = (wrapper: string, env: NodeJS.ProcessEnv) => isAbsolute(wrapper) ? wrapper : resolveOnPath(wrapper, env);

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
  const command = wrapperPath(wrapper, env);
  if (!command) return herdrWarn(label, "the wrapper was not found");
  return { command, args: [label], env: herdrEnv(env) };
}

const sentinel = "agent-mcp-herdr-probe";
const report = 'read -r line; command -v sleep >/dev/null || exit 1; printf "%s %s %s\\n" "$line" "$$" "$AGENT_MCP_DEPTH"; exec sleep 60';
const reply = new RegExp(`^${sentinel} ([1-9][0-9]*) ([^\\n]*)\\n$`);

/**
 * Passes only if a line written to the wrapped command comes back, undecorated, while stdin is still
 * open, and killing the wrapper's group ends the command within ten seconds.
 */
export function probeHerdr(
  wrapper: string, label: string, env: Record<string, string>, timeoutMs = 20_000, onDepthMismatch?: () => void,
): Promise<boolean> {
  const command = wrapperPath(wrapper, env);
  if (!command) return Promise.resolve(false);
  return new Promise((resolve) => {
    const depth = String(randomInt(1, 0x7fffffff));
    const child = spawn(command, [label, "/bin/sh", "-c", report], {
      env: stripSecrets({ ...env, ...herdrEnv(process.env), AGENT_MCP_DEPTH: depth }), detached: true, stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    let commandPid: number | undefined;
    let gone = false;
    let closed = false;
    let timedOut = false;
    const signal = (name: NodeJS.Signals) => {
      try {
        return child.pid !== undefined && process.kill(-child.pid, name);
      } catch { return false; }
    };
    const timers = [setTimeout(() => {
      timedOut = true;
      if (commandPid) return finish(false);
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
      child.stdout.destroy();
      resolve(passed);
    };
    child.on("error", () => finish(false));
    const check = () => {
      if (!commandPid || gone) return;
      try {
        process.kill(commandPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") return finish(false);
        gone = true;
        if (closed) finish(true);
      }
    };
    child.on("close", () => {
      closed = true;
      if (!commandPid || timedOut) finish(false);
      else if (gone) finish(true);
      else check();
    });
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (timedOut || done) return;
      output = (output + text).slice(0, 4096);
      if (!output.includes("\n") && output.length < 4096) return;
      if (commandPid) return finish(false);
      const match = reply.exec(output);
      if (!signal("SIGKILL") || !match || !Number.isSafeInteger(Number(match[1]))) return finish(false);
      if (match[2] !== depth) {
        onDepthMismatch?.();
        return finish(false);
      }
      commandPid = Number(match[1]);
      timers.push(setInterval(check, 200), setTimeout(() => {
        check();
        finish(false);
      }, 10_000));
    });
    child.stdin.write(`${sentinel}\n`);
  });
}
