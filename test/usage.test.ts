import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addUsage, loggedUsage } from "../src/usage.ts";

test("addUsage sums field by field and keeps unobserved fields absent", () => {
  assert.deepEqual(addUsage({ input_tokens: 1, total_tokens: 3 }, { total_tokens: 4 }), { input_tokens: 1, total_tokens: 7 });
  assert.deepEqual(addUsage(undefined, { output_tokens: 0 }), { output_tokens: 0 });
  assert.deepEqual(addUsage({ input_tokens: 2 }, undefined), { input_tokens: 2 });
  assert.deepEqual(addUsage({ input_tokens: Number.NaN, total_tokens: 5 }, { total_tokens: Infinity }), { total_tokens: 5 });
  assert.equal(addUsage(undefined, undefined), undefined);
});

test("loggedUsage takes the newest usage event in the log's tail and never fails", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "events.ndjson");
  const line = (event: object) => `${JSON.stringify({ t: 0, ...event })}\n`;
  const used = (total_tokens: number) => line({ type: "usage", usage: { total_tokens } });
  const message = line({ type: "message", text: 'a "usage" of words' });
  const read = async (text: string) => {
    await writeFile(path, text);
    return loggedUsage(path);
  };
  assert.equal(await loggedUsage(path), undefined);
  assert.equal(await read(""), undefined);
  assert.equal(await read(message), undefined);
  assert.deepEqual(await read(`${used(1)}${used(2)}${message}{"type":"usage","usage":{"total_tok`), { total_tokens: 2 });
  assert.equal(await read(used(1) + message.repeat(8000)), undefined);
  assert.deepEqual(await read(used(1) + message.repeat(8000) + used(3)), { total_tokens: 3 });
});

test("loggedUsage does not wait for a pipe or follow a link", { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [real, link, pipe] = ["real", "link", "pipe"].map((name) => join(dir, name)) as [string, string, string];
  await writeFile(real, `${JSON.stringify({ type: "usage", usage: { total_tokens: 1 } })}\n`);
  await symlink(real, link);
  execFileSync("mkfifo", [pipe]);
  // In a child: an open that waits for a writer would also keep this process from exiting.
  const script = `import { loggedUsage } from "./src/usage.ts";
    console.log(JSON.stringify(await Promise.all(process.argv.slice(1).map(async (path) => await loggedUsage(path) ?? null))));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, real, link, pipe], { timeout: 10_000, killSignal: "SIGKILL" });
  assert.deepEqual(JSON.parse(String(out)), [{ total_tokens: 1 }, null, null]);
});
