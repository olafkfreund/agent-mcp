#!/usr/bin/env node
// Stand-in for an agent CLI. Flags come from argv, or from FAKE_BACKEND_ARGS (a JSON array)
// when an adapter owns the argv. JSON-RPC replay waits for the client's side of the fixture.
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
    jsonrpc: { type: "string" },
    codex: { type: "boolean" },
    agy: { type: "string" },
    "mcp-list": { type: "string" },
    // Codex mcpServerStatus/list pages (#114): {server: {<name>: [page...]}, thread: [page...]}, outside the replay.
    "mcp-status": { type: "string" },
    claude: { type: "string" },
    raw: { type: "string" },
    capture: { type: "string" },
    sleep: { type: "string" },
    exit: { type: "string" },
    "ignore-term": { type: "boolean" },
    // Linger past stdin EOF and exit with this code on SIGTERM, as a child that traps it does (#158).
    "term-exit": { type: "string" },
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
  appendFileSync(join(capture, "cwd.ndjson"), `${JSON.stringify(process.cwd())}\n`);
  // Names only: values may be secrets.
  writeFileSync(join(capture, "env.json"), JSON.stringify(Object.keys(process.env).sort()));
}
if (values.codex && argv.includes("--version")) {
  console.log("codex-cli 0.178.0");
  process.exit(0);
}
if (values.codex && argv.includes("mcp") && argv.includes("list")) {
  if (typeof values["mcp-list"] === "string") {
    process.stdout.write(values["mcp-list"]);
    process.exit(process.exitCode);
  }
  console.log(JSON.stringify([
    { name: "allowed", transport: { type: "stdio", command: "server" } },
    { name: "blocked", transport: { type: "stdio", command: "server" } },
    { name: "nested", transport: { type: "stdio", command: "/bin/agent-mcp" } },
    { name: "wrapper", transport: { type: "stdio", command: "/bin/sh", args: ["-c", "exec agent-mcp serve"] } },
  ]));
  process.exit(0);
}

if (typeof values.agy === "string") {
  const print = (text: string) => {
    process.stdout.write(text);
    process.exit(0);
  };
  if (argv[0] === "--version") print("1.5.18\n");
  if (argv[0] === "usage") process.exit(1); // no quota known
  if (argv[0] === "agents") print("known-agent\nupdate\n");
  if (argv[0] === "models") print("Fetching available models...\nfake-model\tFake Model\n");
  if (argv[0] === "mcp") {
    print((values["mcp-list"] as string | undefined)
      ?? "NAME TYPE STATUS COMMAND/URL\nallowed stdio enabled server\nblocked http disabled http://x\n");
  }
}

if (typeof values.claude === "string" && argv[0] === "--version") {
  process.stdout.write("2.1.332 (Claude Code)\n");
  process.exit(0);
}

const stdin = createInterface({ input: process.stdin });
stdin.on("line", (line) => {
  if (capture) appendFileSync(join(capture, "stdin.ndjson"), `${line}\n`);
});
stdin.on("close", () => {
  if (capture && (values.codex || values.agy || values.claude)) appendFileSync(join(capture, "eof"), "stdin closed\n");
});

if (typeof values.jsonrpc === "string") {
  const replayed = stdin[Symbol.asyncIterator]();
  const status = typeof values["mcp-status"] === "string" ? JSON.parse(readFileSync(values["mcp-status"], "utf8")) : {};
  // mcpServerStatus/list is answered from its own file and never uses up a replay line; "hang" leaves it unanswered.
  const lines = {
    async next(): Promise<IteratorResult<string>> {
      for (;;) {
        const next = await replayed.next();
        if (next.done) return next;
        const request = JSON.parse(next.value);
        if (request.method !== "mcpServerStatus/list") return next;
        const { serverName, threadId, cursor } = request.params ?? {};
        const pages = threadId ? status.thread : status.server?.[serverName];
        const page = pages?.[Number(cursor ?? 0)] ?? { data: [], nextCursor: null };
        if (page === "hang") continue;
        if (page === "exit") process.exit(0);
        if (typeof page?.delayMs === "number") await sleep(page.delayMs);
        const reply = page?.error ? { id: request.id, error: { code: -32603, message: page.error } } : { id: request.id, result: page };
        process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    },
  };
  const ids = new Map<number | string, number | string>();
  for (const line of readFileSync(values.jsonrpc, "utf8").split("\n").filter(Boolean)) {
    const { dir, msg } = JSON.parse(line);
    if (dir === "out") {
      const next = await lines.next();
      if (next.done) break;
      const actual = JSON.parse(next.value);
      const matches = msg.method ? actual.method === msg.method : !actual.method && actual.id === msg.id;
      if (!matches) throw new Error(`unexpected JSON-RPC input, expected ${msg.method ?? "response"}`);
      if (msg.method && msg.id !== undefined) ids.set(msg.id, actual.id);
    } else if (dir === "in") {
      if (msg.id !== undefined && !msg.method && ids.has(msg.id)) msg.id = ids.get(msg.id);
      if (values.noise) process.stdout.write("warning: not JSON {\n");
      process.stdout.write(`${JSON.stringify(msg)}\n`);
    } else if (dir === "note" && msg === "pause stdin") {
      stdin.pause();
      setTimeout(() => stdin.resume(), 250);
    }
  }
}

// agy and Claude replay: a {note} waits for an input line or a SIGINT, echoes an input line, writes stderr, or sets
// the exit code.
const stream = values.agy ?? values.claude;
if (typeof stream === "string") {
  const input = stdin[Symbol.asyncIterator]();
  const got: object[] = [];
  const lines = { next: async () => {
    const line = await input.next();
    if (!line.done) got.push(JSON.parse(line.value));
    return line;
  } };
  const interrupted = new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
  const records = readFileSync(stream, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // Recordings without send notes hold a single turn.
  if (!records.some(({ note }) => note?.send !== undefined)) await lines.next();
  if (typeof values.raw === "string") process.stdout.write(`${values.raw}\n`);
  for (const record of records) {
    const note = record.note;
    if (note === undefined) {
      if (values.noise) process.stdout.write("warning: not JSON {\n");
      process.stdout.write(`${JSON.stringify(record.ev ?? record)}\n`);
    } else if (note.send !== undefined) await lines.next();
    // The CLI's echo of the input line with this index (--replay-user-messages).
    else if (note.echo !== undefined) {
      process.stdout.write(`${JSON.stringify({ ...got[note.echo], isReplay: true })}\n`);
    }
    else if (note === "SIGINT") await interrupted;
    else if (note.stderr) process.stderr.write(note.stderr);
    else if (note.exit !== undefined) {
      process.exitCode = note.exit;
      if (note.now) process.exit(note.exit);
    }
  }
  while (!(await lines.next()).done);
  if (typeof values["term-exit"] === "string") {
    process.on("SIGTERM", () => process.exit(Number(values["term-exit"])));
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  process.exit(process.exitCode);
}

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
