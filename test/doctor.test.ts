import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { leanParts } from "../src/backends/claude.ts";
import { configSchema } from "../src/config.ts";
import { doctor } from "../src/doctor.ts";
import { backendAdapters } from "../src/server.ts";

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
