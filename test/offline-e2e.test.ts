import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkClaudeResult, checkResult, parseVersion, readCounters } from "../scripts/offline-e2e.ts";

test("version matches the pin and distinguishes mismatch and garbage", () => {
  assert.equal(parseVersion("codex-cli 0.178.0\n"), "0.178.0");
  assert.notEqual(parseVersion("codex-cli 0.177.0"), "0.178.0");
  assert.equal(parseVersion("garbage"), undefined);
  assert.equal(parseVersion("2.1.332 (Claude Code)\n"), "2.1.332");
  assert.equal(parseVersion("2.1.332 (Claude Code) extra"), undefined);
});

test("route counters are required and located by name", () => {
  const snmp = "Ip: Forwarding OutNoRoutes OutRequests\nIp: 2 17 321";
  const snmp6 = "Ip6OutRequests 123\nIp6OutNoRoutes   8\n";
  assert.deepEqual(readCounters(snmp, snmp6), [17, 8]);
  assert.throws(() => readCounters(snmp.replace("OutNoRoutes", "Other"), snmp6));
  assert.throws(() => readCounters(snmp, "Ip6OutRequests 123"));
});

const first = { method: "POST", url: "/v1/responses", auth: false, model: "fake-model", user: "offline-probe", output: null };
const second = { ...first, output: "PROBE-CONTENT\nRead-only file system\nwrite_rc=1" };
test("two fixture requests and sandbox evidence pass", () => {
  checkResult("succeeded", "FIXTURE-DONE", [first, second], false);
});
test("rejects one request", () => {
  assert.throws(() => checkResult("succeeded", "FIXTURE-DONE", [first], false), /expected two requests/);
});
test("rejects auth present", () => {
  assert.throws(() => checkResult("succeeded", "FIXTURE-DONE", [first, { ...second, auth: true }], false), /authorization/);
});
for (const missing of second.output.split("\n")) {
  test(`rejects missing sandbox evidence: ${missing}`, () => {
    assert.throws(() => checkResult("succeeded", "FIXTURE-DONE",
      [first, { ...second, output: second.output.replace(missing, "") }], false), { message: `missing ${missing}` });
  });
}

test("the fake answers a Claude Messages turn: a Read of probe.txt, then FIXTURE-DONE (#188)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fake-messages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "requests.jsonl");
  const fake = fork(new URL("./offline/fake-provider.ts", import.meta.url), ["0", log, dir], { execArgv: [] });
  t.after(() => { fake.kill(); });
  const [{ ready, port }] = await once(fake, "message") as [{ ready: boolean; port: number }];
  assert.equal(ready, true);
  const turn = async (messages: unknown[]) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages?beta=true`, { method: "POST",
      headers: { authorization: "Bearer offline-fake", "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, tools: [{ name: "Read" }, { name: "Bash" }], messages }) });
    const events = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    return events;
  };
  const user = { role: "user", content: [{ type: "text", text: "PROJECT-NOTE" }, { type: "text", text: "offline-probe" }] };
  const tool = await turn([user]);
  assert.deepEqual(tool.map(event => event.type), ["message_start", "content_block_start", "content_block_delta",
    "content_block_stop", "message_delta", "message_stop"]);
  assert.equal(tool[1].content_block.name, "Read");
  assert.equal(JSON.parse(tool[2].delta.partial_json).file_path, join(dir, "probe.txt"));
  assert.equal(tool[4].delta.stop_reason, "tool_use");
  const done = await turn([user, { role: "assistant", content: [tool[1].content_block] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "1\tPROBE-CONTENT" }] },
      { type: "text", text: "PROJECT-SKILL" }] }]);
  assert.deepEqual(done.map(event => event.type), tool.map(event => event.type));
  assert.equal(done[1].content_block.type, "text");
  assert.equal(done[2].delta.text, "FIXTURE-DONE");
  assert.equal(done[4].delta.stop_reason, "end_turn");
  const rows = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows, [
    { method: "POST", url: "/v1/messages?beta=true", auth: true, model: "m", user: "offline-probe", output: null, tools: ["Read", "Bash"], note: true, skill: false },
    { method: "POST", url: "/v1/messages?beta=true", auth: true, model: "m", user: "offline-probe", output: "1\tPROBE-CONTENT", tools: ["Read", "Bash"], note: true, skill: true },
  ]);
});

const claudeFirst = { method: "POST", url: "/v1/messages?beta=true", auth: true, model: "sonnet", user: "offline-probe", output: null,
  tools: ["Bash", "Glob", "Grep", "Read", "ToolSearch"], note: true, skill: false };
const claudeSecond = { ...claudeFirst, output: "1\tPROBE-CONTENT" };
test("a Claude ask with the Read result and only read tools passes (#188)", () => {
  checkClaudeResult("succeeded", "FIXTURE-DONE", [claudeFirst, claudeSecond], false);
});
for (const [name, rows, pattern] of [
  ["a write tool", [claudeFirst, { ...claudeSecond, tools: [...claudeFirst.tools, "Write"] }], /write or MCP tool/],
  ["an MCP tool", [{ ...claudeFirst, tools: [...claudeFirst.tools, "mcp__x__y"] }, claudeSecond], /write or MCP tool/],
  ["missing auth", [claudeFirst, { ...claudeSecond, auth: false }], /authorization/],
  ["missing PROBE-CONTENT", [claudeFirst, { ...claudeSecond, output: "1\tother" }], /PROBE-CONTENT/],
  ["no CLAUDE.md", [{ ...claudeFirst, note: false }, claudeSecond], /CLAUDE\.md/],
  ["a project skill", [claudeFirst, { ...claudeSecond, skill: true }], /project skill/],
] as const) {
  test(`a Claude ask with ${name} fails (#188)`, () => {
    assert.throws(() => checkClaudeResult("succeeded", "FIXTURE-DONE", rows as never, false), pattern);
  });
}
test("a Claude ask that ran the project's hook fails", () => {
  assert.throws(() => checkClaudeResult("succeeded", "FIXTURE-DONE", [claudeFirst, claudeSecond], true), /project hook/);
});
