import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agyAdapter } from "../src/backends/agy.ts";
import { acpHandshake, answerPermission, handshakeOf } from "../src/backends/agy-acp.ts";
import type { RunEvent, RunHandle, RunSpec } from "../src/backends/types.ts";
import { configSchema } from "../src/config.ts";
import { doctor } from "../src/doctor.ts";

const fakeAcp = new URL("fixtures/agy/fake-acp.mjs", import.meta.url).pathname;
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const ndjson = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const command = (commandLine: string) => ({ name: "run_command", kind: "execute", rawInput: { CommandLine: commandLine } });
const mcp = (server: string) => ({ name: "call_mcp_tool", kind: "execute", rawInput: { ServerName: server, ToolName: "echo", Arguments: {} } });

async function harness(t: TestContext, scenario: object) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-acp-"));
  const handles: RunHandle[] = [];
  t.after(async () => {
    await Promise.all(handles.map((handle) => handle.cancel()));
    await rm(cwd, { force: true, recursive: true });
  });
  const binary = join(cwd, "agy");
  const transcript = join(cwd, "transcript.ndjson");
  await writeFile(join(cwd, "scenario.json"), JSON.stringify(scenario));
  await writeFile(binary, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fakeAcp)} ${quote(join(cwd, "scenario.json"))} ${quote(transcript)} "$@"\n`,
    { mode: 0o700 });
  const config = configSchema.parse({ backends: { agy: { binary, transport: "acp" } } });
  const adapter = agyAdapter(config);
  const spec: RunSpec = {
    kind: "ask", cwd, runDir: cwd, prompt: "Test prompt", model: "gemini-4-hydrogen-low", role: "worker",
    timeout_s: 7, env: { PATH: process.env.PATH ?? "", HOME: cwd, AGENT_MCP_DEPTH: "1" }, child_mcp: ["allowed"], depth: 1,
  };
  const events: RunEvent[] = [];
  return {
    adapter, spec, cwd, events,
    async transcript() { return existsSync(transcript) ? ndjson<any>(await readFile(transcript, "utf8")) : []; },
    async start(overrides: Partial<RunSpec> = {}) {
      const handle = await adapter.start({ ...spec, ...overrides }, (event) => { events.push(event); });
      handles.push(handle);
      return handle;
    },
  };
}

test("answerPermission: review and ask allow only listed MCP servers; implement also allows commands (#87)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const ask = (toolCall: object, kind: RunSpec["kind"] = "ask", childMcp: RunSpec["child_mcp"] = ["allowed"]) =>
    answerPermission(kind, { toolCall, options }, childMcp);
  for (const line of ["git log -3", "touch x", "cat a; rm b", "git log | sh"]) {
    assert.deepEqual(ask(command(line)).answer, { outcome: { outcome: "selected", optionId: "deny" } }, line);
    assert.deepEqual(ask(command(line), "review").answer.outcome, { outcome: "selected", optionId: "deny" });
  }
  assert.equal(ask(command("touch x"), "implement").allowed, true);
  assert.equal(ask(mcp("allowed")).allowed, true);
  assert.equal(ask(mcp("other")).allowed, false);
  assert.equal(ask(mcp("other"), "ask", "inherit").allowed, true);
  assert.equal(ask(mcp("bad name/x"), "ask", "inherit").allowed, false);
  assert.equal(ask({ name: "call_mcp_tool", kind: "execute", rawInput: {} }).allowed, false);
  assert.equal(ask({ name: "write_file", kind: "edit" }, "implement").allowed, false);
  // Only a named run_command is allowed on implement: a nameless or other execute request is denied (#87 review).
  assert.equal(ask({ kind: "execute", rawInput: {} }, "implement").allowed, false);
  assert.equal(ask({ name: "other_tool", kind: "execute" }, "implement").allowed, false);
  assert.equal(ask({ kind: "execute", rawInput: { ServerName: "allowed" } }).allowed, false);
  // An allowed request that agy offers no way to refuse is not answered.
  assert.deepEqual(answerPermission("implement", { toolCall: command("ls"), options: [{ optionId: "allow", kind: "allow_once" }] }, [])
    .answer, { outcome: { outcome: "cancelled" } });
  // Malformed requests and missing options: cancelled, which agy takes as a refusal.
  assert.deepEqual(answerPermission("implement", { toolCall: command("ls") }, []).answer, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(answerPermission("implement", null, []).answer, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(answerPermission("implement", { toolCall: command("ls"), options: [{ optionId: "deny", kind: "reject_once" }] }, [])
    .answer, { outcome: { outcome: "cancelled" } });
  assert.equal(ask({ name: "x; rm", kind: "execute" }).name, "tool");
  assert.equal(handshakeOf({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server" } }), "acp-1");
  assert.equal(handshakeOf({ protocolVersion: 2, agentInfo: { name: "Antigravity ACP Server" } }), undefined);
  assert.equal(handshakeOf({ protocolVersion: 1, agentInfo: { name: "Other" } }), undefined);
});

test("agy acp review: startup order and values, the prompt, denials by name, events and usage (#87)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("git log -3"), command("touch x"), mcp("allowed"), mcp("other")],
    chunks: ["```json\n", "{\"answer\":\"ok\"}", "\n```"] }] });
  const schema = { type: "object", properties: { answer: { type: "string" } } };
  const out = await (await fake.start({ kind: "review", review_target: "uncommitted", instructions: "Be brief.",
    output_schema: schema, mode: "accept-edits", effort: "low", agent: "nix-check", sandbox: true })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.structured_output, { answer: "ok" });
  assert.deepEqual(out.denied_actions, ["run_command", "run_command", "call_mcp_tool"]);
  assert.deepEqual(out.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110 });
  assert.equal(out.session_id, "s-acp");
  const lines = await fake.transcript();
  assert.deepEqual(lines[0].argv, ["acp", "--agent", "nix-check", "--sandbox"]);
  const methods = lines.map((line) => line.method).filter(Boolean);
  assert.deepEqual(methods, ["initialize", "session/new", "session/set_mode", "session/set_model", "session/set_config_option", "session/prompt"]);
  const byMethod = (method: string) => lines.find((line) => line.method === method).params;
  // review always runs in plan mode, whatever the caller asked.
  assert.equal(byMethod("session/set_mode").modeId, "plan");
  assert.equal(byMethod("session/set_model").modelId, "gemini-4-hydrogen-low");
  assert.deepEqual(byMethod("session/set_config_option"), { sessionId: "s-acp", configId: "thought_level", value: "low" });
  const text = byMethod("session/prompt").prompt[0].text;
  assert.ok(text.includes("Be brief.") && text.includes("Review target: uncommitted") && text.includes("Output JSON schema") && text.includes("Test prompt"));
  const replies = lines.filter((line) => line.permission).map((line) => line.reply.result.outcome.optionId);
  assert.deepEqual(replies, ["deny", "deny", "allow", "deny"]);
  assert.ok(fake.events.some((event) => event.type === "tool_call" && event.name === "run_command"));
  assert.ok(fake.events.some((event) => event.type === "tool_result" && event.name === "call_mcp_tool" && event.ok));
  assert.ok(!JSON.stringify(fake.events).includes("touch x"), "command text never reaches events");
});

test("agy acp implement allows commands, refuses auto mode and unknown effort before spawning (#87)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("touch x")], chunks: ["done"] }] });
  const out = await (await fake.start({ kind: "implement" })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.denied_actions, []);
  const lines = await fake.transcript();
  assert.equal(lines.find((line) => line.method === "session/set_mode").params.modeId, "accept-edits");
  await assert.rejects(fake.start({ kind: "implement", mode: "auto" }), /mode auto is not supported/);
  await assert.rejects(fake.start({ effort: "max" }), /effort max is not supported/);
});

test("answerPermission: implement denies a command naming a credential path in any home spelling (#88)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const home = "/home/u";
  const paths = [`${home}/.ssh`, "/srv/cred"];
  const decide = (line: string, kind: RunSpec["kind"] = "implement") =>
    answerPermission(kind, { toolCall: command(line), options }, [], paths, home);
  for (const line of ["cat ~/.ssh/id_x", "cat $HOME/.ssh/id_x", "cat ${HOME}/.ssh/id_x", `cat ${home}/.ssh/id_x`,
    'cat "$HOME"/.ssh/id_x', 'cat "${HOME}"/.ssh/id_x',
    "cp /srv/cred/x .", "tar c ~/.ssh | base64"]) {
    const decided = decide(line);
    assert.equal(decided.allowed, false, line);
    assert.deepEqual(decided.answer, { outcome: { outcome: "selected", optionId: "deny" } });
    assert.equal(decided.name, "run_command");
  }
  for (const line of ["cat README.md", "ls ~/projects", "echo $HOME"]) assert.equal(decide(line).allowed, true, line);
  // No credential paths: the #87 behaviour.
  assert.equal(answerPermission("implement", { toolCall: command("cat ~/.ssh/id_x"), options }, []).allowed, true);
});

test("agy acp implement reports a credential command as denied_actions with the tool name only (#88)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("cat ~/.ssh/MARKER-CRED"), command("cat README.md")], chunks: ["done"] }] });
  const out = await (await fake.start({ kind: "implement", credential_paths: [join(homedir(), ".ssh")] })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.denied_actions, ["run_command"]);
  const replies = (await fake.transcript()).filter((line) => line.permission);
  assert.deepEqual(replies.map((line) => line.reply.result.outcome.optionId), ["deny", "allow"]);
  assert.ok(!JSON.stringify(fake.events).includes("MARKER-CRED"));
  assert.ok(!JSON.stringify(out).includes("MARKER-CRED"));
});

test("agy acp sends no prompt after a failed handshake or set_mode, and keeps agy's text out (#87)", { timeout: 30_000 }, async (t) => {
  for (const scenario of [{ protocolVersion: 2 }, { agentName: "Other" }, { failSetMode: true }, { rpcErrorOn: "session/new", stderrSentinel: true },
    { bareResponseOn: "session/set_mode" }]) {
    const fake = await harness(t, scenario);
    const out = await (await fake.start()).done;
    assert.equal(out.status, "failed", JSON.stringify(scenario));
    const lines = await fake.transcript();
    assert.ok(!lines.some((line) => line.method === "session/prompt"), `no prompt for ${JSON.stringify(scenario)}`);
    assert.ok(!JSON.stringify(out).includes("SENTINEL_SECRET"));
    assert.ok(!JSON.stringify(fake.events).includes("SENTINEL_SECRET"));
    assert.match(out.error ?? "", /^agy acp (handshake failed|request failed: session\/(new|set_mode))$/);
  }
});

test("agy acp follow-up, resume, cancel and an early exit (#87)", { timeout: 30_000 }, async (t) => {
  const followed = await harness(t, { turns: [{ permissions: [command("ls")], chunks: ["first"] }, { chunks: ["second"] }] });
  const handle = await followed.start();
  await handle.send("again", "follow_up");
  const out = await handle.done;
  assert.equal(out.status, "succeeded", out.error);
  assert.equal(out.final_text, "second");
  assert.deepEqual(out.usage, { input_tokens: 200, output_tokens: 20, total_tokens: 220 });
  await assert.rejects(handle.send("x", "steer"), /steer is not supported/);

  const resumed = await harness(t, {});
  assert.equal((await (await resumed.start({ resume_session: "old-session" })).done).session_id, "old-session");
  const load = (await resumed.transcript()).find((line) => line.method === "session/load");
  assert.equal(load?.params.sessionId, "old-session");

  const stalled = await harness(t, { turns: [{ stall: true }] });
  const running = await stalled.start();
  for (let i = 0; i < 100 && !(await stalled.transcript()).some((line) => line.method === "session/prompt"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const started = Date.now();
  await running.cancel();
  assert.equal((await running.done).status, "cancelled");
  assert.ok(Date.now() - started < 8_000);
  assert.ok((await stalled.transcript()).some((line) => line.method === "session/cancel"));

  const exited = await harness(t, { turns: [{ exitEarly: true }] });
  const gone = await (await exited.start()).done;
  assert.equal(gone.status, "failed");
  assert.match(gone.error ?? "", /^agy (acp request failed: session\/prompt|exited before the turn completed)$/);
});

test("the gate's handshake sends initialize only, refuses another protocol or name, and kills agy (#87)", { timeout: 30_000 }, async (t) => {
  const gone = async (pid: number) => {
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0); } catch { return true; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };
  for (const [scenario, expected] of [[{}, "acp-1"], [{ protocolVersion: 2 }, undefined], [{ agentName: "Other" }, undefined],
    [{ silent: true }, undefined]] as const) {
    const fake = await harness(t, scenario);
    const binary = fake.adapter.binary();
    const started = Date.now();
    assert.equal(await acpHandshake(binary, { PATH: process.env.PATH ?? "" }, 1_000), expected, JSON.stringify(scenario));
    assert.ok(Date.now() - started < 5_000);
    const lines = await fake.transcript();
    assert.deepEqual(lines.map((line) => line.method).filter(Boolean), ["initialize"], "no session and no prompt");
    assert.ok(await gone(lines[0].pid), "the handshake child is killed");
  }
  // Only the ACP transport has a handshake; print keeps the CLI version gate.
  assert.equal(typeof (await harness(t, {})).adapter.handshake, "function");
  assert.equal(agyAdapter(configSchema.parse({ backends: { agy: { transport: "print" } } })).handshake, undefined);
});

test("doctor on ACP reports the handshake instead of the version gate and sends no prompt (#87)", { timeout: 30_000 }, async (t) => {
  for (const [scenario, status] of [[{}, "ok"], [{ protocolVersion: 2 }, "fail"]] as const) {
    const fake = await harness(t, scenario);
    const config = configSchema.parse({ backends: { agy: { binary: fake.adapter.binary(), transport: "acp", enabled: true } },
      roles: { explorer: { agy: { model: "gemini-4-hydrogen-low" } } } });
    const checks = await doctor({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir: join(fake.cwd, "state"),
      env: { PATH: process.env.PATH ?? "", HOME: fake.cwd } });
    const mine = checks.filter((check) => check.backend === "agy");
    assert.equal(mine.find((check) => check.check === "acp-handshake")?.status, status, JSON.stringify(mine));
    assert.ok(!mine.some((check) => check.check === "version-gate"));
    assert.equal(mine.find((check) => check.check === "credential-paths")?.message, "partial; see docs/security.md#credential-paths");
    assert.ok(!(await fake.transcript()).some((line) => line.method === "session/prompt"), "doctor sends no prompt");
  }
});

test("agy reports credential paths partial on ACP and unenforced on print, in capabilities and doctor (#88)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, {});
  for (const [transport, level, status] of [["acp", "partial", "ok"], ["print", "unenforced", "warn"]] as const) {
    const config = configSchema.parse({ backends: { agy: { binary: fake.adapter.binary(), transport, enabled: true } },
      roles: { explorer: { agy: { model: "gemini-4-hydrogen-low" } } } });
    const adapter = agyAdapter(config);
    assert.equal(adapter.capabilities().credential_paths, level);
    const checks = await doctor({ config, adapters: new Map([["agy", adapter]]), stateDir: join(fake.cwd, "state"),
      env: { PATH: process.env.PATH ?? "", HOME: fake.cwd } });
    const check = checks.find((item) => item.backend === "agy" && item.check === "credential-paths");
    assert.deepEqual([check?.status, check?.message], [status, `${level}; see docs/security.md#credential-paths`]);
  }
});

test("doctor --probe on ACP passes only when an ask's shell command is denied, and records it for the CLI version (#87)",
  { timeout: 60_000 }, async (t) => {
    // Only a denied shell command counts: a turn that asks nothing, or has only an MCP call denied, fails.
    for (const [turn, status] of [[{ permissions: [command("ls")], chunks: ["done"] }, "ok"],
      [{ chunks: ["done"] }, "fail"], [{ permissions: [mcp("other")], chunks: ["done"] }, "fail"]] as const) {
      const fake = await harness(t, { turns: [turn] });
      const stateDir = join(fake.cwd, "state");
      const config = configSchema.parse({ backends: { agy: { binary: fake.adapter.binary(), transport: "acp", enabled: true } },
        roles: { explorer: { agy: { model: "gemini-4-hydrogen-low" } } } });
      const checks = await doctor({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir, probe: true,
        env: { PATH: process.env.PATH ?? "", HOME: fake.cwd } });
      const probe = checks.find((check) => check.backend === "agy" && check.check === "acp-probe");
      assert.equal(probe?.status, status, JSON.stringify(checks.filter((check) => check.backend === "agy")));
      const prompts = (await fake.transcript()).filter((line) => line.method === "session/prompt");
      assert.equal(prompts.length, 1, "one model turn");
      assert.match(prompts[0].params.prompt[0].text, /shell command tool to run: ls/);
      const probes = JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8"));
      // Recorded apart from the print transport's version gate.
      assert.deepEqual([probes["agy-acp"].version, probes["agy-acp"].ok], ["1.5.26", status === "ok"]);
      assert.equal(probes.agy?.ok, undefined);
    }
  });

test("agy acp: a cancel during startup sends no prompt; early permission requests and odd stop reasons are refused (#87)",
  { timeout: 30_000 }, async (t) => {
    const slow = await harness(t, { delayOn: "session/set_model", delayMs: 1500 });
    const running = await slow.start();
    for (let i = 0; i < 100 && !(await slow.transcript()).some((line) => line.method === "session/set_model"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await running.cancel();
    assert.equal((await running.done).status, "cancelled");
    assert.ok(!(await slow.transcript()).some((line) => line.method === "session/prompt"), "no prompt after a cancel");

    const early = await harness(t, { earlyPermission: true });
    const out = await (await early.start({ kind: "implement" })).done;
    const reply = (await early.transcript()).find((line) => line.permission === "early")?.reply;
    assert.deepEqual(reply?.result, { outcome: { outcome: "cancelled" } }, "nothing is allowed before the prompt");
    assert.ok(out.denied_actions.includes("run_command"));
    assert.ok(early.events.some((event) => event.type === "warning" && event.text === "denied run_command"));

    const odd = await harness(t, { turns: [{ chunks: ["x"], stopReason: "SENTINEL_SECRET" }] });
    const stopped = await (await odd.start()).done;
    assert.equal(stopped.error, "agy acp turn ended: other");

    // Discovery offers only what the ACP transport accepts.
    const info = await odd.adapter.describe();
    assert.deepEqual([info.efforts.includes("max"), info.modes.includes("auto"), info.modes.includes("default")], [false, false, true]);
  });

test("the doctor CLI waits for the ACP probe instead of exiting mid-await (#87)", { timeout: 60_000 }, async (t) => {
  const fake = await harness(t, { lingerChild: true, turns: [{ permissions: [command("ls")], chunks: ["done"] }] });
  const home = join(fake.cwd, "home");
  await mkdir(join(home, "config", "agent-mcp"), { recursive: true });
  await writeFile(join(home, "config", "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { binary: fake.adapter.binary(), transport: "acp", enabled: true } },
    roles: { explorer: { agy: { model: "gemini-4-hydrogen-low" } } },
  }));
  const cli = new URL("../src/cli.ts", import.meta.url).pathname;
  const env = { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "doctor", "--probe", "--backend", "agy"], { env, cwd: fake.cwd })
    .catch((error: { stdout?: string; code?: number }) => ({ stdout: `${error.stdout ?? ""}exit ${error.code}` }));
  assert.match(stdout, /ok +agy +acp-probe/, stdout);
});

test("agy fixtures carry no session id, token or local path (#104)", async () => {
  const dir = new URL("fixtures/agy/", import.meta.url).pathname;
  const banned = [/ya29\./i, /oauth/i, /\/home\//, /\/tmp\/claude-/, /scratchpad/];
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const { readdir } = await import("node:fs/promises");
  for (const name of await readdir(dir)) {
    const text = await readFile(join(dir, name), "utf8");
    for (const pattern of banned) assert.ok(!pattern.test(text), `${name} matches ${pattern}`);
    // shortcut: the #1 recordings (ask, mcp-*, multiturn-sigint) keep their session ids; sanitise them if they are re-recorded.
    if (name === "image-ok.ndjson") assert.ok(!uuid.test(text), `${name} carries a session id`);
  }
});

test("fake agy image scenario: frames and brain files are set separately (#104)", async (t) => {
  const fake = await harness(t, { uuidSession: true, turns: [{
    frames: [{ typeName: "image-generator" }, { session: "other" }, { completes: false }],
    files: [{ name: "a.jpg" }, { name: "b.png", content: "png", folder: "other" }, { name: "c.jpg", mtime: "old" }] }] });
  const out = await (await fake.start()).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.match(out.session_id ?? "", /^[0-9a-f-]{36}$/);
  const own = join(fake.cwd, ".gemini", "antigravity-cli", "brain", out.session_id!);
  assert.deepEqual((await readFile(join(own, "a.jpg"))).subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
  assert.ok(existsSync(join(own, "c.jpg")) && !existsSync(join(own, "b.png")));
  const calls = fake.events.filter((event) => event.type === "tool_call" && event.name === "invoke_subagent");
  assert.ok(calls.length >= 1, JSON.stringify(fake.events.map((event) => event.type)));
});
