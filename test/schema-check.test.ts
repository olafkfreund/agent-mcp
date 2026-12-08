import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { schemaCheck, schemaMatch } from "../src/policy.ts";
import { FINDINGS_SCHEMA } from "../src/runs.ts";

test("schemaCheck validates faithfully and refuses what doesn't compile (#64)", () => {
  const findings = schemaCheck(FINDINGS_SCHEMA);
  assert.ok(findings);
  const finding = { file: null, line: null, severity: "nit", summary: "x" };
  assert.equal(findings({ findings: [finding], not_checked: null }), true);
  assert.equal(findings({ findings: [{ ...finding, severity: "huge" }], not_checked: null }), false);
  assert.equal(findings({ findings: [{ file: null, line: null, severity: "nit" }], not_checked: null }), false);
  assert.equal(findings({ findings: [{ ...finding, extra: 1 }], not_checked: null }), false);
  assert.equal(findings({ findings: [{ ...finding, line: 1.5 }], not_checked: null }), false);
  assert.equal(findings(undefined), false);
  // zod's fromJSONSchema accepted both of these.
  assert.equal(schemaCheck({ type: "object", required: ["b"] })?.({ a: 1 }), false);
  assert.equal(schemaCheck({ type: "object", required: ["b"], properties: { b: { default: 1 } } })?.({}), false);
  // Inherited properties neither satisfy nor break a schema.
  assert.equal(schemaCheck({ type: "object", required: ["constructor"] })?.({}), false);
  assert.equal(schemaCheck({ type: "object", properties: { toString: { type: "string" } } })?.({}), true);
  // ajv doesn't check a `__proto__` property, so a schema naming it doesn't compile here.
  assert.equal(schemaCheck(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')), undefined);
  assert.equal(schemaCheck(JSON.parse('{"type":"object","required":["__proto__"]}')), undefined);
  for (const schema of [
    { $ref: "#/nope" }, { type: "nope" }, { $schema: "http://json-schema.org/draft-07/schema#" },
    { $async: true, type: "object" },
  ]) assert.equal(schemaCheck(schema), undefined, JSON.stringify(schema));
  // A self-reference compiles but overflows the stack when checking: a mismatch, never a throw.
  assert.equal(schemaCheck({ $ref: "#" })?.({}), false);
});

test("schemaMatch matches like schemaCheck and ends a slow match (#82)", { timeout: 30_000 }, async () => {
  const finding = { file: null, line: null, severity: "nit", summary: "x" };
  for (const [schema, value] of [
    [FINDINGS_SCHEMA, { findings: [finding], not_checked: null }],
    [FINDINGS_SCHEMA, { findings: [{ ...finding, severity: "huge" }], not_checked: null }],
    [{ type: "object", required: ["b"] }, { a: 1 }],
    [{ type: "object", required: ["constructor"] }, {}],
    [{ type: "object", properties: { toString: { type: "string" } } }, {}],
    [{ $ref: "#" }, {}],
  ] as [Record<string, unknown>, unknown][]) {
    assert.equal(await schemaMatch(schema, value), schemaCheck(schema)?.(value) ? "match" : "mismatch", JSON.stringify(schema));
  }
  assert.equal(await schemaMatch({ type: "object" }, undefined), "mismatch");
  // Startup fits in the limit, so the timeouts below come from the match itself.
  assert.equal(await schemaMatch({ type: "string", pattern: "^a" }, "ab", 1000), "match");
  const slow = "a".repeat(40) + "b";
  let ticks = 0;
  const interval = setInterval(() => ticks++, 10);
  try {
    assert.equal(await schemaMatch({ type: "string", pattern: "^(a+)+$" }, slow, 1000), "timeout");
    assert.ok(ticks >= 3, `the main thread ticked ${ticks} times`);
  } finally {
    clearInterval(interval);
  }
  assert.equal(await schemaMatch({ type: "object", patternProperties: { "^(a+)+$": {} } }, { [slow]: 1 }, 1000), "timeout");
});

test("schemaMatch leaves nothing that keeps the process alive (#82)", { timeout: 30_000 }, async () => {
  const policy = new URL("../src/policy.ts", import.meta.url).href;
  const script = `import { schemaMatch } from ${JSON.stringify(policy)};
console.log(await schemaMatch({ type: "string", pattern: "^a" }, "ab", 5000));
console.log(await schemaMatch({ type: "string", pattern: "^(a+)+$" }, "a".repeat(40) + "b", 300));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 });
  assert.deepEqual(stdout.trim().split("\n"), ["match", "timeout"]);
});
