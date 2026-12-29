import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, existsSync, openSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ACP_PROBE_KEY, guardHash, recordProbe } from "../src/probes.ts";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client, isInputRequiredResult, type ElicitResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { configSchema } from "../src/config.ts";
import { prepareConfigApply, previewConfig, writeConfigPreview } from "../src/configure.ts";
import { doctor } from "../src/doctor.ts";
import { processIdentity } from "../src/owner.ts";
import { runRequestSchema } from "../src/run-schemas.ts";
import { fallbackText, finishWaiters, outputSchemas } from "../src/server.ts";
import type { FakeOptions } from "./fake-adapter.ts";
import { fakeAdapter, fakeBackend } from "./fake-adapter.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const replay = file("fixtures/agy/ask.ndjson");
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const fake = (id: string, extra: Partial<FakeOptions> = {}): FakeOptions => ({ id, args: ["--replay", replay], ...extra });
type Name = keyof typeof outputSchemas;
type Output = Record<string, any>;

async function setup(
  t: TestContext,
  { fakes = [fake("claude")], real = [] as string[], deadlineMs = 5_000, config = {} as Output, /** Backend binaries: flags for the fake backend, or a shell script body. */
    shims = {} as Record<string, string[] | string>,
    env = {} as Record<string, string>, mode = "legacy" as "legacy" | "auto", backendExtra = {} as Record<string, Output>,
    shutdownMs = undefined as number | undefined, serve = {} as Output,
    elicit = undefined as ((message: string) => ElicitResult | Promise<ElicitResult>) | undefined,
    advertiseForm = Boolean(elicit), /** The declared capability; `{}` means form support too. */ elicitation = { form: {} } as Output,
    clientName = "test",
    /** The test seeds records a newer server wrote, so the server may drop or leave out what it cannot show. */ drops = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-server-"));
  const cwd = join(root, "workspace");
  const configDir = join(root, "config", "agent-mcp");
  await mkdir(cwd);
  await mkdir(configDir, { recursive: true });
  const backends: Output = {};
  for (const [id, args] of Object.entries(shims)) {
    const binary = join(root, id);
    const script = typeof args === "string" ? args
      : `export FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}\nexec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`;
    await writeFile(binary, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  // The fake backend replays stream-json, so agy runs on the print transport here.
    backends[id] = { binary, enabled: true, ...(id === "agy" && { transport: "print" }), ...backendExtra[id] };
  }
  const model = { claude: { model: "m" }, codex: { model: "m" }, agy: { model: "m" } };
  await writeFile(join(configDir, "config.json"), JSON.stringify({
    roles: { explorer: model, worker: model }, backends, ...config,
  }));
  const environment = {
    PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), ...env,
  };
  const options = { fakes, real, deadlineMs, progressMs: 50, shutdownMs, ...serve };
  const transport = new StdioClientTransport({
    command: process.execPath, args: [file("fake-server.ts"), JSON.stringify(options)], env: environment, stderr: "pipe",
  });
  let stderr = "";
  transport.stderr!.on("data", (chunk) => { stderr += chunk; });
  const client = new Client({ name: clientName, version: "0" }, {
    versionNegotiation: { mode }, capabilities: advertiseForm ? { elicitation } : undefined,
  });
  const forms: string[] = [];
  if (elicit) client.setRequestHandler("elicitation/create", ({ params }) => {
    assert.ok(params && "requestedSchema" in params);
    forms.push(params.message);
    return elicit(params.message);
  });
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
    // Outside such a test, a dropped key is a reply field that is missing from its output schema.
    if (!drops) assert.doesNotMatch(stderr, /dropped reply fields|runs_list left out/);
  });
  let exited = false;
  /** Resolves when the server process has gone away. */
  const exit = new Promise<void>((resolve) => { client.onclose = () => { exited = true; resolve(); }; });
  await client.connect(transport);
  const { tools } = await client.listTools();
  /** Every message the client was shown, for the hygiene check. */
  const seen: string[] = [];
  /** The text content of the latest call: all a text-only client reads. */
  let latest = "";

  async function call(name: Name, input: Output = {}, progress?: Output[], isError = false): Promise<Output> {
    const result = await client.callTool({ name, arguments: input }, progress && {
      onprogress: (value) => { progress.push(value); seen.push(JSON.stringify(value)); },
    });
    seen.push(JSON.stringify(result));
    assert.equal(result.isError === true, isError, JSON.stringify(result.content));
    const [content] = result.content as { type: string; text: string }[];
    assert.equal(content.type, "text");
    latest = content.text;
    assert.ok(latest);
    const parsed = outputSchemas[name].parse(result.structuredContent) as Output;
    const answers = ["run_start", "run_result", "run_batch", "batch_status", "config_preview", "config_apply"].includes(name) || (name === "run_status" && parsed.result);
    const warned = parsed.ignored_input ? latest.replace(/\nwarning: unknown input keys were ignored$/, "") : latest;
    // Notices of finished runs (#40) end the text, one line each.
    const base = warned.replace(/(\nagent-mcp: run [^\n]*)+$/, "");
    assert.equal(warned === base, !parsed.finished?.length);
    if (parsed.ignored_input) assert.notEqual(base, latest);
    if (!answers && !base.includes("\nhint: agent-mcp was upgraded")) {
      const notice = name === "agents_list" && parsed.server.notice;
      if (notice) assert.ok(base.endsWith(`\n${notice}`));
      const summary = notice ? base.slice(0, -notice.length - 1) : base;
      assert.ok(!summary.includes("\n") && summary.length < 300);
    }
    return parsed;
  }
  const request = (backend = "claude", extra: Output = {}) =>
    ({ backend, kind: "ask", prompt: "PROMPT-TEXT", cwd, wait_s: 0, ...extra });
  async function finished(run_id: string) {
    for (let i = 0; i < 200; i++) {
      const result = await call("run_result", { run_id });
      if (result.reason !== "not_finished") return result;
      await sleep(25);
    }
    assert.fail("run did not finish");
  }
  async function read(uri: string) {
    const { contents } = await client.readResource({ uri });
    return JSON.parse((contents[0] as { text: string }).text);
  }
  return { root, cwd, configPath: join(configDir, "config.json"), client, tools, call, request, finished, read, seen, forms,
    text: () => latest, stderr: () => stderr, exit, exited: () => exited, pid: () => transport.pid,
    /** Closes the read end of the server's stderr, so its next write fails (EPIPE). */
    // The transport hands out a PassThrough copy; the child's own pipe is the one to close.
    closeStderr: () => (transport as unknown as { _process: { stderr: { destroy(): void } } })._process.stderr.destroy() };
}

test("one recovery pass at start", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { serve: { logRecovery: true } });
  const passes = () => server.stderr().split("recovery pass\n").length - 1;
  while (!passes()) await sleep(25);
  await server.call("agents_list");
  await sleep(200);
  assert.equal(passes(), 1);
});

test("the prune timer reloads retain_days from disk first, without a tool call", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { config: { policy: { retain_days: 365 } }, serve: { pruneIntervalMs: 100, configTtlMs: 60_000 } });
  // Under the starting policy the old run below is too young, so a prune begun before the change cannot remove it (#255).
  const runs = join(server.root, "state", "agent-mcp", "runs");
  const writePolicy = async (retain_days: number) => {
    const current = JSON.parse(await readFile(server.configPath, "utf8"));
    await writeFile(server.configPath, JSON.stringify({ ...current, policy: { retain_days } }));
  };
  await server.call("agents_list"); // caches the config check for longer than this test runs
  await writePolicy(0);
  for (let i = 0; i < 400 && !server.stderr().includes("config reloaded"); i++) await sleep(25);
  assert.match(server.stderr(), /config reloaded/);
  const old = Date.now() - 60 * 86_400_000;
  await mkdir(join(runs, "old-run"), { recursive: true });
  await writeFile(join(runs, "old-run", "meta.json"),
    JSON.stringify({ run_id: "old-run", state: "succeeded", created_at: old, finished_at: old }));
  await sleep(400);
  assert.ok(existsSync(join(runs, "old-run")), "retain_days: 0 on disk must stop the timer");
  await writeFile(server.configPath, "{ not json");
  await sleep(400);
  assert.ok(existsSync(join(runs, "old-run")), "a config that failed to load must not prune on the old policy");
  await writeFile(server.configPath, JSON.stringify({ roles: { explorer: { claude: { model: "m" } } } }));
  await writePolicy(30);
  for (let i = 0; i < 40 && existsSync(join(runs, "old-run")); i++) await sleep(50);
  assert.ok(!existsSync(join(runs, "old-run")), "the timer prunes once retain_days allows it");
});

test("a nested server never prunes, and a top-level one says what it removed", { timeout: 60_000 }, async (t) => {
  // The store is planted before any server starts, so the start-up prune sees it as well as the timer.
  const state = await mkdtemp(join(tmpdir(), "agent-mcp-prune-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const old = Date.now() - 60 * 86_400_000;
  const runs = join(state, "agent-mcp", "runs");
  const batch = join(state, "agent-mcp", "batches", "old-batch.json");
  await mkdir(join(runs, "old-run"), { recursive: true });
  await writeFile(join(runs, "old-run", "meta.json"),
    JSON.stringify({ run_id: "old-run", state: "succeeded", created_at: old, finished_at: old }));
  await mkdir(dirname(batch));
  await writeFile(batch, JSON.stringify({ batch_id: "old-batch", created_at: old, members: [{ run_id: "old-run" }] }));
  const start = (env: Record<string, string>, serve: Output) => setup(t, { env: { XDG_STATE_HOME: state, ...env }, serve });
  // A depth that is not a number must not delete either.
  for (const AGENT_MCP_DEPTH of ["1", "x"]) {
    const nested = await start({ AGENT_MCP_DEPTH }, { pruneIntervalMs: 50 });
    await sleep(500);
    assert.ok(existsSync(join(runs, "old-run")) && existsSync(batch), `a server at depth ${AGENT_MCP_DEPTH} pruned the store`);
    assert.doesNotMatch(nested.stderr(), /prune/);
    await nested.client.close();
  }
  // Its start-up prune only: a timer pass beside it could take the batch and split the counts.
  const top = await start({}, {});
  for (let i = 0; i < 200 && !/pruned/.test(top.stderr()); i++) await sleep(50);
  assert.ok(!existsSync(join(runs, "old-run")) && !existsSync(batch));
  assert.deepEqual(top.stderr().match(/.*prune.*/g), ["agent-mcp: pruned 1 runs, 1 batches"]);
  const idle = await start({}, { pruneIntervalMs: 50 });
  await sleep(500);
  assert.doesNotMatch(idle.stderr(), /prune/, "a prune that removes nothing is silent");
});

test("run_start reloads policy and agents_list reports invalid config until recovery", async (t) => {
  const { call, request, configPath } = await setup(t, { serve: { configTtlMs: 0 } });
  const original = await readFile(configPath, "utf8");
  let mtime = 100;
  const rewrite = async (contents: string) => {
    await writeFile(configPath, contents);
    await utimes(configPath, mtime, mtime);
    mtime++;
  };
  await rewrite(JSON.stringify({ backends: { claude: { enabled: false } } }));
  assert.equal((await call("run_start", request(), undefined, true)).reason, "backend_unavailable");
  await rewrite("{invalid");
  const invalid = await call("agents_list");
  assert.equal(invalid.server.config_error, "invalid_config");
  assert.equal((await call("run_start", request(), undefined, true)).reason, "backend_unavailable");
  await rewrite(original);
  const valid = await call("agents_list");
  assert.equal(valid.server.config_error, undefined);
  assert.deepEqual(valid.backends.map((b: Output) => b.id), ["claude"]);
  assert.equal((await call("run_start", request("claude", { wait_s: 3 }))).state, "succeeded");
});

test("a config read that failed once is tried again on the next run", { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-fault-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [fault, flag] = [join(root, "fault.mjs"), join(root, "flag")];
  await writeFile(fault, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...rest) => {
      if (String(path).endsWith("/agent-mcp/config.json") && fs.existsSync(${JSON.stringify(flag)})) {
        fs.rmSync(${JSON.stringify(flag)});
        throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      }
      return read(path, ...rest);
    };
    syncBuiltinESMExports();
  `);
  // The long check interval keeps agents_list from reloading, so only run_start does.
  const { call, request, configPath } = await setup(t, {
    env: { NODE_OPTIONS: `--import=${fault}` }, serve: { configTtlMs: 60_000 },
  });
  await writeFile(configPath, JSON.stringify({ backends: { claude: { enabled: false } } }));
  await writeFile(flag, "");
  assert.equal((await call("run_start", request("claude", { wait_s: 4 }))).state, "succeeded", "the old policy stays in force");
  assert.ok(!existsSync(flag), "the fault was injected");
  assert.equal((await call("agents_list")).server.config_error, "invalid_config");
  assert.equal((await call("run_start", request(), undefined, true)).reason, "backend_unavailable");
  assert.equal((await call("agents_list")).server.config_error, undefined);
});

test("a stricter config with the same time and size applies to the very next run", async (t) => {
  // The files in the Nix store all carry one modification time; a switch only moves the link.
  const { call, request, configPath } = await setup(t);
  const original = await readFile(configPath, "utf8");
  const strict = JSON.stringify({ backends: { claude: { enabled: false } } }).padEnd(original.length);
  assert.equal(strict.length, original.length);
  const [before, after] = [configPath + ".before", configPath + ".after"];
  await writeFile(before, original);
  await writeFile(after, strict);
  await utimes(before, 1, 1);
  await utimes(after, 1, 1);
  const point = async (to: string) => {
    await symlink(to, configPath + ".link");
    await rename(configPath + ".link", configPath);
  };
  await point(before);
  assert.equal((await call("run_start", request("claude", { wait_s: 3 }))).state, "succeeded");
  await point(after);
  assert.equal((await call("run_start", request(), undefined, true)).reason, "backend_unavailable");
  const listed = async () => {
    await call("run_start", request("claude", { kind: "implement" }), undefined, true);
    const { server, backends } = await call("agents_list");
    return { error: server.config_error, claude: !backends[0].problems.includes("disabled in config") };
  };
  assert.deepEqual(await listed(), { error: undefined, claude: false });
  await rm(configPath);
  assert.deepEqual(await listed(), { error: undefined, claude: true }, "no file means the defaults");
  const folder = dirname(configPath);
  await rename(folder, folder + ".away");
  await writeFile(folder, "");
  assert.deepEqual(await listed(), { error: "invalid_config", claude: true });
  await rm(folder);
  await rename(folder + ".away", folder);
  await writeFile(configPath, strict);
  assert.deepEqual(await listed(), { error: undefined, claude: false });
  if (process.getuid?.() === 0) return;
  await writeFile(configPath, original, { mode: 0o600 });
  await chmod(configPath, 0);
  assert.deepEqual(await listed(), { error: "invalid_config", claude: false }, "the last valid policy stays");
  await chmod(configPath, 0o600);
  assert.deepEqual(await listed(), { error: undefined, claude: true });
});

test("the server sends instructions that name its tools, within 700 characters", { timeout: 10_000 }, async (t) => {
  const { client } = await setup(t);
  const instructions = client.getInstructions() ?? "";
  assert.ok(instructions.length > 0 && instructions.length <= 700, `${instructions.length} characters`);
  for (const name of ["agents_list", "run_start", "run_status", "run_result", "run_batch", "runs_list"]) {
    assert.match(instructions, new RegExp(`\\b${name}\\b`));
  }
  assert.match(instructions, /until: "terminal"/);
});

test("the tools carry exact annotations, output schemas and small input schemas", { timeout: 10_000 }, async (t) => {
  const { tools } = await setup(t);
  const hints = (readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean) =>
    ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });
  assert.deepEqual(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations])), {
    agents_list: hints(true, false, true, true),
    run_batch: hints(false, false, false, true),
    batch_status: hints(true, false, true, false),
    batch_cancel: hints(false, true, true, false),
    run_start: hints(false, true, false, true),
    run_status: hints(true, false, true, false),
    run_result: hints(true, false, true, false),
    run_send: hints(false, true, false, true),
    run_cancel: hints(false, true, true, false),
    runs_list: hints(true, false, true, false),
    config_preview: hints(true, false, true, false),
    config_apply: hints(false, true, false, false),
  });
  // Gemini hides a tool whose schema has an object with no properties (agy, #8).
  const emptyObjects = (node: unknown): number => !node || typeof node !== "object" ? 0
    : Object.values(node).reduce((n: number, v) => n + emptyObjects(v),
      (node as { type?: unknown }).type === "object" && !Object.keys((node as { properties?: object }).properties ?? {}).length ? 1 : 0);
  for (const tool of tools) assert.equal(emptyObjects(tool.inputSchema.properties), 0, tool.name);
  // agy compiles patterns as Go RE2: no \0-style escapes (#10).
  // agy hides a tool whose schema uses any keyword Gemini lacks (#8, #10, #12, #15): allow-list them.
  const gemini = new Set(["$schema", "type", "properties", "required", "description", "enum", "default",
    "minimum", "maximum", "minLength", "maxLength", "items", "minItems", "maxItems", "format", "nullable", "anyOf"]);
  const keywords = (node: unknown, out: Set<string>): Set<string> => {
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        out.add(key);
        if (key === "properties") for (const child of Object.values(value as object)) keywords(child, out);
        else if (!["enum", "required", "default"].includes(key)) keywords(value, out);
      }
    }
    return out;
  };
  for (const tool of tools) {
    assert.deepEqual([...keywords(tool.inputSchema, new Set())].filter((k) => !gemini.has(k)), [], tool.name);
  }
  // agy 1.5.20 silently drops a tool whose declaration passes a size budget; ~1055 bytes loaded, ~1255 did not (#17).
  for (const tool of tools) {
    const bytes = Buffer.byteLength(tool.description ?? "") + Buffer.byteLength(JSON.stringify(tool.inputSchema));
    assert.ok(bytes <= 1000, `${tool.name}: ${bytes} bytes`);
  }
  for (const tool of tools) {
    assert.equal(tool.outputSchema?.type, "object", tool.name);
    assert.ok(JSON.stringify(tool.inputSchema).length < 3_000, `${tool.name} input schema is too large`);
  }
  // Published input schemas must not drift, e.g. accepting unknown keys must not publish additionalProperties (#12, #32).
  const published = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]));
  // No tool advertises $schema; clients default it and it costs agy's byte budget (#118).
  for (const tool of tools) assert.ok(!Object.hasOwn(tool.inputSchema, "$schema"), tool.name);
  const fixture = fileURLToPath(new URL("fixtures/tool-input-schemas.json", import.meta.url));
  if (process.env.UPDATE_TOOL_SCHEMAS === "1") await writeFile(fixture, `${JSON.stringify(published, null, 2)}\n`);
  assert.deepEqual(published, JSON.parse(await readFile(fixture, "utf8")));
});

for (const mode of ["legacy", "auto"] as const) {
  test(`configuration forms with the ${mode} protocol`, { timeout: 15_000 }, async (t) => {
    let answer: ElicitResult = { action: "decline" };
    const sentinel = "GUARD-ARG-SENTINEL";
    const server = await setup(t, {
      mode, elicit: () => answer,
      config: { policy: { guard_probe: { codex: ["probe", sentinel], agy: ["drop-guard"] },
        coder_markers: { codex: { KEEP: "unchanged-marker", DROP: "old-marker" } } } },
    });
    assert.match(server.client.getNegotiatedProtocolVersion() ?? "", mode === "auto" ? /^2026-07-28$/ : /^2025-/);
    assert.equal((await server.call("config_preview")).reason, "declined");
    answer = {
      action: "accept", content: {
        claude_enabled: false, codex_enabled: true, agy_enabled: true,
        claude_worker_permission: "acceptEdits", codex_worker_sandbox: "workspace-write",
        extra_protected_paths: " /tmp/a, /tmp/b, /tmp/a ", extra_protected_branches: "release, main", max_depth: 0,
      },
    };
    const { preview_id, config, diff } = await server.call("config_preview");
    assert.ok(preview_id);
    assert.equal(config.backends.agy.enabled, true);
    assert.equal(config.backends.claude.enabled, false);
    assert.equal(config.roles.worker.claude.permission_mode, "acceptEdits");
    assert.equal(config.roles.worker.codex.sandbox, "workspace-write");
    assert.deepEqual(config.policy.protected_paths, ["/tmp/a", "/tmp/b"]);
    assert.deepEqual(config.policy.protected_branches, ["main", "master", "release"]);
    assert.equal(config.policy.max_depth, 0);
    assert.match(diff, /workspace-write/);
    const original = await readFile(server.configPath, "utf8");
    for (const refused of [{ action: "accept", content: { confirm: false } }, { action: "decline" }, { action: "cancel" }] as const) {
      answer = refused;
      // An extra confirm argument is ignored and flagged; it cannot grant confirmation (#32).
      assert.deepEqual(await server.call("config_apply", { preview_id, confirm: true }), {
        reason: "owner_action", command: `agent-mcp config apply ${preview_id}`, ignored_input: true,
      });
      assert.match(server.text(), /\nwarning: unknown input keys were ignored$/);
      assert.equal(await readFile(server.configPath, "utf8"), original);
    }
    assert.match(server.forms.at(-1)!, new RegExp(`^Loosening:[\\s\\S]*--- [\\s\\S]*Apply preview ${preview_id}`));
    answer = { action: "accept", content: { confirm: true } };
    const { backup } = await server.call("config_apply", { preview_id });
    assert.equal(await readFile(backup, "utf8"), original);
    assert.equal(JSON.parse(await readFile(server.configPath, "utf8")).backends.agy.enabled, true);
    // A used preview is deleted, so replaying it is refused.
    assert.equal((await server.call("config_apply", { preview_id })).reason, "preview_expired");
    answer = { action: "accept", content: { extra_protected_paths: sentinel } };
    assert.equal((await server.call("config_preview")).reason, "invalid_patch");
    assert.equal((await server.call("config_preview", { patch: `{${sentinel}` })).reason, "invalid_patch");
    assert.equal((await server.call("config_preview", { patch: JSON.stringify({ policy: { guard_probe: { codex: [false, sentinel] } } }) })).reason,
      "invalid_patch");
    assert.ok(![...server.seen, ...server.forms].join().includes(sentinel));
    const changed = await server.call("config_preview", { patch: JSON.stringify({ policy: {
      guard_probe: { codex: ["new-guard", "new-arg"], agy: null }, coder_markers: { codex: { SAMPLE: "new-marker\nfake-line\u009b", DROP: null } },
    } }) });
    answer = { action: "decline" };
    await server.call("config_apply", { preview_id: changed.preview_id });
    const form = server.forms.at(-1)!;
    assert.ok(form.includes('["new-guard","new-arg"]'));
    assert.ok(form.includes('new-marker\\nfake-line\\u009b'));
    assert.match(form, /Removed: [^\n]*guard_probe[^\n]*agy/);
    assert.match(form, /Removed: [^\n]*coder_markers[^\n]*DROP/);
    assert.doesNotMatch(form, /unchanged-marker|old-marker|drop-guard/);
    assert.ok(!form.includes(sentinel));
    const log = join(server.root, "state", "agent-mcp", "debug.log");
    assert.doesNotMatch(server.seen.join() + server.stderr() + (existsSync(log) ? await readFile(log, "utf8") : ""),
      /new-arg|new-marker|unchanged-marker|old-marker|drop-guard/);
  });

  test(`configuration without an elicitation handler with the ${mode} protocol`, { timeout: 10_000 }, async (t) => {
    const server = await setup(t, { mode, config: { policy: { max_depth: 2 } } });
    const chat = await server.call("config_preview");
    assert.ok(chat.questions.length && !chat.preview_id);
    assert.match(server.text(), /claude_enabled[\s\S]*max_depth/);
    const preview = async (max_depth: number) => server.call("config_preview", { patch: JSON.stringify({ policy: { max_depth } }) });
    const safe = await preview(1);
    assert.deepEqual(safe.loosening, []);
    assert.ok((await server.call("config_apply", { preview_id: safe.preview_id })).backup);
    const loose = await preview(3);
    assert.deepEqual(loose.loosening, ["policy.max_depth"]);
    const original = await readFile(server.configPath, "utf8");
    assert.deepEqual(await server.call("config_apply", { preview_id: loose.preview_id }), {
      reason: "owner_action", command: `agent-mcp config apply ${loose.preview_id}`,
    });
    assert.match(server.text(), /owner_action\nagent-mcp config apply /);
    assert.equal(await readFile(server.configPath, "utf8"), original);
  });

  test(`configuration rechecks the target and confirmation deadline with the ${mode} protocol`, { timeout: 10_000 }, async (t) => {
    let respond: () => Promise<void> = async () => {};
    const server = await setup(t, {
      mode, deadlineMs: 700, config: { policy: { max_depth: 2 } },
      elicit: async () => { await respond(); return { action: "accept", content: { confirm: true } }; },
    });
    const patch = { patch: '{"policy":{"max_depth":1}}' };
    const first = await server.call("config_preview", patch);
    const changed = '{"policy":{"max_depth":3}}';
    respond = () => writeFile(server.configPath, changed);
    assert.equal((await server.call("config_apply", { preview_id: first.preview_id })).reason, "target_changed");
    assert.equal(await readFile(server.configPath, "utf8"), changed);
    const second = await server.call("config_preview", patch);
    // The legacy shim times out while waiting. The modern handler re-enters on a late reply.
    respond = () => sleep(800);
    assert.deepEqual(await server.call("config_apply", { preview_id: second.preview_id }), {
      reason: "owner_action", command: `agent-mcp config apply ${second.preview_id}`,
    });
    assert.equal(await readFile(server.configPath, "utf8"), changed);
  });

  test(`a bare elicitation capability gets the forms with the ${mode} protocol`, { timeout: 10_000 }, async (t) => {
    let answer: ElicitResult = { action: "decline" };
    const server = await setup(t, { mode, elicitation: {}, elicit: () => answer, config: { policy: { max_depth: 2 } } });
    const { preview_id, loosening } = await server.call("config_preview", { patch: '{"policy":{"max_depth":1}}' });
    assert.deepEqual(loosening, []);
    const original = await readFile(server.configPath, "utf8");
    assert.equal((await server.call("config_apply", { preview_id })).reason, "owner_action");
    assert.equal(server.forms.length, 1, "a safe change is confirmed too");
    assert.equal(await readFile(server.configPath, "utf8"), original);
    answer = { action: "accept", content: { confirm: true } };
    assert.ok((await server.call("config_apply", { preview_id })).backup);
    assert.equal(server.forms.length, 2);
  });

  test(`guided setup names a broken base instead of asking with the ${mode} protocol`, { timeout: 10_000 }, async (t) => {
    const broken = '{"policy":{"max_depth":"two"}}';
    const server = await setup(t, { mode, elicit: async () => {
      await writeFile(server.configPath, broken);
      return { action: "accept", content: { max_depth: 1 } };
    } });
    const refused = { reason: "invalid_config", target: server.configPath };
    assert.deepEqual(await server.call("config_preview"), refused, "broken while the form was open");
    assert.equal(server.forms.length, 1);
    assert.deepEqual(await server.call("config_preview"), refused);
    assert.equal(server.forms.length, 1, "no question about a base that cannot be used");
  });
}

test("configuration apply names a file broken after the preview", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-overlay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const overlay = join(root, "overlay.json");
  await writeFile(overlay, "{}");
  const server = await setup(t, { env: { AGENT_MCP_CONFIG: overlay }, config: { policy: { max_depth: 2 } } });
  const { preview_id } = await server.call("config_preview", { patch: '{"policy":{"max_depth":1}}' });
  const original = await readFile(server.configPath, "utf8");
  await writeFile(server.configPath, original.slice(0, -1));
  assert.deepEqual(await server.call("config_apply", { preview_id }), { reason: "invalid_config" });
  await writeFile(server.configPath, original);
  await writeFile(overlay, "{SENTINEL");
  assert.deepEqual(await server.call("config_apply", { preview_id }), { reason: "invalid_config" });
  assert.equal(await readFile(server.configPath, "utf8"), original);
  assert.ok(!server.seen.join().includes("SENTINEL"));
  // The hash is compared before the overlay is read, so a different valid base is still the first answer.
  await writeFile(server.configPath, '{"policy":{"max_depth":3}}');
  assert.deepEqual(await server.call("config_apply", { preview_id }), { reason: "target_changed" });
});

test("a file broken between the confirmation and the write counts as changed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-write-"));
  const overlay = join(root, "overlay.json");
  const target = join(root, "agent-mcp", "config.json");
  const env = { HOME: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: join(root, "state"), AGENT_MCP_CONFIG: overlay, AGENT_MCP_DEPTH: "0" };
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, env);
  await mkdir(dirname(target));
  const base = '{"policy":{"max_depth":2}}';
  await writeFile(target, base);
  await writeFile(overlay, "{}");
  const { preview_id } = await previewConfig({ policy: { max_depth: 1 } });
  const prepared = await prepareConfigApply(preview_id!);
  assert.ok(!("reason" in prepared));
  for (const path of [target, overlay]) {
    const good = await readFile(path, "utf8");
    await writeFile(path, "{");
    assert.deepEqual(await writeConfigPreview(prepared), { reason: "target_changed" });
    await writeFile(path, good);
  }
  assert.equal(await readFile(target, "utf8"), base);
});

test("legacy elicitation failures return the owner's command", { timeout: 10_000 }, async (t) => {
  const server = await setup(t, { advertiseForm: true });
  const { preview_id } = await server.call("config_preview", { patch: '{"policy":{"max_depth":3}}' });
  const original = await readFile(server.configPath, "utf8");
  assert.deepEqual(await server.call("config_apply", { preview_id }), {
    reason: "owner_action", command: `agent-mcp config apply ${preview_id}`,
  });
  assert.equal(await readFile(server.configPath, "utf8"), original);
});

test("modern confirmation must match an issued preview", { timeout: 10_000 }, async (t) => {
  const server = await setup(t, { mode: "auto", advertiseForm: true });
  const first = await server.call("config_preview", { patch: '{"policy":{"max_depth":3}}' });
  const second = await server.call("config_preview", { patch: '{"policy":{"max_depth":4}}' });
  const original = await readFile(server.configPath, "utf8");
  const request = (preview_id: string) => ({
    method: "tools/call" as const, params: { name: "config_apply", arguments: { preview_id } },
  });
  const form = await server.client.request(request(first.preview_id), { allowInputRequired: true });
  assert.ok(isInputRequiredResult(form) && form.requestState);
  const response = { inputResponses: { confirm: { action: "accept", content: { confirm: true } } } };
  for (const [preview_id, requestState, inputResponses] of [
    [first.preview_id, undefined, response],
    [second.preview_id, form.requestState, response],
    [first.preview_id, form.requestState, response],
  ] as const) {
    const call = request(preview_id);
    const result = await server.client.request({ ...call, params: { ...call.params, requestState, ...inputResponses } });
    assert.deepEqual(result.structuredContent, { reason: "owner_action", command: `agent-mcp config apply ${preview_id}` });
    assert.equal(await readFile(server.configPath, "utf8"), original);
  }
  const unanswered = await server.client.request(request(first.preview_id), { allowInputRequired: true });
  assert.ok(isInputRequiredResult(unanswered) && unanswered.requestState);
  const call = request(first.preview_id);
  const result = await server.client.request({ ...call, params: { ...call.params, requestState: unanswered.requestState } });
  assert.deepEqual(result.structuredContent, {
    reason: "owner_action", command: `agent-mcp config apply ${first.preview_id}`,
  });
  assert.equal(await readFile(server.configPath, "utf8"), original);
});

test("configuration apply refuses delegated or managed targets", { timeout: 10_000 }, async (t) => {
  const patch = { patch: '{"backends":{"agy":{"enabled":true}}}' };
  const child = await setup(t, { env: { AGENT_MCP_DEPTH: "1" }, config: { backends: { agy: { enabled: false } } } });
  const childPreview = await child.call("config_preview", patch);
  assert.deepEqual(childPreview.loosening, ["backends.agy.enabled"]);
  assert.equal((await child.call("config_apply", { preview_id: childPreview.preview_id })).reason, "delegated");
  const sentinel = "GUARD-MANAGED-SENTINEL";
  const server = await setup(t, { config: { backends: { agy: { enabled: false } }, policy: { guard_probe: { codex: ["probe", sentinel] } } } });
  const original = await readFile(server.configPath, "utf8");
  const store = join(server.root, ".config", "nixos", "store");
  await mkdir(store, { recursive: true });
  const managedPath = join(store, "config.json");
  await rename(server.configPath, managedPath);
  await symlink(managedPath, server.configPath);
  const { preview_id, managed } = await server.call("config_preview", patch);
  assert.equal(managed, true);
  const result = await server.call("config_apply", { preview_id });
  assert.equal(result.reason, "managed");
  assert.equal(JSON.parse(result.config).backends.agy.enabled, true);
  assert.equal(await readFile(managedPath, "utf8"), original);
  assert.ok(!server.seen.join().includes(sentinel));
  assert.equal((await server.call("config_apply", { preview_id: "../invalid" })).reason, "preview_expired");
});

test("preview patches the base and reports keys overridden by the overlay", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-overlay-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const overlay = join(root, "overlay.json");
  await writeFile(overlay, '{"policy":{"max_depth":0}}');
  const server = await setup(t, { env: { AGENT_MCP_CONFIG: overlay }, config: { policy: { max_depth: 1 } } });
  const preview = await server.call("config_preview", { patch: '{"policy":{"max_depth":2}}' });
  assert.equal(preview.target, server.configPath);
  assert.equal(preview.config.policy.max_depth, 0);
  assert.deepEqual(preview.overlay_overrides, ["policy.max_depth"]);
  assert.deepEqual(preview.loosening, ["policy.max_depth"]);
  assert.match(preview.diff, /-.*"max_depth": 1\n\+.*"max_depth": 2/);
  assert.equal((await server.call("config_apply", { preview_id: preview.preview_id })).reason, "owner_action");
});

test("configuration apply creates the first base file without a backup", { timeout: 10_000 }, async (t) => {
  const server = await setup(t, { elicit: () => ({ action: "accept", content: { confirm: true } }) });
  await rm(dirname(server.configPath), { recursive: true });
  const { preview_id } = await server.call("config_preview", { patch: '{"policy":{"max_depth":0}}' });
  assert.deepEqual(await server.call("config_apply", { preview_id }), {});
  assert.deepEqual(JSON.parse(await readFile(server.configPath, "utf8")), { policy: { max_depth: 0 } });
});

test("a run goes from start to result, resources and the list", { timeout: 15_000 }, async (t) => {
  // The modern protocol era; the other tests use the 2025 handshake.
  const server = await setup(t, { mode: "auto" });
  const listed = await server.call("agents_list");
  assert.deepEqual([listed.depth, listed.max_depth, listed.backends[0].id, listed.backends[0].models],
    [0, 2, "claude", ["fake-model"]]);
  assert.equal((await server.call("agents_list", { backend: "nope" })).reason, "backend_unavailable");

  const labels = { tier: "small.v1_preview-1", escalated_from: "retired-run_1" };
  const started = await server.call("run_start", server.request("claude", { ...labels, route: "bugfix/security", model: "m", wait_s: 4 }));
  // A route beside an explicit model is only a label (#118).
  const routeLabels = { work_class: "bugfix", domain: "security" };
  assert.deepEqual({ work_class: started.result.work_class, domain: started.result.domain }, routeLabels);
  assert.equal(started.state, "succeeded");
  assert.equal(started.result.final_text, "ok\n");
  assert.deepEqual({ tier: started.result.tier, escalated_from: started.result.escalated_from }, labels);
  const { run_id } = started;
  // What a text-only caller gets: state, run id and the answer.
  assert.equal(server.text(), `succeeded, run_id: ${run_id}\nok\n`);
  const result = await server.call("run_result", { run_id });
  assert.equal(result.final_text, "ok\n");
  assert.deepEqual({ tier: result.tier, escalated_from: result.escalated_from }, labels);
  assert.deepEqual({ work_class: result.work_class, domain: result.domain }, routeLabels);
  assert.equal(result.verdict.status, "succeeded");
  assert.equal(server.text(), `succeeded, run_id: ${run_id}\nok\n`);
  const status = await server.call("run_status", { run_id, wait_s: 0 });
  assert.equal(status.state, "succeeded");
  assert.ok(status.after_event > 0);
  assert.deepEqual((await server.call("run_status", { run_id, after_event: status.after_event, wait_s: 0 })).events, []);
  assert.equal((await server.call("run_cancel", { run_id })).state, "succeeded");
  assert.equal((await server.call("run_send", { run_id, message: "m", how: "follow_up" })).error, "run_finished");
  const { runs } = await server.call("runs_list", { state: "succeeded" });
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.equal(run.run_id, run_id);
  assert.equal(run.model, "m");
  assert.deepEqual({ tier: run.tier, escalated_from: run.escalated_from }, labels);
  assert.deepEqual({ work_class: run.work_class, domain: run.domain }, routeLabels);
  assert.ok(!Object.hasOwn(run, "retried"));

  for (const [name, input] of [
    ["run_status", {}], ["run_result", {}], ["run_cancel", {}], ["run_send", { message: "m", how: "steer" }],
  ] as const) {
    for (const id of ["missing", "../escape"]) {
      assert.equal((await server.call(name, { run_id: id, ...input }, undefined, true)).reason, "not_found");
      assert.ok(!server.text().includes(id));
    }
  }
  assert.equal((await server.call("run_start", server.request("nope"), undefined, true)).reason, "backend_unavailable");
  assert.equal((await server.call("run_start", server.request("claude", { kind: "implement" }), undefined, true)).state, "failed");

  const meta = await server.read(`agent-mcp://runs/${run_id}`);
  assert.equal(meta.verdict.status, "succeeded");
  assert.ok(!JSON.stringify(meta).includes("PROMPT-TEXT") && !("owner" in meta));
  const page = await server.read(`agent-mcp://runs/${run_id}/events`);
  assert.equal(page.events.length, page.total);
  const rest = await server.read(`agent-mcp://runs/${run_id}/events?after=1`);
  assert.equal(rest.events.length, page.total - 1);
  await assert.rejects(server.read("agent-mcp://runs/missing"));
  await assert.rejects(server.read(`agent-mcp://runs/${run_id}/events?after=-1`));

  // A long log is paged.
  const events = join(server.root, "state", "agent-mcp", "runs", run_id, "events.ndjson");
  await writeFile(events, `${JSON.stringify({ t: 1, type: "status", status: "x" })}\n`.repeat(150));
  const first = await server.read(`agent-mcp://runs/${run_id}/events`);
  assert.deepEqual([first.events.length, first.total, first.next], [100, 150, 100]);
  const last = await server.read(`agent-mcp://runs/${run_id}/events?after=100`);
  assert.deepEqual([last.events.length, last.next], [50, undefined]);

  const { prompts } = await server.client.listPrompts();
  assert.deepEqual(prompts.map(({ name }) => name).sort(), ["configure", "handoff", "second-opinion"]);
  for (const [name, args] of [["handoff", { task: "TASK-X" }], ["second-opinion", { target: "TASK-X" }]] as const) {
    const { messages } = await server.client.getPrompt({ name, arguments: args });
    const content = (messages[0].content as { text: string }).text;
    assert.match(content, /run_start[\s\S]*run_status[\s\S]*until[\s\S]*run_result[\s\S]*TASK-X/);
    if (name === "second-opinion") assert.match(content, /review_target only for a plain native review on Codex[\s\S]*prompt_ignored[\s\S]*On agy \(ACP\)[\s\S]*diff in agy's prompt/);
  }
  const configure = await server.client.getPrompt({ name: "configure" });
  assert.match((configure.messages[0].content as { text: string }).text, /config_preview[\s\S]*config_apply[\s\S]*owner_action/);
});

for (const [label, withProgress] of [["with", true], ["without", false]] as const) {
  test(`calls answer before the deadline for a slow spawn, full queue and slow cancel, ${label} a progress token`,
    { timeout: 60_000 }, async (t) => {
      const server = await setup(t, {
        deadlineMs: 2_000,
        fakes: [
          fake("claude", { startDelayMs: 60_000 }),
          fake("codex", { args: ["--replay", replay, "--sleep", "60000", "--ignore-term"], cancelDelayMs: 60_000 }),
        ],
        config: { policy: { max_concurrent_runs: 2 } },
      });
      const notes: Output[] = [];
      const timed = async (name: Name, input: Output) => {
        const from = Date.now();
        const output = await server.call(name, input, withProgress ? notes : undefined);
        // The deadline plus the round trip on a busy machine.
        assert.ok(Date.now() - from < 4_500, `${name} took ${Date.now() - from} ms`);
        return output;
      };
      const from = Date.now();
      const immediate = await server.call("run_start", server.request("claude"));
      assert.ok(Date.now() - from < 4_500);
      assert.ok(immediate.run_id);

      const slowCancel = await timed("run_start", server.request("codex", { wait_s: 20 }));
      assert.equal(slowCancel.state, "running");
      const queued = await timed("run_start", server.request("claude", { wait_s: 20 }));
      assert.equal(queued.state, "queued");
      assert.equal((await timed("run_status", { run_id: queued.run_id, wait_s: 20 })).state, "queued");
      assert.equal((await timed("run_status", { run_id: slowCancel.run_id, after_event: 1_000, wait_s: 20 })).state, "running");
      await timed("agents_list", {});
      await timed("runs_list", {});
      assert.equal((await timed("run_result", { run_id: queued.run_id })).reason, "not_finished");
      assert.equal((await timed("run_send", { run_id: immediate.run_id, message: "m", how: "follow_up" })).error, "not_running");
      assert.equal((await timed("run_cancel", { run_id: slowCancel.run_id })).state, "cancelling");
      assert.equal((await timed("run_cancel", { run_id: queued.run_id })).state, "cancelled");
      if (withProgress) {
        assert.ok(notes.length >= 3, `${notes.length} progress notifications`);
        // run_start and run_status say what the run is doing (#66); other tools still just wait.
        assert.ok(notes.every(({ message }) => /^(run_start|run_status): (waiting|[a-z]+(, .*)?)$/.test(message)
          || /^\w+: waiting$/.test(message)), JSON.stringify(notes));
      }
    });
}

/** A file can exist before its content is written; an empty PID file would read as PID 0. */
const written = (path: string) => existsSync(path) && readFileSync(path, "utf8").trim() !== "";

async function recording(t: TestContext, name: string, records: object[]): Promise<string> {
  const trace = join(tmpdir(), `agent-mcp-${name}-${process.pid}.ndjson`);
  await writeFile(trace, records.map((line) => JSON.stringify(line)).join("\n"));
  t.after(() => rm(trace, { force: true }));
  return trace;
}

test("steer on agy is unsupported, and run_result carries the adapter's error", { timeout: 40_000 }, async (t) => {
  const hanging = await recording(t, "hanging", [
    { event: "init", conversation_id: "c" }, { note: { send: 1 } }, { note: "SIGINT" },
    { event: "result", result: { status: "ERROR", response: "" } }, { note: { exit: 1 } },
  ]);
  const failing = await recording(t, "failing",
    [{ event: "result", result: { status: "ERROR", response: "", error: "quota_exhausted" } }]);
  const server = await setup(t, {
    fakes: [fake("claude", { args: ["--replay", failing] })], real: ["agy"], shims: { agy: ["--agy", hanging] }, deadlineMs: 25_000,
  });
  const { run_id } = await server.call("run_start", server.request("agy"));
  // A status call also returns when a queued run starts, before its first event (#255).
  while (!(await server.call("run_status", { run_id, wait_s: 20 })).after_event) await sleep(25);
  assert.equal((await server.call("run_send", { run_id, message: "m", how: "steer" })).error, "unsupported");
  assert.equal((await server.call("run_send", { run_id, message: "m", how: "follow_up" })).error, undefined);
  assert.equal((await server.call("run_cancel", { run_id })).state, "cancelled");

  const failed = await server.finished((await server.call("run_start", server.request("claude"))).run_id);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "backend_error");
  assert.equal(failed.verdict.status, "failed");
});

test("no tool result or progress message carries secrets, account ids or transcript text", { timeout: 15_000 }, async (t) => {
  const secrets = ["SECRET-ENV-VALUE", "SECRET-STDERR", "ACCOUNT-ID-42", "TRANSCRIPT-TEXT"];
  const trace = join(tmpdir(), `agent-mcp-hygiene-${process.pid}.ndjson`);
  await writeFile(trace, [
    { note: { stderr: "SECRET-STDERR ACCOUNT-ID-42\n" } },
    { event: "init", conversation_id: "c", account: "ACCOUNT-ID-42" },
    { event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "TRANSCRIPT-TEXT" } },
    { event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "run",
      tool_info: { output: "TRANSCRIPT-TEXT SECRET-ENV-VALUE" } } },
    { event: "result", result: { status: "SUCCESS", response: "done" } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  t.after(() => rm(trace, { force: true }));
  const server = await setup(t, {
    fakes: [], real: ["agy", "codex"],
    shims: {
      agy: ["--agy", trace, "--raw", "ACCOUNT-ID-42 TRANSCRIPT-TEXT"],
      // Every codex call fails after writing to stderr.
      codex: "echo SECRET-STDERR ACCOUNT-ID-42 >&2\necho \"$DUMMY_API_KEY\" SECRET-STDERR >&2\nexit 1",
    },
    env: { DUMMY_API_KEY: "SECRET-ENV-VALUE", EXTRA: "SECRET-ENV-VALUE" },
  });
  await server.call("agents_list");
  const progress: Output[] = [];
  const started = await server.call("run_start", server.request("agy", { wait_s: 4 }), progress);
  assert.equal(started.state, "succeeded");
  const refused = await server.call("run_start", server.request("codex", { wait_s: 4 }), progress, true);
  assert.equal(refused.reason, "backend_unverified");
  const { run_id } = started;
  await server.call("run_status", { run_id, wait_s: 0 }, progress);
  await server.call("run_result", { run_id });
  await server.call("run_send", { run_id, message: "m", how: "follow_up" });
  await server.call("run_cancel", { run_id }, progress);
  await server.call("runs_list");
  const shown = server.seen.join("\n") + JSON.stringify(await server.read(`agent-mcp://runs/${run_id}`));
  for (const secret of secrets) assert.ok(!shown.includes(secret), `${secret} leaked`);
  // The transcript is reachable through the events resource only.
  assert.match(JSON.stringify(await server.read(`agent-mcp://runs/${run_id}/events`)), /TRANSCRIPT-TEXT/);
});

test("serve speaks only protocol on stdout and exits when stdin closes", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-serve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const args of [["serve"], []]) {
    const child = spawn(process.execPath, [file("../src/cli.ts"), ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: root, XDG_STATE_HOME: join(root, "state") },
    });
    t.after(() => { child.kill("SIGKILL"); });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" },
    } })}\n`);
    await once(child.stdout, "data");
    child.stdin.end();
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const [reply] = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(reply.result.serverInfo.name, "agent-mcp");
    assert.equal(reply.result.serverInfo.version, JSON.parse(await readFile(file("../package.json"), "utf8")).version);
  }
});

test("closing the client stops the server's runs", { timeout: 15_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { args: ["--sleep", "60000"] })] });
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 0.5 }));
  await server.client.close();
  const meta = join(server.root, "state", "agent-mcp", "runs", run_id, "meta.json");
  let state = "";
  for (let i = 0; i < 100 && state !== "cancelled"; i++, await sleep(25)) {
    state = JSON.parse(await readFile(meta, "utf8")).state;
  }
  assert.equal(state, "cancelled");
});

// Both leave stdin open, so only the transport's own close can stop the server.
for (const [cause, breakWire] of [
  ["a broken stdout", (child) => {
    child.stdout.destroy();
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
  }],
  ["a request over 10 MiB", (child) => { child.stdin.write(`${"x".repeat(11 * 1024 * 1024)}\n`); }],
] as [string, (child: ChildProcessWithoutNullStreams) => void][]) {
  test(`${cause} stops the server and its runs while stdin stays open`, { timeout: 30_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "agent-mcp-wire-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "config", "agent-mcp"), { recursive: true });
    await writeFile(join(root, "config", "agent-mcp", "config.json"), JSON.stringify({ roles: { explorer: { claude: { model: "m" } } } }));
    const child = spawn(process.execPath, [
      file("fake-server.ts"), JSON.stringify({ fakes: [fake("claude", { args: ["--sleep", "60000"] })] }),
    ], { env: { PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") } });
    t.after(() => { child.kill("SIGKILL"); });
    // The server may be gone before it has read everything.
    child.stdin.on("error", () => {});
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" },
    } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: { name: "run_start", arguments: {
      backend: "claude", kind: "ask", prompt: "p", cwd: root, wait_s: 0,
    } } });
    const until = async <T>(read: () => T | Promise<T>): Promise<NonNullable<T>> => {
      for (let i = 0; i < 400; i++, await sleep(25)) {
        const value = await read();
        if (value) return value;
      }
      assert.fail(`timed out: ${stdout}${stderr}`);
    };
    const reply = await until(() => stdout.split("\n").slice(0, -1).map((line) => JSON.parse(line)).find(({ id }) => id === 2));
    const { run_id } = reply.result.structuredContent;
    const record = async () => JSON.parse(await readFile(join(root, "state", "agent-mcp", "runs", run_id, "meta.json"), "utf8"));
    const pgid: number = await until(async () => (await record()).pgid);
    t.after(() => { try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ } });

    const exit = once(child, "exit");
    breakWire(child);
    const code = await Promise.race([exit.then(([code]) => code), sleep(8_000, "still running", { ref: false })]);
    assert.equal(code, 0, stderr);
    assert.throws(() => process.kill(pgid, 0), { code: "ESRCH" });
    assert.equal((await record()).state, "cancelled");
    assert.doesNotMatch(stderr, /Unhandled|\n\s+at /);
  });
}

test("backend errors reach a caller as fixed codes; the raw text stays in the event log", { timeout: 20_000 }, async (t) => {
  const agy = await recording(t, "agy-error", [{ event: "result",
    result: { status: "ERROR", response: "", error: "quota for ACCOUNT-ID-42 exhausted" } }]);
  const codex = await recording(t, "codex-error", [
    { type: "thread.started", thread_id: "c" }, { type: "turn.failed", error: { message: "account ACCOUNT-ID-42 refused" } },
  ]);
  const server = await setup(t, {
    fakes: [], real: ["agy", "codex"],
    shims: { agy: ["--agy", agy], codex: ["--codex", "--replay", codex, "--exit", "1"] },
    backendExtra: { codex: { profile_mode: "exec" } },
  });
  for (const backend of ["agy", "codex"]) {
    const started = await server.call("run_start", server.request(backend, { wait_s: 4 }));
    assert.equal(started.state, "failed");
    assert.equal(started.result.error, "backend_error");
    assert.equal((await server.call("run_result", { run_id: started.run_id })).error, "backend_error");
    assert.match(server.text(), /^failed, reason: \w+, error: backend_error, run_id: [\w-]+$/);
    assert.match(JSON.stringify(await server.read(`agent-mcp://runs/${started.run_id}/events`)), /ACCOUNT-ID-42/);
  }
  assert.ok(!server.seen.join().includes("ACCOUNT-ID-42"));
});

// The fake server builds only real agy and Codex adapters; Claude's value is asserted in claude.test.ts.
test("agents_list reports each real adapter's credential path enforcement (#88)", { timeout: 20_000 }, async (t) => {
  const levels = async (transport: string) => {
    const server = await setup(t, { fakes: [], real: ["codex", "agy"], shims: { codex: "exit 1", agy: "exit 1" },
      backendExtra: { agy: { transport } } });
    const listed = await server.call("agents_list");
    return Object.fromEntries(listed.backends.map((b: Output) => [b.id, b.capabilities.credential_paths]));
  };
  assert.deepEqual(await levels("acp"), { codex: "partial", agy: "partial" });
  assert.deepEqual(await levels("print"), { codex: "partial", agy: "unenforced" });
});

test("a version refusal is a tool error and its stored result explains the gate", async (t) => {
  const { call, request, text } = await setup(t, {
    real: ["agy"], shims: { agy: "[ \"$1\" = --version ] && echo 9.9.9" },
    backendExtra: { agy: { allow_unverified: false } },
  });
  const started = await call("run_start", request("agy"), undefined, true);
  const { run_id, gate } = started;
  assert.ok(run_id);
  assert.deepEqual([started.state, started.reason, started.refused], ["failed", "backend_unverified", true]);
  assert.deepEqual([gate.state, gate.installed_version], ["unverified", "9.9.9"]);
  assert.match(text(), /agent-mcp doctor --probe --backend agy/);
  const result = await call("run_result", { run_id });
  assert.deepEqual([result.state, result.reason, result.refused, result.gate], ["failed", "backend_unverified", true, gate]);
  const { runs } = await call("runs_list");
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].run_id, runs[0].refused, "gate" in runs[0]], [run_id, true, false]);
});

test("long answers are cut at max_result_chars on every result path; the final resource has all of it", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { config: { policy: { max_result_chars: 2 } }, serve: { configTtlMs: 0 } });
  const { call, request, finished, client, configPath, root } = server;
  const started = await call("run_start", request("claude", { wait_s: 4 }));
  assert.equal(started.state, "succeeded");
  const final = `agent-mcp://runs/${started.run_id}/final`;
  const status = await call("run_status", { run_id: started.run_id, wait_s: 0, until: "terminal" });
  const result = await finished(started.run_id);
  for (const view of [started.result, status.result, result]) {
    assert.deepEqual([view.final_text.length, view.truncated, view.final], [2, true, final]);
  }
  const read = await client.readResource({ uri: final });
  const [content] = read.contents as { uri: string; mimeType: string; text: string }[];
  assert.deepEqual([content.uri, content.mimeType], [final, "text/markdown"]);
  assert.ok(content.text.length > 2 && content.text.startsWith(result.final_text));

  // A reloaded cap applies on the next read.
  const current = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...current, policy: { max_result_chars: 20000 } }));
  await call("agents_list");
  const full = await call("run_result", { run_id: started.run_id });
  assert.deepEqual([full.final_text, full.truncated, full.final], [content.text, undefined, undefined]);

  // Not found: an invalid id, an unknown run, an unfinished run, a missing file. An empty file is "".
  const runs = join(root, "state", "agent-mcp", "runs");
  await rm(join(runs, started.run_id, "final.md"));
  for (const uri of ["agent-mcp://runs/bad.id/final", "agent-mcp://runs/absent/final", final]) {
    await assert.rejects(client.readResource({ uri }), /not found/i, uri);
  }
  await writeFile(join(runs, started.run_id, "final.md"), "");
  assert.equal(((await client.readResource({ uri: final })).contents[0] as { text: string }).text, "");
  await mkdir(join(runs, "unfinished"));
  await writeFile(join(runs, "unfinished", "meta.json"), JSON.stringify({ run_id: "unfinished", state: "running", created_at: 1 }));
  await writeFile(join(runs, "unfinished", "final.md"), "partial");
  await assert.rejects(client.readResource({ uri: "agent-mcp://runs/unfinished/final" }), /not found/i);
  await mkdir(join(runs, "odd"));
  await writeFile(join(runs, "odd", "meta.json"), JSON.stringify({ run_id: "odd", state: "unknown", created_at: 1 }));
  await writeFile(join(runs, "odd", "final.md"), "odd");
  await assert.rejects(client.readResource({ uri: "agent-mcp://runs/odd/final" }), /not found/i);
  await rm(join(runs, started.run_id, "final.md"));
  await writeFile(join(root, "elsewhere.md"), "elsewhere");
  await symlink(join(root, "elsewhere.md"), join(runs, started.run_id, "final.md"));
  await assert.rejects(client.readResource({ uri: final }), /not found/i);
});

test("run_result advertises a stored diff, and the diff resource serves it as text/x-diff", { timeout: 20_000 }, async (t) => {
  const server = await setup(t);
  const { call, client, request, root } = server;
  const plain = await call("run_start", request("claude", { wait_s: 4 }));
  assert.equal((await server.finished(plain.run_id)).diff, undefined);
  await assert.rejects(client.readResource({ uri: `agent-mcp://runs/${plain.run_id}/diff` }), /not found/i);
  await assert.rejects(client.readResource({ uri: "agent-mcp://runs/bad.id/diff" }), /not found/i);

  const dir = join(root, "state", "agent-mcp", "runs", "with-diff");
  await mkdir(dir, { recursive: true });
  const verdict = { status: "succeeded", workspace_unverified: false };
  await writeFile(join(dir, "meta.json"), JSON.stringify({
    run_id: "with-diff", state: "succeeded", verdict, created_at: 1, finished_at: 2, has_diff: true, model: "m",
    request: { backend: "claude", kind: "implement", cwd: "/x", timeout_s: 60 }, result: { changed_files: [{ status: "A", path: "a" }] },
    diff_size: { added: 1, deleted: 0, bytes: 31 },
  }));
  await writeFile(join(dir, "final.md"), "done");
  await writeFile(join(dir, "diff.patch"), "diff --git a/a b/a\n+DIFF-LINE\n", { mode: 0o600 });
  const result = await call("run_result", { run_id: "with-diff" });
  assert.equal(result.diff, "agent-mcp://runs/with-diff/diff");
  assert.deepEqual(result.diff_size, { added: 1, deleted: 0, bytes: 31 });
  const [content] = (await client.readResource({ uri: result.diff })).contents as { uri: string; mimeType: string; text: string }[];
  assert.deepEqual([content.uri, content.mimeType], [result.diff, "text/x-diff"]);
  assert.match(content.text, /^\+DIFF-LINE$/m);
  assert.ok(!server.seen.join().includes("DIFF-LINE"), "the diff never appears in a tool reply");
});

test("a finished run read from disk names the model that answered on run_result and run_status (#208)", { timeout: 20_000 }, async (t) => {
  const { call, root } = await setup(t);
  const dir = join(root, "state", "agent-mcp", "runs", "fell-back");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "meta.json"), JSON.stringify({
    run_id: "fell-back", state: "succeeded", verdict: { status: "succeeded", workspace_unverified: false },
    // Recent, so the server's start-up prune leaves it.
    created_at: Date.now(), finished_at: Date.now(),
    model: "m", request: { backend: "claude", kind: "ask", cwd: "/x", timeout_s: 60 }, result: { changed_files: [], model_used: "other-model" },
  }));
  await writeFile(join(dir, "final.md"), "done");
  assert.equal((await call("run_result", { run_id: "fell-back" })).model_used, "other-model");
  assert.equal((await call("run_status", { run_id: "fell-back" })).result.model_used, "other-model");
});

test("replies drop the keys a newer server wrote, and runs_list leaves out records it cannot show", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { drops: true });
  const { call, root } = server;
  const extra = { zz_newer: "x" };
  const seed = async (run_id: string, over: Output = {}) => {
    const dir = join(root, "state", "agent-mcp", "runs", run_id);
    await mkdir(dir, { recursive: true });
    // Recent, so the server's start-up prune leaves it.
    await writeFile(join(dir, "meta.json"), JSON.stringify({
      run_id, state: "succeeded", created_at: Date.now(), finished_at: Date.now(), model: "m",
      request: { backend: "claude", kind: "ask", cwd: "/x", timeout_s: 60 }, result: { changed_files: [] }, ...over,
    }));
    await writeFile(join(dir, "final.md"), "done");
  };
  await seed("newer", {
    request: { backend: "claude", kind: "ask", cwd: "/x", timeout_s: 60, ...extra },
    label: { outcome: "pass", at: 1, ...extra },
    result: { changed_files: [{ status: "A", path: "a", ...extra }], usage: { total_tokens: 1, ...extra }, ...extra },
    verdict: { status: "succeeded", workspace_unverified: false, ...extra },
    worktree: { path: "/w", branch: "b", ...extra },
    review: { state: "skipped", ...extra },
  });
  await seed("odd-state", { state: "zz_state", created_at: Date.now() + 1000 });
  await seed("no-model", { model: undefined, created_at: Date.now() + 1000 });

  const listed = await call("runs_list");
  assert.deepEqual(listed.runs.map((run: Output) => run.run_id), ["newer"]);
  // The two hidden records are newer, and must not use up the limit.
  assert.deepEqual((await call("runs_list", { limit: 1 })).runs.map((run: Output) => run.run_id), ["newer"]);
  const status = await call("run_status", { run_id: "newer", wait_s: 0, until: "terminal" });
  const result = await call("run_result", { run_id: "newer" });
  assert.deepEqual([status.result.usage, result.usage], [{ total_tokens: 1 }, { total_tokens: 1 }]);
  assert.deepEqual(result.changed_files, [{ status: "A", path: "a" }]);
  await call("run_result", { run_id: "newer" });
  assert.doesNotMatch(server.seen.join(), /zz_/);
  assert.doesNotMatch(server.stderr(), /zz_/);
  // One line per tool and server process.
  assert.equal(server.stderr().match(/run_result: dropped reply fields/g)?.length, 1);
  assert.equal(server.stderr().match(/runs_list left out 2 /g)?.length, 2);
});

test("a terminal run_status carries the run_result payload; a deadline during the read omits it", { timeout: 60_000 }, async (t) => {
  const failing = await recording(t, "failing",
    [{ event: "result", result: { status: "ERROR", response: "", error: "quota_exhausted" } }]);
  const server = await setup(t, {
    fakes: [fake("claude"), fake("codex", { args: ["--replay", failing] })], real: ["agy"],
    shims: { agy: "[ \"$1\" = --version ] && echo 9.9.9" }, backendExtra: { agy: { allow_unverified: false } }, deadlineMs: 25_000,
  });
  const { call, request, finished, text } = server;
  const ok = await call("run_start", request("claude", { wait_s: 20 }));
  const failed = await call("run_start", request("codex", { wait_s: 20 }));
  const refused = await call("run_start", request("agy"), undefined, true);
  assert.deepEqual([ok.state, failed.state, refused.refused], ["succeeded", "failed", true]);
  for (const { run_id } of [ok, failed, refused]) {
    const { run_id: _a, state: _b, ...expected } = await finished(run_id);
    const status = await call("run_status", { run_id, wait_s: 0, until: "terminal" });
    assert.deepEqual(status.result, expected);
  }
  assert.ok((await finished(failed.run_id)).verdict.reason);
  assert.ok((await finished(refused.run_id)).gate);
  const status = await call("run_status", { run_id: ok.run_id, wait_s: 0, until: "terminal" });
  assert.ok(status.result.final_text && text().includes(status.result.final_text));

  // A blocked final.md read (a FIFO) holds the result past the deadline; the terminal status still answers.
  const slow = await setup(t, { deadlineMs: 700 });
  const { run_id } = await slow.call("run_start", slow.request("claude", { wait_s: 4 }));
  await slow.finished(run_id);
  const final = join(slow.root, "state", "agent-mcp", "runs", run_id, "final.md");
  await rm(final, { force: true });
  await new Promise((done, fail) => spawn("mkfifo", [final]).on("exit", (code) => code ? fail(new Error("mkfifo")) : done(0)));
  const late = await slow.call("run_status", { run_id, wait_s: 0, until: "terminal" });
  assert.equal(late.state, "succeeded");
  assert.ok(!("result" in late));
});

test("a Codex native review flags prompt_ignored on every result path; other runs do not", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude"), fake("codex")] });
  const { call, request, finished } = server;
  const native = await call("run_start", request("codex", { kind: "review", role: "explorer", review_target: "uncommitted", wait_s: 4 }));
  assert.equal(native.state, "succeeded");
  assert.equal(native.result.prompt_ignored, true);
  assert.equal((await finished(native.run_id)).prompt_ignored, true);
  assert.equal((await call("run_status", { run_id: native.run_id, wait_s: 0, until: "terminal" })).result.prompt_ignored, true);
  for (const extra of [{ kind: "review", role: "explorer" }, { kind: "ask" }]) {
    const run = await call("run_start", request("codex", { ...extra, wait_s: 4 }));
    assert.equal((await finished(run.run_id)).prompt_ignored, undefined, JSON.stringify(extra));
  }
  const claude = await call("run_start", request("claude", { kind: "review", role: "explorer", review_target: "uncommitted", wait_s: 4 }));
  assert.equal((await finished(claude.run_id)).prompt_ignored, undefined);

  // A refused run never started, so nothing was ignored.
  const gated = await setup(t, {
    real: ["codex"], shims: { codex: "[ \"$1\" = --version ] && echo 9.9.9" }, backendExtra: { codex: { allow_unverified: false } },
  });
  const refused = await gated.call("run_start",
    gated.request("codex", { kind: "review", role: "explorer", review_target: "uncommitted" }), undefined, true);
  assert.equal(refused.refused, true);
  const stored = await gated.finished(refused.run_id);
  assert.deepEqual([stored.refused, stored.prompt_ignored], [true, undefined]);
});

test("agents_list reports delegation and drops listings that are not names", { timeout: 20_000 }, async (t) => {
  const fakes = [fake("claude", { models: ["ok-model:1", "user@host/x", "ACCOUNT ID 42", "a\nb"] }), fake("codex")];
  const server = await setup(t, { fakes, config: {
    backends: { codex: { enabled: false } }, policy: { guard_probe: { codex: ["unused"] } },
  } });
  const listed = await server.call("agents_list");
  assert.deepEqual(listed.backends[0].models, ["ok-model:1", "user@host/x"]);
  assert.deepEqual(listed.backends.map((b: Output) => [b.id, b.delegation_allowed, b.mcp_allowlist]),
    [["claude", true, "enforced"], ["codex", false, "enforced"]]);
  assert.deepEqual(listed.backends.map((b: Output) => [b.id, b.capabilities.credential_paths]), [["claude", "partial"], ["codex", "partial"]]);
  assert.deepEqual(listed.backends[1].probes, { model: "missing", guard: "missing" });
  assert.equal(listed.server.notice, undefined);
  assert.equal(server.text(),
    "depth 0 of 2; claude available=true delegation_allowed=true; codex available=false delegation_allowed=false");

  const deep = await setup(t, { env: { AGENT_MCP_DEPTH: "2" } });
  assert.equal((await deep.call("agents_list")).backends[0].delegation_allowed, false);
});

test("deep dive listing: a second agents_list within the minute asks the backend for no new listing", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { numberListings: true })] });
  for (let call = 0; call < 2; call++) {
    assert.deepEqual((await server.call("agents_list")).backends[0].models, ["listing-1"]);
  }
});

test("agents_list reports per-model efforts and tiers and filters unsafe names", { timeout: 20_000 }, async (t) => {
  const fakes = [
    fake("claude", {
      modelEfforts: {
        "m-a": { supported: ["low", "BAD EFFORT", "high"], default: "low" },
        "m-b": { supported: ["low", "medium"], default: "medium" },
        "BAD MODEL": { supported: ["low"], default: "low" },
      },
    }),
    fake("codex", { modelTiers: { "m-a": ["priority", "BAD TIER"], "BAD MODEL": ["priority"] } }),
  ];
  const server = await setup(t, { fakes });
  const listed = await server.call("agents_list");
  assert.deepEqual(listed.backends[0].model_efforts, {
    "m-a": { supported: ["low", "high"], default: "low" },
    "m-b": { supported: ["low", "medium"], default: "medium" },
  });
  assert.deepEqual(listed.backends[1].model_efforts, {});
  assert.deepEqual(listed.backends[0].model_tiers, {});
  assert.deepEqual(listed.backends[1].model_tiers, { "m-a": ["priority"] });
});

test("agents_list reports quota windows, and none for a backend without them", { timeout: 20_000 }, async (t) => {
  const quota = [
    { name: "weekly", used_percent: 12, resets_at: 1_798_388_598_000, models: ["gemini-"] },
    { name: "BAD NAME", used_percent: 1 }, { name: "5h", used_percent: Number.NaN },
  ];
  const server = await setup(t, {
    fakes: [fake("codex", { quota }), fake("claude")],
  });
  const listed = await server.call("agents_list");
  assert.deepEqual(listed.backends.map((b: { quota?: unknown }) => b.quota),
    [[{ name: "weekly", used_percent: 12, resets_at: 1_798_388_598_000, models: ["gemini-"] }], undefined]);
});

test("agents_list reports the doctor state from the version gate and the probes file", { timeout: 20_000 }, async (t) => {
  // The shim answers 9.9.9, which agy was not tested on.
  const server = await setup(t, {
    fakes: [fake("claude")], real: ["agy"], shims: { agy: "[ \"$1\" = --version ] && echo 9.9.9" },
  });
  const states = async () => Object.fromEntries(
    (await server.call("agents_list")).backends.map((backend: Output) => [backend.id, [backend.doctor, backend.probes.model]]));
  assert.deepEqual(await states(), { agy: ["unverified", "missing"], claude: ["verified", "not_needed"] });
  const probes = join(server.root, "state", "agent-mcp", "probes.json");
  for (const [ok, version, doctor, model] of [
    [false, "9.9.9", "failed", "failed"], [true, "9.9.9", "verified", "ok"], [true, "9.9.8", "unverified", "missing"],
  ]) {
    await writeFile(probes, JSON.stringify({ agy: { version, ok, at: 0 } }));
    assert.deepEqual((await states()).agy, [doctor, model]);
  }
  await writeFile(probes, "{SENTINEL");
  assert.deepEqual((await states()).agy, ["unverified", "missing"]);
  assert.ok(!server.seen.join().includes("SENTINEL"));
});

test("agents_list reports a missing guard until it has a result for this version", async (t) => {
  const server = await setup(t, { config: { policy: { guard_probe: { claude: ["unused"] } } } });
  const dir = join(server.root, "state", "agent-mcp");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "probes.json"), JSON.stringify({
    claude: { version: "0.0.0", at: 0, guard: { version: "9.9.8", passed: true } },
  }));
  const missing = await server.call("agents_list");
  assert.deepEqual(missing.backends[0].probes, { model: "not_needed", guard: "missing" });
  assert.match(missing.server.notice, /claude 0\.0\.0 .*agent-mcp doctor --probe-if-changed/);
  assert.equal(server.text().split("\n")[1], missing.server.notice);

  for (const command_hash of [undefined, guardHash(["other"])]) {
    await recordProbe(dir, "claude", "0.0.0", { guard: { version: "0.0.0", passed: true, command_hash } });
    assert.equal((await server.call("agents_list")).backends[0].probes.guard, "missing");
  }
  await recordProbe(dir, "claude", "0.0.0", { guard: { version: "0.0.0", passed: true, command_hash: guardHash(["unused"]) } });
  await recordProbe(dir, "claude", "9.9.9", { guard: { version: "9.9.9", passed: false } });
  const recorded = await server.call("agents_list");
  assert.deepEqual(recorded.backends[0].probes, { model: "not_needed", guard: "ok" });
  assert.equal(recorded.server.notice, undefined);
  assert.equal(server.text(), "depth 0 of 2; claude available=true delegation_allowed=true");
});

test("progress is sent while any tool is held open", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { describeDelayMs: 300, sendDelayMs: 300, args: ["--sleep", "60000"] })] });
  const listing: Output[] = [];
  await server.call("agents_list", {}, listing);
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 0.2 }));
  const sending: Output[] = [];
  await server.call("run_send", { run_id, message: "m", how: "follow_up" }, sending);
  for (const [name, notes] of [["agents_list", listing], ["run_send", sending]] as const) {
    assert.ok(notes.length, `${name} sent no progress`);
    assert.equal(notes[0].message, `${name}: waiting`);
  }
  await server.call("run_cancel", { run_id });
});

test("invalid arguments never echo unknown keys or rejected values", { timeout: 20_000 }, async (t) => {
  const server = await setup(t);
  // An unknown key is dropped, not rejected, and flagged without its name (#32).
  const listed = await server.call("runs_list", { "SENTINEL-KEY": "SENTINEL-VALUE" });
  assert.deepEqual([listed.runs.length, listed.ignored_input], [0, true]);
  assert.match(server.text(), /\nwarning: unknown input keys were ignored$/);
  assert.equal((await server.call("runs_list", {})).ignored_input, undefined);
  const ignored = await server.call("run_start", server.request("claude", { "SENTINEL-KEY": 1, wait_s: 4 }));
  assert.equal(ignored.state, "succeeded");
  assert.equal(ignored.ignored_input, true);
  const unavailable = await server.call("run_start", server.request("absent", { "SENTINEL-KEY": 1 }), undefined, true);
  assert.deepEqual([unavailable.state, unavailable.reason, unavailable.ignored_input], ["failed", "backend_unavailable", true]);
  assert.equal((await server.call("agents_list", { constructor: 1 })).ignored_input, true);
  const relativeCwd = await server.client.callTool({ name: "runs_list", arguments: { cwd: "SENTINEL-VALUE" } });
  assert.equal(relativeCwd.isError, true);
  assert.ok(!JSON.stringify(relativeCwd).includes("SENTINEL"), JSON.stringify(relativeCwd));
  // An own __proto__ key is removed by the SDK's request parsing: never flagged, never reaches a handler.
  const proto = await server.call("run_status", JSON.parse('{"run_id":"absent","__proto__":{"polluted":1}}'), undefined, true);
  assert.deepEqual([proto.reason, proto.ignored_input], ["not_found", undefined]);
  assert.equal(({} as { polluted?: number }).polluted, undefined);
  assert.ok(!server.seen.join().includes("SENTINEL"));
  assert.ok(!Object.hasOwn(ignored.result, "tier") && !Object.hasOwn(ignored.result, "escalated_from"));
  for (const input of [
    { kind: "SENTINEL-VALUE" }, { review_target: "SENTINEL-VALUE" }, { role: "SENTINEL-VALUE" },
    { wait_s: "SENTINEL-VALUE" }, { timeout_s: 1.5 }, { output_schema: "SENTINEL-VALUE" },
    { tier: "SENTINEL/VALUE" }, { escalated_from: "../SENTINEL" },
    { route: "SENTINEL/VALUE/x" }, { route: "SENTINEL VALUE" }, { route: "/SENTINEL" },
    { resume_session: "--dangerously-bypass-approvals-and-sandbox" }, { resume_session: "a b" },
    { resume_session: "x\ny" }, { resume_session: "a".repeat(129) },
  ]) {
    const result = await server.client.callTool({ name: "run_start", arguments: server.request("claude", input) });
    assert.equal(result.isError, true, JSON.stringify(input));
    assert.equal(result.structuredContent, undefined, JSON.stringify(result));
    assert.ok(!JSON.stringify(result).includes("SENTINEL"), JSON.stringify(result));
  }
  const refused = await server.call("run_start", server.request("claude", { cwd: "SENTINEL-VALUE" }), undefined, true);
  assert.deepEqual(refused, { state: "failed", reason: "invalid_request", field: "cwd" });
  assert.ok(!server.text().includes("SENTINEL"));
  const how = await server.client.callTool({
    name: "run_send", arguments: { run_id: "x", message: "SENTINEL-VALUE", how: "SENTINEL-VALUE" },
  });
  assert.ok(how.isError && !JSON.stringify(how).includes("SENTINEL"));
});

test("run_start refuses an output schema that doesn't compile without echoing it (#64)", { timeout: 20_000 }, async (t) => {
  const server = await setup(t);
  const refused = await server.call("run_start", server.request("claude", { output_schema: { $ref: "#/SENTINEL-VALUE" } }), undefined, true);
  assert.deepEqual(refused, { state: "failed", reason: "invalid_request", field: "output_schema" });
  assert.ok(!server.text().includes("SENTINEL"));
  assert.equal((await server.call("runs_list", {})).runs.length, 0);
});

test("a read past the deadline is not an unknown run, and run_status pages at 100 events", { timeout: 20_000 }, async (t) => {
  const late = await setup(t, { deadlineMs: 0 });
  for (const [name, input] of [
    ["run_status", {}], ["run_result", {}], ["run_cancel", {}], ["run_send", { message: "m", how: "steer" }],
  ] as const) {
    assert.equal((await late.call(name, { run_id: "any", ...input }, undefined, true)).reason, "deadline_exceeded", name);
  }

  const server = await setup(t);
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 4 }));
  const events = join(server.root, "state", "agent-mcp", "runs", run_id, "events.ndjson");
  await writeFile(events, `${JSON.stringify({ t: 1, type: "status", status: "x" })}\n`.repeat(250));
  let cursor = 0;
  const pages: number[] = [];
  do {
    const page = await server.call("run_status", { run_id, after_event: cursor, wait_s: 0 });
    pages.push(page.events.length);
    cursor = page.after_event;
  } while (pages.at(-1));
  assert.deepEqual([pages, cursor], [[100, 100, 50, 0], 250]);
});

test("a run that ignores the stop is killed and recorded before the server exits", { timeout: 20_000 }, async (t) => {
  const capture = await mkdtemp(join(tmpdir(), "agent-mcp-stubborn-"));
  t.after(() => rm(capture, { recursive: true, force: true }));
  const server = await setup(t, {
    shutdownMs: 300,
    fakes: [
      fake("claude", { args: ["--capture", capture, "--ignore-term", "--sleep", "60000"], cancelDelayMs: 60_000 }),
      fake("codex", { startDelayMs: 60_000 }),
    ],
  });
  const stubborn = await server.call("run_start", server.request("claude", { wait_s: 1 }));
  const unspawned = await server.call("run_start", server.request("codex", { wait_s: 0.2 }));
  const pid = Number(await readFile(join(capture, "spawns"), "utf8"));
  assert.ok(pid > 0);
  t.after(() => { try { process.kill(-pid, "SIGKILL"); } catch {} });
  await server.client.close();
  for (const { run_id } of [stubborn, unspawned]) {
    const dir = join(server.root, "state", "agent-mcp", "runs", run_id);
    let meta: Output = {};
    for (let i = 0; i < 100 && meta.state !== "cancelled"; i++, await sleep(25)) {
      meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
    }
    assert.deepEqual([meta.state, meta.verdict.status], ["cancelled", "cancelled"]);
  }
  let alive = true;
  for (let i = 0; i < 100 && alive; i++, await sleep(25)) {
    alive = Boolean(processIdentity(pid)) && processIdentity(pid)!.state !== "Z";
  }
  assert.ok(!alive, "the child outlived the server");
});

test("a server whose launcher was upgraded says so and keeps working", { timeout: 15_000 }, async (t) => {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-launcher-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  for (const name of ["a", "b"]) await writeFile(join(bin, name), "#!/bin/sh\n", { mode: 0o700 });
  const link = join(bin, "agent-test-launcher");
  await symlink(join(bin, "a"), link);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const { call, request, text } = await setup(t, {
    env, serve: { launcherName: "agent-test-launcher", staleTtlMs: 0 },
    config: { policy: { guard_probe: { claude: ["unused"] } } },
  });
  const fresh = await call("agents_list");
  assert.equal(fresh.server.stale, false);
  assert.equal(fresh.backends[0].doctor, "verified");
  assert.equal((await call("run_start", request())).stale_server, undefined);
  await rm(link);
  await symlink(join(bin, "b"), link);
  const listed = await call("agents_list");
  assert.equal(listed.server.stale, true);
  assert.equal(listed.backends[0].doctor, fresh.backends[0].doctor);
  assert.deepEqual(text().split("\n").slice(1), [
    listed.server.notice,
    "hint: agent-mcp was upgraded; reconnect this client to use it (Claude Code: /mcp → agent-mcp → Reconnect)",
  ]);
  const started = await call("run_start", request());
  assert.equal(started.stale_server, true);
  assert.match(text(), /hint: agent-mcp was upgraded; reconnect this client/);
});

test("a launcher change is not seen before the check expires, or without a launcher", { timeout: 15_000 }, async (t) => {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-launcher-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  for (const name of ["a", "b"]) await writeFile(join(bin, name), "#!/bin/sh\n", { mode: 0o700 });
  const link = join(bin, "agent-test-launcher");
  await symlink(join(bin, "a"), link);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const slow = await setup(t, { env, serve: { launcherName: "agent-test-launcher", staleTtlMs: 60_000 } });
  await rm(link);
  await symlink(join(bin, "b"), link);
  assert.equal((await slow.call("agents_list")).server.stale, false);
  const none = await setup(t, { serve: { launcherName: "agent-test-absent", staleTtlMs: 0 } });
  assert.equal((await none.call("agents_list")).server.stale, false);
});

/** A launcher on PATH that a test can point at a new build, or remove. */
async function launcher(t: TestContext) {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-launcher-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  for (const name of ["a", "b"]) await writeFile(join(bin, name), "#!/bin/sh\n", { mode: 0o700 });
  const link = join(bin, "agent-test-launcher");
  await symlink(join(bin, "a"), link);
  return {
    env: { PATH: `${bin}:${process.env.PATH}` },
    serve: { launcherName: "agent-test-launcher", staleTtlMs: 100 },
    upgrade: async () => { await rm(link); await symlink(join(bin, "b"), link); },
    remove: () => rm(link),
  };
}

test("a stale server keeps serving under Claude Code and never exits on its own (#80)", { timeout: 20_000 }, async (t) => {
  for (const mode of ["legacy", "auto"] as const) {
    const { env, serve, upgrade } = await launcher(t);
    const server = await setup(t, { env, serve, mode, clientName: "claude-code" });
    if (mode === "auto") assert.equal(server.client.getNegotiatedProtocolVersion(), "2026-07-28");
    await server.call("agents_list");
    await upgrade();
    await sleep(800); // several stale checks, no call in flight
    assert.equal(server.exited(), false, mode);
    assert.doesNotMatch(server.stderr(), /exiting/);
    assert.equal((await server.call("agents_list")).server.stale, true);
    assert.match(server.text(), /reconnect this client/);
    await sleep(800);
    assert.equal(server.exited(), false, mode);
  }
});

test("a stale server keeps running for other clients", { timeout: 15_000 }, async (t) => {
  const { env, serve, upgrade } = await launcher(t);
  const server = await setup(t, { env, serve });
  await upgrade();
  await sleep(600);
  assert.equal((await server.call("agents_list")).server.stale, true);
  await sleep(300);
  assert.equal(server.exited(), false);
  assert.doesNotMatch(server.stderr(), /exiting/);
});

test("a stale server keeps running for another modern-protocol client (#63)", { timeout: 15_000 }, async (t) => {
  const { env, serve, upgrade } = await launcher(t);
  const server = await setup(t, { env, serve, mode: "auto" });
  await server.call("agents_list");
  await upgrade();
  await sleep(600);
  assert.equal((await server.call("agents_list")).server.stale, true);
  assert.match(server.text(), /reconnect this client/);
  await sleep(300);
  assert.equal(server.exited(), false);
  assert.doesNotMatch(server.stderr(), /exiting/);
});

test("a launcher that disappears after start does not make the server exit", { timeout: 15_000 }, async (t) => {
  const { env, serve, remove } = await launcher(t);
  const server = await setup(t, { env, serve, clientName: "claude-code" });
  await remove();
  await sleep(600);
  assert.equal((await server.call("agents_list")).server.stale, false);
  await sleep(300);
  assert.equal(server.exited(), false);
  assert.doesNotMatch(server.stderr(), /exiting/);
});

test("a created worktree is named on run_start, its result, run_result and a terminal run_status", { timeout: 20_000, skip: process.platform !== "linux" }, async (t) => {
  const server = await setup(t, { config: { worktrees: { root: "~/trees" } } });
  const { call, request, finished, cwd, root } = server;
  const git = (...args: string[]) => new Promise((done, fail) => spawn("git", [
    "-C", cwd, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args,
  ], { stdio: "ignore" }).on("exit", (code) => code ? fail(new Error(`git ${args[0]}`)) : done(0)));
  await git("init", "-b", "main");
  await git("commit", "--allow-empty", "-m", "base");
  // The fake child changes nothing, so the run fails with empty_diff; the worktree is named all the same.
  const started = await call("run_start", request("claude", { kind: "implement", worktree: "HEAD", wait_s: 4 }));
  const { run_id, worktree } = started;
  assert.equal(worktree.branch, `agent/implement-${run_id.slice(0, 8)}`);
  assert.ok(worktree.path.startsWith(join(root, "trees")));
  assert.deepEqual(started.result.worktree, worktree);
  assert.deepEqual((await finished(run_id)).worktree, worktree);
  assert.deepEqual((await call("run_status", { run_id, wait_s: 0, until: "terminal" })).result.worktree, worktree);
});

test("a text-only client sees a chained review next to the implementer's answer", () => {
  const review = { run_id: "r1", backend: "codex", state: "succeeded", final_text: "FINDINGS" };
  const result = { final_text: "ANSWER", review };
  const status = fallbackText("run_status", { run_id: "i1", state: "succeeded", result });
  assert.match(status, /ANSWER\nreview succeeded\nFINDINGS/);
  const direct = fallbackText("run_result", { run_id: "i1", state: "succeeded", ...result, review: { state: "failed", reason: "backend_unverified" } });
  assert.match(direct, /ANSWER\nreview failed: backend_unverified$/);
  assert.doesNotMatch(fallbackText("run_result", { run_id: "i1", state: "succeeded", final_text: "ANSWER" }), /review/);
  // The run_result output schema accepts the review field and the reviewing state.
  outputSchemas.run_result.parse({ run_id: "i1", state: "reviewing", review });
  outputSchemas.run_status.parse({ run_id: "i1", state: "reviewing", review: { run_id: "r1" } });
  outputSchemas.run_result.parse({ run_id: "i1", state: "succeeded",
    usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6, cached_input_tokens: 4 } });
});

test("a stale reply carries the reconnect hint; runs_list says why it is empty while exiting (#80)", () => {
  const stale = { state: "failed", reason: "x", stale_server: true };
  assert.match(fallbackText("run_start", stale), /reconnect this client to use it \(Claude Code: \/mcp → agent-mcp → Reconnect\)/);
  assert.doesNotMatch(fallbackText("run_start", { state: "failed", reason: "x" }), /hint/);
  // The changed file count passes the strict output schema and shows in the text (#206).
  const live = outputSchemas.run_status.parse({ run_id: "i1", state: "running", after_event: 0, events: [], elapsed_s: 1, progress: { tool_calls: 2, files_changed: 3 } });
  assert.match(fallbackText("run_status", live), /2 tool calls, files changed: 3/);
  assert.equal(fallbackText("runs_list", { runs: [], reason: "server_exiting" }), "0 runs, server_exiting");
  outputSchemas.runs_list.parse({ runs: [], reason: "server_exiting" });
});

test("run_start without a backend or a default is a recorded refusal that names no backend (#38)", async (t) => {
  const { call, cwd } = await setup(t);
  const started = await call("run_start", { kind: "ask", prompt: "PROMPT-TEXT", cwd, wait_s: 0 }, undefined, true);
  assert.deepEqual([started.state, started.reason, started.refused], ["failed", "backend_required", true]);
  const { runs } = await call("runs_list");
  const listed = runs.find((run: { run_id: string }) => run.run_id === started.run_id);
  assert.deepEqual([listed.request.backend, listed.reason, listed.refused], ["", "backend_required", true]);
  assert.ok(!JSON.stringify(runs).includes("PROMPT-TEXT"));
});

test("the next reply announces a finished run once, and never one a reply already reported (#40)", { timeout: 20_000 }, async (t) => {
  const { call, request, finished, text } = await setup(t);
  const seenIn = (output: { finished?: { run_id: string }[] }, id: string) => (output.finished ?? []).some((run) => run.run_id === id);
  const first = await call("run_start", request("claude"));
  await finished(first.run_id);
  await sleep(200);
  assert.ok(!seenIn(await call("agents_list"), first.run_id), "its own run_result already reported it");

  const second = await call("run_start", request("claude"));
  let carried: { finished?: { run_id: string }[] } = {};
  for (let i = 0; i < 200 && !seenIn(carried, second.run_id); i++) {
    await sleep(25);
    carried = await call("runs_list");
  }
  assert.ok(seenIn(carried, second.run_id), "an unrelated reply carries it");
  assert.match(text(), new RegExp(`\\nagent-mcp: run ${second.run_id} succeeded \\(claude ask\\)`));
  assert.ok(!seenIn(await call("agents_list"), second.run_id), "only once");
});

test("a cancelled call keeps its finish notices, and a cancelled run_start keeps its run", { timeout: 20_000 }, async (t) => {
  const { client, call, request } = await setup(t, { fakes: [fake("claude", { startDelayMs: 800 })] });
  const cancelled = async (name: string, args: Output) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 200);
    await assert.rejects(client.callTool({ name, arguments: args }, { signal: abort.signal }));
  };
  const announcedOnce = async (id?: string) => {
    const seen: Output[] = [];
    let run: Output | undefined;
    for (let i = 0, after = 0; i < 400 && after < 5; i++) {
      await sleep(25);
      const listed = await call("runs_list");
      run = listed.runs.find((entry: Output) => !id || entry.run_id === id);
      seen.push(...(listed.finished ?? []).filter((entry: Output) => entry.run_id === run?.run_id));
      if (run?.state === "succeeded") after++;
    }
    assert.equal(run?.state, "succeeded");
    assert.equal(seen.length, 1, "one reply carries it, once");
    return run.run_id as string;
  };

  await cancelled("run_start", request("claude", { wait_s: 20 }));
  const first = await announcedOnce();

  const second = await call("run_start", request("claude", { wait_s: 0 }));
  assert.notEqual(second.run_id, first);
  await cancelled("run_status", { run_id: second.run_id, wait_s: 20, until: "terminal" });
  await announcedOnce(second.run_id);
});

test("until any answers when another run of this server finishes", { timeout: 30_000 }, async (t) => {
  const { call, request, read } = await setup(t, {
    fakes: [fake("claude", { args: ["--sleep", "60000"] }), fake("codex", { startDelayMs: 700 })],
  });
  const slow = (await call("run_start", request("claude"))).run_id as string;
  const startFast = async () => (await call("run_start", request("codex"))).run_id as string;
  const waitAny = async (run_id: string, wait_s: number) => {
    const from = performance.now();
    const status = await call("run_status", { run_id, wait_s, until: "any" });
    return { status, ms: performance.now() - from, ids: (status.finished ?? []).map((run: Output) => run.run_id) as string[] };
  };
  const quiet = async () => {
    const { status, ms, ids } = await waitAny(slow, 1);
    assert.deepEqual([status.state, ids], ["running", []]);
    assert.ok(ms >= 900, `waited only ${ms} ms`);
  };

  const fast = await startFast();
  const woken = await waitAny(slow, 4);
  assert.deepEqual([woken.status.state, woken.status.events, woken.ids], ["running", [], [fast]]);
  assert.ok(woken.ms < 3_500, `answered after ${woken.ms} ms`);
  await quiet();

  // A notice queued before the call. Resource reads take no notices.
  const early = await startFast();
  while ((await read(`agent-mcp://runs/${early}`)).state !== "succeeded") await sleep(25);
  await sleep(200);
  const queued = await waitAny(slow, 4);
  assert.deepEqual([queued.status.state, queued.ids], ["running", [early]]);
  assert.ok(queued.ms < 1_500, `answered after ${queued.ms} ms`);

  // Two waits at once: both wake, one carries the notice.
  const shared = await startFast();
  const both = await Promise.all([waitAny(slow, 4), waitAny(slow, 4)]);
  assert.deepEqual(both.flatMap(({ ids }) => ids), [shared]);
  for (const { ms } of both) assert.ok(ms < 3_500, `answered after ${ms} ms`);

  // The run's own end is its result, not a notice, and wakes no later wait.
  const own = await waitAny(await startFast(), 4);
  assert.deepEqual([own.status.state, own.ids], ["succeeded", []]);
  assert.ok(own.status.result);
  await quiet();
});

test("on_finish runs once for a run the server ends on exit, and its deadline outlives the server (#40)", { timeout: 20_000, skip: process.platform !== "linux" }, async (t) => {
  const box = await mkdtemp(join(tmpdir(), "agent-mcp-finish-"));
  t.after(() => rm(box, { recursive: true, force: true }));
  const calls = join(box, "calls");
  const pidFile = join(box, "grandchild.pid");
  const hook = join(box, "hook");
  await writeFile(hook, `#!/bin/sh\necho "$AGENT_MCP_STATE" >> ${calls}\n${process.execPath} -e 'process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)' &\nexit 0\n`, { mode: 0o700 });
  const server = await setup(t, {
    fakes: [fake("claude", { args: ["--sleep", "60000"] })],
    config: { notifications: { on_finish: [hook], timeout_s: 1 } },
  });
  const started = await server.call("run_start", server.request("claude"));
  assert.ok(started.run_id);
  await server.client.close();
  await server.exit;
  for (let i = 0; i < 200 && !written(pidFile); i++) await sleep(25);
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.ok(pid > 0);
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), ["cancelled"], "once, for the cancelled run");
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 240 && alive(); i++) await sleep(25);
  assert.equal(alive(), false, "killed by the supervisor after the server exited");
});

test("batch tools refuse unsupported input before admission, reload config and publish full results", async t => {
  const structured_output = { findings: [{ file: null, line: null, severity: "nit", summary: "example" }], not_checked: "runtime" };
  const trace = await recording(t, "batch", [{ event: "result", result: { status: "SUCCESS", response: "review", structured_output } }]);
  const { call, cwd, configPath, text, seen } = await setup(t, {
    fakes: [fake("codex", { args: ["--replay", trace] }), fake("claude")], real: ["agy"],
    shims: { agy: "[ \"$1\" = --version ] && echo 9.9.9" }, serve: { configTtlMs: 0 },
  });
  const input = { backends: ["codex", "claude", "agy", "SENTINEL-BACKEND"], cwd, prompt: "inspect", kind: "ask", findings: true,
    tier: "standard" };
  const refused = await call("run_batch", { ...input, review_target: "uncommitted" }, undefined, true);
  assert.equal(refused.reason, "review_target_unsupported");
  assert.equal(refused.ignored_input, true);
  assert.equal((await call("run_batch", { ...input, kind: "implement" }, undefined, true)).reason, "batch_kind_unsupported");
  assert.deepEqual((await call("runs_list")).runs, []);
  assert.equal((await call("batch_status", { batch_id: "missing" }, undefined, true)).reason, "not_found");

  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.backends.claude = { enabled: false };
  await writeFile(configPath, JSON.stringify(config));
  const batch = await call("run_batch", input);
  assert.equal(batch.state, "done");
  assert.deepEqual(batch.members.map((m: Output) => m.reason ?? m.state),
    ["succeeded", "backend_unavailable", "backend_unverified", "backend_unavailable"]);
  assert.deepEqual(batch.members[0].result.structured_output, structured_output);
  // run_batch carries tier to its members; a route asks for the automatic pick, refused without routing (#118).
  assert.equal(batch.members[0].result.tier, "standard");
  const routed = await call("run_batch", { ...input, backends: ["codex", "agy"], route: "review/data" });
  assert.deepEqual(routed.members.map((m: Output) => m.reason), ["routing_unconfigured", "backend_unverified"]);
  assert.ok(batch.members[2].result.gate && batch.members[2].result.refused);
  assert.deepEqual(await call("batch_status", { batch_id: batch.batch_id }), batch);
  assert.ok(text().startsWith(batch.batch_id + "\n"));
  assert.match(text(), /claude failed \(backend_unavailable\)/);
  assert.match(text(), /## codex\nreview/);
  for (const member of batch.members.slice(0, 3)) {
    // The run_result reply may also carry #40's notices of other finished runs; the run's own fields must match.
    const { finished: _notices, ...own } = await call("run_result", { run_id: member.run_id });
    assert.deepEqual(member.result, own);
  }
  assert.ok(!seen.join("").includes("SENTINEL-BACKEND"));
});

test("an invalid project policy adds a fixed hint, also for a batch member (#38)", () => {
  const hint = /hint: project policy invalid: run `agent-mcp project check` in this repository/;
  const refused = { run_id: "r1", state: "failed", reason: "project_policy_invalid", refused: true, project_policy: "invalid" };
  assert.match(fallbackText("run_start", refused), hint);
  assert.doesNotMatch(fallbackText("run_start", { ...refused, reason: "protected_branch", project_policy: "applied" }), hint);
  assert.match(fallbackText("run_batch", { batch_id: "b", state: "done", members: [
    { backend: "codex", state: "failed", reason: "project_policy_invalid" },
  ] }), hint);
  for (const shape of [outputSchemas.run_start.shape, outputSchemas.run_status.shape, outputSchemas.run_result.shape,
    outputSchemas.runs_list.shape.runs.element.shape]) {
    assert.ok("project_policy" in shape);
  }
});

test("a runs_list read that stalls answers deadline_exceeded and the server carries on (#59)", { skip: process.platform !== "linux", timeout: 20_000 }, async (t) => {
  const server = await setup(t, { deadlineMs: 700 });
  // A meta.json that is a FIFO: reading it blocks until a writer opens it.
  const dir = join(server.root, "state", "agent-mcp", "runs", "stalled");
  await mkdir(dir, { recursive: true });
  const fifo = join(dir, "meta.json");
  await new Promise<void>((resolve, reject) => spawn("mkfifo", [fifo]).on("exit", (code) => code === 0 ? resolve() : reject(new Error("mkfifo"))));
  assert.deepEqual(await server.call("runs_list"), { runs: [], reason: "deadline_exceeded" });
  closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
  await rm(dir, { recursive: true });
  assert.deepEqual(await server.call("runs_list"), { runs: [] });
  for (const name of ["run_start", "run_batch"]) {
    const { inputSchema } = server.tools.find((tool) => tool.name === name)!;
    // run_start leaves the limit out to save bytes (#207); it still refuses a longer one below.
    assert.equal((inputSchema.properties?.timeout_s as { maximum?: number } | undefined)?.maximum, name === "run_start" ? undefined : 2_147_483, name);
  }
  for (const bad of [{ timeout_s: 2_147_484 }, { timeout_s: 0 }, { wait_s: 51 }, { role: "boss" }, { images: [] }]) {
    const reply = await server.client.callTool({ name: "run_start", arguments: server.request("claude", bad) });
    assert.ok(reply.isError || (reply.structuredContent as { reason?: string }).reason === "invalid_request", JSON.stringify(bad));
  }
});

const idle = { calls: 1, held: 0, runs: 0, preparing: 0 };
test("agents_list says what the server is busy with, and the schema requires it (#63)", { timeout: 15_000 }, async (t) => {
  const server = await setup(t);
  assert.deepEqual((await server.call("agents_list")).server.waiting_on, idle, "the call itself is the only work");
  const listed = server.tools.find((tool) => tool.name === "agents_list")!;
  const serverSchema = (listed.outputSchema as { properties: { server: { required?: string[] } } }).properties.server;
  assert.ok(serverSchema.required?.includes("waiting_on"));
});

test("agents_list carries waiting_on on its failure reply too (#63)", { timeout: 20_000 }, async (t) => {
  // A run whose cancel takes 2 s keeps the server's stop going long enough to ask during it.
  const server = await setup(t, { fakes: [fake("claude", { args: ["--sleep", "60000"], cancelDelayMs: 2_000 })], shutdownMs: 4_000 });
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 0 }));
  // `running` is written before the backend starts; pgid only once the run has a handle a cancel can reach.
  const meta = join(server.root, "state", "agent-mcp", "runs", run_id, "meta.json");
  const started = async () => JSON.parse(await readFile(meta, "utf8").catch(() => "{}")).pgid !== undefined;
  for (let i = 0; i < 100 && !(await started()); i++) await sleep(50);
  assert.ok(await started(), "the run has a handle");
  process.kill(server.pid()!, "SIGTERM");
  let reply = await server.call("agents_list");
  for (let i = 1; i < 100 && reply.reason !== "server_exiting"; i++) {
    await sleep(25);
    reply = await server.call("agents_list");
  }
  assert.equal(reply.reason, "server_exiting", JSON.stringify(reply));
  // The run is still being cancelled, so it still counts: the failure reply reads the live counts.
  assert.deepEqual(reply.server.waiting_on, { calls: 1, held: 0, runs: 1, preparing: 0 });
});

test("a stale server whose stderr reader is gone keeps serving (#63)", { timeout: 20_000 }, async (t) => {
  const { env, serve, upgrade } = await launcher(t);
  // A stale server stays up under every client and logs once that it is stale (#80).
  const server = await setup(t, { env, serve, fakes: [fake("claude", { describeDelayMs: 1_500 })] });
  await upgrade();
  await sleep(300);
  server.closeStderr();
  const listing = server.call("agents_list"); // its stale check writes the one-time stale line to the closed stderr
  await sleep(600);
  assert.equal((await listing).server.stale, true);
  assert.equal(server.exited(), false, "the server is still running");
  assert.equal((await server.call("agents_list")).server.stale, true);
});

test("a stale server waiting on a confirmation counts it as held (#63)", { timeout: 15_000 }, async (t) => {
  const { env, serve, upgrade } = await launcher(t);
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const server = await setup(t, {
    env, serve, clientName: "claude-code",
    elicit: async () => { await answered; return { action: "accept", content: { confirm: true } }; },
  });
  const { preview_id } = await server.call("config_preview", { patch: '{"policy":{"max_depth":0}}' });
  const applying = server.call("config_apply", { preview_id });
  for (let i = 0; i < 100 && !server.forms.length; i++) await sleep(20);
  await upgrade();
  await sleep(600);
  assert.deepEqual((await server.call("agents_list")).server.waiting_on, { calls: 1, held: 1, runs: 0, preparing: 0 });
  answer();
  await applying;
  assert.equal(server.exited(), false, "a stale server never exits on its own (#80)");
});


for (const mode of ["legacy", "auto"] as const) {
  test(`held drops as soon as the form is answered with the ${mode} protocol`, { timeout: 15_000 }, async (t) => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const server = await setup(t, {
      mode, elicit: async (message): Promise<ElicitResult> => {
        if (message.startsWith("Choose")) return { action: "accept", content: {} };
        await answered;
        return { action: "accept", content: { confirm: true } };
      },
    });
    const held = async () => (await server.call("agents_list")).server.waiting_on.held;
    const { preview_id } = await server.call("config_preview", { patch: '{"policy":{"max_depth":0}}' });
    const applying = server.call("config_apply", { preview_id });
    for (let i = 0; i < 100 && !server.forms.length; i++) await sleep(20);
    assert.equal(await held(), 1);
    answer();
    assert.equal((await applying).reason, undefined);
    assert.equal(await held(), 0);
    await server.call("config_preview");
    assert.equal(server.forms.length, 2);
    assert.equal(await held(), 0);
  });
}

test("a dry run_start is not an error and has no run_id (#65)", { timeout: 10_000 }, async (t) => {
  const server = await setup(t);
  const admitted = await server.call("run_start", { backend: "claude", kind: "ask", cwd: server.cwd, dry_run: true, model: "SENTINEL-model" });
  assert.equal(admitted.dry_run, true);
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.run_id, undefined);
  // The model can be caller text: the structured reply carries it, the text does not.
  assert.equal(admitted.model, "SENTINEL-model");
  assert.ok(!server.text().includes("SENTINEL"), server.text());
  assert.ok(server.text().startsWith("admitted"), server.text());
  const refused = await server.call("run_start", { backend: "nope", kind: "ask", cwd: server.cwd, dry_run: true });
  assert.deepEqual([refused.dry_run, refused.admitted, refused.reason, refused.run_id], [true, false, "backend_unavailable", undefined]);
  assert.ok(server.text().startsWith("refused: backend_unavailable"), server.text());
  assert.equal((await server.call("runs_list")).runs.length, 0);
});

test("a review target cannot be read as an option", { timeout: 10_000 }, async (t) => {
  const server = await setup(t);
  const start = (review_target: string) => server.client.callTool({ name: "run_start",
    arguments: { backend: "claude", kind: "review", role: "explorer", cwd: server.cwd, dry_run: true, review_target } });
  const valid = (review_target: string) => runRequestSchema.shape.review_target.safeParse(review_target).success;
  for (const bad of ["base:--output=/tmp/x", "commit:-p", "base:", "base:a b"]) {
    const reply = await start(bad);
    assert.equal(reply.isError, true, bad);
    assert.match((reply.content as { text: string }[])[0].text, /^Input validation error: .*review_target/, bad);
    // The CLI and library callers reach only this schema.
    assert.equal(valid(bad), false, bad);
  }
  for (const good of ["uncommitted", "base:main", "base:feature-x", "base:m", "commit:abc"]) {
    assert.equal(((await start(good)).structuredContent as { admitted?: boolean }).admitted, true, good);
    assert.equal(valid(good), true, good);
  }
});

test("run_start and run_status report the requested Codex service tier", { timeout: 10_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("codex")] });
  const request = server.request("codex", { service_tier: "priority" });
  const dry = await server.call("run_start", { ...request, dry_run: true });
  assert.equal(dry.admitted, true);
  assert.equal(dry.service_tier, "priority");
  const bad = await server.call("run_start", { ...request, service_tier: "unknown" }, undefined, true);
  assert.equal(bad.reason, "invalid_request");
  const started = await server.call("run_start", request);
  const status = await server.call("run_status", { run_id: started.run_id, until: "terminal", wait_s: 3 });
  assert.equal(status.state, "succeeded");
  assert.equal(status.service_tier, "priority");
});

test("the published run_start output schema rejects malformed dry replies (#65)", { timeout: 10_000 }, async (t) => {
  const { Ajv2020 } = await import("ajv/dist/2020.js");
  const server = await setup(t);
  const tool = server.tools.find((entry) => entry.name === "run_start")!;
  const valid = new Ajv2020({ strict: false }).compile(tool.outputSchema!);
  const admitted = {
    dry_run: true, admitted: true, backend: "claude", kind: "ask", role: "explorer", model: "m", timeout_s: 60,
    caps: {}, would_queue: false,
  };
  const refused = { dry_run: true, admitted: false, reason: "backend_unavailable" };
  for (const reply of [{ run_id: "r", state: "queued" }, { state: "failed", reason: "invalid_request" }, admitted,
    { ...admitted, worktree: "new", stale_server: true }, refused,
    // #114: child_mcp always, child_mcp_tools when rules remain.
    { ...admitted, child_mcp: [] }, { ...admitted, child_mcp: "inherit" },
    { ...admitted, child_mcp: ["llm-index"], child_mcp_tools: { "llm-index": { allow: ["status"] } } }]) {
    assert.ok(valid(reply), `${JSON.stringify(reply)}: ${JSON.stringify(valid.errors)}`);
  }
  for (const reply of [
    { dry_run: true, admitted: true }, { dry_run: true, admitted: false }, { ...admitted, run_id: "r" },
    { ...admitted, state: "queued" }, { reason: "x" }, { state: "failed", admitted: true }, { ...refused, refused: true },
    { ...admitted, worktree: { path: "/x", branch: "b" } }, { ...refused, model: "x" }, { ...admitted, review: { state: "running" } },
    { ...refused, child_mcp: [] }, { ...admitted, child_mcp_tools: { a: { allow: ["x"], block: ["y"] } } },
  ]) {
    assert.ok(!valid(reply), `${JSON.stringify(reply)} should be rejected`);
  }
});

test("run_status says what a run waits on and does (#66)", async (t) => {
  const server = await setup(t, {
    config: { policy: { max_concurrent_runs: 1 } },
    fakes: [fake("claude", { args: ["--replay", replay, "--sleep", "3000"], toolCall: "Bash" })],
  });
  const a = await server.call("run_start", server.request("claude"));
  const b = await server.call("run_start", server.request("claude"));
  assert.equal(b.state, "queued");
  assert.equal(b.waiting_on, "global");
  // The record is written just after the reply.
  for (let i = 0; i < 100 && (await server.call("run_status", { run_id: b.run_id, wait_s: 0 })).waiting_on !== "global"; i++) await sleep(20);
  assert.match(server.text(), /^queued, waiting on global/);

  const held: Output[] = [];
  const admitted: Output[] = [];
  await Promise.all([
    server.call("run_status", { run_id: a.run_id, until: "terminal", wait_s: 2 }, held),
    server.call("run_start", server.request("claude", { wait_s: 2 }), admitted),
  ]);
  assert.ok(held.some(({ message }) => message === "run_status: running, 1 tool calls, last Bash"), JSON.stringify(held));
  assert.ok(admitted.some(({ message }) => message === "run_start: queued, waiting on global"), JSON.stringify(admitted));
});

test("a classified failure's hint survives every result envelope and the text fallback (#89)", () => {
  const hint = "log in to codex again: run `codex login`";
  const result = { run_id: "r1", state: "failed", reason: "backend_failed", error: "auth_required", hint, final_text: "" };
  const nested = { error: "auth_required", hint, final_text: "" };
  assert.equal(outputSchemas.run_result.parse(result).hint, hint);
  assert.equal((outputSchemas.run_start.parse({ run_id: "r1", state: "failed", result: nested }) as Output).result.hint, hint);
  assert.equal((outputSchemas.run_status.parse({ run_id: "r1", state: "failed", result: nested }) as Output).result.hint, hint);
  const batch = outputSchemas.run_batch.parse({ batch_id: "b", state: "done",
    members: [{ backend: "codex", run_id: "r1", state: "failed", reason: "backend_failed", result }] }) as Output;
  assert.equal(batch.members[0].result.hint, hint);
  assert.match(fallbackText("run_result", result), /\nhint: log in to codex again: run `codex login`/);
  assert.match(fallbackText("run_status", { run_id: "r1", state: "failed", result: nested }), /\nhint: log in to codex again/);
  // Only the two classes print a hint; a stray field on another error does not.
  assert.doesNotMatch(fallbackText("run_result", { ...result, error: "backend_error" }), /hint:/);
});

test("text fallbacks show a classified code and hint for batch members, nested results and a chained review (#89)", () => {
  const hint = "log in to claude again: run /login in claude";
  const nested = { error: "auth_required", hint, final_text: "" };
  for (const name of ["run_batch", "batch_status"] as const) {
    const text = fallbackText(name, { batch_id: "b", state: "done",
      members: [{ backend: "claude", run_id: "r1", state: "failed", reason: "backend_failed", result: nested }] });
    assert.match(text, /claude failed \(backend_failed\), error: auth_required\nhint: log in to claude again/);
  }
  for (const name of ["run_start", "run_status"] as const) {
    const text = fallbackText(name, { run_id: "r1", state: "failed", reason: "backend_failed", result: nested });
    assert.match(text, /error: auth_required/);
    assert.match(text, /\nhint: log in to claude again/);
  }
  // Other nested codes keep today's text.
  assert.doesNotMatch(fallbackText("run_status", { run_id: "r1", state: "failed", result: { error: "backend_error" } }), /error:/);
  const review = { run_id: "r2", backend: "claude", state: "failed", reason: "backend_failed", final_text: "", error: "quota_exhausted",
    hint: "the claude subscription is out of quota; try later or use another backend" };
  assert.equal(outputSchemas.run_result.parse({ run_id: "r1", state: "succeeded", review }).review?.hint, review.hint);
  assert.match(fallbackText("run_result", { run_id: "r1", state: "succeeded", final_text: "done", review }),
    /review failed: backend_failed, error: quota_exhausted\nhint: the claude subscription is out of quota/);
});

test("the debug log never reaches a tool reply, progress, resource or doctor; the CLI reads it (#67)", { timeout: 30_000 }, async (t) => {
  // A slow listing makes agents_list send progress while the sentinel is in the log.
  const server = await setup(t, { fakes: [fake("claude", { describeDelayMs: 300 })] });
  const { call, client, request, root } = server;
  const state = join(root, "state", "agent-mcp");
  const sentinel = "SENTINEL-DEBUG";
  const plain = await call("run_start", request("claude", { wait_s: 4 }));
  assert.equal(plain.state, "succeeded");
  // A finished implement run with a diff, so every resource template resolves.
  const dir = join(state, "runs", "with-diff");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "meta.json"), JSON.stringify({
    run_id: "with-diff", state: "succeeded", verdict: { status: "succeeded", workspace_unverified: false }, created_at: 1,
    finished_at: 2, has_diff: true, model: "m", request: { backend: "claude", kind: "implement", cwd: "/x", timeout_s: 60 },
    result: { changed_files: [{ status: "A", path: "a" }] },
  }));
  await writeFile(join(dir, "final.md"), "done");
  await writeFile(join(dir, "events.ndjson"), JSON.stringify({ t: 1, type: "status" }) + "\n");
  await writeFile(join(dir, "diff.patch"), "diff --git a/a b/a\n+x\n", { mode: 0o600 });
  const ids = [plain.run_id, "with-diff"];
  await writeFile(join(state, "debug.log"), [...ids, undefined].map((run_id) =>
    JSON.stringify({ t: Date.now(), site: "adapter", ...(run_id && { run_id }), error: `Error: ${sentinel}` }) + "\n").join(""),
    { mode: 0o600 });

  // A real admission failure: the index path is a file. Its cause goes to the debug log only.
  await rm(join(state, "active"), { recursive: true, force: true });
  await writeFile(join(state, "active"), "not a directory");
  const progress: Output[] = [];
  const refused = await call("run_start", request("claude", { wait_s: 4 }), progress, true);
  assert.equal(refused.reason, "preflight_failed");
  const admission = (await readFile(join(state, "debug.log"), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .find((entry) => entry.site === "admission");
  assert.ok(admission, "the admission failure was logged");
  await rm(join(state, "active"));
  await mkdir(join(state, "active"));

  const shown: string[] = [...server.seen];
  for (const run_id of ids) {
    shown.push(JSON.stringify(await call("run_status", { run_id, wait_s: 0 })), JSON.stringify(await call("run_result", { run_id })));
    for (const suffix of ["", "/final", "/diff", "/events", "/events?after=0"]) {
      const uri = `agent-mcp://runs/${run_id}${suffix}`;
      const read = await client.readResource({ uri }).catch((error: Error) => ({ error: error.message }));
      if (!(run_id === plain.run_id && suffix === "/diff")) assert.ok(!("error" in read), `${uri} resolves`);
      shown.push(JSON.stringify(read));
    }
  }
  shown.push(JSON.stringify(await call("runs_list")), JSON.stringify(await call("agents_list", {}, progress)), ...server.seen);
  assert.ok(progress.length > 0, "progress was sent and captured");
  shown.push(JSON.stringify(progress));
  const checks = await doctor({ config: configSchema.parse({ backends: { claude: { enabled: true } } }),
    adapters: new Map([["claude", fakeAdapter()]]), stateDir: state, env: { PATH: process.env.PATH ?? "", HOME: root } });
  shown.push(JSON.stringify(checks));
  const all = shown.join("\n");
  assert.ok(!all.includes(sentinel), "no MCP path or doctor line reads the debug log");
  // The bare message too, not only the logged "<class>: <message>" form.
  const message = admission.error.slice(admission.error.indexOf(": ") + 2);
  assert.ok(message.length > 8 && !all.includes(message), "the admission cause stays out of replies");

  // Positive control: the owner's CLI reads the same log.
  const cli = spawn(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "runs", "why", "--last", "5"], {
    env: { PATH: process.env.PATH ?? "", HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config") },
  });
  let out = "";
  cli.stdout.on("data", (chunk) => { out += chunk; });
  const [code] = await once(cli, "close");
  assert.equal(code, 0);
  assert.match(out, new RegExp(sentinel));
  assert.match(out, / admission run_id=/);
});

test("read_dirs run_batch forwards resolved folders to every adapter", async t => {
  const folder = await mkdtemp(join(tmpdir(), "agent-mcp-read-dirs-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const ids = ["claude", "codex"];
  for (const id of ids) await mkdir(join(folder, id));
  const server = await setup(t, { fakes: ids.map(id => fake(id, { args: ["--capture", join(folder, id), "--replay", replay] })) });
  const alias = join(server.root, "alias");
  await symlink(folder, alias);
  const batch = await server.call("run_batch", { backends: ids, cwd: server.cwd, kind: "ask", prompt: "p", wait_s: 3, read_dirs: [alias] });
  assert.deepEqual(batch.members.map((m: Output) => m.state), ["succeeded", "succeeded"]);
  for (const id of ids) {
    assert.deepEqual(JSON.parse(await readFile(join(folder, id, "stdin.ndjson"), "utf8")).read_dirs, [await realpath(folder)]);
  }
});

test("a batch carries its members' results only when it is done", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude"), fake("codex", { startDelayMs: 3_000 })] });
  let batch = await server.call("run_batch", { backends: ["claude", "codex"], cwd: server.cwd, prompt: "p", kind: "ask", wait_s: 1 });
  for (let i = 0; i < 100 && batch.members[0].state !== "succeeded"; i++) {
    batch = await server.call("batch_status", { batch_id: batch.batch_id, wait_s: 0 });
  }
  assert.deepEqual([batch.state, batch.members[0].state, "result" in batch.members[0]], ["running", "succeeded", false]);
  for (let i = 0; i < 100 && batch.state !== "done"; i++) batch = await server.call("batch_status", { batch_id: batch.batch_id, wait_s: 1 });
  assert.deepEqual(batch.members.map((m: Output) => "result" in m), [true, true]);
});

test("read_dirs tool input accepts one entry and rejects empty and oversized arrays", async t => {
  const server = await setup(t);
  const valid = await server.call("run_start", server.request("claude", { read_dirs: [server.cwd], wait_s: 3 }));
  assert.equal(valid.state, "succeeded");
  for (const read_dirs of [[], Array<string>(9).fill(server.cwd)]) {
    const reply = await server.client.callTool({ name: "run_start", arguments: server.request("claude", { read_dirs }) });
    // The published schema leaves the limits out to save bytes; admission still holds them.
    const { state, reason } = reply.structuredContent as { state?: string; reason?: string };
    assert.deepEqual([state, reason], ["failed", "invalid_request"]);
  }
});

test("skills travel through run_start, run_batch, run_status and run_result, record only (#110)", { timeout: 20_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "agent-mcp-skill-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "probe"));
  await writeFile(join(folder, "probe", "SKILL.md"), "SKILL-TEXT-SENTINEL");
  const model = { claude: { model: "m" }, codex: { model: "m" } };
  const server = await setup(t, {
    fakes: [fake("claude"), fake("codex")],
    config: { skills: { folders: [folder] }, roles: { explorer: { ...model, skills: ["probe"] }, worker: model } },
  });
  const started = await server.call("run_start", server.request("claude", { skills: ["probe"], wait_s: 4 }));
  assert.equal(started.state, "succeeded");
  const record = [{ name: "probe", path: join(folder, "probe", "SKILL.md"), bytes: 19 }];
  const pick = (skills: Output[]) => skills.map(({ name, path, bytes }) => ({ name, path, bytes }));
  assert.deepEqual(pick(started.result.skills), record);
  assert.match(started.result.skills[0].sha256, /^[0-9a-f]{64}$/);
  const status = await server.call("run_status", { run_id: started.run_id, wait_s: 0, until: "terminal" });
  assert.deepEqual(pick(status.result.skills), record);
  assert.deepEqual(pick((await server.call("run_result", { run_id: started.run_id })).skills), record);
  const refused = await server.call("run_start", server.request("claude", { role: "worker", skills: ["probe"] }), undefined, true);
  assert.equal(refused.reason, "skill_not_allowed");

  const batch = await server.call("run_batch", { backends: ["claude", "codex"], cwd: server.cwd, prompt: "p", kind: "ask", skills: ["probe"] });
  let done = batch;
  for (let i = 0; i < 200 && done.state !== "done"; i++) done = await server.call("batch_status", { batch_id: batch.batch_id, wait_s: 1 });
  for (const member of done.members) assert.deepEqual(pick(member.result.skills), record, member.backend);
  assert.ok(!server.seen.some((message) => message.includes("SKILL-TEXT-SENTINEL")));
});

test("routing over the wire: refusals and dry runs name the floor, and run_result keeps it (#118)", async (t) => {
  const routing = {
    ladder: [{ id: "r0", claude: { model: "cheap" } }, { id: "r1", claude: { model: "m" } }],
    floors: { roles: { explorer: "r1" } },
  };
  const server = await setup(t, { config: { routing } });
  const floor = { rung: "r1", reasons: ["role:explorer requires r1"] };
  const refused = await server.call("run_start", server.request("claude", { model: "cheap" }), undefined, true);
  assert.deepEqual([refused.state, refused.reason, refused.refused, refused.floor], ["failed", "below_floor", true, floor]);
  assert.deepEqual((await server.call("run_result", { run_id: refused.run_id })).floor, floor);
  const dryRefused = await server.call("run_start", server.request("claude", { model: "cheap", dry_run: true }));
  assert.deepEqual(dryRefused, { dry_run: true, admitted: false, reason: "below_floor", floor });
  const dry = await server.call("run_start", server.request("claude", { route: "ask", dry_run: true }));
  assert.deepEqual([dry.admitted, dry.model, dry.rung, dry.floor], [true, "m", "r1", floor]);
  assert.ok(dry.reasons.length > 0);
});

test("a failed isolated ACP probe carries the doctor hint: a tool error when started, a refusal when dry (#126)", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-mcp-acp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "scenario.json"), "{}");
  const server = await setup(t, {
    fakes: [], real: ["agy"], backendExtra: { agy: { transport: "acp" } },
    shims: { agy: `exec ${quote(process.execPath)} ${quote(new URL("fixtures/agy/fake-acp.mjs", import.meta.url).pathname)} ${quote(join(dir, "scenario.json"))} ${quote(join(dir, "t.ndjson"))} "$@"` },
  });
  await recordProbe(join(server.root, "state", "agent-mcp"), ACP_PROBE_KEY("agy"), "1.5.26", { ok: false });
  const listed = await server.call("agents_list");
  assert.deepEqual(listed.backends[0].probes, { model: "not_needed", guard: "not_needed", acp: "failed" });
  assert.match(listed.server.notice, /agy 1\.5\.26 .*agent-mcp doctor --probe --backend agy/);
  assert.equal(server.text().split("\n")[1], listed.server.notice);
  const started = await server.call("run_start", server.request("agy"), undefined, true);
  assert.equal(started.reason, "acp_probe_failed");
  assert.match(server.text(), /agent-mcp doctor --probe --backend agy/);
  const dry = await server.call("run_start", { ...server.request("agy"), dry_run: true });
  assert.equal(dry.reason, "acp_probe_failed");
  assert.match(server.text(), /agent-mcp doctor --probe --backend agy/);
});

test("every result envelope accepts denials and rejects an extra key or an unknown value (#123)", () => {
  const denials = [{ name: "Bash", kind: "command", where: "credential", program: "cat" }, { name: "unknown", kind: "other" }];
  const result = { run_id: "r1", state: "failed", reason: "denied_actions", final_text: "", denials };
  assert.deepEqual(outputSchemas.run_result.parse(result).denials, denials);
  assert.deepEqual((outputSchemas.run_start.parse({ run_id: "r1", state: "failed", result: { denials } }) as Output).result.denials, denials);
  assert.deepEqual((outputSchemas.run_status.parse({ run_id: "r1", state: "failed", result: { denials } }) as Output).result.denials, denials);
  const batch = outputSchemas.run_batch.parse({ batch_id: "b", state: "done",
    members: [{ backend: "claude", run_id: "r1", state: "failed", reason: "denied_actions", result }] }) as Output;
  assert.deepEqual(batch.members[0].result.denials, denials);
  for (const bad of [{ name: "x", kind: "command", input: "rm -rf /" }, { name: "x", kind: "shell" }, { name: "x", kind: "path", where: "/etc" },
    { name: "x", kind: "mcp", reason: "because" }]) {
    assert.throws(() => outputSchemas.run_result.parse({ ...result, denials: [bad] }), JSON.stringify(bad));
  }
  assert.throws(() => outputSchemas.run_result.parse({ ...result, denials: Array(21).fill(denials[1]) }));
});

test("a tool failure on a run is an error reply, not a failed run", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { args: ["--sleep", "60000"] })] });
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 1 }));
  for (const name of ["run_status", "run_result"] as const) {
    // Before each call: the live run may still write its record.
    await writeFile(join(server.root, "state", "agent-mcp", "runs", run_id, "meta.json"), "{ damaged");
    assert.equal((await server.call(name, { run_id }, undefined, true)).reason, "internal_error", name);
  }
});

test("a tool failure on a finished run still delivers its finish notice", { timeout: 20_000 }, async (t) => {
  const server = await setup(t);
  const { run_id } = await server.call("run_start", server.request("claude", { wait_s: 0 }));
  // Read as a resource, which takes no notices.
  while ((await server.read(`agent-mcp://runs/${run_id}`)).state !== "succeeded") await sleep(25);
  await writeFile(join(server.root, "state", "agent-mcp", "runs", run_id, "meta.json"), "{ damaged");
  let finished: Output[] = [];
  // The notice follows the final record by a moment.
  for (let i = 0; i < 40 && !finished.length; i++) {
    const failed = await server.call("run_status", { run_id, wait_s: 0 }, undefined, true);
    assert.equal(failed.reason, "internal_error");
    finished = failed.finished ?? [];
    if (!finished.length) await sleep(25);
  }
  assert.deepEqual(finished.map((run) => [run.run_id, run.state]), [[run_id, "succeeded"]]);
});

test("invalid_request names the refused input, never its value", { timeout: 20_000 }, async (t) => {
  const server = await setup(t);
  for (const [field, input] of [
    ["service_tier", { service_tier: "SENTINEL VALUE" }], ["cwd", { cwd: "SENTINEL-VALUE" }],
    ["skills", { skills: ["../SENTINEL"] }], ["images", { images: ["SENTINEL"] }],
    ["read_dirs", { read_dirs: ["SENTINEL"] }], ["output_schema", { output_schema: { $ref: "#/SENTINEL-VALUE" } }],
    ["fork", { fork: true }], ["compact", { compact: true }], ["prompt", { prompt: undefined }],
  ] as const) {
    const refused = await server.call("run_start", server.request("claude", input), undefined, true);
    assert.deepEqual(refused, { state: "failed", reason: "invalid_request", field });
    assert.ok(server.text().includes(`field: ${field}`) && !server.text().includes("SENTINEL"), server.text());
  }
});

test("run_start and run_batch say when the config does not load", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude"), fake("codex")] });
  const original = await readFile(server.configPath, "utf8");
  const batch = (backends: string[]) => ({ backends, kind: "ask", prompt: "p", cwd: server.cwd, wait_s: 4 });
  const hint = "\nhint: the config file does not load; the previous policy is in force";
  const check = async (error: string | undefined) => {
    for (const [name, input, isError] of [
      ["run_start", server.request("claude", { wait_s: 4 }), false],
      ["run_start", server.request("claude", { fork: true }), true],
      ["run_batch", batch(["claude", "codex"]), false],
      ["run_batch", batch(["claude"]), true],
    ] as const) {
      assert.equal((await server.call(name, input, undefined, isError)).config_error, error, name);
      assert.equal(server.text().includes(hint), Boolean(error), server.text());
    }
  };
  await writeFile(server.configPath, "{ not json");
  await check("invalid_config");
  await writeFile(server.configPath, original);
  await check(undefined);
});

test("a cancelled wait for a finished run is forgotten, the others are woken once", async () => {
  const waiters = finishWaiters();
  const kept = [waiters.next(), waiters.next()];
  for (let i = 0; i < 100; i++) waiters.next().cancel();
  assert.equal(waiters.size(), 2);
  waiters.wake();
  assert.deepEqual(await Promise.all(kept.map(({ arrived }) => arrived)), [undefined, undefined]);
  assert.equal(waiters.size(), 0);
});

test("a poll that ends without a finished run leaves no waiter behind (#246)", { timeout: 20_000 }, async (t) => {
  const server = await setup(t, { fakes: [fake("claude", { args: ["--sleep", "60000"] })], serve: { logWaiters: true } });
  const { run_id } = await server.call("run_start", server.request("claude"));
  const status = await server.call("run_status", { run_id, wait_s: 1, until: "any" });
  assert.equal(status.state, "running");
  const waiting = () => server.stderr().match(/waiting polls: \d+/g) ?? [];
  while (waiting().length < 2) await sleep(25);
  assert.deepEqual(waiting(), ["waiting polls: 1", "waiting polls: 0"]);
});

test("a workspace_commands refusal names the file and the setting in every reply (#243)", () => {
  const hint = /hint: agy would run commands from this checkout\..*backends\.agy\.trusted_folders/;
  const file = "/co/.agents\n/hooks.json";
  const named = /file: "\/co\/\.agents\\n\/hooks\.json"/;
  const refusal = { reason: "workspace_commands", workspace_file: file };
  const run = { run_id: "r1", refused: true, ...refusal };
  const dry = { dry_run: true, admitted: false, ...refusal };
  const batch = { batch_id: "b", state: "done", members: [{ backend: "agy", state: "failed", ...refusal }] };
  for (const [name, output] of [["run_start", run], ["run_start", dry], ["run_batch", batch]] as const) {
    outputSchemas[name].parse(output);
    const text = fallbackText(name, output);
    assert.match(text, hint);
    assert.match(text, named);
  }
  assert.match(fallbackText("run_status", { run_id: "r1", state: "failed", reason: "workspace_commands" }), hint);
  assert.match(fallbackText("run_result", { run_id: "i1", state: "succeeded", review: { state: "failed", reason: "workspace_commands" } }), hint);
  assert.ok(!("workspace_file" in outputSchemas.runs_list.shape.runs.element.shape));
});
