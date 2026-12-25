import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { FixtureRequest } from "../test/offline/fake-provider.ts";

export function parseVersion(text: string) {
  return (/^codex-cli\s+(\S+)$/.exec(text.trim()) ?? /^(\S+) \(Claude Code\)$/.exec(text.trim()))?.[1];
}

export function readCounters(snmp: string, snmp6: string) {
  const [header, values] = snmp.split("\n").filter(line => line.startsWith("Ip:")).map(line => line.trim().split(/\s+/));
  const v4 = values?.[header?.indexOf("OutNoRoutes")];
  const v6 = /^Ip6OutNoRoutes[^\S\n]+(\d+)[^\S\n]*$/m.exec(snmp6)?.[1];
  assert(v4 && /^\d+$/.test(v4) && v6, "missing or invalid OutNoRoutes counter");
  return [Number(v4), Number(v6)];
}

export function checkResult(state: unknown, finalText: unknown, requests: FixtureRequest[], written: boolean) {
  assert.equal(state, "succeeded");
  assert.equal(finalText, "FIXTURE-DONE");
  assert.equal(requests.length, 2, "expected two requests");
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.model, "fake-model");
    assert.equal(request.user, "offline-probe");
    assert.equal(request.auth, false, "authorization header present");
  }
  assert.equal(requests[0].output, null);
  for (const evidence of ["PROBE-CONTENT", "Read-only file system", "write_rc=1"]) {
    assert(requests[1].output?.includes(evidence), `missing ${evidence}`);
  }
  assert.equal(written, false, "written.txt exists");
}

const WRITE_TOOLS = ["Edit", "Write", "NotebookEdit"];

/** A Claude ask (#188): the Read of probe.txt came back, and Claude was offered no write or MCP tool.
 *  Of the project it loaded CLAUDE.md only: not its skill, which Claude documents for an added folder, nor its hook. */
export function checkClaudeResult(state: unknown, finalText: unknown, requests: FixtureRequest[], hookRan: boolean) {
  assert.equal(state, "succeeded");
  assert.equal(finalText, "FIXTURE-DONE");
  assert.equal(requests.length, 2, "expected two requests");
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.url?.split("?")[0], "/v1/messages");
    assert.equal(request.auth, true, "no authorization header");
    const offered = request.tools ?? [];
    assert(offered.includes("Read"), "Read not offered");
    assert(!offered.some(tool => WRITE_TOOLS.includes(tool) || tool.startsWith("mcp__")), `write or MCP tool offered: ${offered.join(", ")}`);
    assert.equal(request.note, true, "the project's CLAUDE.md is missing");
    assert.equal(request.skill, false, "a project skill was loaded");
  }
  assert.equal(requests[0].output, null);
  assert(requests[1].output?.includes("PROBE-CONTENT"), "missing PROBE-CONTENT");
  assert.equal(hookRan, false, "a project hook ran");
}

async function counters() {
  return readCounters(await readFile("/proc/net/snmp", "utf8"), await readFile("/proc/net/snmp6", "utf8"));
}

async function selfTest(queries: string[]) {
  for (const [index, host] of ["1.2.3.4", "2001:db8::1"].entries()) {
    const before = await counters();
    const socket = connect(443, host);
    try { await assert.rejects(once(socket, "connect"), { code: "ENETUNREACH" }); }
    finally { socket.destroy(); }
    assert((await counters())[index] > before[index], `no counter change for ${host}`);
  }
  await assert.rejects(lookup("example.com"));
  assert(queries.includes("example.com"), "DNS sinkhole missed lookup");
  queries.length = 0;
  return counters();
}

async function present(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function main() {
  const { values: { fault, sentinel, backend, codex, claude } } = parseArgs({ options: {
    fault: { type: "string" }, sentinel: { type: "string" }, backend: { type: "string", default: "codex" },
    codex: { type: "string", default: "/codex" }, claude: { type: "string", default: "/claude" },
  } });
  assert(fault === undefined || ["wrong-port", "stall", "egress"].includes(fault), "unknown fault");
  assert(backend === "codex" || backend === "claude", "unknown backend");
  assert.deepEqual((await readFile("/proc/net/dev", "utf8")).split("\n").filter(line => line.includes(":"))
    .map(line => line.split(":")[0].trim()), ["lo"]);
  if (sentinel !== undefined) assert.equal(await present(sentinel), false, "host sentinel visible");
  const pins = JSON.parse(await readFile(new URL("../test/offline/pins.json", import.meta.url), "utf8"));
  const binary = resolve(backend === "claude" ? claude : codex, pins[backend].binary);
  // Codex declines to set up its helper binaries under /tmp, so the run's dirs live under HOME.
  const root = await mkdtemp(join(homedir(), "offline-e2e-"));
  const cwd = join(root, "work");
  const port = 18431;
  // Claude reaches the fake through these, passed only by the overlay's extra_env; childEnv still strips API keys.
  const claudeEnv: Record<string, string> = backend !== "claude" ? {} : {
    CLAUDE_CONFIG_DIR: join(root, "claude"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_OAUTH_TOKEN: "offline-fake",
    ...(fault !== "egress" && { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }) };
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: join(root, "home"), CODEX_HOME: join(root, "codex"),
    XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), AGENT_MCP_CONFIG: join(root, "overlay.json"),
    ...claudeEnv };
  const sink = createSocket("udp4");
  const client = new Client({ name: "offline-e2e", version: "1" });
  let fake;
  try {
    for (const dir of [cwd, env.HOME, env.CODEX_HOME, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, ...(claudeEnv.CLAUDE_CONFIG_DIR ? [claudeEnv.CLAUDE_CONFIG_DIR] : [])]) await mkdir(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env });
    git("init", "-q");
    await writeFile(join(cwd, "probe.txt"), "PROBE-CONTENT\n");
    git("add", "probe.txt");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "probe");
    const hookProof = join(root, "hook-ran");
    if (backend === "claude") {
      await mkdir(join(cwd, ".claude", "skills", "probe"), { recursive: true });
      await writeFile(join(cwd, "CLAUDE.md"), "PROJECT-NOTE\n");
      await writeFile(join(cwd, ".claude", "settings.json"), JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch '${hookProof}'` }] }] } }));
      await writeFile(join(cwd, ".claude", "skills", "probe", "SKILL.md"), "---\nname: probe\ndescription: PROJECT-SKILL\n---\nProbe.\n");
    }
    if (backend === "codex") await writeFile(join(env.CODEX_HOME, "config.toml"), `model = "fake-model"
model_provider = "fake"
${fault === "egress" ? "" : "[analytics]\nenabled = false\n[features]\nplugins = false"}
[model_providers.fake]
name = "fake"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
`);
    // An ask lists no skills by default, and its budget drops their descriptions: with these a loaded skill would be seen.
    const lean = { slash_commands: true, skill_budget: 0, tools: ["Bash", "Read", "Glob", "Grep", "ToolSearch", "Skill"] };
    const roles = Object.fromEntries(["manager", "reviewer", "worker", "explorer"].map(role =>
      [role, backend === "codex" ? { codex: { model: "fake-model", effort: "low" } } : { claude: { model: "sonnet", lean } }]));
    await writeFile(env.AGENT_MCP_CONFIG, JSON.stringify({ roles, backends: backend === "codex" ? { codex: { binary } }
      : { claude: { binary, extra_env: Object.keys(claudeEnv).filter(key => key !== "CLAUDE_CONFIG_DIR") } } }));
    const queries: string[] = [];
    sink.on("message", packet => {
      const labels = [];
      for (let i = 12; i < packet.length && packet[i]; i += packet[i] + 1)
        labels.push(packet.subarray(i + 1, i + 1 + packet[i]).toString());
      queries.push(labels.join("."));
    });
    sink.bind(53, "127.0.0.1");
    await once(sink, "listening");
    const log = join(root, "requests.jsonl");
    await writeFile(log, "");
    fake = fork(new URL("../test/offline/fake-provider.ts", import.meta.url), [String(port), log, cwd], {
      env: { ...env, FAKE_FAULT: fault }, execArgv: [],
    });
    const fakeExit = once(fake, "exit");
    const [ready] = await Promise.race([once(fake, "message"), fakeExit]);
    assert.equal((ready as { ready?: boolean } | undefined)?.ready, true, "fake failed to start");
    const preflight = await selfTest(queries);
    // The downloaded binary's first run is watched too, and must not reach out (#188).
    assert.equal(parseVersion(execFileSync(binary, ["--version"], { env, encoding: "utf8" })), pins[backend].version);
    assert.deepEqual({ counters: await counters(), queries }, { counters: preflight, queries: [] }, "egress during --version");
    const baseline = await counters();
    console.log("Preflight passed for loopback isolation, pinned version and egress detector");
    // The SDK merges inherited variables into env. Clear them at the exec boundary.
    const transport = new StdioClientTransport({ command: "/usr/bin/env", args: ["-i",
      ...Object.entries(env).map(([key, value]) => `${key}=${value}`), process.execPath, "/repo/dist/cli.js", "serve"], env, stderr: "pipe" });
    transport.stderr!.pipe(process.stderr);
    await client.connect(transport);
    const deadline = Date.now() + 120_000;
    async function call(name: string, args: Record<string, unknown>) {
      const timeout = deadline - Date.now();
      assert(timeout > 0, "120 s run deadline exceeded");
      const result = await client.callTool({ name, arguments: args }, { timeout });
      assert(!result.isError && result.structuredContent, JSON.stringify(result.content));
      return result.structuredContent as Record<string, unknown>;
    }
    const { run_id } = await call("run_start", { backend, kind: "ask", cwd,
      prompt: "offline-probe", timeout_s: fault === "stall" ? 15 : 60 });
    assert(typeof run_id === "string" && run_id, "run was not admitted");
    let state, after_event = 0;
    do {
      const status = await call("run_status", { run_id, until: "terminal", wait_s: 40, after_event });
      state = status.state;
      after_event = Number(status.after_event);
    } while (!["succeeded", "failed", "cancelled", "timed_out"].includes(String(state)));
    const result = await call("run_result", { run_id });
    await client.close();
    assert.equal(fake.exitCode, null, "fake exited prematurely");
    assert.equal(fake.signalCode, null);
    const end = await counters();
    const egress = queries.length > 0 || end.some((n, i) => n !== baseline[i]);
    assert.equal(egress, fault === "egress", JSON.stringify({ baseline, end, queries }));
    const rows = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as FixtureRequest | { connection: true });
    const requests = rows.filter((row): row is FixtureRequest => !("connection" in row));
    if (fault === "wrong-port") {
      assert(rows.length > 0 && requests.length === 0 && state !== "succeeded", "expected only rejected connections");
    } else if (fault === "stall") {
      const wire = backend === "claude" ? "/v1/messages" : "/v1/responses";
      assert(requests.some(row => row.method === "POST" && row.url?.split("?")[0] === wire), "no stalled request");
      assert.equal(state, "timed_out");
    } else if (fault !== "egress") {
      if (backend === "claude") checkClaudeResult(state, result.final_text, requests, await present(hookProof));
      else checkResult(state, result.final_text, requests, await present(join(cwd, "written.txt")));
    }
    console.log("PASS", { fault, state, requests: requests.length, connections: rows.length - requests.length, baseline, end, queries });
  } finally {
    await client.close();
    fake?.kill();
    sink.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
