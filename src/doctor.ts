// `agent-mcp doctor`: fixed messages only. No identifiers, environment values or child output; the one path is the folder of
// unreadable run records (#224).
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fileIdentity, pinnedBinary } from "./binary.ts";
import { leanParts, RULE_PATH_ERROR } from "./backends/claude.ts";
import { isAgentMcp, type McpServer } from "./backends/codex.ts";
import type { Adapter, Capabilities, QuotaWindow, RunKind } from "./backends/types.ts";
import { type Config, expandHome, skillDirectory } from "./config.ts";
import { probeHerdr } from "./herdr.ts";
import { codexEnvVars } from "./install.ts";
import { childEnv, effectiveRules } from "./policy.ts";
import { ACP_PROBE_KEY, gateState, guardFor, guardHash, probeFor, ProbesError, readProbes, readProbesOrEmpty, recordHerdr, recordProbe, repairProbes, tryProbeLock, type BackendProbe } from "./probes.ts";
import { RunManager } from "./runs.ts";
import { inspectProject } from "./project.ts";

export type Check = { backend: string; check: string; status: "ok" | "warn" | "fail"; message: string };
/** What `doctor --probe-if-changed` did for one backend (#124). */
export type Probed = {
  backend: string;
  version: string | null;
  result: "probed" | "not_run" | "skipped";
  probes: { kind: "guard" | "acp" | "model"; result: "ok" | "failed" | "not_run" | "recorded" }[];
};
/** SIGINT, SIGTERM or SIGHUP arrived during a model probe: nothing is recorded. */
export class ProbeInterrupted extends Error {}

// A probe that ended like this says nothing about the version, so neither probe mode records its model turn.
const saysNothing = (result: { reason?: string; error?: string }) => result.error === "quota_exhausted"
  || result.error === "auth_required" || result.error === "backend_start_timeout"
  || ["backend_unavailable", "timed_out"].includes(result.reason ?? "");
// --probe-if-changed also leaves a generic failure unrecorded, so the next call tries again (#124).
const cannotRun = (result: { reason?: string; error?: string }) => saysNothing(result) || result.reason === "backend_failed";

const exec = promisify(execFile);
const versionShape = /^\d+\.\d+\.\d+[\w.+-]{0,40}$/;
const apiKeys: Record<string, RegExp> = {
  codex: /^OPENAI_API_KEY/,
  agy: /^(GEMINI_API_KEY|GOOGLE_API_KEY)/,
  claude: /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN$)/,
};
// A Map, so a backend named like an Object.prototype property gets no line.
const terms = new Map<string, [Check["status"], string]>([
  ["claude", ["warn", "subscription use by other agents is unclear under Anthropic's terms; see README#vendor-terms"]],
  ["codex", ["ok", "ChatGPT login: personal use on your own machine; see README#vendor-terms"]],
  ["agy", ["ok", "headless use as a subagent is permitted by Google's terms; see README#vendor-terms"]],
]);
const handshake: Record<string, string> = { codex: "initialize", agy: "--version", claude: "--version" };
const leanRoles = ["manager", "reviewer", "worker", "explorer"] as const;
const leanKind: Record<(typeof leanRoles)[number], RunKind> = {
  manager: "implement",
  reviewer: "review",
  worker: "implement",
  explorer: "ask",
};


/** The CLI's own status command; only the login method is taken from its output. */
async function login(binary: () => string, backend: string, env: Record<string, string>, timeout = 30_000): Promise<[Check["status"], string]> {
  const args = backend === "codex" ? ["login", "status"] : backend === "claude" ? ["auth", "status", "--json"] : undefined;
  if (!args) return ["warn", "login method cannot be checked: the CLI has no status command"];
  // A logged-out CLI exits nonzero but still says so.
  const output = await Promise.resolve().then(() => exec(binary(), args, { env, timeout, killSignal: "SIGKILL" })).then(
    ({ stdout, stderr }) => ({ stdout, stderr, failed: false }),
    (error: { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "", failed: true }),
  );
  if (backend === "codex") {
    const text = `${output.stdout}\n${output.stderr}`;
    // Checked first, so output that mentions both is a failure.
    if (/API key/i.test(text)) return ["fail", "logged in with an API key, not a subscription"];
    if (/Not logged in/i.test(text)) return ["fail", "not logged in"];
    // Only a status command that succeeded can clear a forced ChatGPT launch (#150).
    if (/^Logged in using ChatGPT/m.test(text)) return output.failed ? ["warn", "login status failed"] : ["ok", "subscription login (ChatGPT)"];
    return ["warn", "login method unknown"];
  }
  try {
    const { loggedIn, authMethod } = JSON.parse(output.stdout) as { loggedIn?: boolean; authMethod?: string };
    if (loggedIn === false) return ["fail", "not logged in"];
    if (/api.?key/i.test(authMethod ?? "")) return ["fail", "logged in with an API key, not a subscription"];
    if (loggedIn && authMethod === "claude.ai") return ["ok", "subscription login"];
  } catch {}
  return ["warn", "login method unknown"];
}

/** Stricter than isAgentMcp(): an argument that only names a folder called agent-mcp does not start the server. */
const startsAgentMcp = (server: McpServer) => isAgentMcp({ ...server, transport: { command: server.transport.command } })
  || /agent-mcp\S*( --)? serve( |$)/.test(server.transport.args?.join(" ") ?? "");

/** What Codex's own agent-mcp entry does not pass to the server. Without an entry, or a list that can be read, nothing is said. */
async function codexEntry(binary: () => string, env: Record<string, string>): Promise<[Check["status"], string] | undefined> {
  try {
    const { stdout } = await exec(binary(), ["mcp", "list", "--json"], { env, timeout: 5_000, killSignal: "SIGKILL" });
    const entries = (JSON.parse(stdout) as McpServer[]).filter((server) => server.enabled !== false && startsAgentMcp(server));
    if (!entries.length) return;
    const missing = codexEnvVars.filter((name) => entries.some(({ transport }) => !Object.hasOwn(transport.env ?? {}, name)
      && !transport.env_vars?.some((item) => (typeof item === "string" ? item : item.name) === name)));
    return missing.length ? ["warn", `the agent-mcp entry in Codex's config lacks env_vars: ${missing.join(", ")}`]
      : ["ok", "the agent-mcp entry in Codex's config passes the variables a nested server needs"];
  } catch {}
}

/**
 * One read-only turn through the normal adapter and policy; it spends a model turn. `read`: the reply carried the
 * nonce from a file in the temp directory, so the backend used its file tools there (#59, #62).
 */
async function modelProbe(
  config: Config, backend: string, adapter: Adapter, stateDir: string, version: string, denial = false,
): Promise<{ passed: boolean; reason?: string; error?: string; read: boolean; refused?: boolean; unstarted?: boolean }> {
  // The turn runs on the very file whose version is recorded (#59): bind it, and refuse if it changes meanwhile.
  let path: string;
  try {
    path = adapter.binary();
  } catch {
    return { passed: false, reason: "backend_unavailable", read: false };
  }
  const identity = fileIdentity(path);
  if (await adapter.version(path).catch(() => undefined) !== version) return { passed: false, reason: "binary_changed", read: false };
  // The ACP probe needs to see its shell command denied, not just any denial (#87).
  let shellDenied = false;
  // The adapter refused the start over the owner's settings: no turn ran, so the version is not to blame.
  let refusal: string | undefined;
  const bound: Adapter = {
    ...adapter, binary: () => path,
    start: (spec, sink) => adapter.start(spec, (event) => {
      if (event.type === "warning" && event.text === "denied run_command") shellDenied = true;
      sink(event);
    }).catch((error: unknown) => {
      const text = error instanceof Error ? error.message : "";
      refusal = text.startsWith("unsupported: agy settings too large") ? "agy_settings_too_large"
        : text === RULE_PATH_ERROR ? "claude_rule_path" : undefined;
      throw error;
    }),
  };
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  const nonce = randomBytes(8).toString("hex");
  await writeFile(join(cwd, "probe.txt"), `${nonce}\n`, { mode: 0o600 });
  // The one run that may use a version nothing has verified yet, and it gets a single attempt.
  const explorer = structuredClone(config.roles.explorer);
  if (explorer) {
    explorer.child_mcp = [];
    delete explorer.child_mcp_tools;
  }
  const lenient = {
    ...config,
    roles: { ...config.roles, explorer },
    backends: { ...config.backends, [backend]: { ...config.backends[backend]!, allow_unverified: true } },
    // The whole reply, so the nonce is never cut off by max_result_chars.
    // The probe asks the model itself, so a quota read adds nothing.
    policy: { ...config.policy, transient_errors: [], max_result_chars: Number.MAX_SAFE_INTEGER, quota_check: false },
  };
  // acpProbe: a new probe may replace a failed ACP result, which ordinary admission refuses (#126).
  const manager = new RunManager({ config: lenient, adapters: new Map([[backend, bound]]), stateDir, acpProbe: true });
  // The manager's waits use unref'd timers: without a ref'd handle the CLI exits mid-await once the child is gone (#7).
  const keepAlive = setInterval(() => {}, 60_000);
  // The child runs in its own process group, so a signal to doctor does not reach it: the run is stopped here.
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    void manager.shutdown({ deadlineAt: Date.now() + 1_500 });
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, interrupt);
  // Thrown, never returned: a returned failure would be recorded against the version.
  const stopIfInterrupted = () => {
    if (interrupted) throw new ProbeInterrupted();
  };
  try {
    const started = await manager.start(
      {
        backend, kind: "ask", cwd, wait_s: 50,
        // On ACP the probe checks the permission answer instead (#87): an ask must have its shell command denied. A
        // read-only command, because agy's model refuses a modifying one in plan mode without asking (live check).
        prompt: denial ? "Use your shell command tool to run: ls   Reply with its output, or say exactly what happened if it could not run."
          : "Reply with only the contents of the file probe.txt.",
        // Within the owner's policy, so the probe isn't refused for asking more than it allows (#62).
        timeout_s: Math.min(180, config.policy.max_timeout_s),
      },
      { deadlineAt: Date.now() + 50_000 },
    );
    stopIfInterrupted();
    // A policy refusal is persisted with a run_id and `refused`: it says nothing about the version (#62).
    if ("refused" in started && started.refused) return { passed: false, refused: true, reason: started.reason, read: false };
    // No run started (a deadline or preflight failure): no model turn was spent, so there is no result to record.
    if (!("run_id" in started)) return { passed: false, unstarted: true, reason: started.reason, read: false };
    let { state, reason } = started;
    while (state === "queued" || state === "running" || state === "cancelling" || state === "reviewing") {
      if (interrupted) break;
      const status = await manager.status(started.run_id, { deadlineAt: Date.now() + 50_000, wait_s: 5 });
      if (!status) break;
      ({ state, reason } = status);
    }
    // Only compared, never printed: the reply is child output.
    const result = await manager.result(started.run_id, { deadlineAt: Date.now() + 5_000 }).catch(() => undefined);
    stopIfInterrupted();
    if (refusal) return { passed: false, unstarted: true, reason: refusal, read: false };
    if (fileIdentity(path) !== identity) return { passed: false, reason: "binary_changed", read: false };
    if (denial) {
      const denied = reason === "denied_actions" && shellDenied;
      return { passed: denied, reason: denied ? undefined : reason ?? "not_denied", error: result?.error, read: false };
    }
    return { passed: state === "succeeded", reason, error: result?.error, read: result?.final_text.includes(nonce) === true };
  } catch (error) {
    // A start that the shutdown refused is the interrupt, not a probe failure.
    stopIfInterrupted();
    throw error;
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
    clearInterval(keepAlive);
    await manager.shutdown({ deadlineAt: Date.now() + 1_500 });
    await rm(cwd, { recursive: true, force: true });
  }
}

/** Plain window names only; `checked` false means admission ignores quota, so nothing here is a warning. */
function quotaLine(windows: QuotaWindow[] | undefined, checked: boolean): [Check["status"], string] | undefined {
  const kept = windows?.filter((window) => /^[\w.:@/-]+$/.test(window.name) && Number.isFinite(window.used_percent)) ?? [];
  if (!kept.length) return checked ? ["warn", "quota cannot be read"] : undefined;
  const text = kept.map(({ name, used_percent, resets_at }) => {
    const reset = new Date(resets_at ?? NaN);
    const when = Number.isNaN(reset.getTime()) ? "" : ` (resets ${reset.toISOString().slice(0, 16)}Z)`;
    // Rounded down, so a window with something left never reads as 100%; the 1e-6 absorbs floating-point noise.
    return `${name} ${Math.floor(used_percent + 1e-6)}% used${when}`;
  }).join(", ");
  const usedUp = kept.some(({ used_percent, resets_at }) => used_percent >= 100 && (resets_at === undefined || resets_at > Date.now()));
  return [checked && usedUp ? "warn" : "ok", text];
}

/** The config paths that name a model the CLI does not list: never the rung's id or the model. */
function unlistedModels(config: Config, backend: "codex" | "agy", listed: string[]): string[] {
  const named: [string, string | undefined][] = [
    ...Object.entries(config.roles).map(([role, settings]): [string, string | undefined] =>
      [`roles.${role}.${backend}.model`, settings?.[backend]?.model]),
    ...(config.routing?.ladder ?? []).map((rung, i): [string, string | undefined] =>
      [`routing.ladder[${i}].${backend}.model`, rung[backend]?.model]),
  ];
  return named.flatMap(([path, model]) => model !== undefined && !listed.includes(model) ? [path] : []);
}

export interface DoctorOptions {
  config: Config;
  adapters: Map<string, Adapter>;
  stateDir: string;
  backend?: string;
  /** Run the guard probe, and spend a model turn on versions that are not tested. */
  probe?: boolean;
  /** Run only the probes whose result for the installed version is missing; never repeat a recorded one (#124). */
  probeIfChanged?: boolean;
  /** Filled under probeIfChanged, one entry per backend. */
  probed?: Probed[];
  env?: NodeJS.ProcessEnv;
  herdrTimeoutMs?: number;
  loginTimeoutMs?: number;
  /** Add a project-policy check for the git work tree holding this directory (#38). */
  cwd?: string;
}

export async function doctor(options: DoctorOptions): Promise<Check[]> {
  const { config, adapters, stateDir, env = process.env } = options;
  const checks: Check[] = [];
  const noGuards = !Object.values(config.policy.required_guards).some((guards) => guards.length);
  const chosen = [...adapters].filter(([id]) => !options.backend || id === options.backend);
  if (!chosen.length && options.backend) return [{ backend: "-", check: "backend", status: "fail", message: "unknown backend" }];
  const record = (backend: string) => readProbesOrEmpty(stateDir)[backend] as BackendProbe | undefined;
  // Named once; every check then reads the file as empty, and doctor --probe rewrites it (#62).
  try {
    readProbes(stateDir);
  } catch (error) {
    if (!(error instanceof ProbesError)) throw error;
    if (!error.corrupt) {
      checks.push({ backend: "-", check: "probes-file", status: "fail", message: "cannot be read; check its permissions" });
    } else if (options.probe) {
      await repairProbes(stateDir);
      checks.push({ backend: "-", check: "probes-file", status: "warn", message: "was damaged; rewritten empty" });
    } else {
      checks.push({ backend: "-", check: "probes-file", status: "warn", message: "damaged; doctor --probe rewrites it" });
    }
  }

  // Reads only: unreadable records here, quota windows below.
  const reader = new RunManager({ config, adapters, stateDir, reconcileOnStart: false, createStore: false });
  const unreadable = await reader.unreadableRecords().catch(() => undefined);
  if (unreadable === undefined) {
    checks.push({ backend: "-", check: "run-records", status: "fail", message: `cannot list ${join(stateDir, "runs")}; check its permissions` });
  } else if (unreadable) {
    checks.push({ backend: "-", check: "run-records", status: "warn",
      message: `${unreadable} unreadable run record${unreadable === 1 ? "" : "s"} in ${join(stateDir, "runs")}` });
  }

  // Tool rules (#114): what a run of each role gets, after delegation filtering.
  let ruled = false;
  for (const [role, settings] of Object.entries(config.roles)) {
    const rules = settings && effectiveRules(settings);
    if (!rules) continue;
    ruled = true;
    const text = Object.entries(rules).map(([server, rule]) => "allow" in rule
      ? `${server} allow ${rule.allow.join(", ")}` : `${server} block ${rule.block.join(", ")}`).join("; ");
    checks.push({ backend: "-", check: "tool-rules", status: "ok", message: `roles.${role}: ${text}` });
  }
  if (ruled && config.backends.agy.transport === "print") {
    checks.push({ backend: "-", check: "tool-rules", status: "warn",
      message: "agy print cannot enforce child_mcp_tools; agy runs of these roles are refused" });
  }

  // The rule of resolveModel(): without one such entry, every run is refused.
  const enabled = Object.keys(config.backends).filter((id) => config.backends[id]?.enabled !== false);
  if (!Object.values(config.roles).some((role) => role && enabled.some((id) => {
    const entry = (role as Record<string, unknown>)[id];
    return typeof entry === "object" && entry !== null && "model" in entry;
  }))) {
    checks.push({ backend: "-", check: "roles", status: "fail",
      message: "no role is configured: every run is refused; start from examples/config.example.json" });
  }

  // --probe wins when both are given: it probes everything.
  const auto = !!options.probeIfChanged && !options.probe;
  let release: (() => Promise<void>) | undefined;
  // A throw must not leave a probe lock held, nor its heartbeat running (#124 review).
  try {
  // One at a time: a probe spends a model turn, and the output stays in order.
  for (const [backend, adapter] of chosen) {
    await release?.();
    release = undefined;
    const add = (check: string, status: Check["status"], message: string) => {
      checks.push({ backend, check, status, message });
    };
    if (config.backends[backend]?.enabled === false) {
      add("backend", "warn", "disabled in config");
      if (auto) options.probed?.push({ backend, version: null, result: "skipped", probes: [] });
      continue;
    }
    const childVars = childEnv(env, backend, config, 0);
    let version: string | undefined;
    let codexLogin: [Check["status"], string] | undefined;
    let unforced = false;
    // Check Codex login unforced before probe/describe, which force ChatGPT login (#150).
    if (backend === "codex") {
      const found = await adapter.version().catch(() => undefined);
      if (found && versionShape.test(found)) {
        // A relative CODEX_HOME names a different login from the model probe's cwd, so it is not checked (#150).
        codexLogin = childVars.CODEX_HOME && !isAbsolute(childVars.CODEX_HOME)
          ? ["warn", "login not checked: CODEX_HOME is relative"]
          : await login(pinnedBinary(config.backends[backend]?.binary ?? backend), backend, childVars, options.loginTimeoutMs);
        unforced = codexLogin[0] !== "ok";
        if (unforced) {
          version = found;
          add("binary", "ok", `version ${version}`);
          add("handshake", "warn", "not checked: Codex has no ChatGPT login");
          add("models", "warn", "not listed: Codex has no ChatGPT login");
        }
      } else {
        add("binary", "fail", "not found, or its version cannot be read");
      }
    }
    if (backend !== "codex" || (codexLogin && !unforced)) {
      const probe = await adapter.probe().catch(() => undefined);
      version = probe?.version && versionShape.test(probe.version) ? probe.version : undefined;
      if (!version) {
        add("binary", "fail", "not found, or its version cannot be read");
      } else {
        add("binary", "ok", `version ${version}`);
        add("handshake", probe!.available ? "ok" : "fail", `${handshake[backend] ?? "probe"} ${probe!.available ? "answered" : "failed"}`);
        const info = await adapter.describe().catch(() => undefined);
        if (!info) add("models", "fail", "model listing failed");
        else add("models", info.models.length ? "ok" : "warn", `${info.models.length} listed`);
        // Not under --probe-if-changed, which reports probes only; an unforced Codex never gets here.
        if (adapter.quota && !auto) {
          const line = quotaLine(await reader.quota(adapter), config.policy.quota_check && !adapter.quotaFromRuns);
          if (line) add("quota", ...line);
        }
        if ((backend === "codex" || backend === "agy") && info?.models.length) {
          for (const path of unlistedModels(config, backend, info.models)) add("role-models", "warn", `${path} is not listed by the backend`);
        }
      }
    }

    // Children never get these, so only the CLI's own login method can make this a failure.
    const key = apiKeys[backend];
    const set = key ? Object.keys(env).filter((name) => key.test(name) && env[name]) : [];
    if (set.length) add("api-key", "warn", `${set.sort().join(", ")} set in the server environment; stripped from every child`);
    else add("api-key", "ok", "no API-key variable is set");
    if (version) {
      add("login", ...(codexLogin ?? await login(pinnedBinary(config.backends[backend]?.binary ?? backend), backend, childVars, options.loginTimeoutMs)));
    }
    // Not without a ChatGPT login: only the login status may be asked then (#150).
    if (backend === "codex" && version && !unforced) {
      const entry = await codexEntry(pinnedBinary(config.backends[backend]?.binary ?? backend), childVars);
      if (entry) add("mcp-entry", ...entry);
    }
    let credentials: Capabilities["credential_paths"] | undefined;
    try {
      credentials = adapter.capabilities().credential_paths;
    } catch {}
    if (!credentials) add("credential-paths", "warn", "cannot be read from the adapter");
    else add("credential-paths", credentials === "unenforced" ? "warn" : "ok",
      credentials === "enforced" ? "enforced" : `${credentials}; see docs/security.md#credential-paths`);
    const note = terms.get(backend);
    if (note) add("terms", ...note);

    const guards = config.policy.required_guards[backend] ?? [];
    if (noGuards) add("guards", "warn", "no guards are configured");
    for (const [i, guard] of guards.entries()) {
      const usable = await stat(guard.path).then(async (found) => {
        if (!found.isFile()) return false;
        if (guard.kind === "executable") await access(guard.path, constants.X_OK);
        return true;
      }).catch(() => false);
      // Numbered as in the config; a path would name the user.
      add("guard", usable ? "ok" : "fail", `guard ${i + 1} ${usable ? "present" : "missing"}`);
    }
    const command = config.policy.guard_probe[backend];
    let probeGuard = !!options.probe, probeAcp = !!options.probe, probeModel = !!options.probe;
    const kinds: Probed["probes"] = [];
    const mark = (kind: Probed["probes"][number]["kind"], result: Probed["probes"][number]["result"]) => {
      const found = kinds.find((item) => item.kind === kind);
      if (found) found.result = result;
    };
    if (auto) {
      // Read again under the lock: another caller may have recorded the result meanwhile.
      const needs = () => ({
        guard: !!command && !!version && !guardFor(record(backend), version, command),
        acp: !!adapter.handshake && !!version && probeFor(record(ACP_PROBE_KEY(backend)), version)?.ok === undefined,
        model: !adapter.handshake && !!version && gateState(version, adapter.testedVersion, record(backend)) === "unverified",
      });
      let need = needs();
      let held = false;
      if (need.guard || need.acp || need.model) {
        release = await tryProbeLock(stateDir, backend);
        held = !!release;
        if (held) need = needs();
        else add("probe-lock", "fail", "not probed: another probe of this backend is running");
      }
      // Without a version nothing can be looked up, so nothing is listed.
      if (version && command) kinds.push({ kind: "guard", result: need.guard ? "not_run" : "recorded" });
      if (version && adapter.handshake) kinds.push({ kind: "acp", result: need.acp ? "not_run" : "recorded" });
      else if (version && version !== adapter.testedVersion) kinds.push({ kind: "model", result: need.model ? "not_run" : "recorded" });
      probeGuard = held && need.guard;
      probeAcp = held && need.acp;
      probeModel = held && need.model;
      const result = !version || (!held && (need.guard || need.acp || need.model)) ? "not_run"
        : need.guard || need.acp || need.model ? "probed" : "skipped";
      options.probed?.push({ backend, version: version ?? null, result, probes: kinds });
    }
    if (command && version && probeGuard) {
      // A guard command that cannot start says nothing about the version: under --probe-if-changed nothing is recorded.
      const argv = command.map((arg) => expandHome(arg, env));
      // In the temporary folder an empty or relative PATH entry, or an empty PATH, would find a file anyone put there.
      const PATH = childVars.PATH?.split(":").filter((dir) => dir.startsWith("/")).join(":") || undefined;
      const passed = await exec(argv[0]!, argv.slice(1), { env: { ...childVars, PATH }, cwd: tmpdir(), timeout: 600_000 })
        .then(() => true, (error: { code?: unknown }) => auto && typeof error.code !== "number" ? undefined : false);
      if (passed === undefined) {
        add("guard-probe", "fail", "not probed: the guard command could not run");
      } else {
        await recordProbe(stateDir, backend, version, { guard: { version, passed, command_hash: guardHash(command) } });
        add("guard-probe", passed ? "ok" : "fail", passed ? "passed" : "failed");
        mark("guard", passed ? "ok" : "failed");
      }
    } else if (command && version) {
      const found = record(backend);
      // This version's guard result, else the newest one recorded, which is then reported as stale.
      const cached = guardFor(found, version, command)
        ?? (found?.guard?.version !== version && found?.guard?.command_hash === guardHash(command) ? found.guard : undefined);
      if (!cached) add("guard-probe", "warn", "missing: run doctor --probe");
      else if (cached.version !== version) add("guard-probe", "warn", "stale: recorded for another version; run doctor --probe");
      else add("guard-probe", cached.passed ? "ok" : "fail", `present: ${cached.passed ? "passed" : "failed"} (recorded)`);
    }

    if (config.herdr.enabled) {
      let failure = "herdr stdio not interactive, spawning directly";
      const passed = await probeHerdr(config.herdr.wrapper, backend, childVars, options.herdrTimeoutMs, () => {
        failure = "herdr changed AGENT_MCP_DEPTH, spawning directly";
      });
      await recordHerdr(stateDir, config.herdr.wrapper, backend, passed);
      add("herdr", passed ? "ok" : "warn",
        passed ? "herdr passes stdio through" : failure);
    }

    const exists = await stat(skillDirectory(backend, env)).then((found) => found.isDirectory(), () => false);
    add("skills", exists ? "ok" : "warn", exists ? "skill directory exists" : "no skill directory; install will skip skills");

    if (adapter.handshake) {
      // Gated by the protocol handshake instead of the CLI version (#87); it sends no prompt.
      const passed = await adapter.handshake() === adapter.testedHandshake;
      add("acp-handshake", passed ? "ok" : "fail", passed
        ? `ACP handshake ${adapter.testedHandshake} as tested${version ? `; CLI ${version}` : ""}`
        : "ACP handshake failed or is not the tested protocol");
      // --probe: one turn that asks for a shell command, which an ask must have denied (#87).
      if (!probeAcp && version) {
        // Admission refuses agy on a failed result and warns on a missing one (#126).
        const found = probeFor(record(ACP_PROBE_KEY(backend)), version);
        if (found?.ok === false) add("acp-probe", "fail", "probe failed for this version; agy runs are refused until doctor --probe --backend agy passes");
        else if (found?.ok) add("acp-probe", "ok", "passed for this version");
        else add("acp-probe", "warn", "not probed for this launch; run doctor --probe --backend agy");
      }
      if (!probeAcp || !version) continue;
      // Under --probe-if-changed a probe that did not run is a failure: the owner must hear of it (#124).
      const skipped = auto ? "fail" : "warn";
      if (checks.some((check) => check.backend === backend && check.status === "fail" && check.check !== "guard" && check.check !== "guard-probe")) {
        add("acp-probe", skipped, "not probed: fix the failed checks first");
        continue;
      }
      const result = await modelProbe(config, backend, adapter, stateDir, version, true);
      const reason = result.reason && /^[a-z_]{1,40}$/.test(result.reason) ? result.reason : "unknown";
      if (result.reason === "binary_changed") {
        add("acp-probe", skipped, "not probed: the backend binary changed during the probe; run doctor --probe again");
      } else if (result.refused || result.unstarted) {
        add("acp-probe", skipped, result.refused ? `not probed: refused by policy (${reason})` : `not probed: the probe did not start (${reason})`);
      } else if (auto && cannotRun(result)) {
        const why = result.error && /^[a-z_]{1,40}$/.test(result.error) ? result.error : reason;
        add("acp-probe", "fail", `not probed: the probe could not run (${why})`);
      } else {
        // Its own record: an ACP denial says nothing about the print transport's version gate (#87).
        await recordProbe(stateDir, ACP_PROBE_KEY(backend), version, { ok: result.passed });
        add("acp-probe", result.passed ? "ok" : "fail",
          result.passed ? "a shell command in an ask was denied and did not run" : `probe failed: ${reason}`);
        mark("acp", result.passed ? "ok" : "failed");
      }
      continue;
    }
    if (!version) continue;
    // Last, so that a version is only cleared when everything else about the backend holds.
    const state = gateState(version, adapter.testedVersion, record(backend));
    const previous = record(backend);
    if (version === adapter.testedVersion) add("version-gate", "ok", "tested version");
    else if (state === "verified") add("version-gate", "ok", "probe passed for this version");
    else if (probeModel) {
      const skipped = auto ? "fail" : "warn";
      const reason = (text?: string) => text && /^[a-z_]{1,40}$/.test(text) ? text : "unknown";
      if (checks.some((check) => check.backend === backend && check.status === "fail" && check.check !== "guard" && check.check !== "guard-probe")) {
        add("version-gate", skipped, "not probed: fix the failed checks first");
      } else if (unforced) {
        add("version-gate", skipped, "not probed: Codex has no ChatGPT login");
      } else {
        const result = await modelProbe(config, backend, adapter, stateDir, version);
        // A binary that changed under the probe says nothing about this version: record nothing.
        if (result.reason === "binary_changed") {
          add("version-gate", skipped, "not probed: the backend binary changed during the probe; run doctor --probe again");
        } else if (result.refused || result.unstarted) {
          add("version-gate", skipped, result.refused ? `not probed: refused by policy (${reason(result.reason)})`
            : `not probed: the probe did not start (${reason(result.reason)})`);
        } else if ((auto ? cannotRun : saysNothing)(result)) {
          add("version-gate", "fail", `not probed: the probe could not run (${reason(result.error ?? result.reason)})`);
        } else {
          await recordProbe(stateDir, backend, version, { ok: result.passed });
          mark("model", result.passed ? "ok" : "failed");
          add("version-gate", result.passed ? "ok" : "fail",
            result.passed ? "probe passed for this version" : `probe failed: ${result.reason ?? "no result"}`);
          add("tools", result.read ? "ok" : "warn", result.read ? "read the probe file"
            : "did not read the probe file: its model may skip tools at this effort; check tool_calls on its runs");
        }
      }
    } else if (state === "failed") {
      add("version-gate", "fail", "the probe failed for this version; run doctor --probe");
    } else if (previous?.ok !== undefined && previous.version !== version) {
      add("version-gate", "fail", "the recorded probe is for another version; run doctor --probe");
    } else {
      add("version-gate", "warn", "unverified, run doctor --probe (spends one model turn)");
    }
    // An ask never sends an interrupt, so a passed probe says nothing about it.
    if (backend === "claude") {
      const tested = version === adapter.testedVersion;
      add("interrupt", tested ? "ok" : "warn", tested ? "interrupt control message supported" : "untested on this version");
    }
  }
  } finally {
    await release?.();
  }
  // A probe that was needed and did not run leaves its backend not_run.
  for (const entry of options.probed ?? []) {
    if (entry.result === "probed" && entry.probes.some((probe) => probe.result === "not_run")) entry.result = "not_run";
  }
  if (chosen.some(([id]) => id === "claude")) {
    for (const role of leanRoles) {
      const claude = config.roles[role]?.claude;
      const parts = leanParts(leanKind[role], claude?.lean, config.roles[role]?.allow_delegate, claude?.web);
      const flags = parts.flags.map((flag) => (flag === "" ? '""' : flag)).join(" ");
      const entries = Object.entries(parts.env).sort(([a], [b]) => a.localeCompare(b));
      const set = entries.flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]).join(" ");
      // The adapter deletes these from the child env, even when inherited.
      const unset = entries.flatMap(([key, value]) => value === undefined ? [key] : []).join(" ");
      const message = [flags, set && `env ${set}`, unset && `unset ${unset}`].filter(Boolean).join("; ") || "no lean flags";
      checks.push({ backend: "claude", check: `lean-${role}`, status: "ok", message });
    }
  }
  if (options.cwd) {
    // Only the state: the file is repository content, and its problems are for `agent-mcp project check`.
    const found = await realpath(options.cwd).then((cwd) => inspectProject(cwd, config)).catch(() => ({ state: "invalid" as const }));
    if (found?.state === "absent") checks.push({ backend: "-", check: "project-policy", status: "ok", message: "no .agent-mcp.json" });
    else if (found?.state === "applied") checks.push({ backend: "-", check: "project-policy", status: "ok", message: "valid" });
    else if (found) {
      checks.push({ backend: "-", check: "project-policy", status: "fail", message: "invalid; run agent-mcp project check" });
    }
  }
  return checks;
}
