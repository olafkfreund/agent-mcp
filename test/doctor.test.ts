import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { leanParts } from "../src/backends/claude.ts";
import type { Adapter, QuotaWindow } from "../src/backends/types.ts";
import { configSchema, loadConfig } from "../src/config.ts";
import { doctor } from "../src/doctor.ts";
import { backendAdapters } from "../src/server.ts";
import { fakeAdapter } from "./fake-adapter.ts";

test("doctor binds the guard result to the configured argv before expanding home", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, XDG_CONFIG_HOME: root, AGENT_MCP_CONFIG: join(root, "overlay.json") };
  const adapters = new Map([["agy", fakeAdapter({ id: "agy" })]]);
  await writeFile(join(root, "guard"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const check = async (path: string, probeIfChanged = false) => {
    await writeFile(env.AGENT_MCP_CONFIG, JSON.stringify({ backends: { agy: { enabled: true } }, policy: { guard_probe: { agy: [path] } } }));
    const checks = await doctor({ config: loadConfig(env), adapters, stateDir: root, env, probeIfChanged });
    return checks.find(({ check }) => check === "guard-probe")?.message;
  };
  assert.equal(await check("~/guard", true), "passed");
  assert.equal(await check("~/guard"), "present: passed (recorded)");
  assert.equal(await check(join(root, "guard")), "missing: run doctor --probe");
});

test("doctor never looks a guard command up in the temporary folder it runs in", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = process.env.TMPDIR;
  t.after(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });
  process.env.TMPDIR = root;
  const ran = join(root, "ran");
  await mkdir(join(root, "bin"));
  for (const file of ["planted-guard", "bin/planted-guard"]) await writeFile(join(root, file), `#!/bin/sh\n: > '${ran}'\n`, { mode: 0o700 });
  const config = configSchema.parse({ backends: { agy: { enabled: true } }, policy: { guard_probe: { agy: ["planted-guard"] } } });
  for (const PATH of ["./bin:/usr/bin", ":/usr/bin", ""]) {
    const env = { PATH, HOME: root, XDG_CONFIG_HOME: root };
    const checks = await doctor({ config, adapters: new Map([["agy", fakeAdapter({ id: "agy" })]]), stateDir: root, env, probeIfChanged: true });
    assert.equal(checks.find(({ check }) => check === "guard-probe")?.message, "not probed: the guard command could not run", PATH);
    assert.equal(existsSync(ran), false, PATH);
  }
});

test("doctor warns about run records it cannot read, with their number and folder (#224)", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const stateDir = join(root, "state", "agent-mcp");
  const config = configSchema.parse({ backends: { claude: { binary: join(root, "missing-claude") } } });
  const records = async () => (await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "claude", env }))
    .filter(({ check }) => check === "run-records");
  assert.deepEqual(await records(), []);
  assert.equal(existsSync(join(stateDir, "runs")), false, "the check creates no store");
  for (const [id, text] of [["one", "{ damaged"], ["two", ""], ["good", '{"run_id":"good","state":"succeeded","created_at":1}']]) {
    await mkdir(join(stateDir, "runs", id!), { recursive: true });
    await writeFile(join(stateDir, "runs", id!, "meta.json"), text!);
  }
  assert.deepEqual(await records(), [{
    backend: "-", check: "run-records", status: "warn", message: `2 unreadable run records in ${join(stateDir, "runs")}`,
  }]);
  if (process.getuid?.() === 0) return;
  await chmod(join(stateDir, "runs"), 0);
  try {
    assert.deepEqual(await records(), [{
      backend: "-", check: "run-records", status: "fail", message: `cannot list ${join(stateDir, "runs")}; check its permissions`,
    }], "a folder that cannot be listed is reported, and doctor goes on");
  } finally {
    await chmod(join(stateDir, "runs"), 0o700);
  }
});

test("doctor's Claude lean report shows the web flags a run gets (#204)", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const stateDir = join(root, "state", "agent-mcp");
  const web = "WebSearch,WebFetch";
  const read = "Bash,Read,Glob,Grep,ToolSearch";
  const write = "Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP";
  // [role, lean.tools, allow_delegate, then the tool flags for web true / false / unset]
  const cases: [("worker" | "reviewer"), string[] | false | undefined, boolean, string[]][] = [
    ["reviewer", undefined, false, [`--tools ${read},${web} --allowedTools ${web}`, `--tools ${read} --disallowedTools ${web}`, `--tools ${read}`]],
    ["worker", undefined, false, [`--tools ${write},${web} --allowedTools ${web}`, `--tools ${write} --disallowedTools ${web}`, `--tools ${write}`]],
    ["worker", ["Read", "WebSearch"], false, [`--tools Read,${web} --allowedTools ${web}`, `--tools Read --disallowedTools ${web}`, "--tools Read,WebSearch"]],
    ["worker", false, false, [`--disallowedTools Task,Agent --allowedTools ${web}`, `--disallowedTools Task,Agent,${web}`, "--disallowedTools Task,Agent"]],
    ["worker", false, true, [`--allowedTools ${web}`, `--disallowedTools ${web}`, ""]],
  ];
  for (const [role, tools, allow_delegate, expected] of cases) {
    for (const [i, setting] of [true, false, undefined].entries()) {
      const lean = { exclude_dynamic: false, slash_commands: true, ...(tools !== undefined && { tools }) };
      const config = configSchema.parse({
        backends: { claude: { binary: join(root, "missing-claude") } },
        roles: { [role]: { allow_delegate, claude: { model: "m", lean, ...(setting !== undefined && { web: setting }) } } },
      });
      const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "claude", env });
      const flags = checks.find(({ check }) => check === `lean-${role}`)!.message.split("; ")[0]!;
      const label = JSON.stringify([role, tools, allow_delegate, setting]);
      assert.equal(flags.startsWith("env ") ? "" : flags, expected[i], label);
      // The same call a run makes, with the role's values.
      const run = leanParts(role === "worker" ? "implement" : "review", lean, allow_delegate, setting).flags.join(" ");
      assert.equal(flags.startsWith("env ") ? "" : flags, run, label);
    }
  }
});

test("doctor reports quota windows, a config without a usable role and unlisted models", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const stateDir = join(root, "state", "agent-mcp");
  const roles = { worker: { agy: { model: "fake-model" } } };
  const run = async (raw: object, quota?: QuotaWindow[] | Adapter["quota"], extra: { probeIfChanged?: boolean } = {}) => {
    const config = configSchema.parse(raw);
    const adapters = new Map([["agy", fakeAdapter({ id: "agy", ...(quota && { quota }) })]]);
    return doctor({ config, adapters, stateDir, env, ...extra });
  };
  const lines = (checks: Awaited<ReturnType<typeof run>>, name: string) =>
    checks.filter(({ check }) => check === name).map(({ status, message }) => [status, message]);
  const reset = Date.UTC(2999, 0, 2, 6);
  const used: QuotaWindow[] = [{ name: "weekly", used_percent: 100, resets_at: reset }, { name: "5h", used_percent: 3 }];
  const usedLine = "weekly 100% used (resets 2999-01-02T06:00Z), 5h 3% used";
  const half: QuotaWindow[] = [{ name: "weekly", used_percent: 50 }, { name: "5h", used_percent: 100, resets_at: 1 },
    { name: "account SENTINEL", used_percent: 1 }, { name: "bad", used_percent: NaN }];
  const unreadable = async () => { throw new Error("SENTINEL"); };

  assert.deepEqual(lines(await run({ roles }, used), "quota"), [["warn", usedLine]]);
  assert.deepEqual(lines(await run({ roles }, half), "quota"),
    [["ok", "weekly 50% used, 5h 100% used (resets 1970-01-01T00:00Z)"]]);
  // What agy's (1 - remaining) * 100 gives; a window that is not used up never reads as 100%.
  const fractions = [0.86, 0.93].map((left, i) => ({ name: `w${i}`, used_percent: (1 - left) * 100 }));
  assert.deepEqual(lines(await run({ roles }, [...fractions, { name: "w2", used_percent: 99.99 }]), "quota"),
    [["ok", "w0 14% used, w1 7% used, w2 99% used"]]);
  assert.deepEqual(lines(await run({ roles }, unreadable), "quota"), [["warn", "quota cannot be read"]]);
  assert.deepEqual(lines(await run({ roles }, used, { probeIfChanged: true }), "quota"), []);
  const unchecked = { roles, policy: { quota_check: false } };
  assert.deepEqual(lines(await run(unchecked, used), "quota"), [["ok", usedLine]]);
  assert.deepEqual(lines(await run(unchecked, unreadable), "quota"), []);

  const none = [["fail", "no role is configured: every run is refused; start from examples/config.example.json"]];
  assert.deepEqual(lines(await run({}), "roles"), none);
  assert.deepEqual(lines(await run({ roles, backends: { agy: { enabled: false } } }), "roles"), none);
  assert.deepEqual(lines(await run({ roles }), "roles"), []);

  const listed = { model: "fake-model" }, unlisted = { model: "SENTINEL-model" };
  const checks = await run({
    roles: { worker: { agy: unlisted, claude: unlisted }, explorer: { agy: listed } },
    routing: { ladder: [{ id: "SENTINEL-one", agy: listed }, { id: "SENTINEL-two", agy: unlisted, claude: unlisted }] },
  });
  assert.deepEqual(lines(checks, "role-models"), [
    ["warn", "roles.worker.agy.model is not listed by the backend"],
    ["warn", "routing.ladder[1].agy.model is not listed by the backend"],
  ]);
  assert.ok(!JSON.stringify(checks).includes("SENTINEL"));
  const claude = configSchema.parse({ roles: { worker: { claude: unlisted } } });
  assert.deepEqual(lines(await doctor({
    config: claude, adapters: new Map([["claude", fakeAdapter({ id: "claude" })]]), stateDir, env,
  }), "role-models"), []);
});

test("doctor names the variables Codex's agent-mcp entry does not pass on", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const binary = join(root, "codex");
  await writeFile(binary, `#!/bin/sh
case "$*" in
  --version) echo "codex-cli 0.178.0" ;;
  "login status") echo "Logged in using ChatGPT" ;;
  "mcp list --json") cat '${join(root, "list")}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const config = configSchema.parse({ backends: { codex: { binary } } });
  const entry = async (list: unknown) => {
    await writeFile(join(root, "list"), typeof list === "string" ? list : JSON.stringify(list));
    const checks = await doctor({ config, adapters: backendAdapters(config), stateDir: join(root, "state"), backend: "codex", env });
    assert.ok(!JSON.stringify(checks).includes("SENTINEL"));
    return checks.filter(({ check }) => check === "mcp-entry").map(({ status, message }) => [status, message]);
  };
  const server = (env_vars: unknown, vars: object | null = null, name = "agent_mcp", command = "agent-mcp") =>
    ({ name, transport: { type: "stdio", command, args: ["serve"], env: vars, env_vars } });
  const xdg = ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"];
  const lacks = (...names: string[]) => [["warn", `the agent-mcp entry in Codex's config lacks env_vars: ${names.join(", ")}`]];

  assert.deepEqual(await entry([server(["AGENT_MCP_DEPTH", ...xdg])]), lacks("AGENT_MCP_CONFIG"));
  assert.deepEqual(await entry([server(["AGENT_MCP_DEPTH"], { AGENT_MCP_CONFIG: "/SENTINEL" })]), lacks(...xdg));
  assert.deepEqual(await entry([server(undefined)]), lacks("AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", ...xdg));
  // Codex also takes { name, source } in env_vars.
  assert.deepEqual(await entry([server(["AGENT_MCP_DEPTH", { name: "AGENT_MCP_CONFIG", source: "local" }, ...xdg])]),
    [["ok", "the agent-mcp entry in Codex's config passes the variables a nested server needs"]]);
  // An entry under another name counts by what it starts, not by a path that holds the text; a disabled one is not used.
  const started = (command: string, ...args: string[]) => ({ name: "other", transport: { type: "stdio", command, args, env: null, env_vars: [] } });
  for (const other of [started("node", "/src/agent-mcp/src/cli.ts", "serve"), started("npx", "-y", "agent-mcp", "serve"), started("nix", "run", "github:o/agent-mcp", "--", "serve")]) {
    assert.deepEqual(await entry([other]), lacks("AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", ...xdg));
  }
  const files = started("mcp-server-filesystem", "/src/GitHub/agent-mcp");
  assert.equal((await entry([server(["AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", ...xdg]), files]))[0]![0], "ok");
  for (const list of [[files], [{ ...server([]), enabled: false }]]) assert.deepEqual(await entry(list), []);
  // No entry of ours, or a listing that cannot be read: nothing to say.
  for (const list of [[], [server([], null, "docs", "other")], "SENTINEL broken", [{ name: "x" }]]) assert.deepEqual(await entry(list), []);
});

test("doctor does not wait for a Codex that ignores SIGTERM while it lists its MCP servers", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const binary = join(root, "codex");
  const listed = join(root, "listed");
  await writeFile(binary, `#!/bin/sh
case "$*" in
  --version) echo "codex-cli 0.178.0" ;;
  "login status") echo "Logged in using ChatGPT" ;;
  "mcp list --json") date +%s%3N > '${listed}'; trap '' TERM; exec sleep 25 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const config = configSchema.parse({ backends: { codex: { binary } } });
  await doctor({ config, adapters: backendAdapters(config), stateDir: join(root, "state"), backend: "codex", env });
  const took = Date.now() - Number(await readFile(listed, "utf8"));
  assert.ok(took < 15_000, `${took} ms`);
});

test("doctor does not wait for a login check that ignores SIGTERM (#244)", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-doctor-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const binary = join(root, "codex");
  const asked = join(root, "asked");
  await writeFile(binary, `#!/bin/sh
case "$*" in
  --version) echo "codex-cli 0.178.0" ;;
  "login status") trap '' TERM; date +%s%3N > '${asked}'; exec sleep 25 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const config = configSchema.parse({ backends: { codex: { binary } } });
  const checks = await doctor({ config, adapters: backendAdapters(config), stateDir: join(root, "state"), backend: "codex", env, loginTimeoutMs: 1_000 });
  const took = Date.now() - Number(await readFile(asked, "utf8"));
  assert.ok(took < 15_000, `${took} ms`);
  assert.equal(checks.find(({ check }) => check === "login")?.status, "warn", "no answer is not a login");
});
