import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { childMcpTools } from "../src/config.ts";
import { toolGate } from "../src/tool-gate.ts";

const hook = (server: string, tool: string) => JSON.stringify({ mcp_server: { name: server }, tool_name: `mcp__${server}__${tool}` });
const encode = (json: string) => Buffer.from(json).toString("base64url");
// A server no rule names is allowed, so only refused rules give code 2 here.
const unruled = (json: string) => toolGate(encode(json), hook("other", "write"), "NONCE");
const patterns = (count: number) => Array.from({ length: count }, () => "x");

test("the tool gate refuses every rule set the config schema refuses", () => {
  for (const json of [
    "null", "[]", '"a"', "1", '{"a":null}', '{"a":[]}', '{"a":"allow"}', '{"a":{}}',
    '{"a":{"allow":"x"}}', '{"a":{"allow":{"0":"x"}}}', '{"a":{"allow":[]}}', '{"a":{"block":[]}}',
    JSON.stringify({ a: { allow: patterns(65) } }), '{"a":{"allow":[1]}}', '{"a":{"allow":["x",null]}}',
    '{"a":{"allow":["a b"]}}', '{"a":{"allow":[""]}}', '{"a":{"allow":["x\\n"]}}',
    JSON.stringify({ a: { allow: ["x".repeat(129)] } }),
    '{"a":{"allow":["x"],"block":["y"]}}', '{"a":{"deny":["x"]}}', '{"a":{"allow":["x"],"extra":1}}',
    '{"a":{"__proto__":["x"]}}', '{"a":{"allow":["x"],"__proto__":{"block":["x"]}}}', '{"a":{"constructor":["x"]}}', '{"":{"allow":["x"]}}', '{"ok":{"allow":["x"]},"a":{}}',
  ]) {
    assert.deepEqual(unruled(json), { code: 2 }, json);
    assert.equal(childMcpTools.safeParse(JSON.parse(json)).success, false, json);
  }
  // zod drops a __proto__ server, so a rule for one would be lost: the gate refuses the whole set.
  assert.deepEqual(unruled('{"__proto__":{"allow":["x"]}}'), { code: 2 });
});

test("the tool gate accepts the rule sets the config schema accepts", () => {
  for (const json of [
    "{}", '{"a":{"allow":["get_*"]}}', '{"a":{"block":["A.b-c_9*"]},"b c":{"allow":["x"]}}',
    '{"constructor":{"block":["x"]}}', JSON.stringify({ a: { allow: patterns(64) } }), JSON.stringify({ a: { block: ["x".repeat(128)] } }),
  ]) {
    assert.deepEqual(unruled(json), { code: 0 }, json);
    assert.equal(childMcpTools.safeParse(JSON.parse(json)).success, true, json);
  }
  const rules = encode('{"a":{"allow":["get_*"]},"constructor":{"block":["x"]}}');
  assert.deepEqual(toolGate(rules, hook("a", "get_x"), "NONCE"), { code: 0 });
  assert.deepEqual(toolGate(rules, hook("a", "write"), "NONCE"), { code: 2, message: "blocked by child_mcp_tools [NONCE]: a/write" });
  assert.deepEqual(toolGate(rules, hook("constructor", "x"), "NONCE"), { code: 2, message: "blocked by child_mcp_tools [NONCE]: constructor/x" });
});

test("the tool-gate command loads neither zod nor Ajv", () => {
  const guard = `import { registerHooks } from "node:module";
registerHooks({ load(url, context, next) {
  if (/\\/node_modules\\/(zod|ajv)\\//.test(url)) throw new Error("unexpected import " + url);
  return next(url, context);
} });`;
  const run = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(guard)}`,
    fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "tool-gate", encode('{"a":{"allow":["get_*"]}}'), "NONCE"],
  { input: hook("a", "get_x"), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});
