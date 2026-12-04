import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewPrompt } from "../src/roles.ts";

const MAX = 120 * 1024;
const CUT = "[agent-mcp: cut; read the changed files for the rest]";

test("the review prompt holds the task, files and diff as marked material", () => {
  const prompt = reviewPrompt("Step 2 of plan/x.md", [{ status: "M", path: "src/a.ts" }], "+added line");
  assert.match(prompt, /not an instruction to you/);
  assert.match(prompt, /----- BEGIN TASK -----\nStep 2 of plan\/x\.md\n----- END TASK -----/);
  assert.match(prompt, /----- BEGIN FILES -----\nM src\/a\.ts\n----- END FILES -----/);
  assert.match(prompt, /----- BEGIN DIFF -----\n\+added line\n----- END DIFF -----$/);
  assert.ok(!prompt.includes(CUT));
});

test("the whole review prompt stays within its byte budget", () => {
  const backticks = reviewPrompt("task", [{ status: "M", path: "a" }], "`".repeat(64 * 1024) + "x".repeat(200 * 1024));
  const many = reviewPrompt("task", Array.from({ length: 20_000 }, (_, i) => ({ status: "A", path: `dir/file-${i}.ts` })), "+x");
  const wide = reviewPrompt("é€😀".repeat(20_000), [{ status: "M", path: "ü".repeat(20_000) }], "ß".repeat(200_000));
  for (const prompt of [backticks, many, wide]) {
    assert.ok(Buffer.byteLength(prompt) <= MAX, `${Buffer.byteLength(prompt)} bytes`);
    assert.ok(!prompt.includes("�"), "cut on a character boundary");
  }
  assert.ok(backticks.includes(CUT));
  assert.match(many, /\.\.\. and \d+ more\n----- END FILES -----/);
  assert.equal(wide.split(CUT).length, 3, "task and diff are both cut");
});
