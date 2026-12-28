import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { test, type TestContext } from "node:test";
import { agyAdapter } from "../src/backends/agy.ts";
import { acpHandshake, answerPermission, firstPrompt, handshakeOf, openImageSource, settingsFingerprint } from "../src/backends/agy-acp.ts";
import { UnsupportedError, type RunEvent, type RunHandle, type RunSpec } from "../src/backends/types.ts";
import { configSchema } from "../src/config.ts";
import { RunManager } from "../src/runs.ts";
import type { RunResult } from "../src/run-schemas.ts";
import { git, verdict } from "../src/policy.ts";
import { processIdentity } from "../src/owner.ts";
import { stopGroup } from "../src/process-group.ts";
import { doctor } from "../src/doctor.ts";
import { ACP_PROBE_KEY, recordProbe } from "../src/probes.ts";

const fakeAcp = new URL("fixtures/agy/fake-acp.mjs", import.meta.url).pathname;
const noShellNote = "agent-mcp: this run is read-only and has no shell. Do not run any command (run_command, git, npm or any " +
  "other): every command is denied, and one denied command fails the whole run. Work only from file reads and " +
  "the MCP tools you are allowed. If the prompt names a review target or a git range, review the files and any " +
  "diff the prompt gives; do not try to run git to see it.";
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const ndjson = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const command = (commandLine: string) => ({ name: "run_command", kind: "execute", rawInput: { CommandLine: commandLine } });

test("command guard checks relative fixture paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-guard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "work"));
  await mkdir(join(root, "private folder"));
  await symlink(join(root, "private folder"), join(root, "work", "alias"));
  const decide = (line: string, Cwd?: string) => answerPermission("implement", {
    toolCall: { ...command(line), rawInput: { CommandLine: line, Cwd } }, options: [{ kind: "allow_once", optionId: "a" }, { kind: "reject_once", optionId: "r" }],
  }, [], [root + "/private folder"], root, undefined, [], undefined, false, root + "/work").allowed;
  for (const line of ["inspect '../private folder/file'", "build>../private\\ folder/log", "inspect --input='../private folder/file'"]) {
    assert.equal(decide(line), false);
  }
  assert.equal(decide("build", "../private folder"), false);
  assert.equal(decide("inspect alias/new-file"), false);
  assert.equal(decide("build && test --input=../fixtures/data"), true);
  // The command's own HOME decides what ~ means, not the server's.
  const ownHome = (line: string) => answerPermission("implement", {
    toolCall: command(line), options: [{ kind: "allow_once", optionId: "a" }, { kind: "reject_once", optionId: "r" }],
  }, [], [root + "/private folder"], "/elsewhere", undefined, [], root, false, root + "/work").allowed;
  for (const line of ["inspect ~/.gemini/./config/hooks.json", "inspect $HOME/.gemini/config/../config/hooks.json",
    "inspect ~/'private folder'/file", "sh -c 'inspect \"$HOME/private folder/file\"'"]) {
    assert.equal(ownHome(line), false, line);
  }
  assert.equal(ownHome("inspect ~/work/file"), true);
  // These answers come from the walk to the nearest real parent; the long ones are over PATH_MAX and still resolve.
  for (const path of ["alias//new/deep/file", "alias/a/b/", "'../private folder/a/b/'", "alias/" + "new/".repeat(3_000) + "file",
    "./".repeat(3_000) + "alias/file", "alias/" + "./".repeat(3_000) + "file"]) {
    assert.equal(decide("inspect " + path), false, path.slice(0, 40));
  }
  assert.equal(decide("inspect " + "./".repeat(3_000) + "plain/file"), true);
  const started = performance.now();
  assert.equal(decide("inspect " + "x/".repeat(30_000)), true);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2_000, `the guard took ${Math.round(elapsed)} ms`);
  // A whole script is one word, longer than any path can be.
  assert.equal(decide(`node -e '${"let a = 1; ".repeat(1_000)}'`), true);
  assert.equal(decide(`node -e '${"x/".repeat(3_000)}'`), true);
  assert.equal(decide(`inspect '../private folder/${"x".repeat(5_000)}'`), false);
});
const mcp = (server: string, tool: unknown = "echo", extra: object = {}) => ({
  name: "call_mcp_tool", kind: "execute",
  rawInput: { ServerName: server, ToolName: tool, Arguments: {} }, ...extra,
});
const mcpNoTool = (server: string, extra: object = {}) => ({
  name: "call_mcp_tool", kind: "execute",
  rawInput: { ServerName: server, Arguments: {} }, ...extra,
});

for (const [label, name, childMcp, reason] of [
  ["allowed", "mcp_foo_get_info", ["foo"], undefined],
  ["tool rule", "mcp_foo_delete", ["foo"], "tool_rule"],
  ["inherited rule", "mcp_foo_delete", "inherit", "tool_rule"],
  ["ambiguous", "mcp_foo_bar_baz", ["foo"], "server_not_allowed"],
  ["unlisted", "mcp_other_get_info", "inherit", "server_not_allowed"],
  ["header", "mcp_NAME_get_info", "inherit", "server_not_allowed"],
  ["list failed", "mcp_foo_get_info", ["foo"], "server_not_allowed"],
] as const) {
  test(`eager MCP permission (#144) ${label}`, async (t) => {
    const fake = await harness(t, { mcpList: ["foo", "foo_bar"], mcpListFails: label === "list failed",
      turns: [{ permissions: [{ name, kind: "other", rawInput: { toolSummary: "summary" }, bareUpdate: true }] }] });
    await (await fake.start({ child_mcp: childMcp === "inherit" ? childMcp : [...childMcp],
      child_mcp_tools: { foo: { block: ["delete"] } } })).done;
    const reply = (await fake.transcript()).find(line => line.permission === name)?.reply;
    assert.equal(reply?.result?.outcome?.optionId, reason ? "deny" : "allow");
    assert.deepEqual(fake.events.filter(e => e.type === "permission_denied").map(e => e.reason), reason ? [reason] : []);
    const eventName = reason === "server_not_allowed" ? name : reason ? "foo/delete" : "foo/get_info";
    for (const type of ["tool_call", "tool_result"] as const) {
      assert.ok(fake.events.some(e => e.type === type && e.name === eventName));
    }
  });
}

test("agy acp warns once when MCP discovery fails and the run may use a server", async (t) => {
  for (const [child_mcp, mcpListFails, warnings] of [[["allowed"], true, 1], ["inherit", true, 1], [[], true, 0], [["allowed"], false, 0]] as const) {
    const fake = await harness(t, { mcpListFails });
    const out = await (await fake.start({ child_mcp: child_mcp === "inherit" ? child_mcp : [...child_mcp] })).done;
    assert.equal(out.status, "succeeded", out.error);
    assert.deepEqual(fake.events.flatMap(e => e.type === "warning" ? [e.text] : []), Array(warnings).fill("mcp_discovery_failed"),
      JSON.stringify([child_mcp, mcpListFails]));
  }
});

test("eager MCP permission (#144) allows a server listed both globally and in the workspace", async (t) => {
  const name = "mcp_foo_get_info";
  const fake = await harness(t, { mcpList: ["foo"],
    turns: [{ permissions: [{ name, kind: "other", rawInput: { toolSummary: "summary" }, bareUpdate: true }] }] });
  await mkdir(join(fake.cwd, ".agents"), { recursive: true });
  await writeFile(join(fake.cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { foo: {} } }));
  await (await fake.start({ child_mcp: ["foo"] })).done;
  assert.equal((await fake.transcript()).find(line => line.permission === name)?.reply?.result?.outcome?.optionId, "allow");
});

test("eager MCP permission (#144) counts workspace servers that agy mcp list omits", async (t) => {
  const name = "mcp_foo_bar_baz";
  const fake = await harness(t, { mcpList: ["foo"],
    turns: [{ permissions: [{ name, kind: "other", rawInput: { toolSummary: "summary" }, bareUpdate: true }] }] });
  await mkdir(join(fake.cwd, ".agents"), { recursive: true });
  await writeFile(join(fake.cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { foo_bar: {} } }));
  await (await fake.start({ child_mcp: ["foo"] })).done;
  const reply = (await fake.transcript()).find(line => line.permission === name)?.reply;
  assert.equal(reply?.result?.outcome?.optionId, "deny");
  assert.deepEqual(fake.events.filter(e => e.type === "permission_denied").map(e => e.reason), ["server_not_allowed"]);
});

test("resource policy stop (#144) with an output schema gives no JSON warning", { timeout: 5_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ resource: { name: "list_resources", server: "other" }, stall: true }] });
  const out = await (await fake.start({ child_mcp: ["allowed"], output_schema: { type: "object" } })).done;
  assert.deepEqual(out.denied_actions, ["list_resources"]);
  assert.ok(!fake.events.some(e => e.type === "warning" && /not valid JSON/.test(e.text)), JSON.stringify(fake.events));
});

for (const [name, server] of [["list_resources", "other"], ["read_resource", "other"], ["list_resources", undefined],
  ["read_resource", "bad/name"]] as const) {
  test(`resource policy stop (#144) ${name} ${server}`, { timeout: 5_000 }, async (t) => {
    const fake = await harness(t, { turns: [{ resource: { name, server }, stall: true }] });
    const handle = await fake.start({ child_mcp: server === "other" ? ["allowed"] : "inherit" });
    await handle.send("queued turn", "follow_up");
    const out = await handle.done;
    const snapshot = { workspace_unverified: true } as const;
    const result = verdict(snapshot, snapshot, out, "ask");
    assert.deepEqual([result.status, result.reason], ["failed", "denied_actions"]);
    assert.deepEqual(out.denied_actions, [name]);
    assert.deepEqual(fake.events.filter(e => e.type === "permission_denied").map(e => e.reason), ["server_not_allowed"]);
    const lines = await fake.transcript();
    assert.equal(lines.filter(m => m.method === "session/cancel").length, 1);
    assert.equal(lines.filter(m => m.method === "session/prompt").length, 1);
  });
}

for (const [kind, name] of [["ask", "swarm"], ["ask", "run_workflow"], ["ask", "invoke_subagent"],
  ["implement", "invoke_subagent"]] as const) {
  test(`delegation policy stop (#145) on ${kind} ${name}`, { timeout: 5_000 }, async t => {
    const turn = kind === "ask" ? { resource: { name }, stall: true } : { frames: [{ typeName: "research" }] };
    const fake = await harness(t, { turns: [turn] });
    const handle = await fake.start({ kind });
    await handle.send("queued turn", "follow_up");
    const out = await handle.done;
    const snapshot = { workspace_unverified: true } as const;
    const result = verdict(snapshot, snapshot, out, kind);
    assert.deepEqual([result.status, result.reason], ["failed", "denied_actions"]);
    assert.deepEqual(out.denied_actions, [name]);
    assert.deepEqual(fake.events.filter(e => e.type === "permission_denied").map(e => e.reason), ["delegation"]);
    const lines = await fake.transcript();
    assert.equal(lines.filter(m => m.method === "session/cancel").length, 1);
    assert.equal(lines.filter(m => m.method === "session/prompt").length, 1);
  });
}

test("allowed and foreign delegation frames (#145) let the turn finish", async t => {
  for (const otherSession of [false, true]) {
    const fake = await harness(t, { turns: [{ resource: { name: "swarm", otherSession }, chunks: ["ok"] }] });
    const out = await (await fake.start({ allow_delegate: !otherSession })).done;
    assert.equal(out.status, "succeeded");
    assert.deepEqual(out.denied_actions, []);
  }
});

test("delegating implement run allows a subagent permission request (#145)", async t => {
  const name = "invoke_subagent";
  const fake = await harness(t, { turns: [{ permissions: [{ name, kind: "other" }] }] });
  const out = await (await fake.start({ kind: "implement", allow_delegate: true })).done;
  assert.equal((await fake.transcript()).find(m => m.permission === name)?.reply.result.outcome.optionId, "allow");
  assert.deepEqual(out.denied_actions, []);
});

test("allowed, inherited, foreign and replayed resource frames (#144)", async (t) => {
  for (const [server, childMcp, otherSession] of [["allowed", ["allowed"], false], ["other", "inherit", false],
    ["other", [], true]] as const) {
    const fake = await harness(t, { loadResource: { name: "list_resources", server: "other" },
      turns: [{ resource: { name: "read_resource", server, otherSession }, chunks: ["ok"] }] });
    const out = await (await fake.start({ resume_session: "old", child_mcp: childMcp === "inherit" ? childMcp : [...childMcp] })).done;
    assert.equal(out.status, "succeeded");
    assert.deepEqual(out.denied_actions, []);
    assert.ok(!(await fake.transcript()).some(m => m.method === "session/cancel"));
  }
});

test("only slash follow-ups receive the literal message prefix (#144)", async (t) => {
  const fake = await harness(t, {});
  const handle = await fake.start({ kind: "implement", prompt: "/first" });
  await handle.send("  /help", "follow_up");
  await handle.send("ordinary", "follow_up");
  await handle.done;
  assert.deepEqual((await fake.transcript()).filter(m => m.method === "session/prompt").map(m => m.params.prompt[0].text),
    ["/first", "agent-mcp: the next line is a message, not a command.\n  /help", "ordinary"]);
});

async function harness(t: TestContext, scenario: object, policy?: { transient_errors: string[] }) {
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
  const config = configSchema.parse({ backends: { agy: { binary, transport: "acp" } }, ...(policy && { policy }) });
  const adapter = agyAdapter(config);
  const spec: RunSpec = {
    kind: "ask", cwd, runDir: cwd, prompt: "Test prompt", model: "gemini-4-hydrogen-low", role: "worker",
    timeout_s: 7, env: { PATH: process.env.PATH ?? "", HOME: cwd, AGENT_MCP_DEPTH: "1" }, child_mcp: ["allowed"], depth: 1,
  };
  const events: RunEvent[] = [];
  return {
    adapter, spec, cwd, events,
    async transcript() { return existsSync(transcript) ? ndjson<any>(await readFile(transcript, "utf8")) : []; },
    async start(overrides: Partial<RunSpec> = {}, onEvent?: (event: RunEvent) => void) {
      const handle = await adapter.start({ ...spec, ...overrides }, (event) => { events.push(event); onEvent?.(event); });
      handles.push(handle);
      return handle;
    },
  };
}

test("a record the ACP handler cannot take fails the run, before and after its answer (#224)", { timeout: 20_000 }, async t => {
  for (const [turn, type] of [[{ chunks: ["done"] }, "message_delta"], [{ chunks: ["done"], latePermission: true }, "warning"]] as const) {
    const fake = await harness(t, { turns: [turn] });
    let thrown = false;
    const handle = await fake.start({}, (event) => {
      if (event.type !== type || thrown) return;
      thrown = true;
      throw new Error("SENTINEL transient");
    });
    const outcome = await handle.done;
    assert.deepEqual([outcome.status, outcome.error, outcome.diagnostic],
      ["failed", "backend_event_unhandled", "Error: SENTINEL transient"], type);
    assert.ok(outcome.session_id, type);
    assert.equal(outcome.session_id, handle.sessionId(), type);
    assert.equal(fake.events.filter((event) => event.type === "error" && event.text === "backend_event_unhandled").length, 1, type);
    assert.ok(!JSON.stringify(fake.events).includes("SENTINEL"), type);
    assert.equal(await handle.afterStop!(), undefined, type);
  }
});

for (const resume_session of [undefined, "old-session"]) {
  test(`read_dirs ACP session params (resume=${Boolean(resume_session)})`, async t => {
    for (const read_dirs of [undefined, ["/extra", "/more"]]) {
      const fake = await harness(t, {});
      assert.equal((await (await fake.start({ resume_session, read_dirs })).done).status, "succeeded");
      const method = resume_session ? "session/load" : "session/new";
      assert.deepEqual((await fake.transcript()).find(line => line.method === method)?.params,
        { cwd: fake.cwd, mcpServers: [], ...(resume_session && { sessionId: resume_session }),
          ...(read_dirs && { additionalDirectories: read_dirs }) });
    }
  });
}

test("read_dirs first prompt names the readable folders and the consequence for each kind", async t => {
  const { spec } = await harness(t, {});
  for (const kind of ["ask", "review", "implement"] as const) {
    const read_dirs = ["/extra", "/more"];
    const plain = firstPrompt({ ...spec, kind });
    const prompt = firstPrompt({ ...spec, kind, read_dirs });
    const line = prompt.split("\n").find(text => text.includes(spec.cwd));
    assert.ok(line && read_dirs.every(path => line.includes(path)));
    assert.match(line, /reads elsewhere.*denied.*fail/i);
    assert.ok(!plain.includes(spec.cwd));
  }
});

test("read_dirs omitted still denies a read permission request and fails the run", async t => {
  const fake = await harness(t, { turns: [{ permissions: [{ name: "read_file", kind: "read" }] }] });
  const out = await (await fake.start()).done;
  assert.equal((await fake.transcript()).find(line => line.permission === "read_file")?.reply.result.outcome.optionId, "deny");
  const snapshot = { workspace_unverified: true } as const;
  assert.equal(verdict(snapshot, snapshot, out, "ask").reason, "denied_actions");
});

async function reviewRepo(cwd: string) {
  await git(cwd, ["init", "-b", "main"]);
  const file = join(cwd, "review.txt");
  await writeFile(file, "base\n");
  await git(cwd, ["add", "review.txt"]);
  await git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "-m", "base"]);
  return file;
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
  await reviewRepo(fake.cwd);
  const schema = { type: "object", properties: { answer: { type: "string" } } };
  const out = await (await fake.start({ kind: "review", review_target: "uncommitted", instructions: "Be brief.",
    output_schema: schema, mode: "accept-edits", effort: "low", agent: "nix-check", sandbox: true })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.structured_output, { answer: "ok" });
  assert.deepEqual(out.denied_actions, ["run_command", "run_command", "call_mcp_tool"]);
  assert.deepEqual(out.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110 });
  assert.equal(out.session_id, "s-acp");
  const lines = await fake.transcript();
  assert.deepEqual(lines[0].argv, ["acp", "--cli_dir_name", "agent-mcp-child", "--agent", "nix-check", "--sandbox"]);
  const methods = lines.map((line) => line.method).filter(Boolean);
  assert.deepEqual(methods, ["initialize", "session/new", "session/set_mode", "session/set_model", "session/set_config_option", "session/prompt"]);
  const byMethod = (method: string) => lines.find((line) => line.method === method).params;
  // review always runs in plan mode, whatever the caller asked.
  assert.equal(byMethod("session/set_mode").modeId, "plan");
  assert.equal(byMethod("session/set_model").modelId, "gemini-4-hydrogen-low");
  assert.deepEqual(byMethod("session/set_config_option"), { sessionId: "s-acp", configId: "thought_level", value: "low" });
  const text = byMethod("session/prompt").prompt[0].text;
  assert.ok(text.includes("Be brief.") && text.includes("Review target: uncommitted") && text.includes("Output JSON schema") && text.includes("Test prompt"));
  assert.ok(text.startsWith(noShellNote + "\n\n"), "review prompt starts with the no-shell note");
  const replies = lines.filter((line) => line.permission).map((line) => line.reply.result.outcome.optionId);
  assert.deepEqual(replies, ["deny", "deny", "allow", "deny"]);
  assert.ok(fake.events.some((event) => event.type === "tool_call" && event.name === "run_command"));
  assert.ok(fake.events.some((event) => event.type === "tool_result" && event.name === "allowed/echo" && event.ok));
  assert.ok(!JSON.stringify(fake.events).includes("touch x"), "command text never reaches events");
});

test("agy acp review with review_target sends the diff after the target line (#139)", async (t) => {
  const fake = await harness(t, {});
  const file = await reviewRepo(fake.cwd);
  await writeFile(file, "base\n````\nnew content\n");
  const out = await (await fake.start({ kind: "review", review_target: "uncommitted" })).done;
  assert.equal(out.status, "succeeded", out.error);
  const prompt = (await fake.transcript()).find((line) => line.method === "session/prompt");
  const text: string = prompt.params.prompt[0].text;
  const block = text.match(/Review target: uncommitted\n\nDiff for uncommitted, produced by agent-mcp:\n(`{5,})\n([\s\S]*?)\n\1\n\nTest prompt$/);
  assert.ok(block);
  assert.match(block[2]!, /\n\+````\n\+new content(?:\n|$)/);
});

test("agy acp refuses a review whose target git can't resolve, before spawning agy (#139)", async (t) => {
  const fake = await harness(t, {});
  await reviewRepo(fake.cwd);
  await assert.rejects(fake.start({ kind: "review", review_target: "base:no-such-ref" }), /^Error: review_diff_failed: /);
  assert.deepEqual(await fake.transcript(), []);
});

test("agy acp sends no diff for a review without a target or for an ask (#139)", async (t) => {
  for (const overrides of [{ kind: "review" }, { kind: "ask", review_target: "uncommitted" }] as const) {
    const fake = await harness(t, {});
    const out = await (await fake.start(overrides)).done;
    assert.equal(out.status, "succeeded", out.error);
    const prompt = (await fake.transcript()).find((line) => line.method === "session/prompt");
    assert.doesNotMatch(prompt.params.prompt[0].text, /Diff for/);
  }
});

test("agy acp tells review and ask runs they have no shell, but not implement or the probe (#136)", { timeout: 20_000 }, async (t) => {
  const originalPrompt = "Be brief.\n\nTest prompt";
  for (const [name, overrides, expected] of [
    ["ask", { kind: "ask" }, noShellNote + "\n\n" + originalPrompt],
    ["implement", { kind: "implement" }, originalPrompt],
    ["probe", { kind: "ask", acp_probe: true }, originalPrompt],
  ] as const) {
    await t.test(name, async (t) => {
      const fake = await harness(t, {});
      const out = await (await fake.start({ instructions: "Be brief.", ...overrides })).done;
      assert.equal(out.status, "succeeded", out.error);
      const prompt = (await fake.transcript()).find((line) => line.method === "session/prompt");
      assert.equal(prompt.params.prompt[0].text, expected);
    });
  }
});

test("agy acp implement allows commands, refuses auto mode and unknown effort before spawning (#87)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("touch x")], chunks: ["done"] }] });
  const out = await (await fake.start({ kind: "implement" })).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.deepEqual(out.denied_actions, []);
  const lines = await fake.transcript();
  assert.ok(!lines.some(line => line.advertised));
  assert.equal(lines.find((line) => line.method === "session/set_mode").params.modeId, "accept-edits");
  await assert.rejects(fake.start({ kind: "implement", mode: "auto" }), /mode auto is not supported/);
  await assert.rejects(fake.start({ effort: "max" }), /effort max is not supported/);
});

test("agy acp implement in plan mode is read-only: no shell and no delegation, MCP by the allowlist", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { sessionModes: ["default", "accept-edits", "plan"],
    turns: [{ permissions: [command("touch x"), mcp("allowed"), mcp("other")], chunks: ["done"] }] });
  const out = await (await fake.start({ kind: "implement", mode: "plan" })).done;
  assert.equal(out.status, "succeeded", out.error);
  const lines = await fake.transcript();
  assert.equal(lines.find(line => line.method === "session/set_mode").params.modeId, "plan");
  assert.ok(lines.find(line => line.method === "session/prompt").params.prompt[0].text.startsWith(noShellNote + "\n\n"));
  assert.deepEqual(lines.filter(line => line.permission).map(line => line.reply.result.outcome.optionId), ["deny", "allow", "deny"]);
  assert.deepEqual(out.denied_actions, ["run_command", "call_mcp_tool"]);
  assert.deepEqual(fake.events.filter(e => e.type === "permission_denied").map(e => [e.name, e.reason]),
    [["run_command", "read_only"], ["call_mcp_tool", "server_not_allowed"]]);

  // Not even a role that may delegate does so in plan mode.
  const delegating = await harness(t, { turns: [{ permissions: [{ name: "invoke_subagent", kind: "other" }] }] });
  const delegated = await (await delegating.start({ kind: "implement", mode: "plan", allow_delegate: true })).done;
  // Stopped when agy announces the call; its request after that is cancelled, which counts as a second denial.
  assert.deepEqual(delegated.denied_actions, ["invoke_subagent", "invoke_subagent"]);
  assert.deepEqual(delegating.events.filter(e => e.type === "permission_denied").map(e => e.reason), ["read_only", undefined]);
  assert.deepEqual((await delegating.transcript()).find(line => line.permission).reply.result.outcome, { outcome: "cancelled" });

  // agy starts a subagent without asking: the turn is stopped.
  const unasked = await harness(t, { turns: [{ frames: [{ typeName: "research" }] }] });
  const stopped = await (await unasked.start({ kind: "implement", mode: "plan", allow_delegate: true })).done;
  assert.deepEqual(stopped.denied_actions, ["invoke_subagent"]);
  assert.deepEqual(unasked.events.filter(e => e.type === "permission_denied").map(e => e.reason), ["read_only"]);
  assert.equal((await unasked.transcript()).filter(line => line.method === "session/cancel").length, 1);

  // Nor for an image, which would be copied into the worktree.
  const drawing = await harness(t, { uuidSession: true, turns: [{ frames: [{ typeName: "image-generator" }], files: [{ name: "a.jpg" }] }] });
  const drawn = await (await drawing.start({ kind: "implement", mode: "plan", allow_delegate: true })).done;
  assert.deepEqual(drawn.denied_actions, ["invoke_subagent"]);
  assert.equal(existsSync(join(drawing.cwd, "agy-images")), false);
});

for (const [kind, sessionModes, resume_session] of [
  ["implement", ["default", "plan"], undefined],
  ["ask", ["default", "accept-edits"], undefined],
  ["implement", ["default", "plan"], "old-session"],
] as const) {
  test(`agy ACP refuses an unavailable ${kind} mode on session/${resume_session ? "load" : "new"} (#149)`, async t => {
    const fake = await harness(t, { sessionModes });
    const out = await (await fake.start({ kind, resume_session })).done;
    const lines = await fake.transcript();
    assert.deepEqual(lines.find(line => line.advertised)?.advertised, { modes: sessionModes });
    assert.ok(lines.some(line => line.method === (resume_session ? "session/load" : "session/new")));
    assert.equal(out.status, "failed");
    assert.equal(out.error, "unsupported: agy acp does not offer the requested mode");
    assert.ok(!lines.some(line => ["session/set_mode", "session/prompt"].includes(line.method)));
  });
}

test("agy ACP refuses auto before launch even when the backend offers it (#149)", async t => {
  const fake = await harness(t, { sessionModes: ["default", "accept-edits", "auto", "plan"] });
  await assert.rejects(fake.start({ kind: "implement", mode: "auto" }), UnsupportedError);
  assert.deepEqual(await fake.transcript(), []);
});

for (const [shape, thoughtLevels, effort, supported] of [
  ["flat", ["low", "high"], "medium", false],
  ["flat", ["low", "high"], "high", true],
  ["grouped", [{ options: [{ value: "high" }] }], "high", true],
  ["grouped", [{ options: [{ value: "high" }] }], "medium", false],
  ["unrecognized", [{ group: "x" }], "high", false],
] as const) {
  test(`agy ACP checks ${effort} against ${shape} thought levels (#149)`, async t => {
    const fake = await harness(t, { thoughtLevels });
    const out = await (await fake.start({ effort })).done;
    const lines = await fake.transcript();
    const advertised = shape === "flat" ? [{ value: "low", name: "low" }, { value: "high", name: "high" }] : thoughtLevels;
    assert.deepEqual(lines.find(line => line.advertised)?.advertised, { thoughtLevels: advertised });
    const set = lines.find(line => line.method === "session/set_config_option");
    if (supported) {
      assert.equal(out.status, "succeeded", out.error);
      assert.deepEqual(set?.params, { sessionId: "s-acp", configId: "thought_level", value: effort });
    } else {
      assert.equal(out.status, "failed");
      assert.equal(out.error, "unsupported: agy acp does not offer the requested effort");
      assert.equal(set, undefined);
      assert.ok(!lines.some(line => line.method === "session/prompt"));
    }
  });
}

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

test("answerPermission protects agy settings under the child's HOME (#149)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const decide = (line: string) =>
    answerPermission("implement", { toolCall: command(line), options }, [], [], "/home/u", undefined, [], "/srv/child");
  for (const line of ["cat /srv/child/.gemini/config/hooks.json", "cat ~/.gemini/config/hooks.json",
    "cat $HOME/.gemini/antigravity-cli/settings.json", 'cat "${HOME}"/.gemini/config/mcp_config.json',
    "cp x /srv/child/.gemini/config/plugins/", "ls ~/.gemini/config/hooks/"]) {
    const decision = decide(line);
    assert.equal(decision.allowed, false, line);
    assert.equal(decision.reason, "credential_path", line);
  }
  for (const line of ["ls ~/.gemini/config/skills", "ls ~/.gemini/antigravity-cli/brain", "cat README.md"]) {
    assert.equal(decide(line).allowed, true, line);
  }
});

test("answerPermission knows ~user and the folders that hold agy's settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-folders-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "owner");
  await mkdir(join(root, "dotfiles"));
  await mkdir(join(home, ".gemini"), { recursive: true });
  await symlink(join(root, "dotfiles"), join(home, ".gemini/config"));
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const decide = (line: string, cwd = root) => answerPermission("implement", { toolCall: command(line), options }, [],
    [join(home, ".ssh")], home, undefined, [], home, false, cwd);
  for (const line of ["cat ~owner/.ssh/id", `cat ~${userInfo().username}/.ssh/id`, "cat ~owner/x/../.ssh/id",
    "sh -c 'echo x >> ~owner/.gemini/config/hooks.json'", "rm -rf ~/.gemini/config", "tar czf x ~/.gemini", "rm -rf ~owner/.gemini/",
    'mv "$HOME/.gemini/antigravity-cli" x', "rm -rf owner/.gemini", "rm -rf dotfiles"]) {
    const decision = decide(line);
    assert.equal(decision.allowed, false, line);
    assert.equal(decision.reason, "credential_path", line);
  }
  for (const line of ["ls ~/.gemini/config/skills/x", "cat ~other/notes", "ls ~/.config", "cat ~owner2/.ssh/id", "ls ~owner/projects"]) {
    assert.equal(decide(line).allowed, true, line);
  }
  // The folders are matched as words only: working inside one is not a denial by itself.
  assert.equal(decide("git status", join(home, ".gemini")).allowed, true);
  assert.equal(decide("rm -rf config", join(home, ".gemini")).allowed, false);
});

test("agy acp denies settings commands with empty credential_paths (#149)", async (t) => {
  const fake = await harness(t, {});
  const childHome = fake.spec.env.HOME;
  assert.equal(childHome, fake.cwd);
  assert.ok(isAbsolute(childHome));
  assert.notEqual(childHome, homedir());
  const permissions = [command(`cat ${childHome}/.gemini/config/hooks.json#MARKER`), command("cat ~/.gemini/config/config.json")];
  await writeFile(join(fake.cwd, "scenario.json"), JSON.stringify({ turns: [{ permissions }] }));
  const out = await (await fake.start({ kind: "implement", credential_paths: [] })).done;
  const replies = (await fake.transcript()).filter(line => line.permission);
  assert.deepEqual(replies.map(line => line.reply.result.outcome.optionId), ["deny", "deny"]);
  assert.deepEqual(out.denied_actions, ["run_command", "run_command"]);
  assert.deepEqual(fake.events.filter(e => e.type === "permission_denied").map(e => [e.reason, e.where]),
    [["credential_path", "credential"], ["credential_path", "credential"]]);
  assert.ok(!JSON.stringify([fake.events, out]).includes("MARKER"));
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

test("agy acp marks the first text of each answer", { timeout: 30_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ chunks: ["a", "b"] }, { chunks: ["c", "d"] }] });
  const handle = await fake.start();
  await handle.send("again", "follow_up");
  assert.equal((await handle.done).status, "succeeded");
  assert.deepEqual(fake.events.flatMap((event) => event.type === "message_delta" ? [[event.text, event.first ?? false]] : []),
    [["a", true], ["b", false], ["c", true], ["d", false]]);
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

  const stalled = await harness(t, { turns: [{ stall: true, permissionAfterCancel: true }] });
  const running = await stalled.start();
  for (let i = 0; i < 100 && !(await stalled.transcript()).some((line) => line.method === "session/prompt"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const started = Date.now();
  await running.cancel();
  assert.equal((await running.done).status, "cancelled");
  assert.ok(Date.now() - started < 8_000);
  assert.ok((await stalled.transcript()).some((line) => line.method === "session/cancel"));
  assert.deepEqual((await stalled.transcript()).find(line => line.permission === "late")?.reply.result,
    { outcome: { outcome: "cancelled" } });
  assert.deepEqual((await running.done).denied_actions, []);
  assert.deepEqual(stalled.events.filter(event => ["warning", "tool_denied", "permission_denied",
    "message_delta", "tool_call", "tool_result"].includes(event.type)), []);

  const exited = await harness(t, { turns: [{ exitEarly: true }] });
  const gone = await (await exited.start()).done;
  assert.equal(gone.status, "failed");
  assert.match(gone.error ?? "", /^agy (acp request failed: session\/prompt|exited before the turn completed)$/);
});

test("agy acp distinguishes missing usage from a reported zero (#120)", { timeout: 20_000 }, async (t) => {
  const missing = await harness(t, { turns: [{ chunks: ["done"], noUsage: true }] });
  const out = await (await missing.start()).done;
  assert.equal(out.status, "succeeded", out.error);
  assert.equal(out.final_text, "done");
  assert.equal(Object.hasOwn(out, "usage"), false);
  assert.equal(missing.events.some((event) => event.type === "usage"), false);

  const zero = await harness(t, { turns: [{ usage: { outputTokens: 0 } }] });
  const measured = await (await zero.start()).done;
  assert.equal(measured.status, "succeeded", measured.error);
  assert.deepEqual(measured.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 });
  assert.equal(zero.events.filter((event) => event.type === "usage").length, 1);
});

test("agy acp includes cache reads and writes in input and thoughts in output (#142)", async (t) => {
  const fake = await harness(t, { turns: [{ usage: {
    inputTokens: 100, outputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 5, thoughtTokens: 3, totalTokens: 135,
  } }] });
  const out = await (await fake.start()).done;
  assert.deepEqual(out.usage, { input_tokens: 125, output_tokens: 13, total_tokens: 138, cached_input_tokens: 20 });
});

test("agy acp records only the first completed update for a tool call (#142)", async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [mcp("allowed")], duplicateResult: true }] });
  assert.equal((await (await fake.start()).done).status, "succeeded");
  assert.deepEqual(fake.events.filter(e => e.type === "tool_result").map(e => [e.name, e.ok]), [["allowed/echo", true]]);
});

test("agy acp requires an advertised load capability before resuming (#142)", async (t) => {
  for (const scenario of [{ omitCapabilities: true }, { capabilities: { loadSession: false } }]) {
    const fake = await harness(t, scenario);
    const out = await (await fake.start({ resume_session: "old-session" })).done;
    assert.equal(out.error, "unsupported: agy acp cannot resume");
    assert.equal(out.status, "failed");
    assert.ok(!(await fake.transcript()).some(line => line.method === "session/load"));
  }
  const fake = await harness(t, { capabilities: { load_session: true } });
  assert.equal((await (await fake.start({ resume_session: "old-session" })).done).status, "succeeded");
  assert.ok((await fake.transcript()).some(line => line.method === "session/load"));
});

test("agy acp sums token figures across turns with missing usage in either order (#120)",
  { timeout: 20_000 }, async (t) => {
    for (const missingTurn of [0, 1]) {
      const fake = await harness(t, { turns: [0, 1].map((turn) => ({ noUsage: turn === missingTurn })) });
      const handle = await fake.start();
      await handle.send("again", "follow_up");
      const out = await handle.done;
      assert.equal(out.status, "succeeded", out.error);
      assert.deepEqual(out.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110 });
      assert.equal(fake.events.filter((event) => event.type === "usage").length, 1, `missing turn ${missingTurn}`);
    }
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
    assert.deepEqual(lines[0].argv, ["acp", "--cli_dir_name", "agent-mcp-child"], "its own CLI settings (#126)");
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
      // Recorded apart from the print transport's version gate, under a key older releases never write (#126).
      assert.deepEqual([probes["agy-acp-isolated"].version, probes["agy-acp-isolated"].ok], ["1.5.26", status === "ok"]);
      assert.equal(probes["agy-acp"], undefined);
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
  const legacy = new Set(["ask.ndjson", "mcp-allowed.ndjson", "mcp-deny.ndjson", "multiturn-sigint.ndjson"]);
  for (const name of await readdir(dir)) {
    const text = await readFile(join(dir, name), "utf8");
    for (const pattern of banned) assert.ok(!pattern.test(text), `${name} matches ${pattern}`);
    // The #1 recordings keep their session ids; every other fixture, present or future, must not carry one.
    if (!legacy.has(name)) assert.ok(!uuid.test(text), `${name} carries a session id`);
  }
});

test("fake agy image scenario: frames and brain files are set separately (#104)", async (t) => {
  const fake = await harness(t, { uuidSession: true, delayOn: "session/prompt", delayMs: 30, turns: [{
    frames: [{ typeName: "image-generator" }, { session: "other" }, { completes: false }],
    files: [{ name: "a.jpg" }, { name: "b.png", content: "png", folder: "other" }, { name: "c.jpg", mtime: "old" }] }] });
  const out = await (await fake.start({ kind: "implement" })).done;
  assert.deepEqual(out.denied_actions, []);
  assert.equal(out.status, "succeeded", out.error);
  assert.match(out.session_id ?? "", /^[0-9a-f-]{36}$/);
  const own = join(fake.cwd, ".gemini", "antigravity-cli", "brain", out.session_id!);
  assert.deepEqual((await readFile(join(own, "a.jpg"))).subarray(0, 3), Buffer.from([0xff, 0xd8, 0xff]));
  assert.ok(existsSync(join(own, "c.jpg")) && !existsSync(join(own, "b.png")));
  if (procFd) assert.deepEqual(await readdir(join(fake.cwd, "agy-images")), ["a.jpg"]);
  const calls = fake.events.filter((event) => event.type === "tool_call" && event.name === "invoke_subagent");
  assert.ok(calls.length >= 1, JSON.stringify(fake.events.map((event) => event.type)));
});

const procFd = existsSync("/proc/self/fd");
const image = { name: "x.jpg" };
const turn = { chunks: ["image response"], frames: [{}], files: [image] };

async function imageManager(t: TestContext, scenario: object, options: {
  policy?: { transient_errors: string[] };
  seed?: (repo: string) => Promise<void>;
  launched?: (handle: RunHandle, cwd: string) => Promise<void>;
  finished?: (cwd: string, outcome: Awaited<RunHandle["done"]>) => Promise<void>;
  /** #159: replaces the handle the adapter returns. */
  wrap?: (handle: RunHandle) => RunHandle;
  /** #159: extra RunManager options and run request fields. */
  manager?: Partial<ConstructorParameters<typeof RunManager>[0]>;
  request?: Record<string, unknown>;
} = {}) {
  // Let even a coarse filesystem clock advance past the prompt timestamp.
  const fake = await harness(t, { uuidSession: true, delayOn: "session/prompt", delayMs: 30, ...scenario });
  const repo = join(fake.cwd, "repo");
  await mkdir(repo);
  await git(repo, ["init", "-b", "main"]);
  await options.seed?.(repo);
  await git(repo, ["add", "."]);
  await git(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "--allow-empty", "-m", "base"]);
  const cwd = join(fake.cwd, "checkout");
  await git(repo, ["worktree", "add", "-b", "work", cwd]);
  const config = configSchema.parse({ backends: { agy: { enabled: true, binary: fake.adapter.binary() } },
    policy: options.policy, roles: { worker: { agy: { model: fake.spec.model } } }, worktrees: { root: join(fake.cwd, "trees") } });
  const adapter = fake.adapter;
  const start = adapter.start;
  let denied: string[] | undefined;
  adapter.start = async (spec, sink) => {
    const handle = await start({ ...spec, env: { ...spec.env, ...fake.spec.env, XDG_STATE_HOME: join(fake.cwd, "state") } },
      (event) => { fake.events.push(event); sink(event); });
    await options.launched?.(handle, spec.cwd);
    const wrapped = { ...handle, done: handle.done.then(async (out) => {
      denied = out.denied_actions;
      await options.finished?.(spec.cwd, out);
      return out;
    }) };
    return options.wrap ? options.wrap(wrapped) : wrapped;
  };
  const server = () => new RunManager({ config, adapters: new Map([["agy", adapter]]), stateDir: join(fake.cwd, "manager"),
    reconcileOnStart: false, ...options.manager });
  const manager = server();
  return { fake, cwd, denied: () => denied, manager, server, async run(kind: RunSpec["kind"] = "implement", resume_session?: string, by = manager) {
    const reply = await by.start({ backend: "agy", kind, cwd, role: "worker", prompt: "make image", resume_session,
      wait_s: 10, ...(resume_session && { worktree: "HEAD" }), ...options.request }, { deadlineAt: Date.now() + 15_000 });
    assert.ok("result" in reply && reply.result, JSON.stringify(reply));
    return reply.result;
  } };
}

test("a resumed agy run records only its own prompt's text and tool call (#142)", async (t) => {
  const h = await imageManager(t, { replayOnLoad: true,
    turns: [{ foreignSession: true, chunks: ["own"], permissions: [command("ls")] }] });
  const out = await h.run("implement", "12345678-1234-1234-1234-123456789abc");
  assert.equal(out.final_text, "own");
  assert.equal(out.tool_calls, 1);
  assert.deepEqual(h.fake.events.flatMap(e => e.type === "message_delta" ? [e.text] : []), ["own"]);
  assert.deepEqual(h.fake.events.filter(e => e.type === "tool_call" || e.type === "tool_result")
    .map(e => [e.type, e.name, e.id]), [["tool_call", "run_command", "call_1000"], ["tool_result", "run_command", "call_1000"]]);
});

test("image copy accepts JPEG and PNG and warns on refused files", async (t) => {
  const h = await imageManager(t, { turns: [{ ...turn, files: [image, { name: "y.png", content: "png" }, { name: "z.jpg", content: "mid" }, { name: "bad.jpg", content: "text" }] }] });
  const out = await h.run();
  if (!procFd) {
    assert.equal(out.verdict?.reason, "empty_diff");
    assert.ok(h.fake.events.some(e => e.type === "warning" && e.text.includes("/proc/self/fd")));
    return;
  }
  assert.equal(out.verdict?.status, "succeeded", JSON.stringify(out));
  assert.deepEqual(out.changed_files.map(f => f.path).sort(), ["agy-images/x.jpg", "agy-images/y.png", "agy-images/z.jpg"]);
  for (const name of ["x.jpg", "y.png", "z.jpg"]) assert.deepEqual(await readFile(join(h.cwd, "agy-images", name)),
    await readFile(join(h.fake.cwd, ".gemini/antigravity-cli/brain", out.session_id!, name)));
  assert.ok(h.fake.events.some(e => e.type === "warning" && e.text.includes("bad.jpg")));
  assert.deepEqual(h.denied(), []);
});

const refusedImages = (events: RunEvent[]) =>
  events.flatMap(e => e.type === "warning" && e.text.startsWith("refused image") ? [e.text] : []).sort();

test("image copy is silent about an image an earlier turn delivered", { skip: !procFd }, async (t) => {
  const h = await imageManager(t, { turns: [{ ...turn, files: [{ name: "first.jpg" }] }, { ...turn, files: [{ name: "second.jpg" }] }] },
    { launched: handle => handle.send("again", "follow_up") });
  const out = await h.run();
  assert.equal(out.verdict?.status, "succeeded", JSON.stringify(out));
  assert.deepEqual(out.changed_files.map(f => f.path).sort(), ["agy-images/first.jpg", "agy-images/second.jpg"]);
  assert.deepEqual(refusedImages(h.fake.events), []);
});

test("image copy still warns about an old image that was not delivered, or a fresh one whose name is taken", { skip: !procFd }, async (t) => {
  const h = await imageManager(t, { turns: [{ ...turn, files: [{ name: "old.jpg", mtime: "old" }, { name: "link.jpg", mtime: "old" }, image] }] },
    { seed: async repo => {
      await mkdir(join(repo, "agy-images"));
      await writeFile(join(repo, "agy-images/x.jpg"), "earlier");
      await symlink("x.jpg", join(repo, "agy-images/link.jpg"));
    } });
  await h.run();
  assert.deepEqual(refusedImages(h.fake.events), ["refused image link.jpg", "refused image old.jpg", "refused image x.jpg"]);
});

for (const [name, frames] of Object.entries({
  "incomplete call": [{ completes: false }],
  "foreign session": [{ session: "other" }],
  "foreign completion": [{ completeSession: "other" }],
  "different call id": [{ completeCallId: "other" }],
  "different TypeName": [{ typeName: "other" }],
})) {
  test(`image copy rejects ${name}`, async (t) => {
    const h = await imageManager(t, { turns: [{ ...turn, frames }] });
    const out = await h.run();
    assert.equal(out.verdict?.reason, name === "different TypeName" ? "denied_actions" : "empty_diff",
      `${name} must not authorize an image copy`);
    assert.deepEqual(out.changed_files, []);
  });
}

test("image copy needs a completion in the current turn", async (t) => {
  const h = await imageManager(t, { turns: [{ ...turn, files: [] }, { ...turn, frames: [] }] },
    { launched: handle => handle.send("again", "follow_up") });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
  assert.equal((await h.fake.transcript()).filter(m => m.method === "session/prompt").length, 2);
});

test("image copy skips unsafe sources and settles with agy's text", { timeout: 20_000 }, async (t) => {
  const files = [{ name: "old.jpg", mtime: "old" }, { name: "foreign.jpg", folder: "other" }, { name: "sub.jpg", folder: "sub" },
    { name: "s.jpg", link: "symlink" }, { name: "h.jpg", link: "hard" }, { name: "text.jpg", content: "text" },
    { name: "large.jpg", content: "big" }, { name: "x.jpg", content: "fifo" }, { name: ".hidden.jpg" }];
  const h = await imageManager(t, { turns: [{ ...turn, files }] });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
  assert.equal(out.final_text, "image response");
});

test("completed image call without files preserves the empty_diff verdict and response", async (t) => {
  const h = await imageManager(t, { turns: [{ ...turn, files: [] }] });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
  assert.equal(out.final_text, "image response");
});

for (const kind of ["ask", "review"] as const) test(`${kind} never copies an image`, async (t) => {
  const h = await imageManager(t, { turns: [turn] });
  const out = await h.run(kind);
  assert.deepEqual([out.verdict?.status, out.verdict?.reason], ["failed", "denied_actions"]);
  assert.deepEqual(out.denials?.map(d => d.reason), ["delegation"]);
  assert.deepEqual(out.changed_files, []);
  assert.ok(!existsSync(join(h.cwd, "agy-images")));
});

test("image copy refuses a symlinked session directory", async (t) => {
  const h = await imageManager(t, { sessionLink: true, turns: [turn] });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
});

test("image copy refuses a symlinked destination directory", async (t) => {
  const h = await imageManager(t, { turns: [turn] }, { seed: repo => symlink("..", join(repo, "agy-images")) });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
  assert.ok(!existsSync(join(h.fake.cwd, "x.jpg")));
});

test("image copy preserves an existing destination", async (t) => {
  const h = await imageManager(t, { turns: [turn] }, { seed: async repo => {
    await mkdir(join(repo, "agy-images"));
    await writeFile(join(repo, "agy-images/x.jpg"), "earlier");
  } });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
  assert.equal(await readFile(join(h.cwd, "agy-images/x.jpg"), "utf8"), "earlier");
});

test("image copy refuses a replacement worktree root", async (t) => {
  const h = await imageManager(t, { turns: [turn] }, {
    launched: async (_, cwd) => { await rename(cwd, cwd + "-held"); await mkdir(cwd); },
    finished: async cwd => {
      assert.ok(!existsSync(join(cwd, "agy-images")));
      await rm(cwd, { recursive: true });
      await rename(cwd + "-held", cwd);
    },
  });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
});

test("image copy warns when git ignores the image", { skip: !procFd }, async (t) => {
  const h = await imageManager(t, { turns: [turn] }, { seed: repo => writeFile(join(repo, ".gitignore"), "agy-images/\n") });
  const out = await h.run();
  assert.equal(out.verdict?.reason, "empty_diff");
  assert.deepEqual(out.changed_files, []);
  assert.ok(existsSync(join(h.cwd, "agy-images/x.jpg")));
  assert.ok(h.fake.events.some(e => e.type === "warning" && e.text.includes("is ignored")));
});

test("image source open does not block on a FIFO (agy-diff r1 F1)", { skip: !procFd }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "image-fifo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = await open(dir, "r");
  t.after(() => session.close());
  await promisify(execFile)("mkfifo", [join(dir, "x.jpg")]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opened = await Promise.race([openImageSource(session, "x.jpg"),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("open blocked on a FIFO")), 2_000); })]);
  clearTimeout(timer);
  try { assert.ok(!(await opened.stat()).isFile()); } finally { await opened.close(); }
});

test("image source open refuses a listed file replaced by a symlink", { skip: !procFd }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "image-source-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = await open(dir, "r");
  t.after(() => session.close());
  await writeFile(join(dir, "x.jpg"), "old");
  const [entry] = await readdir(dir, { withFileTypes: true });
  assert.ok(entry.isFile());
  await rename(join(dir, entry.name), join(dir, "saved"));
  await symlink("saved", join(dir, entry.name));
  await assert.rejects(async () => { await (await openImageSource(session, entry.name)).close(); }, { code: "ELOOP" },
    "a swapped source symlink must be refused");
});

test("a concurrent resume cannot copy while the first turn holds the session lock", { timeout: 25_000 }, async (t) => {
  const h = await imageManager(t, { turns: [{ stall: true }] });
  const deadline = () => ({ deadlineAt: Date.now() + 10_000 });
  const first = await h.manager.start({ backend: "agy", kind: "implement", cwd: h.cwd, prompt: "hold", wait_s: 0 }, deadline());
  assert.ok("run_id" in first && first.run_id, JSON.stringify(first));
  let session: string | undefined;
  try {
    const end = Date.now() + 5000;
    while (!session && Date.now() < end) {
      session = (await h.fake.transcript()).find(m => m.method === "session/prompt")?.params.sessionId;
      if (!session) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(session);
    await writeFile(join(h.fake.cwd, "scenario.json"), JSON.stringify({ turns: [turn], delayOn: "session/prompt", delayMs: 30 }));
    // From another server: one server refuses it with session_busy.
    const second = await h.run("implement", session, h.server());
    assert.equal(second.verdict?.reason, "empty_diff");
    assert.deepEqual(second.changed_files, []);
    assert.ok(h.fake.events.some(e => e.type === "warning" && e.text.includes(`agy-image-sessions/${session}`)));
  } finally {
    await h.manager.cancel(first.run_id, deadline());
  }
  assert.deepEqual(await readdir(join(h.fake.cwd, "state/agent-mcp/agy-image-sessions")), []);
});

test("an agy implement run started by the manager gets no API key or GEMINI_/GOOGLE_ variable (#104 O4)", async (t) => {
  const planted = { GEMINI_API_KEY: "k1", GOOGLE_API_KEY: "k2", X_API_KEY: "k3", GEMINI_SENTINEL: "s" };
  const saved = Object.fromEntries(Object.keys(planted).map((name) => [name, process.env[name]]));
  Object.assign(process.env, planted);
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const h = await imageManager(t, { turns: [{ chunks: ["done"] }] });
  const out = await h.run("implement");
  // The implement child itself took a turn, so a probe cannot stand in for it.
  assert.equal(out.verdict?.reason, "empty_diff", JSON.stringify(out.verdict));
  assert.ok((await h.fake.transcript()).some((line) => line.method === "session/prompt"));
  const launches = ndjson<{ argv: string[]; keyNames: string[] }>(await readFile(join(h.fake.cwd, "transcript.ndjson.env"), "utf8"));
  assert.ok(launches.some((launch) => launch.argv[0] === "--version") && launches.some((launch) => launch.argv[0] === "acp"),
    JSON.stringify(launches));
  for (const launch of launches) assert.deepEqual(launch.keyNames, [], JSON.stringify(launch));
});

test("agy acp's denied warning names only a filtered tool (#133)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [{ name: "bad name\n", kind: "other" }], chunks: ["done"] }] });
  await (await fake.start({ kind: "review" })).done;
  const warnings = fake.events.flatMap((event) => event.type === "warning" ? [event.text] : []);
  assert.ok(warnings.includes("denied tool"), JSON.stringify(warnings));
  assert.ok(!warnings.some((text) => text.includes("bad name")), JSON.stringify(warnings));
});

test("answerPermission: child_mcp_tools allow/block, missing ToolName, inherit and safeName (#114)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const allowRules = { "llm-index": { allow: ["status", "get_*"] } };
  const blockRules = { "llm-index": { block: ["search"] } };
  const ask = (toolCall: object, childMcp: RunSpec["child_mcp"], rules?: RunSpec["child_mcp_tools"]) =>
    answerPermission("ask", { toolCall, options }, childMcp, [], "/home/u", rules);

  // Allowed and blocked tools under allow and block rules.
  const ok = ask(mcp("llm-index", "status"), ["llm-index"], allowRules);
  assert.equal(ok.allowed, true);
  assert.equal(ok.ruleDenied, undefined);

  const denied = ask(mcp("llm-index", "search"), ["llm-index"], allowRules);
  assert.equal(denied.allowed, false);
  assert.deepEqual(denied.answer, { outcome: { outcome: "selected", optionId: "deny" } });
  assert.equal(denied.ruleDenied, "llm-index/search");

  assert.equal(ask(mcp("llm-index", "status"), ["llm-index"], blockRules).allowed, true);
  const blocked = ask(mcp("llm-index", "search"), ["llm-index"], blockRules);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.ruleDenied, "llm-index/search");

  // Missing or non-string ToolName: rejected when the server has a rule, allowed when it has none.
  const missingAllow = ask(mcpNoTool("llm-index"), ["llm-index"], allowRules);
  assert.equal(missingAllow.allowed, false);
  assert.equal(missingAllow.ruleDenied, undefined);
  const missingBlock = ask(mcpNoTool("llm-index"), ["llm-index"], blockRules);
  assert.equal(missingBlock.allowed, false);
  assert.equal(missingBlock.ruleDenied, undefined);
  assert.equal(ask(mcp("llm-index", 42), ["llm-index"], blockRules).allowed, false);
  assert.equal(ask(mcpNoTool("llm-index"), ["llm-index"], undefined).allowed, true);
  assert.equal(ask(mcpNoTool("other"), ["llm-index", "other"], allowRules).allowed, true);

  // "inherit" still checks rules on ruled servers, while unruled servers remain allowed.
  assert.equal(ask(mcp("llm-index", "status"), "inherit", allowRules).allowed, true);
  const inheritDenied = ask(mcp("llm-index", "search"), "inherit", allowRules);
  assert.equal(inheritDenied.allowed, false);
  assert.equal(inheritDenied.ruleDenied, "llm-index/search");
  assert.equal(ask(mcpNoTool("other"), "inherit", allowRules).allowed, true);

  // Refusal from server allowlist or unsafe ToolName does not emit a ruleDenied name.
  const unlisted = ask(mcp("llm-index", "search"), ["other"], allowRules);
  assert.equal(unlisted.allowed, false);
  assert.equal(unlisted.ruleDenied, undefined);
  const unsafeTool = ask(mcp("llm-index", "bad/tool"), ["llm-index"], allowRules);
  assert.equal(unsafeTool.allowed, false);
  assert.equal(unsafeTool.ruleDenied, undefined);
});

test("agy acp enforces child_mcp_tools, records tool_denied and names MCP events by call id (#114)", { timeout: 20_000 }, async (t) => {
  const rules = { "llm-index": { allow: ["status"] } };
  const fake = await harness(t, { turns: [{
    permissions: [
      mcp("llm-index", "status", { bareUpdate: true }),
      mcp("llm-index", "search", { bareUpdate: true }),
      mcpNoTool("llm-index", { bareUpdate: true }),
      mcp("other", "echo"),
      mcp("llm-index", "bad/tool", { bareUpdate: true }),
      mcp("bad/server", "status", { bareUpdate: true }),
    ],
    chunks: ["done"],
  }] });
  const out = await (await fake.start({ child_mcp: ["llm-index"], child_mcp_tools: rules })).done;
  assert.equal(out.status, "succeeded", out.error);
  const replies = (await fake.transcript()).filter((line) => line.permission).map((line) => line.reply.result.outcome.optionId);
  assert.deepEqual(replies, ["allow", "deny", "deny", "deny", "deny", "deny"]);
  assert.deepEqual(out.denied_actions, ["call_mcp_tool", "call_mcp_tool", "call_mcp_tool", "call_mcp_tool", "call_mcp_tool"]);

  const toolDenied = fake.events.filter((event) => event.type === "tool_denied").map((event) => event.name);
  assert.deepEqual(toolDenied, ["llm-index/search"]);

  const toolCalls = fake.events.filter((event) => event.type === "tool_call");
  const toolResults = fake.events.filter((event) => event.type === "tool_result");
  const statusCall = toolCalls.find((event) => event.name === "llm-index/status");
  const statusResult = toolResults.find((event) => event.name === "llm-index/status");
  assert.ok(statusCall?.id && statusResult?.id && statusCall.id === statusResult.id && statusResult.ok,
    JSON.stringify([...toolCalls, ...toolResults]));

  const searchCall = toolCalls.find((event) => event.name === "llm-index/search");
  const searchResult = toolResults.find((event) => event.name === "llm-index/search");
  assert.ok(searchCall?.id && searchResult?.id && searchCall.id === searchResult.id && !searchResult.ok,
    JSON.stringify([...toolCalls, ...toolResults]));

  // Missing ToolName and names failing safeName keep call_mcp_tool on both tool_call and tool_result.
  assert.equal(toolCalls.filter((event) => event.name === "call_mcp_tool").length, 3, JSON.stringify(toolCalls));
  assert.equal(toolResults.filter((event) => event.name === "call_mcp_tool").length, 3, JSON.stringify(toolResults));
  assert.ok(![...toolCalls, ...toolResults].some((event) => event.name.includes("bad/")));

  // "inherit" with rules checks ruled servers and allows unruled servers.
  const inherited = await harness(t, { turns: [{
    permissions: [mcp("llm-index", "status"), mcp("llm-index", "search"), mcp("other", "echo")],
    chunks: ["ok"],
  }] });
  const inheritedOut = await (await inherited.start({ child_mcp: "inherit", child_mcp_tools: rules })).done;
  assert.equal(inheritedOut.status, "succeeded", inheritedOut.error);
  const inheritedReplies = (await inherited.transcript()).filter((line) => line.permission).map((line) => line.reply.result.outcome.optionId);
  assert.deepEqual(inheritedReplies, ["allow", "deny", "allow"]);
  assert.deepEqual(inheritedOut.denied_actions, ["call_mcp_tool"]);
  assert.deepEqual(inherited.events.filter((event) => event.type === "tool_denied").map((event) => event.name), ["llm-index/search"]);
});

test("doctor without --probe reports the isolated ACP probe recorded for this version (#126)", { timeout: 30_000 }, async (t) => {
  // An agy-acp record comes from a release without the isolated launch: it proves nothing either way.
  for (const [seed, status] of [[undefined, "warn"], [{ ok: true }, "ok"], [{ ok: false }, "fail"],
    ["old-pass", "warn"], ["old-fail", "warn"]] as const) {
    const fake = await harness(t, {});
    const stateDir = join(fake.cwd, "state");
    if (typeof seed === "object") await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "1.5.26", seed);
    if (typeof seed === "string") await recordProbe(stateDir, "agy-acp", "1.5.26", { ok: seed === "old-pass" });
    const config = configSchema.parse({ backends: { agy: { binary: fake.adapter.binary(), transport: "acp", enabled: true } },
      roles: { explorer: { agy: { model: "gemini-4-hydrogen-low" } } } });
    const checks = await doctor({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir,
      env: { PATH: process.env.PATH ?? "", HOME: fake.cwd } });
    const probe = checks.find((check) => check.backend === "agy" && check.check === "acp-probe");
    assert.equal(probe?.status, status, `${JSON.stringify(seed)}: ${JSON.stringify(probe)}`);
    if (status === "fail") assert.match(probe!.message, /refused until doctor --probe --backend agy passes/);
    assert.ok(!(await fake.transcript()).some((line) => line.method === "session/prompt"), "no model turn");
  }
});

test("doctor --probe replaces a failed isolated ACP result, after which ordinary runs are admitted again (#126)", { timeout: 60_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("ls")], chunks: ["done"] }] });
  const stateDir = join(fake.cwd, "state");
  await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "1.5.26", { ok: false });
  const config = configSchema.parse({ backends: { agy: { binary: fake.adapter.binary(), transport: "acp", enabled: true } },
    roles: { explorer: { agy: { model: "gemini-4-hydrogen-low" } } } });
  const manager = () => new RunManager({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir, serverId: "t" });
  const request = { backend: "agy", kind: "ask", role: "explorer", prompt: "x", cwd: fake.cwd, dry_run: true } as const;
  const deadline = { deadlineAt: Date.now() + 20_000 };
  assert.equal((await manager().start(request, deadline)).reason, "acp_probe_failed");
  const checks = await doctor({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir, probe: true,
    env: { PATH: process.env.PATH ?? "", HOME: fake.cwd } });
  assert.equal(checks.find((check) => check.backend === "agy" && check.check === "acp-probe")?.status, "ok");
  assert.equal((await manager().start(request, deadline) as { admitted?: boolean }).admitted, true);
});

test("answerPermission allows delegation only on delegating implement runs (#145)", () => {
  const params = { toolCall: { name: "invoke_subagent" },
    options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] };
  for (const [kind, allowDelegate, reason] of [["implement", undefined, "delegation"], ["implement", true, undefined],
    ["ask", true, "read_only"]] as const) {
    const decision = answerPermission(kind, params, [], [], undefined, undefined, [], undefined, allowDelegate);
    assert.deepEqual([decision.allowed, decision.reason], [!reason, reason]);
  }
});

test("answerPermission gives each refusal a fixed reason (#123)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  const ask = (toolCall: object, kind: RunSpec["kind"] = "ask", extra: { opts?: object[]; rules?: object } = {}) =>
    answerPermission(kind, { toolCall, options: extra.opts ?? options }, ["allowed"], [join(homedir(), ".ssh")], homedir(),
      extra.rules as never);
  assert.equal(ask(command("git log")).reason, "read_only");
  assert.equal(ask(command("git log"), "review").reason, "read_only");
  assert.equal(ask({ name: "write_file", kind: "edit" }, "implement").reason, "read_only");
  assert.equal(ask(mcp("other")).reason, "server_not_allowed");
  assert.equal(ask(mcp("allowed", "search"), "ask", { rules: { allowed: { allow: ["status"] } } }).reason, "tool_rule");
  assert.equal(ask(command("cat ~/.ssh/id"), "implement").reason, "credential_path");
  assert.equal(ask(command("git log"), "ask", { opts: [{ optionId: "allow", kind: "allow_once" }] }).reason, "no_option");
  // Allowed calls carry no reason; a permitted call cancelled for want of an allow option has none either.
  assert.equal(ask(command("touch x"), "implement").reason, undefined);
  assert.equal(ask(mcp("allowed")).reason, undefined);
  const noAllow = ask(command("touch x"), "implement", { opts: [{ optionId: "deny", kind: "reject_once" }] });
  assert.deepEqual([noAllow.allowed, noAllow.reason], [false, undefined]);
});

test("agy acp records a denial with its program and reason, and an early request with neither (#123)", { timeout: 30_000 }, async (t) => {
  const fake = await harness(t, { turns: [{ permissions: [command("git log SENT"), mcp("other")], chunks: ["done"] }] });
  const out = await (await fake.start({ kind: "review" })).done;
  assert.equal(out.status, "succeeded", out.error);
  const denials = (events: RunEvent[]) => events.filter((event) => event.type === "permission_denied")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, type: _type, ...event }) => event);
  assert.deepEqual(denials(fake.events), [
    { name: "run_command", kind: "command", program: "git", reason: "read_only" },
    { name: "call_mcp_tool", kind: "mcp", reason: "server_not_allowed" },
  ]);
  assert.ok(!JSON.stringify(fake.events).includes("SENT"));
  const early = await harness(t, { earlyPermission: true });
  await (await early.start({ kind: "implement" })).done;
  assert.deepEqual(denials(early.events), [{ name: "run_command", kind: "command" }]);
});

const settingsSentinel = "SETTINGS_SENTINEL";
function assertSettingsChanged(events: RunEvent[], outcome: Awaited<RunHandle["done"]>, label: string) {
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error, "agy_settings_changed");
  assert.deepEqual(events.flatMap(e => e.type === "warning" && e.text.startsWith("agy_settings_changed") ? [e.text] : []),
    [`agy_settings_changed: ${label}`]);
  assert.ok(!JSON.stringify([events, outcome]).includes(settingsSentinel));
}

for (const [name, path, op, label] of [
  ["edit", "config/hooks.json", "write", "hooks.json"],
  ["hash only", "config/hooks.json", "same", "hooks.json"],
  ["create", "antigravity-cli/settings.json", "write", "settings.json"],
  ["add skill", "config/skills/new", "write", "skills/"],
  ["remove skill", "config/skills/one", "remove", "skills/"],
  ["edit skill", "config/skills/one", "write", "skills/"],
  ["linked hooks", "config/hooks/script", "write", "hooks/"],
  ["linked skill directory", "../target/SKILL.md", "write", "skills/"],
] as const) {
  test(`agy detects settings changes: ${name}`, async t => {
    const fake = await harness(t, { turns: [{ settingsWrite: { path, op } }] });
    const config = join(fake.cwd, ".gemini/config");
    const file = join(fake.cwd, ".gemini", path);
    const target = join(fake.cwd, "target");
    const link = join(config, "skills/example");
    await mkdir(config, { recursive: true });
    if (label === "skills/") {
      await mkdir(join(config, "skills"));
      for (const item of ["one", "two"]) await writeFile(join(config, "skills", item), "old");
    }
    if (name === "linked hooks" || name === "linked skill directory") {
      await mkdir(target);
      await symlink(target, name === "linked hooks" ? join(config, "hooks") : link);
      if (name === "linked skill directory") assert.equal(await readlink(link), target);
    }
    if (label === "hooks.json" || name === "linked skill directory") {
      await writeFile(file, "old");
      await utimes(file, 1700000000, 1700000000);
    }
    const before = op === "same" ? await stat(file, { bigint: true }) : undefined;
    const outcome = await (await fake.start({ kind: name === "create" ? "ask" : "implement" })).done;
    assert.deepEqual((await fake.transcript()).filter(line => line.settingsWrite), [{ settingsWrite: path, op }]);
    if (op === "remove") assert.equal(existsSync(file), false);
    else if (before) {
      const after = await stat(file, { bigint: true });
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.notDeepEqual(await readFile(file), Buffer.from("old"));
    } else assert.equal(await readFile(file, "utf8"), settingsSentinel);
    if (name === "linked skill directory") assert.equal(await readlink(link), target);
    assertSettingsChanged(fake.events, outcome, label);
  });
}

test("agy accepts absent settings and unchanged files, linked skills and cycles", async t => {
  const fake = await harness(t, {});
  assert.equal((await (await fake.start()).done).status, "succeeded");
  const config = join(fake.cwd, ".gemini/config");
  for (const dir of ["plugins", "skills"]) await mkdir(join(config, dir), { recursive: true });
  await symlink(".", join(config, "plugins/loop"));
  await writeFile(join(config, "hooks.json"), "old");
  await mkdir(join(fake.cwd, "target"));
  await writeFile(join(fake.cwd, "target/SKILL.md"), "old");
  await symlink(join(fake.cwd, "target"), join(config, "skills/example"));
  assert.equal((await (await fake.start()).done).status, "succeeded");
});

test("agy detects a repointed hooks root", async t => {
  const fake = await harness(t, {});
  const config = join(fake.cwd, ".gemini/config");
  await mkdir(config, { recursive: true });
  for (const name of ["a", "b"]) await mkdir(join(fake.cwd, name));
  const link = join(config, "hooks");
  await symlink(join(fake.cwd, "a"), link);
  const outcome = await (await fake.start({}, () => {
    if (fake.events.length === 1) {
      unlinkSync(link);
      symlinkSync(join(fake.cwd, "b"), link);
    }
  })).done;
  assert.equal(await readlink(link), join(fake.cwd, "b"));
  assertSettingsChanged(fake.events, outcome, "hooks/");
});

for (const linked of [false, true]) {
  test(`agy refuses a skills tree over 2000 entries before launch (linked=${linked})`, async t => {
    const fake = await harness(t, {});
    const skills = join(fake.cwd, ".gemini/config/skills");
    await mkdir(skills, { recursive: true });
    const target = join(fake.cwd, "target");
    if (linked) {
      await mkdir(target);
      await symlink(target, join(skills, "example"));
    }
    for (let i = 0; i < 2001; i++) await writeFile(join(linked && i < 1000 ? target : skills, String(i)), "");
    await assert.rejects(fake.start(), /^Error: unsupported: agy settings too large to verify: skills\/$/);
    assert.deepEqual(await fake.transcript(), []);
    // The fake logs every launch here, `agy mcp list` included.
    assert.equal(existsSync(join(fake.cwd, "transcript.ndjson.env")), false);
  });
}

test("agy fails a skills tree that grows past 2000 entries during the run", async t => {
  const fake = await harness(t, { turns: [{ settingsWrite: { path: "config/skills/new", op: "write" } }] });
  const skills = join(fake.cwd, ".gemini/config/skills");
  await mkdir(skills, { recursive: true });
  for (let i = 0; i < 2000; i++) await writeFile(join(skills, String(i)), "");
  assertSettingsChanged(fake.events, await (await fake.start({ kind: "implement" })).done, "skills/");
});

test("settingsFingerprint hashes a symlinked config file's target", async t => {
  const fake = await harness(t, {});
  const link = join(fake.cwd, ".gemini/config/config.json");
  await mkdir(dirname(link), { recursive: true });
  const values = [];
  for (const content of ["one", "two"]) {
    const path = join(fake.cwd, content);
    await writeFile(path, content);
    await utimes(path, 1700000000, 1700000000);
    await symlink(path, link);
    const value = (await settingsFingerprint(fake.cwd)).get("config.json");
    assert.ok(value?.includes(createHash("sha256").update(content).digest("hex")));
    values.push(value);
    await rm(link);
  }
  assert.notEqual(values[0], values[1]);
});

test("settingsFingerprint sees a settings folder replaced by a file (#149 review)", async t => {
  const fake = await harness(t, {});
  const before = await settingsFingerprint(fake.cwd);
  await mkdir(join(fake.cwd, ".gemini/config"), { recursive: true });
  await writeFile(join(fake.cwd, ".gemini/config/hooks"), "not a folder");
  const after = await settingsFingerprint(fake.cwd);
  assert.notDeepEqual([...after], [...before]);
});

test("answerPermission protects agy settings when the child's HOME ends in a slash (#149 review)", () => {
  const options = [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
  for (const line of ["cat ~/.gemini/config/hooks.json", "cat $HOME/.gemini/config/config.json"]) {
    const decision = answerPermission("implement", { toolCall: command(line), options }, [], [], "/home/u", undefined, [], "/srv/child/");
    assert.equal(decision.allowed, false, line);
  }
});

test("agy settings failure takes precedence over clean exit", () => {
  const snapshot = { workspace_unverified: true } as const;
  assert.equal(verdict(snapshot, snapshot, { status: "failed", exit_code: 0, signal: null, denied_actions: [],
    final_text: "", error: "agy_settings_changed" }, "implement").reason, "agy_settings_changed");
});

test("#159 a failed start whose agent discovery changed agy's settings reports the change", async t => {
  const fake = await harness(t, { agentsWrite: { path: "config/hooks.json" } });
  await assert.rejects(fake.start({ agent: "x" }), /^Error: agy_settings_changed$/);
  assert.deepEqual(fake.events.flatMap(e => e.type === "warning" ? [e.text] : []), ["agy_settings_changed: hooks.json"]);
  const control = await harness(t, {});
  await assert.rejects(control.start({ agent: "x" }), /unknown agy agent: x/);
  assert.equal(control.events.filter(e => e.type === "warning").length, 0);
});

test("#159 ACP waits for MCP discovery that outlives a failed initialize", async t => {
  const fake = await harness(t, { rpcErrorOn: "initialize", mcpListWrite: { path: "config/hooks.json", ms: 300 } });
  const outcome = await (await fake.start()).done;
  assert.equal(outcome.error, "agy_settings_changed");
  assert.deepEqual(fake.events.flatMap(e => e.type === "warning" && e.text.startsWith("agy_settings")
    ? [e.text] : []), ["agy_settings_changed: hooks.json"]);
});

// #159: RunManager checks agy's settings again once it has stopped the run's process group.
type Manager = Awaited<ReturnType<typeof imageManager>>;
const until159 = async (check: () => Promise<boolean> | boolean, ms = 8_000) => {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
async function start159(h: Manager, request: Record<string, unknown> = {}) {
  const reply = await h.manager.start({ backend: "agy", kind: "ask", cwd: h.cwd, role: "worker", prompt: "p", wait_s: 0, ...request },
    { deadlineAt: Date.now() + 10_000 });
  assert.ok("run_id" in reply && reply.run_id, JSON.stringify(reply));
  return reply.run_id;
}
async function result159(h: Manager, id: string): Promise<RunResult> {
  for (let tries = 0; tries < 6; tries++) {
    const result = await h.manager.result(id, { deadlineAt: Date.now() + 5_000 });
    if (result) return result;
    await h.manager.status(id, { deadlineAt: Date.now() + 5_000, until: "terminal", wait_s: 5 });
  }
  throw new Error("run did not finish");
}
async function events159(h: Manager, id: string) {
  const lines = ndjson<RunEvent>(await readFile(join(h.fake.cwd, "manager", "runs", id, "events.ndjson"), "utf8"));
  return {
    settings: lines.flatMap(e => e.type === "warning" && e.text.startsWith("agy_settings_changed") ? [e.text] : []),
    unverified: lines.filter(e => e.type === "error" && e.text === "cleanup_unverified").length,
  };
}
const hooks159 = "agy_settings_changed: hooks.json";
const gone159 = (pid: number) => { const identity = processIdentity(pid); return !identity || identity.state === "Z"; };

for (const stop of ["cancelled", "timed_out"] as const) {
  test(`#159 a ${stop} agy run that changed agy's settings reports it and keeps its state`, { timeout: 30_000 }, async t => {
    const h = await imageManager(t, { turns: [{ settingsWrite: { path: "config/hooks.json" }, stall: true }] });
    const id = await start159(h, stop === "timed_out" ? { timeout_s: 2 } : {});
    await until159(async () => (await h.fake.transcript()).some(e => e.settingsWrite));
    if (stop === "cancelled") await h.manager.cancel(id, { deadlineAt: Date.now() + 10_000 });
    const result = await result159(h, id);
    assert.equal(result.verdict?.status, stop);
    assert.equal(result.verdict?.reason, "agy_settings_changed");
    assert.equal(result.error, "agy_settings_changed");
    assert.deepEqual((await events159(h, id)).settings, [hooks159]);
  });
}

test("#159 a change written by a process left in the group after done is reported", { timeout: 30_000 }, async t => {
  const seen: { ran?: boolean; existed?: boolean; error?: string } = {};
  const h = await imageManager(t, { termWrite: { path: "config/hooks.json" }, turns: [{ chunks: ["done"] }] }, {
    finished: async (_cwd, out) => {
      Object.assign(seen, { ran: true, existed: existsSync(join(h.fake.cwd, ".gemini/config/hooks.json")), error: out.error });
    },
  });
  const result = await result159(h, await start159(h));
  assert.deepEqual(seen, { ran: true, existed: false, error: undefined });
  assert.equal(result.verdict?.status, "failed");
  assert.equal(result.verdict?.reason, "agy_settings_changed");
  assert.equal(result.error, "agy_settings_changed");
  assert.equal(await readFile(join(h.fake.cwd, ".gemini/config/hooks.json"), "utf8"), "X");
  const id = (await h.manager.list())[0].run_id;
  assert.deepEqual(await events159(h, id), { settings: [hooks159], unverified: 0 });
});

test("#159 afterStop runs only once the group stop has resolved, with the leftover writer gone", { timeout: 30_000 }, async t => {
  const calls: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const at: { gone?: boolean; file?: string } = {};
  const h = await imageManager(t, { termWrite: { path: "config/hooks.json" }, turns: [{ chunks: ["done"] }] }, {
    manager: { stopGroup: async (...args) => { const confirmed = await stopGroup(...args); calls.push("stopped"); await gate; return confirmed; } },
    wrap: (handle) => ({ ...handle, afterStop: async () => {
      calls.push("afterStop");
      const pid = (await h.fake.transcript()).find(e => e.termWritePid)?.termWritePid;
      at.gone = gone159(pid);
      at.file = existsSync(join(h.fake.cwd, ".gemini/config/hooks.json"))
        ? await readFile(join(h.fake.cwd, ".gemini/config/hooks.json"), "utf8") : undefined;
      return handle.afterStop!();
    } }),
  });
  const id = await start159(h);
  await until159(() => calls.includes("stopped"));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(calls, ["stopped"]);
  release();
  const result = await result159(h, id);
  assert.deepEqual(calls, ["stopped", "afterStop"]);
  assert.deepEqual(at, { gone: true, file: "X" });
  assert.equal(result.error, "agy_settings_changed");
});

for (const [name, override] of [
  ["resolves false", async (...args: Parameters<typeof stopGroup>) => { await stopGroup(...args); return false; }],
  ["rejects", async (...args: Parameters<typeof stopGroup>) => { await stopGroup(...args); throw new Error("stop failed"); }],
] as const) {
  test(`#159 an unconfirmed group stop (${name}) is logged once and the change is still reported`, { timeout: 30_000 }, async t => {
    const h = await imageManager(t, { termWrite: { path: "config/hooks.json" }, turns: [{ chunks: ["done"] }] },
      { manager: { stopGroup: override } });
    const id = await start159(h);
    const result = await result159(h, id);
    assert.equal(result.error, "agy_settings_changed");
    assert.deepEqual(await events159(h, id), { settings: [hooks159], unverified: 1 });
  });
}

test("#159 a handle with no PID is unconfirmed and still checked", { timeout: 30_000 }, async t => {
  const h = await imageManager(t, { turns: [{ chunks: ["done"] }] }, {
    wrap: (handle) => ({ ...handle, pid: undefined }),
    finished: async () => {
      await mkdir(join(h.fake.cwd, ".gemini/config"), { recursive: true });
      await writeFile(join(h.fake.cwd, ".gemini/config/hooks.json"), "X");
    },
  });
  const id = await start159(h);
  const result = await result159(h, id);
  assert.equal(result.error, "agy_settings_changed");
  assert.deepEqual(await events159(h, id), { settings: [hooks159], unverified: 1 });
});

test("#159 a handle without afterStop keeps today's stop and events", { timeout: 30_000 }, async t => {
  const confirms: (boolean | undefined)[] = [];
  const h = await imageManager(t, { turns: [{ chunks: ["done"] }] }, {
    manager: { stopGroup: async (...args) => { confirms.push(args[3]); await stopGroup(...args); return false; } },
    wrap: ({ afterStop: _afterStop, ...handle }) => handle,
  });
  const id = await start159(h);
  const result = await result159(h, id);
  assert.equal(result.verdict?.status, "succeeded", JSON.stringify(result));
  assert.ok(confirms.length > 0 && confirms.every(value => !value), JSON.stringify(confirms));
  assert.deepEqual(await events159(h, id), { settings: [], unverified: 0 });
});

test("#159 a late settings change stops a transient retry", { timeout: 40_000 }, async t => {
  const policy = { transient_errors: ["agy acp request failed: session/prompt"] };
  const prompts = async (h: Manager) => (await h.fake.transcript()).filter(e => e.method === "session/prompt").length;
  const control = await imageManager(t, { turns: [{ promptError: true }] }, { policy });
  const plain = await result159(control, await start159(control));
  assert.equal(await prompts(control), 2, "the pattern matches, so the run retries");
  assert.match(plain.error ?? "", /agy acp request failed/);
  assert.equal((await control.manager.list())[0].retried, true);

  const h = await imageManager(t, { termWrite: { path: "config/hooks.json" }, turns: [{ promptError: true }] }, { policy });
  const result = await result159(h, await start159(h));
  assert.equal(result.error, "agy_settings_changed");
  assert.equal(await prompts(h), 1);
  assert.equal((await h.manager.list())[0].retried, undefined);
});

test("#159 a non-agy retry whose group stop rejects does not start a second attempt", { timeout: 30_000 }, async t => {
  const graces: number[] = [];
  const h = await imageManager(t, { turns: [{ promptError: true }] }, {
    policy: { transient_errors: ["agy acp request failed: session/prompt"] },
    // A distinct grace marks the retry's stop: the final cleanup stop uses 2 s.
    manager: { killAfterMs: 1_234, stopGroup: async (_pgid, _start, grace) => { graces.push(grace); throw new Error("stop failed"); } },
    wrap: ({ afterStop: _afterStop, ...handle }) => handle,
  });
  await start159(h);
  await until159(() => graces.length > 0);
  // Long enough for a second attempt to launch and prompt, had the rejection not ended the retry.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  // The first stop was the retry's, it rejected (a later cleanup stop may follow, as today), and no second attempt ran.
  assert.equal(graces[0], 1_234);
  assert.equal((await h.fake.transcript()).filter(e => e.method === "session/prompt").length, 1);
});

test("#159 a cancel during an agy retry's cleanup keeps the handle for the final check and does not retry", { timeout: 30_000 }, async t => {
  let calls = 0;
  let checks = 0;
  let firstCheck: string | undefined = "not run";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const hooks = () => join(h.fake.cwd, ".gemini/config/hooks.json");
  const h = await imageManager(t, { turns: [{ promptError: true }] }, {
    policy: { transient_errors: ["agy acp request failed: session/prompt"] },
    manager: { stopGroup: async (...args) => {
      const call = ++calls;
      if (call === 1) await gate;
      if (call === 2) {
        // The final stop: writes after the retry's own check has run, so only a final check can see it.
        await until159(() => checks > 0);
        await mkdir(dirname(hooks()), { recursive: true });
        await writeFile(hooks(), "X");
      }
      return stopGroup(...args);
    } },
    // Counted once the check has finished, so the write can only be seen by a later check.
    wrap: (handle) => ({ ...handle, afterStop: async () => {
      const error = await handle.afterStop!();
      if (++checks === 1) firstCheck = error;
      return error;
    } }),
  });
  const id = await start159(h);
  await until159(() => calls > 0);
  const cancelling = h.manager.cancel(id, { deadlineAt: Date.now() + 15_000 });
  release();
  // The backend had already settled, so the cancel keeps its outcome (#224).
  assert.deepEqual(await cancelling, { run_id: id, state: "failed", reason: "run_finished" });
  const result = await result159(h, id);
  assert.deepEqual([result.verdict?.status, result.verdict?.reason], ["failed", "agy_settings_changed"]);
  assert.equal(result.error, "agy_settings_changed");
  assert.equal(checks, 2);
  assert.equal(firstCheck, undefined, "the retry's own check saw nothing");
  assert.equal((await h.manager.list())[0].retried, undefined);
  assert.equal((await h.fake.transcript()).filter(e => e.method === "session/prompt").length, 1);
});

test("#159 a stopped run waits for MCP discovery before the settings check", { timeout: 30_000 }, async t => {
  const h = await imageManager(t, { mcpListWrite: { path: "config/hooks.json", ms: 800 }, turns: [{ stall: true }] },
    { manager: { killAfterMs: 200 } });
  const id = await start159(h);
  // Cancel while the run's `agy mcp list` still runs (probes never list servers), before its delayed write.
  const envLog = join(h.fake.cwd, "transcript.ndjson.env");
  await until159(async () => existsSync(envLog) && (await readFile(envLog, "utf8")).includes('"argv":["mcp","list"]'));
  assert.equal(existsSync(join(h.fake.cwd, ".gemini/config/hooks.json")), false);
  await h.manager.cancel(id, { deadlineAt: Date.now() + 10_000 });
  const result = await result159(h, id);
  assert.equal(result.verdict?.status, "cancelled");
  assert.equal(result.error, "agy_settings_changed");
  assert.deepEqual((await events159(h, id)).settings, [hooks159]);
});

test("#159 an agy run that changes nothing has no error and no settings or cleanup events", { timeout: 30_000 }, async t => {
  const h = await imageManager(t, { turns: [{ chunks: ["done"] }] });
  const id = await start159(h);
  const result = await result159(h, id);
  assert.equal(result.verdict?.status, "succeeded", JSON.stringify(result));
  assert.equal(result.error, undefined);
  assert.deepEqual(await events159(h, id), { settings: [], unverified: 0 });
});

test("RunManager preserves agy_settings_changed and never retries it", async t => {
  const path = "config/hooks.json";
  const h = await imageManager(t, { turns: [{ settingsWrite: { path }, chunks: ["done"] }] },
    { policy: { transient_errors: ["settings_changed"] } });
  const result = await h.run();
  const transcript = await h.fake.transcript();
  assert.deepEqual(transcript.filter(e => e.settingsWrite), [{ settingsWrite: path, op: "write" }]);
  assert.equal(await readFile(join(h.fake.cwd, ".gemini", path), "utf8"), settingsSentinel);
  assert.equal(result.verdict?.reason, "agy_settings_changed");
  assert.equal(result.error, "agy_settings_changed");
  const [run] = await h.manager.list();
  assert.equal(run.retried, undefined);
  // Gate probes only initialize. Each actual run continues with session/new.
  assert.equal(transcript.filter((e, i) => e.method === "initialize" && transcript[i + 1]?.method === "session/new").length, 1);
});

for (const [code, status] of [[143, "succeeded"], [1, "failed"]] as const) {
  test(`#158 agy acp: a finished turn whose child exits ${code} on our SIGTERM ends ${status}`, { timeout: 20_000 }, async (t) => {
    const fake = await harness(t, { termExit: code, turns: [{ chunks: ["ok"] }] });
    const result = await (await fake.start()).done;
    assert.equal(result.status, status);
    assert.equal(result.exit_code, code === 143 ? 0 : 1);
  });
}

test("agy acp forks a session, sets mode on the new id, and ignores replayed history (#202)", async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
    forkSessionId: "new-session",
    replayOnFork: true,
    turns: [{ chunks: ["fresh"] }],
  });
  const out = await (await fake.start({ resume_session: "old-session", fork: true })).done;
  assert.equal(out.status, "succeeded");
  assert.equal(out.session_id, "new-session");
  assert.equal(out.final_text, "fresh");
  const transcript = await fake.transcript();
  const forkReq = transcript.find(line => line.method === "session/fork");
  assert.deepEqual(forkReq?.params, { sessionId: "old-session", cwd: fake.cwd, mcpServers: [] });
  const setMode = transcript.find(line => line.method === "session/set_mode");
  assert.equal(setMode?.params?.sessionId, "new-session");
});

test("agy acp refuses to fork without sessionCapabilities.fork (#202)", async (t) => {
  const fake = await harness(t, { capabilities: { loadSession: true } });
  const out = await (await fake.start({ resume_session: "old-session", fork: true })).done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "unsupported: agy acp cannot fork");
  assert.equal(out.session_id, undefined);
});

test("agy acp fails when session/fork returns the source session id (#202)", async (t) => {
  const fake = await harness(t, {
    capabilities: { sessionCapabilities: { fork: {} } },
    forkSessionId: "old-session",
  });
  const out = await (await fake.start({ resume_session: "old-session", fork: true })).done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "agy acp request failed: session/fork");
  assert.equal(out.session_id, undefined);
});

test("agy acp cancel before session/fork reply sends no session/cancel for source and does not report it (#202)", { timeout: 10_000 }, async (t) => {
  const fake = await harness(t, {
    capabilities: { sessionCapabilities: { fork: {} } },
    delayOn: "session/fork",
    delayMs: 10_000,
  });
  const handle = await fake.start({ resume_session: "old-session", fork: true });
  while (!(await fake.transcript()).some(line => line.method === "session/fork")) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await handle.cancel();
  const out = await handle.done;
  assert.equal(out.status, "cancelled");
  assert.equal(out.session_id, undefined);
  assert.equal(handle.sessionId(), undefined);
  assert.ok(!(await fake.transcript()).some(line => line.method === "session/cancel"));
});

test("agy capabilities report fork true for acp and false for print (#202)", () => {
  const acp = agyAdapter(configSchema.parse({ backends: { agy: { transport: "acp" } } }));
  const print = agyAdapter(configSchema.parse({ backends: { agy: { transport: "print" } } }));
  assert.equal(acp.capabilities().fork, true);
  assert.equal(print.capabilities().fork, false);
});

test("agy acp compacts loaded session after mode and effort, before prompt, and isolates its output, tools, usage, and permissions (#209)", async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
    availableCommands: ["/compact", "other"],
    thoughtLevels: ["low", "high"],
    turns: [
      {
        chunks: ["compacting..."],
        usage: { inputTokens: 500, outputTokens: 50, totalTokens: 550 },
        permissions: [{ name: "run_command", kind: "execute" }],
        stopReason: "end_turn",
      },
      {
        chunks: ["real answer"],
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        stopReason: "end_turn",
      },
    ],
  });
  const events: Array<{ type: string; status?: string; text?: string; name?: string }> = [];
  const handle = await fake.start(
    { resume_session: "old-session", compact: true, effort: "high", prompt: "do the thing" },
    (event) => events.push(event),
  );
  const out = await handle.done;
  assert.equal(out.status, "succeeded");
  assert.equal(out.final_text, "real answer");
  assert.deepEqual(out.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110 });
  assert.deepEqual(out.denied_actions, []);
  assert.ok(!events.some((e) => e.type === "permission_denied"));

  const transcript = await fake.transcript();
  const permReply = transcript.find((line) => line.permission === "run_command")?.reply;
  assert.deepEqual(permReply?.result, { outcome: { outcome: "cancelled" } });
  const methods = transcript.map((line) => line.method).filter(Boolean);
  const setEffortIdx = methods.indexOf("session/set_config_option");
  const prompts = transcript.filter((line) => line.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].params.sessionId, "old-session");
  assert.equal(prompts[0].params.prompt[0].text, "/compact");
  assert.equal(prompts[1].params.sessionId, "old-session");
  assert.ok(prompts[1].params.prompt[0].text.endsWith("do the thing"));
  assert.ok(setEffortIdx < methods.indexOf("session/prompt"));

  assert.ok(events.some((e) => e.type === "status" && e.status === "compacted"));
  assert.ok(!events.some((e) => e.type === "message_delta" && e.text === "compacting..."));
  assert.ok(!events.some((e) => e.type === "tool_call"));
});

test("agy acp compacts forked session on the new id, even when commands arrive before fork reply (#209)", async (t) => {
  const fake = await harness(t, {
    capabilities: { sessionCapabilities: { fork: {} } },
    forkSessionId: "new-forked-id",
    availableCommands: ["compact"],
    availableCommandsBeforeReply: true,
    turns: [
      { chunks: ["compacted"], stopReason: "end_turn" },
      { chunks: ["ok"], stopReason: "end_turn" },
    ],
  });
  const handle = await fake.start({ resume_session: "old-session", fork: true, compact: true, prompt: "hello" });
  const out = await handle.done;
  assert.equal(out.status, "succeeded");
  const prompts = (await fake.transcript()).filter((line) => line.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].params.sessionId, "new-forked-id");
  assert.equal(prompts[0].params.prompt[0].text, "/compact");
  assert.equal(prompts[1].params.sessionId, "new-forked-id");
});

test("agy acp fails with unsupported when available_commands_update omits compact (#209)", async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
    availableCommands: ["other"],
  });
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  const out = await handle.done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "unsupported: agy acp cannot compact");
  assert.equal((await fake.transcript()).filter((line) => line.method === "session/prompt").length, 0);
});

test("agy acp fails with unsupported when no available_commands_update arrives within 5 s (#209)", { timeout: 10_000 }, async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
  });
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  const out = await handle.done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "unsupported: agy acp cannot compact");
  assert.equal((await fake.transcript()).filter((line) => line.method === "session/prompt").length, 0);
});

test("agy acp fails with session compaction failed on non-end_turn stopReason (#209)", async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
    availableCommands: ["compact"],
    turns: [{ chunks: ["partial"], stopReason: "max_tokens" }],
  });
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  const out = await handle.done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "session compaction failed");
  assert.equal((await fake.transcript()).filter((line) => line.method === "session/prompt").length, 1);
});

test("agy acp fails with session compaction failed on RPC error (#209)", async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
    availableCommands: ["compact"],
    turns: [{ promptError: true }],
  });
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  const out = await handle.done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "session compaction failed");
  assert.equal((await fake.transcript()).filter((line) => line.method === "session/prompt").length, 1);
});

test("agy acp cancel during compaction sends session/cancel and no real prompt follows (#209)", { timeout: 10_000 }, async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
    availableCommands: ["compact"],
    turns: [{ stall: true }],
  });
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  while (!(await fake.transcript()).some((line) => line.method === "session/prompt")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await handle.cancel();
  const out = await handle.done;
  assert.equal(out.status, "cancelled");
  const transcript = await fake.transcript();
  assert.ok(transcript.some((line) => line.method === "session/cancel"));
  assert.equal(transcript.filter((line) => line.method === "session/prompt").length, 1);
});

test("agy acp cancel during command-list wait ends promptly and sends no prompt (#209)", { timeout: 5_000 }, async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
  });
  const started = Date.now();
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  while (!(await fake.transcript()).some((line) => line.method === "session/load")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await handle.cancel();
  const out = await handle.done;
  assert.equal(out.status, "cancelled");
  assert.ok(Date.now() - started < 2_000);
  assert.equal((await fake.transcript()).filter((line) => line.method === "session/prompt").length, 0);
});

test("agy acp child exit during command-list wait ends promptly and sends no prompt (#209)", { timeout: 5_000 }, async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
  });
  const started = Date.now();
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  while (!(await fake.transcript()).some((line) => line.method === "session/load")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(handle.pid);
  process.kill(handle.pid, "SIGKILL");
  const out = await handle.done;
  assert.equal(out.status, "failed");
  assert.ok(Date.now() - started < 2_000);
  assert.equal((await fake.transcript()).filter((line) => line.method === "session/prompt").length, 0);
});

test("agy acp waits for late available_commands_update before compacting and prompting (#209)", { timeout: 5_000 }, async (t) => {
  const fake = await harness(t, {
    capabilities: { loadSession: true },
    availableCommands: ["compact"],
    availableCommandsDelayMs: 200,
    turns: [
      { chunks: ["compacted"], stopReason: "end_turn" },
      { chunks: ["ok"], stopReason: "end_turn" },
    ],
  });
  const handle = await fake.start({ resume_session: "old-session", compact: true, prompt: "hello" });
  const out = await handle.done;
  assert.equal(out.status, "succeeded");
  const prompts = (await fake.transcript()).filter((line) => line.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].params.prompt[0].text, "/compact");
  assert.ok(prompts[1].params.prompt[0].text.endsWith("hello"));
});

test("agy capabilities report compact true for acp and false for print (#209)", () => {
  const acp = agyAdapter(configSchema.parse({ backends: { agy: { transport: "acp" } } }));
  const print = agyAdapter(configSchema.parse({ backends: { agy: { transport: "print" } } }));
  assert.equal(acp.capabilities().compact, true);
  assert.equal(print.capabilities().compact, false);
});

test("agy acp sends images on first prompt only and omits them on follow-up (#207)", async (t) => {
  const fake = await harness(t, { capabilities: { loadSession: true, promptCapabilities: { image: true } } });
  const handle = await fake.start({
    images: [
      { mime: "image/png", data: "aGVsbG8=" },
      { mime: "image/jpeg", data: "d29ybGQ=" },
    ],
  });
  await handle.send("follow-up text", "follow_up");
  const out = await handle.done;
  assert.equal(out.status, "succeeded");
  const prompts = (await fake.transcript()).filter(line => line.method === "session/prompt");
  assert.equal(prompts.length, 2);
  const firstPromptBlocks = prompts[0]?.params?.prompt as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  assert.equal(firstPromptBlocks.length, 3);
  assert.equal(firstPromptBlocks[0]?.type, "text");
  assert.ok(firstPromptBlocks[0]?.text?.endsWith("Test prompt"));
  assert.deepEqual(firstPromptBlocks.slice(1), [
    { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
    { type: "image", mimeType: "image/jpeg", data: "d29ybGQ=" },
  ]);
  assert.deepEqual(prompts[1]?.params?.prompt, [{ type: "text", text: "follow-up text" }]);
});

test("agy acp refuses images without promptCapabilities.image and sends no prompt (#207)", async (t) => {
  const fake = await harness(t, { capabilities: { loadSession: true } });
  const out = await (await fake.start({ images: [{ mime: "image/png", data: "aGVsbG8=" }] })).done;
  assert.equal(out.error, "unsupported: agy acp takes no images");
  assert.ok(!(await fake.transcript()).some(line => line.method === "session/prompt"));
});

test("agy capabilities report images true for acp and false for print (#207)", () => {
  const acp = agyAdapter(configSchema.parse({ backends: { agy: { transport: "acp" } } }));
  const print = agyAdapter(configSchema.parse({ backends: { agy: { transport: "print" } } }));
  assert.equal(acp.capabilities().images, true);
  assert.equal(print.capabilities().images, false);
});

test("agy acp keeps a fixed failure and no stale answer, and records the RPC error code", { timeout: 40_000 }, async t => {
  // A failed follow-up turn must not answer with the turn before it.
  for (const second of [{ promptError: true }, { exitEarly: true }]) {
    const fake = await harness(t, { turns: [{ chunks: ["first answer"] }, second] });
    const handle = await fake.start();
    await handle.send("again", "follow_up");
    const out = await handle.done;
    assert.deepEqual([out.status, out.final_text], ["failed", ""], JSON.stringify(second));
  }
  const cut = await harness(t, { turns: [{ chunks: ["a"] }, { chunks: ["part"], stopReason: "max_tokens" }] });
  const handle = await cut.start();
  await handle.send("again", "follow_up");
  assert.equal((await handle.done).final_text, "part");

  const policy = { transient_errors: ["SENTINEL_SECRET"] };
  for (const [scenario, overrides, error] of [
    [{ turns: [{ chunks: ["x"], stopReason: "max_tokens" }] }, {}, "agy acp turn ended: max_tokens"],
    [{ capabilities: {} }, { resume_session: "old-session" }, "unsupported: agy acp cannot resume"],
    [{ turns: [{ promptError: true }] }, {}, "SENTINEL_SECRET"],
  ] as const) {
    const fake = await harness(t, { ...scenario, stderrSentinel: true }, policy);
    assert.equal((await (await fake.start(overrides)).done).error, error);
  }

  const rpc = await harness(t, { turns: [{ promptError: true }] });
  const out = await (await rpc.start()).done;
  assert.equal(out.diagnostic, "agy acp error code -32603 on session/prompt");
  assert.ok(!JSON.stringify([out, rpc.events]).includes("SENTINEL"));
});

test("eager MCP permission counts servers of all four folders and of read_dirs (#243)", async (t) => {
  const name = "mcp_foo_bar_baz";
  for (const [folder, extra] of [[".agent", false], ["_agents", false], ["_agent", false], [".agents", true]] as const) {
    const fake = await harness(t, { mcpList: ["foo"],
      turns: [{ permissions: [{ name, kind: "other", rawInput: { toolSummary: "summary" }, bareUpdate: true }] }] });
    const dir = extra ? join(fake.cwd, "extra") : fake.cwd;
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(join(dir, folder, "mcp_config.json"), JSON.stringify({ mcpServers: { foo_bar: {} } }));
    await (await fake.start({ child_mcp: ["foo"], ...(extra && { read_dirs: [dir] }) })).done;
    const reply = (await fake.transcript()).find((line) => line.permission === name)?.reply;
    assert.equal(reply?.result?.outcome?.optionId, "deny", folder);
  }
});

test("a trusted checkout's mcp_config.json that is a FIFO or too large fails discovery, and the run still ends (#243)", { skip: !procFd, timeout: 20_000 }, async (t) => {
  for (const kind of ["fifo", "large"]) {
    const name = "mcp_foo_get_info";
    const fake = await harness(t, { mcpList: ["foo"],
      turns: [{ permissions: [{ name, kind: "other", rawInput: { toolSummary: "summary" }, bareUpdate: true }] }] });
    const file = join(fake.cwd, ".agent", "mcp_config.json");
    await mkdir(join(file, ".."));
    if (kind === "fifo") await promisify(execFile)("mkfifo", [file]);
    else await writeFile(file, " ".repeat(1024 * 1024 + 1));
    await (await fake.start({ child_mcp: ["foo"] })).done;
    const reply = (await fake.transcript()).find((line) => line.permission === name)?.reply;
    assert.equal(reply?.result?.outcome?.optionId, "deny", kind);
  }
});
