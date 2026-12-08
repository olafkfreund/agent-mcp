import assert from "node:assert/strict";
import { test } from "node:test";
import { schemaCheck } from "../src/policy.ts";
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
