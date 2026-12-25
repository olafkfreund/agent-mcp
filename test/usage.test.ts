import assert from "node:assert/strict";
import { test } from "node:test";
import { addUsage } from "../src/usage.ts";

test("addUsage sums field by field and keeps unobserved fields absent", () => {
  assert.deepEqual(addUsage({ input_tokens: 1, total_tokens: 3 }, { total_tokens: 4 }), { input_tokens: 1, total_tokens: 7 });
  assert.deepEqual(addUsage(undefined, { output_tokens: 0 }), { output_tokens: 0 });
  assert.deepEqual(addUsage({ input_tokens: 2 }, undefined), { input_tokens: 2 });
  assert.deepEqual(addUsage({ input_tokens: Number.NaN, total_tokens: 5 }, { total_tokens: Infinity }), { total_tokens: 5 });
  assert.equal(addUsage(undefined, undefined), undefined);
});
