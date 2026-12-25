import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
