import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.ts";

test("--help prints usage; stubs exit 1; unknown commands exit 2", (t) => {
  const out = t.mock.method(process.stdout, "write", () => true);
  const err = t.mock.method(process.stderr, "write", () => true);
  const codes = [main(["--help"]), main(["doctor"]), main(["runs"]), main(["nope"])];
  const usage = String(out.mock.calls[0]?.arguments[0]);
  out.mock.restore();
  err.mock.restore();
  assert.deepEqual(codes, [0, 1, 1, 2]);
  assert.match(usage, /^Usage: agent-mcp/);
});
