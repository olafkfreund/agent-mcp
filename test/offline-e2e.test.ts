import assert from "node:assert/strict";
import { test } from "node:test";
import { checkResult, parseVersion, readCounters } from "../scripts/offline-e2e.ts";

test("version matches the pin and distinguishes mismatch and garbage", () => {
  assert.equal(parseVersion("codex-cli 0.178.0\n"), "0.178.0");
  assert.notEqual(parseVersion("codex-cli 0.177.0"), "0.178.0");
  assert.equal(parseVersion("garbage"), undefined);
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
