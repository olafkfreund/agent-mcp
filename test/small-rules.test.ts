import assert from "node:assert/strict";
import test from "node:test";
import { parseFenced } from "../src/backends/agy-acp.ts";
import { stderrTail } from "../src/backends/transport.ts";
import { terminalSafe } from "../src/terminal.ts";

test("terminalSafe escapes control, format and line separator characters", () => {
  assert.equal(terminalSafe("a\n\x1b\u202e\u2028\u{e0001}é"), "a\\u000a\\u001b\\u202e\\u2028\\u{e0001}é");
});

test("stderrTail keeps the last 4096 characters and the first pattern seen", () => {
  const tail = stderrTail(["overloaded", "rate limit"]);
  assert.equal(tail.transient, undefined);
  tail.read("over");
  tail.read("loaded");
  assert.equal(tail.transient, "overloaded");
  tail.read(`rate limit${"x".repeat(5000)}`);
  assert.equal(tail.text, "x".repeat(4096));
  assert.equal(tail.transient, "overloaded");
});

test("parseFenced reads bare and fenced JSON and throws on anything else", () => {
  for (const text of ['{"a":1}', '```json\n{"a":1}\n```', ' ```\n{"a":1}\n  ``` \n']) assert.deepEqual(parseFenced(text), { a: 1 });
  assert.throws(() => parseFenced("no"), SyntaxError);
});

test("values nobody imports are not exported", async () => {
  const unused = {
    "../src/backends/agy-acp.ts": ["ACP_PROTOCOL", "ACP_AGENT_NAME", "agySettingsPaths"],
    "../src/backends/claude.ts": ["READ_TOOLS", "claudeFailure"],
    "../src/backends/codex.ts": ["failureOf", "execUnauthorized"],
    "../src/policy.ts": ["SKILL_TEXT_LIMIT"],
    "../src/worktrees.ts": ["patchesDir", "journalName", "worktreeCleanItemSchema"],
  };
  for (const [path, names] of Object.entries(unused)) {
    const mod: Record<string, unknown> = await import(path);
    for (const name of names) assert.equal(name in mod, false, `${path} still exports ${name}`);
  }
});
