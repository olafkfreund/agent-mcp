import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { leanParts } from "../src/backends/claude.ts";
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
