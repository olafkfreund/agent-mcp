#!/usr/bin/env node
// Stand-in for an agent CLI. Flags come from argv, or from FAKE_BACKEND_ARGS (a JSON array)
// when an adapter owns the argv. Order: capture, sleep, replay; exits once stdin has ended.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const argv = process.argv.slice(2);
const { values } = parseArgs({
  args: [...(JSON.parse(process.env.FAKE_BACKEND_ARGS ?? "[]") as string[]), ...argv],
  strict: false,
  options: {
    replay: { type: "string" },
    capture: { type: "string" },
    sleep: { type: "string" },
    exit: { type: "string" },
    "ignore-term": { type: "boolean" },
    grandchild: { type: "string" },
    noise: { type: "boolean" },
  },
});

// Installed before the capture files appear, so they signal that SIGTERM is handled.
if (values["ignore-term"]) process.on("SIGTERM", () => {});
process.exitCode = Number(values.exit ?? 0);

const capture = values.capture as string | undefined;
if (typeof values.grandchild === "string") {
  const grandchild = spawn(process.execPath, [
    "-e", "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)",
    values.grandchild,
  ], { stdio: "ignore" });
  grandchild.unref();
}
if (capture) {
  appendFileSync(join(capture, "spawns"), `${process.pid}\n`);
  appendFileSync(join(capture, "argv.ndjson"), `${JSON.stringify(argv)}\n`);
  // Names only: values may be secrets.
  writeFileSync(join(capture, "env.json"), JSON.stringify(Object.keys(process.env).sort()));
}
createInterface({ input: process.stdin }).on("line", (line) => {
  if (capture) appendFileSync(join(capture, "stdin.ndjson"), `${line}\n`);
});

await sleep(Number(values.sleep ?? 0));

// A fixture line is a raw backend message, {dir, msg} (only "in" is backend output),
// {t, ev}, or a {t, note} recorder comment.
function output(line: string): string | undefined {
  const record = JSON.parse(line);
  if ("dir" in record) return record.dir === "in" ? JSON.stringify(record.msg) : undefined;
  if ("ev" in record) return JSON.stringify(record.ev);
  return "note" in record ? undefined : line;
}

if (typeof values.replay === "string") {
  for (const line of readFileSync(values.replay, "utf8").split("\n").filter(Boolean)) {
    const out = output(line);
    if (out === undefined) continue;
    if (values.noise) process.stdout.write("warning: not JSON {\n");
    process.stdout.write(`${out}\n`);
  }
}
