import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, rmdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { RunSpec } from "../src/backends/types.ts";
import { agyAdapter, agyTestedVersion } from "../src/backends/agy.ts";
import { pinnedBinary } from "../src/binary.ts";
import { main } from "../src/cli.ts";
import { configSchema } from "../src/config.ts";
import { doctor, type Probed } from "../src/doctor.ts";
import { probeHerdr } from "../src/herdr.ts";
import { codexBlock, install, unifiedDiff } from "../src/install.ts";
import { childEnv, PolicyError } from "../src/policy.ts";
import { processIdentity } from "../src/owner.ts";
import { createWorktree } from "../src/worktrees.ts";
import { ACP_PROBE_KEY, guardFor, guardHash, probeFor, readProbes, recordHerdr, recordProbe, tryProbeLock, type BackendProbe } from "../src/probes.ts";
import { RunManager } from "../src/runs.ts";
import { backendAdapters } from "../src/server.ts";
import { fakeAdapter, fakeBackend } from "./fake-adapter.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const cli = file("../src/cli.ts");
const replay = file("fixtures/agy/ask.ndjson");
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";

test("--help prints usage; unknown commands and bad arguments exit 2", async (t) => {
  const out = t.mock.method(process.stdout, "write", () => true);
  const err = t.mock.method(process.stderr, "write", () => true);
  const codes = [
    await main(["--help"]), await main(["nope"]), await main(["run"]), await main(["install", "emacs"]),
    await main(["doctor", "--nope"]), await main(["runs", "remove"]), await main(["config", "apply"]),
  ];
  const [usage, runLine] = out.mock.calls.map((call) => String(call.arguments[0]));
  out.mock.restore();
  err.mock.restore();
  // `run` answers every failure with its JSON line and exit 1.
  assert.deepEqual(codes, [0, 2, 1, 2, 2, 2, 2]);
  assert.match(usage, /^Usage: agent-mcp/);
  assert.match(usage, /config +show \| preview <patch\.json> \| apply <preview_id> \[--yes\]/);
  assert.match(usage, /runs +report --since <UTC timestamp> \[--until <UTC timestamp>\]/);
  assert.match(usage, /result <id> \[--full\] \| diff <id>/);
  assert.match(usage, /runs +why <id> \| --last \[n\]/);
  assert.match(usage, /runs +pick --backend B --work-class C \[--domain D\] \[--tier T\] \[--role R\] \[--kind K\] \| next <id>/);
  assert.match(usage, /\[--by route\]/);
  assert.match(usage, /runs +label <id> --outcome pass\|model-fail\|brief-fail\|env-fail \[--cause <text>\]/);
  assert.match(usage, /\[--tier T\] \[--route C\[\/D\]\] \[--escalated-from ID\]/);
  assert.deepEqual(JSON.parse(runLine), { state: "failed", reason: "invalid_input" });
});

test("run prints one fixed JSON line for a bad prompt file, schema file or config", { timeout: 30_000 }, async (t) => {
  const { root, env } = await home(t);
  const broken = join(root, "SENTINEL-schema.json");
  await writeFile(broken, "{SENTINEL-CONTENT");
  const base = ["run", "--backend", "agy", "--kind", "ask"];
  const check = async (args: string[], reason: string, extra: Record<string, string> = {}) => {
    const result = await exec([cli, ...args], { ...env, ...extra }, root);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, `{"state":"failed","reason":"${reason}"}\n`);
    assert.ok(!result.stderr.includes("SENTINEL"), result.stderr);
  };
  await check([...base, "--prompt-file", join(root, "SENTINEL-absent")], "invalid_input");
  await check([...base, "--prompt", "p", "--output-schema", broken], "invalid_input");
  await check([...base, "--prompt", "p"], "config_error", { AGENT_MCP_CONFIG: broken });
  // Other commands print the same fixed message for a config that does not parse.
  const doctored = await exec([cli, "doctor"], { ...env, AGENT_MCP_CONFIG: broken }, root);
  assert.equal(doctored.stderr, "agent-mcp doctor: the overlay file is invalid or unreadable\n");
});

test("a binary is resolved once to a real absolute file; relative paths are refused", async (t) => {
  const { root, script } = await home(t);
  const first = await script("first", "exit 0");
  const second = await script("second", "exit 0");
  const link = join(root, "tool");
  await symlink(first, link);
  const pinned = pinnedBinary("tool", { PATH: `relative:${root}` });
  assert.equal(pinned(), await realpath(first));
  await rm(link);
  await symlink(second, link);
  assert.equal(pinned(), await realpath(first));
  assert.equal(pinnedBinary(link)(), await realpath(second));
  for (const configured of ["./tool", "dir/tool", "absent-tool", join(root, "absent")]) {
    assert.throws(pinnedBinary(configured, { PATH: root }), /not found/, configured);
  }
});

test("concurrent probe writers keep every entry, and a stale lock expires", { timeout: 20_000 }, async (t) => {
  const { stateDir } = await home(t);
  const lock = join(stateDir, "probes.json.lock");
  await mkdir(lock, { recursive: true });
  const old = new Date(Date.now() - 120_000);
  await utimes(lock, old, old);
  const names = Array.from({ length: 25 }, (_, i) => `backend${i}`);
  await Promise.all(names.flatMap((name) =>
    [recordProbe(stateDir, name, "1.0.0", { ok: true }), recordHerdr(stateDir, "w", name, true)]));
  const probes = readProbes(stateDir);
  assert.deepEqual(Object.keys(probes.herdr!.labels).sort(), [...names].sort());
  assert.ok(names.every((name) => (probes[name] as { ok?: boolean }).ok));
  assert.deepEqual(await readdir(stateDir), ["probes.json"]);

  // A fresh lock is waited for.
  await mkdir(lock);
  let written = false;
  const waiting = recordProbe(stateDir, "late", "1.0.0", { ok: true }).then(() => { written = true; });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(written, false);
  await rmdir(lock);
  await waiting;

  await writeFile(join(stateDir, "probes.json"), "{SENTINEL");
  assert.throws(() => readProbes(stateDir), (error: Error) => error.message === "the probes file is invalid or unreadable");
});

async function home(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH ?? "", HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"),
  };
  const script = async (name: string, body: string) => {
    const path = join(root, name);
    await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return path;
  };
  /** A binary that is the fake backend with fixed flags. */
  const shim = (name: string, args: string[]) => script(name,
    `export FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}\nexec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  return { root, env, stateDir: join(root, "state", "agent-mcp"), script, shim };
}

/** A CLI whose every answer carries an account id. */
const fakeCodexCli = (version: string, status = "Logged in using ChatGPT", trace?: string) => {
  const log = trace ? `printf '%s\\n' "$*" >> ${quote(trace)}; ` : "";
  return `
case "$*" in
  --version) echo "codex-cli ${version}" ;;
  "login status") ${log}echo "${status} SENTINEL@example.invalid" >&2 ;;
  "mcp list --json") ${log}echo '[]' ;;
  *) ${log}echo "SENTINEL@example.invalid" >&2; read line; echo '{"id":1,"result":{}}'; read line; read line;
     case "$line" in
       *rateLimits*) echo '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":3,"windowDurationMins":300,"resetsAt":0}}}}' ;;
       *) echo '{"id":2,"result":{"data":[{"model":"m","supportedReasoningEfforts":[]}],"nextCursor":null}}' ;;
     esac
     cat >/dev/null ;;
esac`;
};

test("doctor passes a tested version and fails on an API key, a missing guard and a stale probe", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir, script } = await home(t);
  const binary = await script("codex", fakeCodexCli("0.178.0"));
  await mkdir(join(root, ".codex", "skills"), { recursive: true });
  const guard = await script("guard", "exit 0");
  const run = async (config: object, extra: Record<string, string> = {}, codex = binary, probe = false) => {
    const parsed = configSchema.parse({ backends: { codex: { binary: codex } }, roles: { explorer: { codex: { model: "m" } } }, ...config });
    const checks = await doctor({
      config: parsed, adapters: backendAdapters(parsed), stateDir, backend: "codex", env: { ...env, ...extra }, probe,
    });
    return Object.fromEntries(checks.map((check) => [check.check, check]));
  };
  const guarded = { policy: { required_guards: { codex: [{ path: guard, kind: "executable" }] } } };

  const passing = await run(guarded);
  assert.deepEqual(Object.values(passing).filter((check) => check.status !== "ok"), []);
  assert.equal(passing["version-gate"].message, "tested version");
  assert.equal(passing.login.message, "subscription login (ChatGPT)");
  assert.equal(passing.models.message, "1 listed");
  assert.deepEqual([passing["credential-paths"].status, passing["credential-paths"].message],
    ["ok", "partial; see docs/security.md#credential-paths"]);
  assert.deepEqual([passing.terms.status, passing.terms.message],
    ["ok", "ChatGPT login: personal use on your own machine; see README#vendor-terms"]);

  assert.equal((await run({})).guards.status, "warn");
  // A key that only the server sees is stripped from children, so it only warns.
  const keyed = await run(guarded, { OPENAI_API_KEY_FILE: "SENTINEL-KEY" });
  assert.deepEqual([keyed["api-key"].status, keyed.login.status], ["warn", "ok"]);
  assert.equal(keyed["api-key"].message, "OPENAI_API_KEY_FILE set in the server environment; stripped from every child");
  const missing = await run({ policy: { required_guards: { codex: [{ path: join(root, "SENTINEL-absent"), kind: "file" }] } } });
  assert.deepEqual([missing.guard.status, missing.guard.message], ["fail", "guard 1 missing"]);
  assert.equal(passing.guard.message, "guard 1 present");
  const keyLogin = await run(guarded, {}, await script("keyed", fakeCodexCli("0.178.0", "Logged in using an API key")));
  assert.equal(keyLogin.login.status, "fail");
  const both = fakeCodexCli("0.178.0", "Logged in using ChatGPT\nOPENAI API key configured");
  assert.equal((await run(guarded, {}, await script("both", both))).login.status, "fail");

  const newer = await script("newer", fakeCodexCli("0.999.0"));
  assert.equal((await run(guarded, {}, newer))["version-gate"].status, "warn");
  await recordProbe(stateDir, "codex", "0.998.0", { ok: true });
  assert.equal((await run(guarded, {}, newer))["version-gate"].status, "fail");
  await recordProbe(stateDir, "codex", "0.999.0", { ok: true });
  assert.equal((await run(guarded, {}, newer))["version-gate"].status, "ok");
  await recordProbe(stateDir, "codex", "0.999.0", { ok: false });
  assert.equal((await run(guarded, {}, newer))["version-gate"].status, "fail");

  // The guard probe runs only with --probe; otherwise its recorded result is reported.
  const marker = join(root, "guard-ran");
  const probing = await script("probing", `echo ran >> ${quote(marker)}`);
  const withProbe = { policy: { guard_probe: { codex: [probing] } } };
  const guardCheck = async (codex = binary, probe = false) => (await run(withProbe, {}, codex, probe))["guard-probe"];
  assert.match((await guardCheck()).message, /^missing/);
  assert.equal(existsSync(marker), false);
  assert.equal((await guardCheck(binary, true)).status, "ok");
  assert.deepEqual([(await guardCheck()).status, (await guardCheck()).message], ["ok", "present: passed (recorded)"]);
  assert.equal(await readFile(marker, "utf8"), "ran\n");
  assert.match((await guardCheck(newer)).message, /^stale/);
  assert.match((await run({ policy: { guard_probe: { codex: [probing, "different"] } } }))["guard-probe"].message, /^missing/);

  const record = JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8")).codex;
  assert.deepEqual([record.version, record.guard, "ok" in record], ["0.178.0", { version: "0.178.0", passed: true, command_hash: guardHash([probing]) }, false]);
  assert.equal((await stat(join(stateDir, "probes.json"))).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify([passing, keyed, keyLogin, missing]).includes("SENTINEL"));
});

test("doctor reports Claude interrupt support only for the tested version", { timeout: 30_000 }, async (t) => {
  const { env, stateDir, script } = await home(t);
  for (const [version, status] of [["2.1.357", "ok"], ["2.9.0", "warn"]]) {
    const binary = await script(`claude-${status}`, `case "$1" in
  --version) echo "${version} (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai","email":"SENTINEL@example.invalid"}' ;;
esac`);
    const config = configSchema.parse({ backends: { claude: { binary } } });
    await recordProbe(stateDir, "claude", version, { ok: true });
    const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "claude", env });
    const interrupt = checks.find(({ check }) => check === "interrupt")!;
    assert.equal(interrupt.status, status);
    const terms = checks.find(({ check }) => check === "terms")!;
    assert.deepEqual([terms.status, terms.message],
      ["warn", "subscription use by other agents is unclear under Anthropic's terms; see README#vendor-terms"]);
    if (status === "warn") assert.equal(interrupt.message, "untested on this version");
    assert.ok(!JSON.stringify(checks).includes("SENTINEL"));
  }
});

test("doctor emits Claude lean checks per role even without a Claude binary", { timeout: 30_000 }, async (t) => {
  const { env, stateDir } = await home(t);
  // Every backend points at a missing binary, so no real CLI starts.
  const config = configSchema.parse({ backends: {
    claude: { binary: join(stateDir, "missing-claude") }, codex: { binary: join(stateDir, "missing-codex") },
  } });
  const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "claude", env });
  const lean = checks.filter(({ backend, check }) => backend === "claude" && check.startsWith("lean-"));
  assert.deepEqual(lean.map(({ check, status }) => [check, status]), [
    ["lean-manager", "ok"],
    ["lean-reviewer", "ok"],
    ["lean-worker", "ok"],
    ["lean-explorer", "ok"],
  ]);
  const reviewer = lean.find(({ check }) => check === "lean-reviewer")!;
  assert.ok(reviewer.message.includes("--tools Bash,Read,Glob,Grep,ToolSearch"));
  assert.ok(reviewer.message.includes("--disable-slash-commands"));
  assert.ok(reviewer.message.includes("env ENABLE_CLAUDEAI_MCP_SERVERS=false SLASH_COMMAND_TOOL_CHAR_BUDGET=1500"));
  for (const role of ["lean-worker", "lean-manager"]) {
    assert.ok(lean.find(({ check }) => check === role)!.message.includes("--tools Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP;"), role);
  }

  const codexChecks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "codex", env });
  assert.equal(codexChecks.some(({ check }) => check.startsWith("lean-")), false);

  const optedOut = configSchema.parse({ ...config, roles: { worker: { claude: { model: "m", lean: {
    connectors: true, exclude_dynamic: false, skill_budget: 0, tools: false, slash_commands: true,
  } } } } });
  const worker = (await doctor({ config: optedOut, adapters: backendAdapters(optedOut), stateDir, backend: "claude", env }))
    .find(({ check }) => check === "lean-worker")!;
  assert.equal(worker.message, "--disallowedTools Task,Agent; unset SLASH_COMMAND_TOOL_CHAR_BUDGET");
});

test("doctor --probe records the result of one read-only turn", { timeout: 30_000 }, async (t) => {
  const { env, stateDir, script } = await home(t);
  // agy 9.9.9 answers the probe with the recorded turn.
  const args = ["--agy", replay];
  const binary = await script("agy", `[ "$1" = --version ] && { echo 9.9.9; exit 0; }
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  const config = configSchema.parse({ backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } } });
  const checks = await doctor({
    config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir, probe: true, env,
  });
  assert.equal(checks.find(({ check }) => check === "version-gate")?.status, "ok", JSON.stringify(checks));
  assert.equal(JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8")).agy.ok, true);
});

test("doctor adds a tools line after a model probe: ok only when the reply carries the file's nonce (#59)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const config = configSchema.parse({ backends: { agy: { enabled: true } }, roles: { explorer: {
    agy: { model: "fake-model" }, child_mcp: ["fixture"], child_mcp_tools: { fixture: { allow: ["read"] } },
  } } });
  for (const [carry, status] of [[true, "ok"], [false, "warn"]] as const) {
    const args: string[] = [];
    // An untested version, so --probe spends the model turn.
    const adapter = { ...fakeAdapter({ args }), testedVersion: "1.0.0" };
    const start = adapter.start;
    adapter.start = async (spec, sink) => {
      assert.deepEqual(spec.child_mcp, []);
      assert.equal(spec.child_mcp_tools, undefined);
      const nonce = (await readFile(join(spec.cwd, "probe.txt"), "utf8")).trim();
      const fixture = join(root, `reply-${status}.ndjson`);
      await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: carry ? `${nonce}\n` : "no file\n" } }));
      args.splice(0, args.length, "--replay", fixture);
      return start(spec, sink);
    };
    const checks = await doctor({ config, adapters: new Map([["agy", adapter]]), stateDir, probe: true, env });
    assert.equal(checks.find(({ check }) => check === "version-gate")?.status, "ok", JSON.stringify(checks));
    const tools = checks.find(({ check }) => check === "tools");
    assert.equal(tools?.status, status, JSON.stringify(checks));
    if (!carry) assert.equal(tools?.message, "did not read the probe file: its model may skip tools at this effort; check tool_calls on its runs");
    await rm(join(stateDir, "probes.json"));
  }
  // Without --probe no turn runs, so there is no tools line.
  const quiet = await doctor({ config, adapters: new Map([["agy", { ...fakeAdapter(), testedVersion: "1.0.0" }]]), stateDir, env });
  assert.equal(quiet.some(({ check }) => check === "tools"), false);
});

test("doctor's probe compares the whole reply and records nothing when the binary changes under it (#59)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  // A result limit shorter than the nonce must not hide a correct reply.
  const config = configSchema.parse({ backends: { agy: { enabled: true } }, roles: { explorer: { agy: { model: "fake-model" } } },
    policy: { max_result_chars: 8 } });
  const args: string[] = [];
  const adapter = { ...fakeAdapter({ args }), testedVersion: "1.0.0" };
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    const nonce = (await readFile(join(spec.cwd, "probe.txt"), "utf8")).trim();
    const fixture = join(root, "reply.ndjson");
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: `${nonce}\n` } }));
    args.splice(0, args.length, "--replay", fixture);
    return start(spec, sink);
  };
  const checks = await doctor({ config, adapters: new Map([["agy", adapter]]), stateDir, probe: true, env });
  assert.equal(checks.find(({ check }) => check === "tools")?.status, "ok", JSON.stringify(checks));
  await rm(join(stateDir, "probes.json"));

  // The file at the backend's path now reports another version than the one doctor read.
  const changed = { ...fakeAdapter(), testedVersion: "1.0.0" };
  const probed = await changed.probe();
  changed.version = async () => `${probed.version}-other`;
  const after = await doctor({ config, adapters: new Map([["agy", changed]]), stateDir, probe: true, env });
  const gate = after.find(({ check }) => check === "version-gate");
  assert.deepEqual([gate?.status, gate?.message],
    ["warn", "not probed: the backend binary changed during the probe; run doctor --probe again"], JSON.stringify(after));
  await assert.rejects(readFile(join(stateDir, "probes.json")), "nothing was recorded");
});

test("an interrupted doctor --probe stops its run, removes its folder and records nothing", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir, script } = await home(t);
  const hanging = join(root, "hanging.ndjson");
  await writeFile(hanging, JSON.stringify({ note: "SIGINT" }));
  const capture = join(root, "capture");
  const temp = join(root, "tmp");
  await mkdir(capture);
  await mkdir(temp);
  const binary = await script("agy", `[ "$1" = --version ] && { echo 9.9.9; exit 0; }
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(["--agy", hanging, "--capture", capture]))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify({
    backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "fake-model", sandbox: false } } },
  }));
  const child = spawn(process.execPath, [cli, "doctor", "--probe", "--backend", "agy"],
    { cwd: root, env: { ...env, AGENT_MCP_CONFIG: path, TMPDIR: temp }, stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
  t.after(() => child.kill("SIGKILL"));
  // The prompt on stdin: the probe's turn is under way.
  while (!existsSync(join(capture, "stdin.ndjson"))) {
    assert.equal(child.exitCode, null, "doctor ended before its probe");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.kill("SIGINT");
  assert.equal(await exited, 130);
  assert.deepEqual((await readdir(temp)).filter((name) => name.startsWith("agent-mcp-doctor-")), []);
  assert.deepEqual(await readdir(join(stateDir, "active")).catch(() => []), []);
  assert.equal(readProbes(stateDir).agy, undefined);
  const release = await tryProbeLock(stateDir, "agy");
  assert.ok(release, "no probe lock is left");
  await release();
});

test("doctor's probe stays within the owner's policy, and a policy refusal records nothing (#62)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const probing = () => {
    const args: string[] = [];
    const adapter = { ...fakeAdapter({ args }), testedVersion: "1.0.0" };
    const start = adapter.start;
    adapter.start = async (spec, sink) => {
      const nonce = (await readFile(join(spec.cwd, "probe.txt"), "utf8")).trim();
      const fixture = join(root, "probe-reply.ndjson");
      await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: `${nonce}\n` } }));
      args.splice(0, args.length, "--replay", fixture);
      return start(spec, sink);
    };
    return adapter;
  };
  const config = (policy: object) => configSchema.parse({
    backends: { agy: { enabled: true } }, roles: { explorer: { agy: { model: "fake-model" } } }, policy,
  });
  const recorded = async () => JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8").catch(() => "{}")).agy;

  // A maximum below the probe's 180 s: the probe asks for what the owner allows.
  const tight = await doctor({ config: config({ max_timeout_s: 60, default_timeout_s: 60 }), adapters: new Map([["agy", probing()]]),
    stateDir, probe: true, env });
  assert.equal(tight.find(({ check }) => check === "version-gate")?.status, "ok", JSON.stringify(tight));
  assert.equal((await recorded())?.ok, true);
  await rm(join(stateDir, "probes.json"));

  // Doctor run from a delegated session deeper than max_depth: refused, and that verifies or fails nothing.
  const saved = process.env.AGENT_MCP_DEPTH;
  t.after(() => { if (saved === undefined) delete process.env.AGENT_MCP_DEPTH; else process.env.AGENT_MCP_DEPTH = saved; });
  process.env.AGENT_MCP_DEPTH = "5";
  const deep = await doctor({ config: config({ max_depth: 1 }), adapters: new Map([["agy", probing()]]), stateDir, probe: true, env });
  const gate = deep.find(({ check }) => check === "version-gate");
  assert.deepEqual([gate?.status, gate?.message], ["warn", "not probed: refused by policy (max_depth)"], JSON.stringify(deep));
  assert.equal(deep.some(({ check }) => check === "tools"), false);
  const after = await recorded();
  assert.equal(after?.ok, undefined, "no model-probe result was recorded");
  assert.equal(after?.versions, undefined);

  // A probe that never starts (a preflight failure) spends no turn and records nothing either.
  delete process.env.AGENT_MCP_DEPTH;
  const broken = probing();
  broken.capabilities = () => { throw new Error("adapter broke"); };
  const failed = await doctor({ config: config({}), adapters: new Map([["agy", broken]]), stateDir, probe: true, env });
  const line = failed.find(({ check }) => check === "version-gate");
  assert.deepEqual([line?.status, line?.message], ["warn", "not probed: the probe did not start (preflight_failed)"], JSON.stringify(failed));
  assert.deepEqual(failed.find(({ check }) => check === "credential-paths")?.status, "warn");
  assert.equal((await recorded())?.ok, undefined);
});

test("doctor names a corrupt probes file, and doctor --probe rewrites it with the probe's result (#62)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "probes.json"), "{ not json");
  const config = configSchema.parse({ backends: { agy: { enabled: true } }, roles: { explorer: { agy: { model: "fake-model" } } } });
  const quiet = await doctor({ config, adapters: new Map([["agy", { ...fakeAdapter(), testedVersion: "1.0.0" }]]), stateDir, env });
  assert.deepEqual(quiet.find(({ check }) => check === "probes-file"),
    { backend: "-", check: "probes-file", status: "warn", message: "damaged; doctor --probe rewrites it" });

  // Only a tested version: no probe turn runs, and --probe still repairs the file.
  const tested = await doctor({ config, adapters: new Map([["agy", fakeAdapter()]]), stateDir, probe: true, env });
  assert.equal(tested.find(({ check }) => check === "probes-file")?.message, "was damaged; rewritten empty");
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8")), {});
  await writeFile(join(stateDir, "probes.json"), "{ not json");
  assert.ok(quiet.some(({ backend, check }) => backend === "agy" && check === "version-gate"), "every backend is still reported");

  const args: string[] = [];
  const adapter = { ...fakeAdapter({ args }), testedVersion: "1.0.0" };
  const start = adapter.start;
  adapter.start = async (spec, sink) => {
    const nonce = (await readFile(join(spec.cwd, "probe.txt"), "utf8")).trim();
    const fixture = join(root, "rewrite.ndjson");
    await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: `${nonce}\n` } }));
    args.splice(0, args.length, "--replay", fixture);
    return start(spec, sink);
  };
  const probed = await doctor({ config, adapters: new Map([["agy", adapter]]), stateDir, probe: true, env });
  assert.equal(probed.find(({ check }) => check === "version-gate")?.status, "ok", JSON.stringify(probed));
  const { version } = await adapter.probe();
  const rewritten = JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8"));
  assert.deepEqual([rewritten.agy.version, rewritten.agy.ok], [version, true]);
});

test("doctor clears a version only when every other check passed, in a single attempt", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir, script } = await home(t);
  const failing = join(root, "failing.ndjson");
  await writeFile(failing, JSON.stringify(
    { event: "result", result: { status: "ERROR", response: "", error: "connecting to sandbox server" } }));
  const turns = join(root, "turns");
  const binary = await script("agy", `[ "$1" = --version ] && { echo 9.9.9; exit 0; }
case "$1" in models|agents|usage) ;; *) echo turn >> ${quote(turns)} ;; esac
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(["--agy", failing]))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  const gate = async (policy: object) => {
    const config = configSchema.parse({
      backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m", sandbox: false } } }, policy,
    });
    const checks = await doctor({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir, probe: true, env });
    return checks.find(({ check }) => check === "version-gate")!;
  };
  // A missing guard does not block the probe: the turn runs and its failure is recorded.
  const blocked = await gate({ required_guards: { agy: [{ path: join(root, "absent"), kind: "file" }] } });
  assert.equal(blocked.status, "fail");
  assert.match(blocked.message, /^probe failed/);
  assert.equal((await readFile(turns, "utf8")).trim().split("\n").length, 1);
  assert.equal(JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8")).agy.ok, false);

  await rm(turns);
  assert.equal((await gate({})).status, "fail");
  // The only launches are `mcp list` and one turn: the transient error is not retried.
  assert.equal((await readFile(turns, "utf8")).trim().split("\n").length, 1);
  assert.equal(JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8")).agy.ok, false);
});

test("doctor skips the model probe while a non-guard check fails", { timeout: 30_000 }, async (t) => {
  const { env, stateDir, script } = await home(t);
  // The API-key login is a failure that is not a guard, so the untested version is not probed.
  const binary = await script("codex", fakeCodexCli("0.999.0", "Logged in using an API key"));
  const config = configSchema.parse({ backends: { codex: { binary } } });
  const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "codex", env, probe: true });
  const gate = checks.find(({ check }) => check === "version-gate")!;
  assert.deepEqual([gate.status, gate.message], ["warn", "not probed: fix the failed checks first"]);
  assert.equal(checks.find(({ check }) => check === "login")?.status, "fail");
  // A probe record is written only after a turn runs.
  assert.equal(existsSync(join(stateDir, "probes.json")), false);
});

test("doctor checks Codex login unforced before any forced app-server launch (#150)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir, script } = await home(t);
  const trace = join(root, "codex.trace");
  const runCase = async (name: string, body: string, probe = false) => {
    await rm(trace, { force: true });
    const binary = await script(name, body);
    const config = configSchema.parse({ backends: { codex: { binary } } });
    const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "codex", env, probe });
    const lines = existsSync(trace) ? (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean) : [];
    return { byCheck: Object.fromEntries(checks.map((c) => [c.check, c])), lines };
  };

  // API-key login: login status runs, no app-server launch, handshake and models warn.
  const apiKey = await runCase("codex-key", fakeCodexCli("0.178.0", "Logged in using an API key", trace));
  assert.deepEqual(apiKey.lines, ["login status"]);
  assert.equal(apiKey.byCheck.login.status, "fail");
  assert.deepEqual([apiKey.byCheck.handshake.status, apiKey.byCheck.handshake.message], ["warn", "not checked: Codex has no ChatGPT login"]);
  assert.deepEqual([apiKey.byCheck.models.status, apiKey.byCheck.models.message], ["warn", "not listed: Codex has no ChatGPT login"]);

  // Signed out: no app-server launch.
  const signedOut = await runCase("codex-out", fakeCodexCli("0.178.0", "Not logged in", trace));
  assert.deepEqual(signedOut.lines, ["login status"]);
  assert.equal(signedOut.byCheck.login.status, "fail");

  // Unknown status on an untested version with --probe: warns and skips the model probe.
  const unknown = await runCase("codex-unknown", fakeCodexCli("0.999.0", "Some unexpected status", trace), true);
  assert.deepEqual(unknown.lines, ["login status"]);
  assert.equal(unknown.byCheck.login.status, "warn");
  assert.deepEqual([unknown.byCheck["version-gate"].status, unknown.byCheck["version-gate"].message],
    ["warn", "not probed: Codex has no ChatGPT login"]);
  assert.equal(existsSync(join(stateDir, "probes.json")), false);

  // Missing or malformed version: binary fails, neither login status nor app-server runs.
  const emptyVer = await runCase("codex-empty", `case "$*" in --version) ;; *) printf '%s\\n' "$*" >> ${quote(trace)} ;; esac`);
  assert.deepEqual(emptyVer.lines, []);
  assert.equal(emptyVer.byCheck.binary.status, "fail");

  const badVer = await runCase("codex-bad", fakeCodexCli("garbage!", "Logged in using ChatGPT", trace));
  assert.deepEqual(badVer.lines, []);
  assert.equal(badVer.byCheck.binary.status, "fail");

  // A ChatGPT line from a status command that failed is not a login: no app-server launch.
  const failedStatus = await runCase("codex-failed", `case "$*" in --version) echo "codex-cli 0.178.0" ;;
"login status") printf '%s\\n' "$*" >> ${quote(trace)}; echo "Logged in using ChatGPT"; exit 1 ;;
*) printf '%s\\n' "$*" >> ${quote(trace)} ;; esac`);
  assert.deepEqual(failedStatus.lines, ["login status"]);
  assert.deepEqual([failedStatus.byCheck.login.status, failedStatus.byCheck.login.message], ["warn", "login status failed"]);

  // A relative CODEX_HOME is not checked and nothing is launched.
  {
    await rm(trace, { force: true });
    const binary = await script("codex-relative", fakeCodexCli("0.178.0", "Logged in using ChatGPT", trace));
    const config = configSchema.parse({ backends: { codex: { binary } } });
    const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "codex", env: { ...env, CODEX_HOME: "rel/codex" } });
    assert.equal(existsSync(trace), false);
    const loginCheck = checks.find((c) => c.check === "login");
    assert.deepEqual([loginCheck?.status, loginCheck?.message], ["warn", "login not checked: CODEX_HOME is relative"]);
  }

  // ChatGPT login: login status runs first, followed by app-server launches.
  const chatgpt = await runCase("codex-ok", fakeCodexCli("0.178.0", "Logged in using ChatGPT", trace));
  assert.equal(chatgpt.lines[0], "login status");
  assert.ok(chatgpt.lines.slice(1).some((line) => line.includes("app-server")), JSON.stringify(chatgpt.lines));
  assert.equal(chatgpt.byCheck.handshake.status, "ok");
  assert.deepEqual([chatgpt.byCheck.models.status, chatgpt.byCheck.models.message], ["ok", "1 listed"]);
});

test("doctor runs the model probe when only the guard probe fails", { timeout: 30_000 }, async (t) => {
  const { env, stateDir, script } = await home(t);
  const args = ["--agy", replay];
  const binary = await script("agy", `[ "$1" = --version ] && { echo 9.9.9; exit 0; }
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  const config = configSchema.parse({
    backends: { agy: { transport: "print", binary, enabled: true } },
    roles: { explorer: { agy: { model: "m" } } },
    policy: { guard_probe: { agy: ["false"] } },
  });
  const checks = await doctor({
    config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir, probe: true, env,
  });
  assert.equal(checks.find(({ check }) => check === "version-gate")?.status, "ok", JSON.stringify(checks));
  assert.equal(checks.find(({ check }) => check === "guard-probe")?.status, "fail", JSON.stringify(checks));
  assert.equal(JSON.parse(await readFile(join(stateDir, "probes.json"), "utf8")).agy.ok, true);
});

test("doctor --json prints one object without identifiers and exits nonzero on a failure", { timeout: 30_000 }, async (t) => {
  const { root, env, script } = await home(t);
  const binary = await script("codex", fakeCodexCli("0.178.0", "Logged in using an API key"));
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({ backends: { codex: { binary } } }));
  const result = await exec([cli, "doctor", "--backend", "codex", "--json"], { ...env, OPENAI_API_KEY: "SENTINEL-KEY" }, root);
  assert.equal(result.code, 1);
  assert.ok(!(result.stdout + result.stderr).includes("SENTINEL"));
  assert.ok(JSON.parse(result.stdout).checks.length > 3);
});

test("doctor exits 0 with the claude terms warning and no failure, and agy terms is ok", { timeout: 30_000 }, async (t) => {
  const { root, env, script } = await home(t);
  const claude = await script("claude", `case "$1" in
  --version) echo "2.1.357 (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}' ;;
esac`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { claude: { binary: claude } }, roles: { explorer: { claude: { model: "m" } } },
  }));
  const result = await exec([cli, "doctor", "--backend", "claude", "--json"], env, root);
  const checks: { check: string; status: string }[] = JSON.parse(result.stdout).checks;
  assert.equal(checks.find(({ check }) => check === "terms")?.status, "warn");
  assert.ok(!checks.some(({ status }) => status === "fail"), result.stdout);
  assert.equal(result.code, 0, result.stderr);

  const agy = await script("agy", `[ "$1" = --version ] && echo ${agyTestedVersion}`);
  const config = configSchema.parse({ backends: { agy: { transport: "print", binary: agy } } });
  const found = await doctor({ config, adapters: new Map([["agy", agyAdapter(config)]]), stateDir: join(root, "state"), env });
  const terms = found.find(({ check }) => check === "terms")!;
  assert.deepEqual([terms.status, terms.message],
    ["ok", "headless use as a subagent is permitted by Google's terms; see README#vendor-terms"]);
});

function exec(args: string[], env: Record<string, string>, cwd: string, input?: string | ((prompt: string) => string | undefined), binary = process.execPath) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(binary, args, { env, cwd }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
    });
    if (typeof input === "function") child.stdout?.on("data", (text: string) => {
      const reply = input(text);
      if (reply) child.stdin?.end(reply);
    });
    else if (input !== undefined) child.stdin?.end(input);
  });
}

test("Claude's generated tool-gate command enforces embedded rules and rejects malformed input (#114)", async (t) => {
  const { root, env, script } = await home(t);
  const binary = await script("claude", `while [ "$1" != "--settings" ]; do shift; done
printf '%s' "$2" > settings-arg
read -r prompt
echo '{"type":"result","subtype":"success","result":"ok"}'`);
  const rules = { a: { allow: ["get_*"] }, a__b: { block: ["c__d"] } };
  const adapter = backendAdapters(configSchema.parse({ backends: { claude: { binary } } })).get("claude")!;
  await (await adapter.start({ kind: "ask", cwd: root, runDir: root, prompt: "x", model: "m",
    timeout_s: 7, env, child_mcp: "inherit", child_mcp_tools: rules, depth: 1 }, () => {})).done;
  const arg = await readFile(join(root, "settings-arg"), "utf8");
  assert.ok(arg.startsWith("{"), "expected inline hook settings");
  const command: string = JSON.parse(arg).hooks.PreToolUse[0].hooks[0].command;
  const encoded = Buffer.from(JSON.stringify(rules)).toString("base64url");
  assert.ok(command.includes(encoded));
  await writeFile(join(root, "settings.json"), "{}");
  const hook = (server: string, tool: string) => JSON.stringify({ mcp_server: { name: server }, tool_name: `mcp__${server}__${tool}` });
  for (const [input, code, denied, cmd = command] of [
    [hook("a", "get_x"), 0], [hook("a", "write"), 2, "a/write"], [hook("other", "write"), 0],
    [hook("a__b", "c__d"), 2, "a__b/c__d"], ["{}", 2], ["{", 2],
    [JSON.stringify({ mcp_server: { name: "a" }, tool_name: "mcp__b__write" }), 2],
    [JSON.stringify({ mcp_server: { name: 1 }, tool_name: "mcp__1__write" }), 2],
    [hook("a", "get_x"), 2, undefined, command.replace(encoded, encoded + "!")],
    [hook("a", "get_x"), 2, undefined, command.replace(encoded, Buffer.from('{"a":{}}').toString("base64url"))],
  ] as const) {
    const result = await exec(["-c", cmd], env, root, input, "sh");
    assert.equal(result.code, code, result.stderr);
    if (denied) {
      const nonce = command.match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/)![0];
      assert.equal(result.stderr, `blocked by child_mcp_tools [${nonce}]: ${denied}\n`);
    }
  }
});

test("doctor prints each role's effective tool rules once, and warns for agy print (#114)", async (t) => {
  const { env, stateDir } = await home(t);
  const roles = {
    reviewer: { child_mcp: ["github", "llm-index"], child_mcp_tools: { github: { allow: ["get_*", "list_*"] }, "llm-index": { block: ["reindex"] } } },
    // agent-mcp without allow_delegate is filtered out, and so is its rule.
    worker: { child_mcp: ["agent-mcp"], child_mcp_tools: { "agent-mcp": { allow: ["run_status"] } } },
  };
  const adapters = () => new Map([["agy", { ...fakeAdapter(), testedVersion: "1.0.0" }], ["codex", { ...fakeAdapter({ id: "codex" }), testedVersion: "1.0.0" }]]);
  const lines = async (config: ReturnType<typeof configSchema.parse>) =>
    (await doctor({ config, adapters: adapters(), stateDir, env })).filter(({ check }) => check === "tool-rules");
  assert.deepEqual(await lines(configSchema.parse({ roles })), [
    { backend: "-", check: "tool-rules", status: "ok", message: "roles.reviewer: github allow get_*, list_*; llm-index block reindex" },
  ]);
  const print = await lines(configSchema.parse({ roles, backends: { agy: { transport: "print" } } }));
  assert.deepEqual(print.map(({ status }) => status), ["ok", "warn"]);
  assert.deepEqual(await lines(configSchema.parse({ roles: { worker: roles.worker }, backends: { agy: { transport: "print" } } })), []);
});

async function configHome(t: TestContext) {
  const { root, env } = await home(t);
  const directory = join(env.XDG_CONFIG_HOME, "agent-mcp");
  const target = join(directory, "config.json");
  const original = JSON.stringify({ policy: { max_depth: 1, guard_probe: { codex: ["probe", "SECRET-SENTINEL"] } } });
  await mkdir(directory, { recursive: true });
  await writeFile(target, original, { mode: 0o640 });
  const run = (...args: string[]) => exec([cli, "config", ...args], env, root);
  const preview = async (depth: number) => {
    const patch = join(root, "patch.json");
    await writeFile(patch, JSON.stringify({ policy: { max_depth: depth } }));
    const result = await run("preview", patch);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /SECRET-SENTINEL/);
    return JSON.parse(result.stdout);
  };
  return { root, env, directory, target, original, run, preview };
}

test("config apply refuses a managed target and leaves it unchanged", async (t) => {
  const { root, directory, target, original, run, preview } = await configHome(t);
  const managed = join(root, ".config", "nixos", "config.json");
  await mkdir(dirname(managed), { recursive: true });
  await writeFile(managed, original);
  await rm(target);
  await symlink(managed, target);
  const result = await preview(0);
  assert.equal(result.managed, true);
  const applied = await run("apply", result.preview_id, "--yes");
  assert.equal(applied.code, 1);
  assert.match(applied.stderr, /managed/);
  assert.equal(await readFile(managed, "utf8"), original);
  assert.deepEqual(await readdir(directory), ["config.json"]);
  assert.deepEqual(await readdir(dirname(managed)), ["config.json"]);
});

test("config apply --yes writes a safe preview, creates a backup and preserves the mode", async (t) => {
  const { directory, target, original, run, preview } = await configHome(t);
  const result = await preview(0);
  assert.deepEqual(result.loosening, []);
  const applied = await run("apply", result.preview_id, "--yes");
  assert.equal(applied.code, 0, applied.stderr);
  assert.ok(applied.stdout.startsWith(result.diff + "\nLoosening: none\n"));
  const backup = JSON.parse(applied.stdout.trimEnd().split("\n").at(-1)!).backup;
  assert.match(backup, /\.bak$/);
  assert.equal(await readFile(backup, "utf8"), original);
  assert.equal((await stat(target)).mode & 0o777, 0o640);
  assert.equal(JSON.parse(await readFile(target, "utf8")).policy.max_depth, 0);
  assert.equal((await readdir(directory)).length, 2);
  assert.doesNotMatch(applied.stdout + applied.stderr, /SECRET-SENTINEL/);
});

test("config apply refuses --yes on a loosening preview, missing TTYs, delegation and a wrong code", async (t) => {
  const { root, env, directory, target, original, run } = await configHome(t);
  const patch = join(root, "patch.json");
  await writeFile(patch, JSON.stringify({ policy: { guard_probe: { codex: ["new-command"] }, coder_markers: { codex: { SAMPLE: "new-marker" } } } }));
  const printed = await run("preview", patch);
  assert.doesNotMatch(printed.stdout + printed.stderr, /new-command|new-marker|SECRET-SENTINEL/);
  const result = JSON.parse(printed.stdout);
  assert.equal((await stat(join(env.XDG_STATE_HOME, "agent-mcp", "config-previews", result.preview_id + ".json"))).mode & 0o777, 0o600);
  const args = ["apply", result.preview_id];
  const tty = `
    process.stdin.isTTY = process.stdout.isTTY = true;
    const { main } = await import(${JSON.stringify(new URL("../src/cli.ts", import.meta.url).href)});
    process.exitCode = await main(${JSON.stringify(["config", ...args])});
  `;
  for (const [attempt, refusal, prompt] of [
    [() => run(...args, "--yes"), /--yes cannot confirm loosening changes/],
    [() => run(...args), /requires a TTY on stdin and stdout/],
    [() => exec([cli, "config", ...args], { ...env, AGENT_MCP_DEPTH: "1" }, root), /delegated/],
    [() => exec(["--input-type=module", "--eval", tty], env, root, "wrong-code\n"), /confirmation refused/,
      /Type [0-9a-f]{6} to apply this preview/],
  ] as const) {
    const denied = await attempt();
    assert.equal(denied.code, 1, denied.stderr);
    assert.match(denied.stderr, refusal);
    if (prompt) assert.match(denied.stdout, prompt);
    if (prompt) {
      assert.match(denied.stdout, /new-command/);
      assert.match(denied.stdout, /new-marker/);
    } else assert.doesNotMatch(denied.stdout + denied.stderr, /new-command|new-marker/);
    assert.doesNotMatch(denied.stdout + denied.stderr, /SECRET-SENTINEL/);
    assert.equal(await readFile(target, "utf8"), original);
    assert.deepEqual(await readdir(directory), ["config.json"]);
  }
  const applied = await exec(["--input-type=module", "--eval", tty], env, root, (prompt) => {
    const code = /Type ([0-9a-f]{6}) to apply this preview/.exec(prompt)?.[1];
    return code && code + "\n";
  });
  assert.equal(applied.code, 0, applied.stderr);
  const policy = JSON.parse(await readFile(target, "utf8")).policy;
  assert.deepEqual(policy.guard_probe.codex, ["new-command"]);
  assert.equal(policy.coder_markers.codex.SAMPLE, "new-marker");
});

test("config show prints the effective config and config commands redact secret values", async (t) => {
  const { root, env, preview } = await configHome(t);
  const overlay = join(root, "overlay.json");
  await writeFile(overlay, JSON.stringify({ policy: { max_depth: 2, coder_markers: { codex: { KEY: "SECRET-SENTINEL" } } } }));
  const shown = await exec([cli, "config", "show"], { ...env, AGENT_MCP_CONFIG: overlay }, root);
  assert.equal(shown.code, 0, shown.stderr);
  assert.doesNotMatch(shown.stdout + shown.stderr, /SECRET-SENTINEL/);
  const { policy } = JSON.parse(shown.stdout);
  assert.equal(policy.max_depth, 2);
  assert.equal(policy.guard_probe.codex, "[redacted]");
  assert.deepEqual(policy.coder_markers.codex, ["KEY"]);
  assert.match((await preview(0)).diff, /max_depth/);

  await writeFile(overlay, "{SECRET-SENTINEL");
  const failed = await exec([cli, "config", "preview", join(root, "patch.json")], { ...env, AGENT_MCP_CONFIG: overlay }, root);
  assert.equal(failed.code, 1);
  assert.deepEqual(JSON.parse(failed.stdout), { reason: "invalid_config", target: overlay });
  assert.doesNotMatch(failed.stdout + failed.stderr, /SECRET-SENTINEL/);
});

test("config show does not load the MCP SDK", async (t) => {
  const { root, env } = await configHome(t);
  const hook = join(root, "preload.mjs");
  await writeFile(hook, [
    'import { registerHooks } from "node:module";',
    'registerHooks({ load(url, context, next) {',
    '  if (url.includes("/node_modules/@modelcontextprotocol/")) throw new Error("unexpected import");',
    '  return next(url, context);',
    '} });',
  ].join("\n"));
  const shown = await exec(["--import", hook, cli, "config", "show"], env, root);
  assert.equal(shown.code, 0, shown.stderr);
});

test("the herdr probe passes only when stdio passes through, and launch uses the recorded result",
  { timeout: 300_000 }, async (t) => {
    const { root, env, stateDir, script, shim } = await home(t);
    const log = join(root, "wrapped");
    const through = await script("through", `printf '%s\\n' "$1 $2" >> ${quote(log)}\nshift\nexec "$@"`);
    const holding = await script("holding", 'shift\ninput=$(cat)\nprintf \'%s\\n\' "$input" | "$@"');
    const decorating = await script("decorating", 'shift\necho banner\nexec "$@"');
    const escapedPid = join(root, "regrouping.pid");
    const regrouping = await script("regrouping", `shift
setsid -w sh -c 'echo $$ > "$0"; exec "$@"' ${quote(escapedPid)} "$@"`);
    const bridging = await script("bridging", `shift
setsid -w sh -c '
  exec 3<&0
  "$@" <&3 3<&- &
  command_pid=$!
  while kill -0 "$command_pid" 2>/dev/null && kill -0 "$0" 2>/dev/null; do sleep 0.1; done
  kill "$command_pid" 2>/dev/null
  wait "$command_pid"
' "$$" "$@"`);
    const pidFile = join(root, "stubborn.pid");
    const stubborn = await script("stubborn", `trap '' TERM\necho $$ > ${quote(pidFile)}\nsleep 60`);
    const dropsDepth = await script("drops-depth", `shift\nunset AGENT_MCP_DEPTH\nexec "$@"`);
    const resetsDepth = await script("resets-depth", `shift\nexport AGENT_MCP_DEPTH=0\nexec "$@"`);
    for (const wrapper of [dropsDepth, resetsDepth]) assert.equal(await probeHerdr(wrapper, "agy", env), false);
    assert.equal(await probeHerdr(through, "agy", env), true);
    assert.equal(await probeHerdr(bridging, "agy", env), true, "bridging should pass");
    assert.equal(await probeHerdr(decorating, "agy", env), false);
    try {
      assert.equal(await probeHerdr(regrouping, "agy", env), false);
    } finally {
      const pid = Number(await readFile(escapedPid, "utf8"));
      // A missing or empty pid file must never become kill(0), which signals the test's own group.
      assert.ok(Number.isSafeInteger(pid) && pid > 1, "escaped pid");
      try { process.kill(pid, "SIGKILL"); } catch (error) {
        // oxlint-disable-next-line no-unsafe-finally -- an unexpected kill error must fail the test
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      for (let i = 0; i < 50 && existsSync(`/proc/${pid}`); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    assert.equal(await probeHerdr(holding, "agy", env, 500), false);
    assert.equal(await probeHerdr(join(root, "absent"), "agy", env), false);
    // Ignoring SIGTERM does not leave it behind.
    const asked = performance.now();
    assert.equal(await probeHerdr(stubborn, "agy", env, 500), false);
    assert.ok(performance.now() - asked < 30_000, "killed before its own end after 60 s");
    assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" });

    const config = configSchema.parse({ herdr: { enabled: true, wrapper: through } });
    for (const [wrapper, herdrTimeoutMs, message] of [
      [holding, 500, "herdr stdio not interactive, spawning directly"],
      [dropsDepth, 20_000, "herdr changed AGENT_MCP_DEPTH, spawning directly"],
    ] as const) {
      const checks = await doctor({
        config: configSchema.parse({ herdr: { enabled: true, wrapper }, backends: { agy: { transport: "print", binary: "absent", enabled: true } } }),
        adapters: new Map([["agy", agyAdapter(config)]]), stateDir, env, herdrTimeoutMs,
      });
      assert.equal(checks.find(({ check }) => check === "herdr")?.message, message);
    }

    const capture = join(root, "capture");
    await mkdir(capture);
    const binary = await realpath(await shim("agy", ["--capture", capture, "--agy", replay]));
    const adapter = agyAdapter(configSchema.parse({ herdr: { enabled: true, wrapper: through }, backends: { agy: { transport: "print", binary, enabled: true } } }));
    const spec: RunSpec = {
      kind: "ask", cwd: root, runDir: root, prompt: "p", model: "m", timeout_s: 7, env: { PATH: env.PATH, HOME: root },
      child_mcp: "inherit", depth: 1,
    };
    const saved = { HERDR_ENV: process.env.HERDR_ENV, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    Object.assign(process.env, { HERDR_ENV: "1", XDG_STATE_HOME: env.XDG_STATE_HOME });
    const warnings = t.mock.method(process.stderr, "write", () => true);
    const run = async () => (await (await adapter.start(spec, () => {})).done).status;
    await rm(log, { force: true });
    // The recorded probe failed: spawn directly, and say so once.
    assert.equal(await run(), "succeeded");
    assert.equal(await run(), "succeeded");
    assert.equal(existsSync(log), false);
    assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]).includes("directly")).length, 1);
    warnings.mock.restore();

    await recordHerdr(stateDir, through, "agy", true);
    // Only the wrapper's own variables are passed on, and never an API key.
    Object.assign(process.env, { HERDR_TAB_ID: "tab", HERDR_OTHER: "no", HERDR_OPENAI_API_KEY: "no" });
    t.after(() => {
      for (const name of ["HERDR_TAB_ID", "HERDR_OTHER", "HERDR_OPENAI_API_KEY"]) delete process.env[name];
    });
    spec.env.X_API_KEY = "no";
    assert.equal(await run(), "succeeded");
    assert.equal(await readFile(log, "utf8"), `agy ${binary}\n`);
    const names: string[] = JSON.parse(await readFile(join(capture, "env.json"), "utf8"));
    assert.ok(names.includes("HERDR_TAB_ID"));
    assert.ok(!names.some((name) => name === "HERDR_OTHER" || name.endsWith("_API_KEY")));

    // A wrapper that has disappeared falls back to a direct spawn.
    const gone = await script("gone", 'shift\nexec "$@"');
    await recordHerdr(stateDir, gone, "agy", true);
    await rm(gone);
    const without = agyAdapter(configSchema.parse({ herdr: { enabled: true, wrapper: gone }, backends: { agy: { transport: "print", binary, enabled: true } } }));
    const fallback = t.mock.method(process.stderr, "write", () => true);
    assert.equal((await (await without.start(spec, () => {})).done).status, "succeeded");
    assert.equal((await (await without.start(spec, () => {})).done).status, "succeeded");
    const said = fallback.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("not found"));
    fallback.mock.restore();
    assert.equal(said.length, 1);
  });

test("launch wraps in the Herdr TUI and app, and keeps the terminal ID out of direct spawns", async (t) => {
  const { root, env, stateDir, script, shim } = await home(t);
  const wrapperEnv = join(root, "wrapper-env.json");
  const capture = join(root, "capture");
  await mkdir(capture);
  const binary = await shim("agy", ["--capture", capture, "--agy", replay]);
  const recordEnv = 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(Object.keys(process.env)))';
  const wrapper = await script("through",
    `${quote(process.execPath)} -e ${quote(recordEnv)} ${quote(wrapperEnv)}\nshift\nexec "$@"`);
  const config = configSchema.parse({
    herdr: { enabled: true, wrapper }, backends: { agy: { transport: "print", binary, enabled: true } },
  });
  await recordHerdr(stateDir, wrapper, "agy", true);

  const saved = {
    HERDR_ENV: process.env.HERDR_ENV, HC_TERMINAL_ID: process.env.HC_TERMINAL_ID,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
  const warnings = t.mock.method(process.stderr, "write", () => true);
  const adapter = agyAdapter(config);
  const run = async (backend = adapter) => {
    const spec: RunSpec = {
      kind: "ask", cwd: root, runDir: root, prompt: "p", model: "m", timeout_s: 7,
      env: childEnv({ ...env, HC_TERMINAL_ID: process.env.HC_TERMINAL_ID }, "agy", config, 1),
      child_mcp: "inherit", depth: 1,
    };
    assert.equal((await (await backend.start(spec, () => {})).done).status, "succeeded");
  };

  process.env.HERDR_ENV = "1";
  delete process.env.HC_TERMINAL_ID;
  await run();
  assert.ok(existsSync(wrapperEnv), "the TUI run should use the wrapper");
  await rm(wrapperEnv);

  delete process.env.HERDR_ENV;
  process.env.HC_TERMINAL_ID = "t2g";
  await run();
  assert.ok(existsSync(wrapperEnv), "the app run should use the wrapper");
  const wrapperNames: string[] = JSON.parse(await readFile(wrapperEnv, "utf8"));
  assert.ok(wrapperNames.includes("HC_TERMINAL_ID"));
  await rm(wrapperEnv);

  delete process.env.HC_TERMINAL_ID;
  await run();
  assert.equal(existsSync(wrapperEnv), false);
  process.env.HC_TERMINAL_ID = "";
  await run();
  assert.equal(existsSync(wrapperEnv), false);
  assert.equal(warnings.mock.calls.filter((call) => String(call.arguments[0]) ===
    "agent-mcp: spawning agy directly, not through herdr: not running inside herdr or the Herdr app\n").length, 1);

  process.env.HC_TERMINAL_ID = "t2g";
  await run(agyAdapter({ ...config, herdr: { ...config.herdr, enabled: false } }));
  assert.equal(existsSync(wrapperEnv), false);
  const backendNames: string[] = JSON.parse(await readFile(join(capture, "env.json"), "utf8"));
  assert.ok(!backendNames.includes("HC_TERMINAL_ID"));
});

async function installing(t: TestContext, config: object = {}) {
  const made = await home(t);
  const lines: string[] = [];
  const skills = join(made.root, "package-skills");
  await mkdir(join(skills, "agent-mcp-delegate"), { recursive: true });
  const run = async (client: "claude" | "codex" | "agy", extra: object = {}) => {
    lines.length = 0;
    await install({ client, config: configSchema.parse(config), env: made.env, skills, out: (line) => lines.push(line), ...extra });
    return lines.join("\n");
  };
  return { ...made, skills, run };
}

test("install codex writes only with --yes, keeps a backup, is idempotent and passes the depth", async (t) => {
  const { root, run, skills } = await installing(t);
  const path = join(root, ".codex", "config.toml");
  const before = 'model = "x"\napi_token = "SENTINEL-SECRET"\n';
  await mkdir(join(root, ".codex", "skills"), { recursive: true });
  await writeFile(path, before, { mode: 0o600 });

  const printed = await run("codex");
  assert.match(printed, /env_vars = \["AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"\]/);
  assert.match(printed, /\+\[mcp_servers\.agent_mcp\]/);
  assert.match(printed, /Nothing was written/);
  assert.ok(!printed.includes("SENTINEL"));
  assert.equal(await readFile(path, "utf8"), before);
  assert.deepEqual(await readdir(join(root, ".codex")), ["config.toml", "skills"]);
  assert.deepEqual(await readdir(join(root, ".codex", "skills")), []);

  await run("codex", { yes: true });
  assert.equal(await readFile(path, "utf8"), `${before}\n${codexBlock}\n`);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const backups = (await readdir(join(root, ".codex"))).filter((name) => name.endsWith(".bak"));
  assert.equal(await readFile(join(root, ".codex", backups[0]), "utf8"), before);
  assert.ok(lstatSync(join(root, ".codex", "skills", "agent-mcp-delegate")).isSymbolicLink());

  const again = await run("codex", { yes: true });
  assert.match(again, /already up to date/);
  assert.match(again, /agent-mcp-delegate: already linked/);
  assert.match(again, /agent-mcp-review: not in this package yet/);
  assert.equal((await readdir(join(root, ".codex"))).filter((name) => name.endsWith(".bak")).length, 1);
  assert.ok(existsSync(skills));

  // A table from an older version is still ours, and is left alone.
  const older = `${codexBlock.replace(/^env_vars.*$/m, 'env_vars = ["AGENT_MCP_DEPTH"]')}\n\n[other]\nkey = 1\n`;
  assert.ok(!older.includes("AGENT_MCP_CONFIG"));
  await writeFile(path, older);
  const said = await run("codex", { yes: true });
  assert.match(said, /table from an older version left unchanged; replace its env_vars line by hand/);
  assert.doesNotMatch(said, /already up to date/);
  assert.equal(await readFile(path, "utf8"), older);

  // An existing table that differs, or another spelling of it, is never rewritten.
  for (const existing of [
    '[mcp_servers.agent_mcp]\ncommand = "old"\n\n[other]\nkey = 1\n', `${codexBlock}\nenabled = false\n`,
    'mcp_servers.agent_mcp.command = "x"\n', '[mcp_servers."agent_mcp"]\n', "[mcp_servers.agent_mcp.env]\nA = \"1\"\n",
  ]) {
    await writeFile(path, existing);
    const said: string[] = [];
    await assert.rejects(run("codex", { yes: true, out: (line: string) => said.push(line) }), /agent_mcp/);
    assert.ok(said.join("\n").includes(codexBlock) && said.join("\n").includes("left unchanged"));
    assert.equal(await readFile(path, "utf8"), existing);
  }
  assert.equal((await readdir(join(root, ".codex"))).filter((name) => name.endsWith(".bak")).length, 1);
});

test("install replaces a skill link into an older Nix build of ours, and no other link", async (t) => {
  const { root, run, skills } = await installing(t);
  const directory = join(root, ".claude", "skills");
  await mkdir(directory, { recursive: true });
  const link = join(directory, "agent-mcp-delegate");
  const ours = join(skills, "agent-mcp-delegate");
  const older = "/nix/store/abc123-agent-mcp-0.0.0/lib/node_modules/x/skills/agent-mcp-delegate";
  await symlink(older, link);
  assert.match(await run("claude"), /agent-mcp-delegate: would replace /);
  assert.equal(await readlink(link), older);
  assert.match(await run("claude", { yes: true }), /agent-mcp-delegate: replaced /);
  assert.equal(await readlink(link), ours);
  assert.match(await run("claude", { yes: true }), /agent-mcp-delegate: already linked/);
  assert.deepEqual(await readdir(directory), ["agent-mcp-delegate"]);

  for (const other of [
    "/nix/store/abc123-home-manager-files/.claude/skills/agent-mcp-delegate", join(root, "agent-mcp", "skill"),
    "/nix/store/abc123-agent-mcp-0.0.0/../abc123-other/skill", "/nix/store/abc123-other/agent-mcp/skill",
  ]) {
    await rm(link);
    await symlink(other, link);
    assert.match(await run("claude", { yes: true }), /left alone/, other);
    assert.equal(await readlink(link), other);
  }
});

test("install never writes over or through an existing backup path", async (t) => {
  const { root, run } = await installing(t);
  const directory = join(root, ".codex");
  const path = join(directory, "config.toml");
  await mkdir(directory);
  await writeFile(path, "a = 1\n");
  const now = () => new Date(0);
  const backup = `${path}.1970-01-01T00-00-00-000Z.bak`;
  await writeFile(backup, "earlier");
  await assert.rejects(run("codex", { yes: true, now }), /backup path already exists/);
  assert.equal(await readFile(backup, "utf8"), "earlier");
  await rm(backup);
  const victim = join(root, "victim");
  for (const target of [victim, join(root, "dangling")]) {
    await rm(backup, { force: true });
    await writeFile(victim, "keep");
    await symlink(target, backup);
    await assert.rejects(run("codex", { yes: true, now }), /backup path already exists/);
    assert.equal(await readFile(victim, "utf8"), "keep");
  }
  assert.equal(await readFile(path, "utf8"), "a = 1\n");
  assert.equal(existsSync(join(root, "dangling")), false);
  assert.ok(!(await readdir(directory)).some((name) => name.endsWith(".tmp")));
});

test("install agy refuses unexpected shapes before writing anything", async (t) => {
  const { root, run } = await installing(t);
  const servers = join(root, ".gemini", "config", "mcp_config.json");
  const settings = join(root, ".gemini", "antigravity-cli", "settings.json");
  await mkdir(dirname(servers), { recursive: true });
  await mkdir(dirname(settings), { recursive: true });
  const refused = async (file: string, value: object) => {
    await writeFile(servers, "{}");
    await writeFile(settings, "{}");
    await writeFile(file, JSON.stringify(value));
    await assert.rejects(run("agy", { yes: true, allowTools: true }), /has an unexpected shape/);
    assert.equal(await readFile(file, "utf8"), JSON.stringify(value));
    assert.equal(await readFile(file === servers ? settings : servers, "utf8"), "{}");
  };
  for (const mcpServers of [null, [], "x", { "agent-mcp": "x" }, { "agent-mcp": { tools: [] } },
    { "agent-mcp": { tools: { run_start: 1 } } }]) {
    await refused(servers, { mcpServers });
  }
  for (const permissions of [null, [], { allow: "command(ls)" }, { allow: [1] }, { allow: {} }]) {
    await refused(settings, { permissions });
  }
});

test("install agy merges its entry, allows tools only on request and masks other values", async (t) => {
  const { root, run } = await installing(t);
  const servers = join(root, ".gemini", "config", "mcp_config.json");
  const settings = join(root, ".gemini", "antigravity-cli", "settings.json");
  await mkdir(dirname(servers), { recursive: true });
  await mkdir(dirname(settings), { recursive: true });
  const other = { command: "x", args: ["--token", "SENTINEL-ARG"], env: { A: "SENTINEL-ENV" } };
  await writeFile(servers, JSON.stringify({ mcpServers: { other } }));
  await writeFile(settings, JSON.stringify({ model: "m", permissions: { allow: ["command(ls)"] } }));

  const printed = await run("agy");
  assert.ok(!printed.includes("SENTINEL") && !printed.includes("permissions"));
  assert.match(printed, /skills skipped/);
  // Our own lines are shown; every other line of the diff is a fixed marker.
  const diff = printed.slice(printed.indexOf("@@"), printed.indexOf("\nSkills:")).trim().split("\n").slice(1);
  assert.ok(diff.some((line) => line === '+      "timeoutSeconds": 300,'));
  assert.ok(diff.filter((line) => line.startsWith(" ")).every((line) => line === " [unchanged line]"));
  assert.ok(!printed.includes('"other"'));
  await run("agy", { yes: true });
  const written = JSON.parse(await readFile(servers, "utf8")).mcpServers;
  assert.deepEqual(written.other, other);
  assert.equal(written["agent-mcp"].timeoutSeconds, 300);
  assert.deepEqual(Object.keys(written["agent-mcp"].tools),
    ["agents_list", "run_status", "run_result", "run_send", "run_cancel"]);
  assert.equal(written["agent-mcp"].tools.run_start, undefined);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).permissions.allow, ["command(ls)"]);

  await run("agy", { yes: true, allowTools: true });
  const { model, permissions } = JSON.parse(await readFile(settings, "utf8"));
  assert.equal(model, "m");
  assert.equal(permissions.allow.length, 7);
  assert.ok(permissions.allow.includes("mcp(agent-mcp/run_start)"));
  const done = await run("agy", { yes: true, allowTools: true });
  assert.equal(done.match(/already up to date/g)?.length, 2);

  await writeFile(servers, '{"SENTINEL-BROKEN');
  await assert.rejects(run("agy"), (error: Error) => !error.message.includes("SENTINEL"));
});

test("install codex refuses a root inline mcp_servers and accepts what a table can follow (#223)", async (t) => {
  const { root, run } = await installing(t);
  const path = join(root, ".codex", "config.toml");
  await mkdir(join(root, ".codex"), { recursive: true });
  for (const existing of ['mcp_servers = { docs = { command = "SENTINEL" } }\n', 'a = 1\n"mcp_servers"={}\n[other]\nb = 2\n', "  'mcp_servers' = {}\n",
    'note = """\n[context]\n"""\nmcp_servers = {}\n', "note = '''\n[context]\n'''\nmcp_servers = {}\n", '# """ [x]\nlist = [\n  ["a"],\n]\nmcp_servers = {}\n']) {
    await writeFile(path, existing);
    const said: string[] = [];
    await assert.rejects(run("codex", { yes: true, out: (line: string) => said.push(line) }), /inside it by hand/);
    const text = said.join("\n");
    assert.match(text, /left unchanged[^]*\nagent_mcp = \{ command = "agent-mcp", args = \["serve"\], tool_timeout_sec = 60, env_vars = \["AGENT_MCP_DEPTH", "AGENT_MCP_CONFIG", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME"\] \}$/);
    assert.ok(!text.includes("[mcp_servers.agent_mcp]") && !text.includes("SENTINEL"));
    assert.equal(await readFile(path, "utf8"), existing);
  }
  assert.deepEqual((await readdir(join(root, ".codex"))).filter((name) => name.endsWith(".bak")), []);
  for (const existing of ['mcp_servers.docs = { command = "x" }\n', '[profiles.a]\nmcp_servers = {}\n', '[mcp_servers]\ndocs = { command = "x" }\n',
    'note = """\nsay \\""" and\nmcp_servers = {}\n"""\n', "note = '''\nmcp_servers = {}\n'''\n", '# mcp_servers = {}\n']) {
    await writeFile(path, existing);
    await run("codex", { yes: true });
    assert.equal(await readFile(path, "utf8"), `${existing}\n${codexBlock}\n`);
    // Backup names hold the time in ms, and an existing one is refused: the next pass can be that fast.
    for (const name of await readdir(dirname(path))) if (name.endsWith(".bak")) await rm(join(dirname(path), name));
  }
});

test("install agy keeps a tool's other settings and refuses one that is no object (#223)", async (t) => {
  const { root, run } = await installing(t);
  const path = join(root, ".gemini", "config", "mcp_config.json");
  await mkdir(dirname(path), { recursive: true });
  const write = (run_status: unknown) => writeFile(path, JSON.stringify({ mcpServers: { "agent-mcp": { tools: { run_status, custom: { note: "y" } } } } }));
  await write({ note: "x", eager: false });
  await run("agy", { yes: true });
  const { tools } = JSON.parse(await readFile(path, "utf8")).mcpServers["agent-mcp"];
  assert.deepEqual([tools.run_status, tools.custom, tools.run_result], [{ note: "x", eager: true }, { note: "y" }, { eager: true }]);
  await write("x");
  const before = await readFile(path, "utf8");
  await assert.rejects(run("agy", { yes: true }));
  assert.equal(await readFile(path, "utf8"), before);
});

test("runs list refuses a state or a limit it does not know (#223)", async (t) => {
  const { root, env } = await home(t);
  const list = (...args: string[]) => exec([cli, "runs", "list", ...args], env, root);
  const [state, zero, above, one, most] = await Promise.all([
    list("--state", "bogus"), list("--limit", "0"), list("--limit", "201"), list("--limit", "1"), list("--limit", "200", "--state", "failed"),
  ]);
  for (const refused of [state, zero, above]) assert.ok(refused.code !== 0 && refused.stdout === "", refused.stderr);
  assert.match(state.stderr, /--state must be one of .*succeeded/);
  assert.match(zero.stderr + above.stderr, /--limit must be 1 to 200[^]*--limit must be 1 to 200/);
  assert.deepEqual([one.code, most.code], [0, 0], one.stderr + most.stderr);
});

/** Finished runs planted straight into the store, for the views that read it. */
async function planted(t: TestContext) {
  const made = await home(t);
  const plant = async (id: string, meta: object = {}, files: Record<string, string> = {}) => {
    const dir = join(made.stateDir, "runs", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "meta.json"), JSON.stringify({
      run_id: id, request: { backend: "codex", kind: "ask", cwd: "/elsewhere" }, state: "succeeded", created_at: 1, finished_at: 2, ...meta,
    }));
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  };
  const runs = (...args: string[]) => exec([cli, "runs", ...args], made.env, made.root);
  await mkdir(join(made.env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(made.env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({ policy: { max_result_chars: 2 } }));
  return { ...made, plant, runs };
}

test("runs result without --full stays byte for byte the same when it cuts the full answer", { timeout: 60_000 }, async (t) => {
  const { plant, runs } = await planted(t);
  await plant("long", {}, { "final.md": "LONG\n" });
  assert.deepEqual(await runs("result", "long"), {
    code: 0, stderr: "",
    stdout: '{"run_id":"long","state":"succeeded","final_text":"LO","changed_files":[],"truncated":true,'
      + '"final":"agent-mcp://runs/long/final","log":"agent-mcp://runs/long/events"}\n',
  });
});

test("runs result --full prints the full answer and drops the cut marks", { timeout: 60_000 }, async (t) => {
  const { plant, runs } = await planted(t);
  await plant("long", {}, { "final.md": "LONG\n" });
  await plant("short", {}, { "final.md": "OK" });
  const full = await runs("result", "long", "--full");
  assert.equal(full.code, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), {
    run_id: "long", state: "succeeded", final_text: "LONG\n", changed_files: [], log: "agent-mcp://runs/long/events",
  });
  assert.equal((await runs("result", "short", "--full")).stdout, (await runs("result", "short")).stdout);
  assert.equal((await runs("show", "long", "--full")).code, 2);
});

test("runs diff prints a stored diff that git apply takes, and says when there is none", { timeout: 30_000 }, async (t) => {
  const { root, env, plant, runs } = await planted(t);
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = async (args: string[], input?: string) => {
    const result = await exec(["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], env, repo, input, "git");
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  await git(["init", "-q"]);
  await writeFile(join(repo, "a.txt"), "one\n\ttwo\n");
  await git(["add", "."]);
  await git(["commit", "-qm", "x"]);
  await writeFile(join(repo, "a.txt"), "one\n\ttwo \u00e6\u001b[31m\r\n");
  const diff = await git(["diff"]);
  await git(["checkout", "-q", "."]);
  await plant("changed", {}, { "diff.patch": diff });
  await plant("same");
  const printed = await runs("diff", "changed");
  assert.deepEqual(printed, { code: 0, stdout: diff, stderr: "" });
  await git(["apply", "--check"], printed.stdout);
  for (const id of ["same", "absent", "../changed"]) {
    assert.deepEqual(await runs("diff", id), { code: 1, stdout: "", stderr: "agent-mcp runs: no stored diff\n" }, id);
  }
  assert.equal((await runs("diff")).code, 2);
});

test("a stored diff is escaped on a terminal and raw in a pipe", { timeout: 30_000 }, async (t) => {
  const { root, env, plant, runs } = await planted(t);
  const diff = "--- a/x\t\n+\u001b]0;title\u0007\tkept\u202e\u009b2J\u007f\r\n+\u00e6\n";
  await plant("hostile", {}, { "diff.patch": diff });
  assert.equal((await runs("diff", "hostile")).stdout, diff);
  const terminal = await exec(["--import=data:text/javascript,process.stdout.isTTY=true", cli, "runs", "diff", "hostile"], env, root);
  assert.deepEqual(terminal, {
    code: 0, stderr: "",
    stdout: "--- a/x\t\n+\\u001b]0;title\\u0007\tkept\\u202e\\u009b2J\\u007f\\u000d\n+\u00e6\n",
  });
});

test("runs list filters by backend, kind, age, project and missing label before the limit", { timeout: 120_000 }, async (t) => {
  const { root, stateDir, plant, runs } = await planted(t);
  const now = Date.now();
  const project = join(root, "project");
  await mkdir(join(project, "sub"), { recursive: true });
  await mkdir(join(stateDir, "worktrees"), { recursive: true });
  const real = await realpath(project);
  const routed = { rung: "r1", work_class: "bugfix", created_at: now - 3 * 3_600_000, started_at: now - 3 * 3_600_000 };
  const at = (cwd: string) => ({ request: { backend: "codex", kind: "ask", cwd } });
  // Newer than every match below, and more than the largest --limit.
  await Promise.all(Array.from({ length: 201 }, (_, i) => plant(`new-${i}`, { created_at: now - i })));
  await plant("old", { ...routed, created_at: now - 10 * 86_400_000, request: { backend: "agy", kind: "review", cwd: "/elsewhere" } });
  await plant("open", routed);
  await plant("labelled", { ...routed, label: { outcome: "pass", at: now } });
  await plant("refused", { ...routed, state: "failed", refused: true });
  await plant("unstarted", { ...routed, state: "timed_out", started_at: undefined });
  await plant("running", { ...routed, state: "running", finished_at: undefined, owner: { pid: process.pid, ...processIdentity(process.pid) } });
  await plant("inside", { created_at: now - 5 * 86_400_000, ...at(join(real, "sub")) });
  await plant("beside", { created_at: now - 5 * 86_400_000, ...at(`${real}-other`) });
  await plant("made", { created_at: now - 6 * 86_400_000, worktree: { path: "/wt", branch: "b" }, ...at("/wt") });
  await writeFile(join(stateDir, "worktrees", "made.json"), JSON.stringify({ common_dir: join(real, ".git") }));
  // A chained review and a routed retry work in a worktree another run created.
  await writeFile(join(stateDir, "worktrees", "maker.json"), JSON.stringify({ common_dir: join(real, ".git"), path: "/wt2" }));
  await plant("chained", { created_at: now - 7 * 86_400_000, review_of: "maker", ...at("/wt2") });
  await plant("retry", { ...routed, created_at: now - 8 * 86_400_000, escalated_from: "maker", ...at("/wt2/sub") });

  const ids = async (...args: string[]) => {
    const result = await runs("list", ...args);
    assert.deepEqual([result.code, result.stderr], [0, ""], args.join(" "));
    return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line).run_id as string);
  };
  assert.deepEqual(await ids("--backend", "agy"), ["old"], "older than the newest 200");
  assert.deepEqual(await ids("--kind", "review"), ["old"]);
  assert.deepEqual(await ids("--project", project), ["inside", "made", "chained", "retry"]);
  assert.deepEqual(await ids("--project", project, "--unlabelled"), ["retry"]);
  assert.deepEqual(await ids("--project", "project"), ["inside", "made", "chained", "retry"], "relative to the current folder");
  assert.deepEqual(await ids("--unlabelled"), ["open", "retry", "old"]);
  assert.deepEqual(await ids("--unlabelled", "--limit", "1"), ["open"]);
  assert.deepEqual(await ids("--unlabelled", "--since", "24h"), ["open"]);
  assert.deepEqual(await ids("--unlabelled", "--since", new Date(now - 11 * 86_400_000).toISOString()), ["open", "retry", "old"]);
  assert.deepEqual(await ids("--since", "7d", "--state", "failed"), ["refused"]);
  assert.equal((await ids("--since", "60m", "--limit", "200")).length, 200);

  for (const [args, message] of [
    [["--backend", "nope"], /--backend is not a backend/], [["--kind", "nope"], /--kind is not a run kind/],
    [["--since", "24x"], /--since must be an ISO 8601 UTC timestamp ending in Z, or an age such as 24h/],
    [["--project", join(root, "absent")], /--project must be an existing directory/],
  ] as const) {
    const refused = await runs("list", ...args);
    assert.deepEqual([refused.code, refused.stdout], [2, ""], args.join(" "));
    assert.match(refused.stderr, message);
  }

  // One damaged worktree record leaves out its own run only, and says so.
  await writeFile(join(stateDir, "worktrees", "made.json"), "{SENTINEL");
  const damaged = await runs("list", "--project", project);
  assert.deepEqual([damaged.code, damaged.stderr], [0, "agent-mcp runs list: left out made: its worktree record is unreadable\n"]);
  assert.deepEqual(damaged.stdout.trim().split("\n").map((line) => JSON.parse(line).run_id), ["inside", "chained", "retry"]);
  assert.deepEqual(await ids("--project", project, "--unlabelled"), ["retry"], "a run another filter leaves out is not named");
  for (const other of [["--backend", "agy"], ["--kind", "review"], ["--state", "failed"], ["--since", "24h"]]) {
    assert.deepEqual(await ids("--project", project, ...other), [], `not named either: ${other.join(" ")}`);
  }
});

test("runs report takes an age for --since and --until", { timeout: 30_000 }, async (t) => {
  const { plant, runs } = await planted(t);
  const now = Date.now();
  await plant("recent", { model: "m", finished_at: now - 3_600_000 });
  await plant("older", { model: "m", finished_at: now - 3 * 86_400_000 });
  const count = async (...args: string[]) => {
    const { code, stdout, stderr } = await runs("report", ...args);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout).groups.reduce((sum: number, group: { runs: number }) => sum + group.runs, 0);
  };
  assert.equal(await count("--since", "24h"), 1);
  assert.equal(await count("--since", "7d"), 2);
  assert.equal(await count("--since", "7d", "--until", "1d"), 1);
  for (const bad of ["24x", "h", "-1h", "1.5h", "99999999999d"]) {
    const refused = await runs("report", `--since=${bad}`);
    assert.equal(refused.code, 2, bad);
    assert.match(refused.stderr, /--since must be an ISO 8601 UTC timestamp ending in Z, or an age such as 24h/);
  }
});

test("config preview blames an invalid configuration, not the patch (#223)", async (t) => {
  const { root, env, target, original } = await configHome(t);
  const patch = join(root, "patch.json");
  const overlay = join(root, "overlay.json");
  const preview = async (base: string, change: object, over?: string) => {
    await writeFile(target, base);
    await writeFile(patch, JSON.stringify(change));
    if (over !== undefined) await writeFile(overlay, over);
    const result = await exec([cli, "config", "preview", patch], { ...env, ...(over !== undefined && { AGENT_MCP_CONFIG: overlay }) }, root);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL/);
    return JSON.parse(result.stdout);
  };
  const good = { policy: { max_depth: 1 } };
  assert.deepEqual(await preview('{ "SENTINEL": ', good), { reason: "invalid_config", target });
  assert.deepEqual(await preview('{ "policy": { "max_depth": "SENTINEL" } }', good), { reason: "invalid_config", target });
  // The overlay and the patch both hide the base's error, but the server would still refuse the base.
  assert.deepEqual(await preview('{ "policy": { "max_depth": "SENTINEL" } }', good, JSON.stringify(good)), { reason: "invalid_config", target });
  assert.deepEqual(await preview(original, good, "{ SENTINEL"), { reason: "invalid_config", target: overlay });
  assert.deepEqual(await preview(original, good, '{ "policy": { "max_depth": "SENTINEL" } }'), { reason: "invalid_config", target: overlay });
  assert.deepEqual(await preview(original, { policy: { max_depth: "deep" } }), { reason: "invalid_patch" });
});

test("install agy removes eager from run_start in place and leaves a clean entry alone (#112)", async (t) => {
  const { root, run } = await installing(t);
  const dir = join(root, ".gemini", "config");
  const servers = join(dir, "mcp_config.json");
  await mkdir(dir, { recursive: true });
  const eager = { eager: true };
  const entry = (tools: object) => ({ mcpServers: { "agent-mcp": { command: "agent-mcp", args: ["serve"], timeoutSeconds: 300, tools } } });
  const toolsOf = async () => JSON.parse(await readFile(servers, "utf8")).mcpServers["agent-mcp"].tools;

  // a. The entry an older install wrote: run_start goes, the other five stay.
  await writeFile(servers, JSON.stringify(entry({ agents_list: eager, run_start: eager, run_status: eager,
    run_result: eager, run_send: eager, run_cancel: eager })));
  // Fixed, distinct times: each write keeps a backup named by its time.
  await run("agy", { yes: true, now: () => new Date(1_000) });
  assert.deepEqual(await toolsOf(), { agents_list: eager, run_status: eager, run_result: eager, run_send: eager, run_cancel: eager });
  assert.deepEqual(Object.keys(await toolsOf()), ["agents_list", "run_status", "run_result", "run_send", "run_cancel"]);

  // b. Other settings on run_start stay, at the same key position; another tool's entry is kept.
  await writeFile(servers, JSON.stringify(entry({ agents_list: eager, run_start: { eager: true, note: "x" }, custom: eager })));
  await run("agy", { yes: true, now: () => new Date(2_000) });
  const kept = await toolsOf();
  assert.deepEqual(Object.keys(kept), ["agents_list", "run_start", "custom", "run_status", "run_result", "run_send", "run_cancel"]);
  assert.deepEqual(kept.run_start, { note: "x" });
  assert.deepEqual(kept.custom, eager);

  // c. An entry already in the new shape is not rewritten on the first run.
  const clean = JSON.stringify(entry({ agents_list: eager, run_start: { note: "x" }, run_status: eager,
    run_result: eager, run_send: eager, run_cancel: eager }), null, 2) + "\n";
  await writeFile(servers, clean);
  for (const name of await readdir(dir)) if (name.endsWith(".bak")) await rm(join(dir, name));
  assert.match(await run("agy", { yes: true }), /already up to date/);
  assert.equal(await readFile(servers, "utf8"), clean);
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".bak")), []);
});

test("install claude only prints the command; protected and Nix-managed targets are refused", async (t) => {
  const protectedDir = await mkdtemp(join(tmpdir(), "agent-mcp-protected-"));
  t.after(() => rm(protectedDir, { recursive: true, force: true }));
  const { root, run } = await installing(t, { policy: { protected_paths: [protectedDir] } });
  assert.match(await run("claude", { yes: true }), /claude mcp add --scope user agent-mcp -- agent-mcp serve/);
  assert.deepEqual(await readdir(root), ["package-skills"]);

  await mkdir(join(root, ".codex"));
  for (const target of [join(protectedDir, "config.toml"), join(root, ".config", "nixos", "config.toml"), "/nix/store/x"]) {
    await rm(join(root, ".codex", "config.toml"), { force: true });
    await symlink(target, join(root, ".codex", "config.toml"));
    await assert.rejects(run("codex", { yes: true }), /Home Manager/, target);
  }
  assert.deepEqual(await readdir(protectedDir), []);

  // A protected root of "/" covers everything.
  const all = await installing(t, { policy: { protected_paths: ["/"] } });
  await mkdir(join(all.root, ".codex"));
  await assert.rejects(all.run("codex", { yes: true }), /Home Manager/);
  assert.deepEqual(await readdir(join(all.root, ".codex")), []);
});

test("the unified diff is a single valid hunk", () => {
  assert.equal(unifiedDiff("f", "a\nb\nc\nd\ne\n", "a\nb\nc\nX\ne\n"),
    "--- f\n+++ f\n@@ -1,5 +1,5 @@\n a\n b\n c\n-d\n+X\n e");
  assert.equal(unifiedDiff("f", "", "a\n"), "--- f\n+++ f\n@@ -0,0 +1,1 @@\n+a");
  assert.equal(unifiedDiff("f", "a\n", "a\n"), "");
});

test("run prints one JSON line and exits by the verdict; runs list and show never print the prompt",
  { timeout: 60_000 }, async (t) => {
    const { root, env, script } = await home(t);
    const failing = join(root, "failing.ndjson");
    await writeFile(failing, JSON.stringify({ event: "result", result: { status: "ERROR", response: "" } }));
    const config = async (trace: string) => {
      const binary = await script("agy", `[ "$1" = --version ] && { echo 1.5.18; exit 0; }
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(["--agy", trace]))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
      await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
      await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
        backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { skills: ["probe"], agy: { model: "m" } } },
        skills: { folders: [join(root, "skills")] },
      }));
    };
    await mkdir(join(root, "skills", "probe"), { recursive: true });
    await writeFile(join(root, "skills", "probe", "SKILL.md"), "probe");
    const ask = ["run", "--backend", "agy", "--kind", "ask", "--prompt", "SENTINEL-PROMPT", "--cwd", root];
    const line = (text: string) => {
      assert.equal(text.trimEnd().split("\n").length, 1, text);
      return JSON.parse(text);
    };

    await config(replay);
    const labels = { tier: "economy.v1_test-1", escalated_from: "missing-parent_1" };
    const passed = await exec([cli, ...ask, "--tier", labels.tier, "--escalated-from", labels.escalated_from, "--skill", "probe"], env, root);
    assert.equal(passed.code, 0, passed.stderr);
    const output = line(passed.stdout);
    assert.deepEqual([output.state, output.verdict.status, output.changed_files], ["succeeded", "succeeded", []]);
    assert.ok(output.run_id && output.session_id);

    await config(failing);
    const failed = await exec([cli, ...ask], env, root);
    assert.equal(failed.code, 1);
    assert.equal(line(failed.stdout).state, "failed");
    // The cwd now resolves before the timeout is checked (#38), so it must exist.
    await mkdir(join(root, "relative-is-resolved"));
    const refused = await exec([cli, ...ask.slice(0, -1), "relative-is-resolved", "--timeout-s", "999999"], env, root);
    const refusal = line(refused.stdout);
    assert.ok(refusal.run_id);
    assert.deepEqual([refused.code, refusal.state, refusal.reason], [1, "failed", "invalid_timeout"]);
    for (const [field, invalid] of [["tier", ["--tier", "bad/label"]], ["escalated_from", ["--escalated-from", "../previous"]]] as const) {
      const rejected = await exec([cli, ...ask, ...invalid], env, root);
      assert.deepEqual([rejected.code, line(rejected.stdout)], [1, { state: "failed", reason: "invalid_request", field }]);
    }

    const listed = await exec([cli, "runs"], env, root);
    const runs = listed.stdout.trimEnd().split("\n").map(line);
    assert.equal(runs.length, 3);
    assert.equal(runs.find((run) => run.run_id === refusal.run_id)?.refused, true);
    const summary = line((await exec([cli, "runs", "list", "--state", "succeeded", "--limit", "5"], env, root)).stdout);
    assert.equal(summary.run_id, output.run_id);
    const shown = await exec([cli, "runs", "show", output.run_id], env, root);
    const details = line(shown.stdout);
    assert.equal(details.run_id, output.run_id);
    assert.equal(details.verdict.status, "succeeded");
    assert.ok(!Object.hasOwn(details, "final_text"));
    assert.deepEqual(details.skills.map(({ name, bytes }: { name: string; bytes: number }) => [name, bytes]), [["probe", 5]]);
    for (const run of [summary, details]) {
      assert.equal(run.model, "m");
      assert.deepEqual({ tier: run.tier, escalated_from: run.escalated_from }, labels);
      assert.ok(!Object.hasOwn(run, "retried"));
    }
    assert.ok(!(listed.stdout + shown.stdout).includes("SENTINEL-PROMPT"));
    assert.equal((await exec([cli, "runs", "show", "missing"], env, root)).code, 1);

    const before = Date.now();
    const reported = await exec([cli, "runs", "report", "--since", "2000-01-01T00:00:00Z"], env, root);
    assert.equal(reported.code, 0, reported.stderr);
    const report = line(reported.stdout);
    assert.equal(report.since, "2000-01-01T00:00:00.000Z");
    assert.ok(Date.parse(report.until) >= before && Date.parse(report.until) <= Date.now());
    assert.deepEqual(report.groups.map(({ backend, model, tier, runs, passed, escalations }: Record<string, unknown>) =>
      [backend, model, tier, runs, passed, escalations]), [
      ["agy", "m", null, 1, 0, 0], ["agy", "m", labels.tier, 1, 1, 1],
    ]);
    assert.deepEqual(report.groups[1].tokens, {
      input_tokens: { sum: 28696, observed_runs: 1 },
      output_tokens: { sum: 77, observed_runs: 1 },
      total_tokens: { sum: 28773, observed_runs: 1 },
      cached_input_tokens: { sum: null, observed_runs: 0 },
    });
    assert.ok(!reported.stdout.includes("SENTINEL-PROMPT"));
  });

test("runs why shows a record, paged diagnostics and matching entries from both logs", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const id = "d8536527-9ff3-4b65-88ea-d3f398f8ab3b";
  const dir = join(stateDir, "runs", id);
  const at = Date.parse("2026-12-09T00:00:00Z");
  const unsafe = "\u001b\u0085\u202e\n";
  const escaped = "\\u001b\\u0085\\u202e\\n";
  const lines = (entries: object[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  await mkdir(dir, { recursive: true });
  await Promise.all([
    writeFile(join(dir, "meta.json"), JSON.stringify({
      run_id: id, request: { backend: "agy", kind: "ask", prompt: "SENTINEL-PROMPT" },
      state: "failed", reason: "backend_error", created_at: at, finished_at: at,
      result: { changed_files: [], error: "auth_required", hint: "sign in again" },
    })),
    writeFile(join(dir, "final.md"), "SENTINEL-FINAL"),
    writeFile(join(dir, "events.ndjson"), lines([
      { t: at, type: "error", text: `backend failed${unsafe}` },
      ...Array.from({ length: 500 }, () => ({ t: at, type: "message", text: "SENTINEL-MESSAGE" })),
      { t: at + 1, type: "warning", text: "after first page" },
    ])),
    writeFile(join(stateDir, "debug.log.1"), lines([
      { t: at + 2, site: "adapter", run_id: id, error: `rotated entry${unsafe}` },
    ]), { mode: 0o600 }),
    writeFile(join(stateDir, "debug.log"), lines([
      { t: at + 3, site: `meta_write${unsafe}`, run_id: id, error: "current entry" },
      { t: at + 4, site: "adapter", run_id: "other-run", error: "SENTINEL-OTHER" },
    ]), { mode: 0o600 }),
  ]);

  const why = () => exec([cli, "runs", "why", id], env, root);
  const diagnostics = [
    `2026-12-09T00:00:00.000Z error: backend failed${escaped}`,
    "2026-12-09T00:00:00.001Z warning: after first page",
    `2026-12-09T00:00:00.002Z adapter run_id=${id}: rotated entry${escaped}`,
    `2026-12-09T00:00:00.003Z meta_write${escaped} run_id=${id}: current entry`,
    "",
  ];
  assert.deepEqual(await why(), {
    code: 0, stdout: ["state: failed  reason: backend_error  error: auth_required  hint: sign in again", ...diagnostics].join("\n"),
    stderr: "",
  });

  await rm(join(dir, "final.md"));
  await mkdir(join(dir, "final.md"));
  assert.deepEqual(await why(), {
    code: 0, stdout: ["state: failed  reason: backend_error", ...diagnostics].join("\n"), stderr: "",
  });
});

test("the first runs show and runs list see an orphan without an active marker as failed",
  { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
    const id = "d8536527-9ff3-4b65-88ea-d3f398f8ab3b";
    const orphaned = async () => {
      const made = await home(t);
      await mkdir(join(made.stateDir, "runs", id), { recursive: true });
      await writeFile(join(made.stateDir, "runs", id, "meta.json"), JSON.stringify({
        run_id: id, request: { backend: "agy", kind: "ask" }, state: "running", created_at: Date.now(),
        owner: { pid: 2 ** 22 - 3, start_time: "1" },
      }));
      return made;
    };
    const shown = await orphaned();
    const { code, stdout, stderr } = await exec([cli, "runs", "show", id], shown.env, shown.root);
    assert.equal(code, 0, stderr);
    const record = JSON.parse(stdout);
    assert.deepEqual([record.state, record.reason], ["failed", "server_exited"]);
    const listed = await orphaned();
    assert.deepEqual(await exec([cli, "runs", "list", "--state", "running"], listed.env, listed.root),
      { code: 0, stdout: "", stderr: "" });
  });

test("runs why prints an error event at line 1200 and skips a damaged line", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const id = "d8536527-9ff3-4b65-88ea-d3f398f8ab3b";
  const dir = join(stateDir, "runs", id);
  const at = Date.parse("2026-12-09T00:00:00Z");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "meta.json"), JSON.stringify({
    run_id: id, request: { backend: "agy", kind: "ask" }, state: "failed", reason: "backend_error", created_at: at, finished_at: at,
  }));
  const message = JSON.stringify({ t: at, type: "message", text: "SENTINEL-MESSAGE" });
  await writeFile(join(dir, "events.ndjson"), [
    "{damaged", ...Array<string>(1198).fill(message), JSON.stringify({ t: at, type: "error", text: "late" }), "",
  ].join("\n"));
  assert.deepEqual(await exec([cli, "runs", "why", id], env, root), {
    code: 0, stdout: "state: failed  reason: backend_error\n2026-12-09T00:00:00.000Z error: late\n", stderr: "",
  });
});

test("runs why reads debug-only refusals and the latest entries without creating a run store", { timeout: 60_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const why = (...args: string[]) => exec([cli, "runs", "why", ...args], env, root);
  await mkdir(stateDir, { recursive: true });
  const missing = { code: 1, stdout: "", stderr: "no record and no debug entries for this run\n" };
  assert.deepEqual(await why("unknown"), missing);
  assert.deepEqual(await why("--last"), { code: 0, stdout: "", stderr: "" });

  const at = Date.parse("2026-12-09T00:00:00Z");
  const entries = Array.from({ length: 12 }, (_, i) => ({
    t: at + i, site: "admission", run_id: i === 11 ? "refused" : undefined, error: `entry ${i}`,
  }));
  const writeEntries = (name: string, items: typeof entries) => writeFile(join(stateDir, name),
    items.map((entry) => JSON.stringify(entry) + "\n").join(""), { mode: 0o600 });
  await Promise.all([
    writeEntries("debug.log.1", entries.slice(0, 9)),
    writeEntries("debug.log", entries.slice(9)),
  ]);
  const output = entries.reverse().map(({ t, site, run_id, error }) =>
    `${new Date(t).toISOString()} ${site}${run_id ? ` run_id=${run_id}` : ""}: ${error}\n`);
  assert.deepEqual(await why("refused"), { code: 0, stdout: output[0], stderr: "" });
  assert.deepEqual(await why("--last"), { code: 0, stdout: output.slice(0, 10).join(""), stderr: "" });
  assert.deepEqual(await why("--last", "2"), { code: 0, stdout: output.slice(0, 2).join(""), stderr: "" });
  assert.deepEqual(await why("unknown"), missing);
  for (const args of [["refused", "--last"], ["2", "--last"], ["--last", "refused"], ["--last", "2.5"]]) {
    const invalid = await why(...args);
    assert.equal(invalid.code, 2, invalid.stderr);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /^agent-mcp runs:/);
  }
  assert.ok(!existsSync(join(stateDir, "runs")), "why must not create the store");
});

test("runs prune lists the claims it leaves in place under one heading, before the token (#183)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const prune = (...args: string[]) => exec([cli, "runs", "prune", ...args], env, root);
  const old = Date.now() - 60 * 86_400_000;
  await mkdir(join(stateDir, "runs", "done"), { recursive: true });
  await writeFile(join(stateDir, "runs", "done", "meta.json"), JSON.stringify({ run_id: "done", state: "succeeded", created_at: old, finished_at: old }));
  const claims = [`.pruning-a-${randomUUID()}`, `.pruning-b-${randomUUID()}`].sort();
  for (const claim of claims) await mkdir(join(stateDir, "runs", claim));
  const preview = await prune();
  assert.equal(preview.code, 0, preview.stderr);
  const lines = claims.map((claim) => `  ${join(stateDir, "runs", claim)} (older claim without owner record)\n`);
  assert.match(preview.stdout, new RegExp(`^would prune run done \\(finished .*Z\\)\nwould prune 1 runs, 0 batches, 0 previews\nleft in place:\n${
    lines.map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")}token \\S+ \\(valid 10 minutes\\)\n`));
  for (const claim of claims) assert.ok(existsSync(join(stateDir, "runs", claim)), "a preview keeps every claim");
});

test("runs prune previews with a token, removes only on --confirm, and never touches an orphaned record (#178)", { timeout: 60_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const prune = (...args: string[]) => exec([cli, "runs", "prune", ...args], env, root);
  assert.equal((await prune("--dry-run")).stdout, "would prune 0 runs, 0 batches, 0 previews\n");
  assert.equal((await prune()).stdout, "would prune 0 runs, 0 batches, 0 previews\n");
  assert.ok(!existsSync(join(stateDir, "runs")), "a preview must not create the store");
  assert.ok(!existsSync(join(stateDir, "cleanup-previews")), "an empty preview writes no token");
  const unknown = await prune("--confirm", randomUUID());
  assert.deepEqual([unknown.code, unknown.stderr],
    [1, "agent-mcp runs prune: token unknown, used or expired; nothing was removed\n"]);
  assert.ok(!existsSync(join(stateDir, "runs")), "a confirm must not create the store");
  const old = Date.now() - 60 * 86_400_000;
  const plant = async (id: string, meta: object) => {
    await mkdir(join(stateDir, "runs", id), { recursive: true });
    await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({ run_id: id, created_at: old, ...meta }));
  };
  await plant("orphan", { state: "running", owner: { pid: 999_999_999, start_time: 1, boot_id: "gone" }, server_id: "dead" });
  await plant("done", { state: "succeeded", finished_at: old });
  const patchDir = join(stateDir, "worktree-patches", `confirm-${randomUUID()}`, "done-run");
  await mkdir(patchDir, { recursive: true });
  await writeFile(join(patchDir, "staged.patch"), "saved");
  const orphan = await readFile(join(stateDir, "runs", "orphan", "meta.json"), "utf8");
  const preview = await prune("--dry-run");
  const token = /^agent-mcp runs prune --confirm ([0-9a-f-]{36})$/m.exec(preview.stdout)?.[1];
  assert.ok(token, preview.stdout);
  assert.match(preview.stdout, /^would prune run done \(finished .*Z\)\nwould prune 1 runs, 0 batches, 0 previews\ntoken \S+ \(valid 10 minutes\)\n/);
  assert.ok(existsSync(join(stateDir, "runs", "done")), "a preview removes nothing");
  assert.equal(await readFile(join(stateDir, "runs", "orphan", "meta.json"), "utf8"), orphan);

  // A run that becomes old after the preview is not in the token, so it stays.
  await plant("later", { state: "succeeded", finished_at: old });
  assert.equal((await prune("--confirm", token, "--dry-run")).code, 2);
  const confirmed = await prune("--confirm", token);
  assert.equal(confirmed.code, 0, confirmed.stderr);
  assert.equal(await readFile(join(patchDir, "staged.patch"), "utf8"), "saved");
  assert.equal(confirmed.stdout, "pruned 1 runs, 0 batches, 0 previews\n");
  assert.ok(!existsSync(join(stateDir, "runs", "done")));
  assert.ok(existsSync(join(stateDir, "runs", "later")), "only listed runs are removed");
  assert.equal(await readFile(join(stateDir, "runs", "orphan", "meta.json"), "utf8"), orphan);

  const reused = await prune("--confirm", token);
  assert.deepEqual([reused.code, reused.stdout, reused.stderr],
    [1, "", "agent-mcp runs prune: token unknown, used or expired; nothing was removed\n"]);
  assert.ok(existsSync(join(stateDir, "runs", "later")));

  // A listed run that changed since the preview refuses the whole confirm.
  const second = /--confirm (\S+)$/m.exec((await prune()).stdout)?.[1];
  assert.ok(second);
  await writeFile(join(stateDir, "runs", "later", "meta.json"),
    JSON.stringify({ run_id: "later", created_at: old, state: "succeeded", finished_at: old + 1 }));
  const refused = await prune("--confirm", second);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^agent-mcp runs prune: later: run timestamp changed; nothing was removed\n$/);
  assert.ok(existsSync(join(stateDir, "runs", "later")));
  assert.equal((await exec([cli, "runs", "nope"], env, root)).code, 2);
});

test("runs report validates UTC bounds and fails without totals when the store cannot be scanned",
  { timeout: 60_000 }, async (t) => {
    const { root, env, stateDir } = await home(t);
    const report = (...args: string[]) => exec([cli, "runs", "report", ...args], env, root);
    const since = "2026-11-01T00:00:00Z";
    const until = "2026-11-01T00:00:00.12Z";
    for (const args of [
      [], ["--since", "2026-11-01T00:00:00"], ["--since", "2026-11-01T00:00:00+00:00"],
      ["--since", "2026-02-30T00:00:00Z"], ["--since", "2026-11-01T00:00:00.1234Z"],
      ["--since", since, "--until", "2026-11-01T00:00:00.0Z"],
      ["--since", until, "--until", since], ["--since", since, "--until", "2026-11-01T24:00:00Z"],
    ]) {
      const result = await report(...args);
      assert.equal(result.code, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^agent-mcp runs:/);
    }

    const metaPath = async (id: string) => {
      const dir = join(stateDir, "runs", id);
      await mkdir(dir, { recursive: true });
      return join(dir, "meta.json");
    };
    const orphanPath = await metaPath("orphan");
    const orphan = { run_id: "orphan", state: "running", owner: { pid: process.pid, start_time: "0" } };
    await writeFile(orphanPath, JSON.stringify(orphan));
    const empty = await report("--since", "2026-11-01T00:00:00.0Z", "--until", until);
    assert.equal(empty.code, 0, empty.stderr);
    assert.equal(empty.stdout, '{"since":"2026-11-01T00:00:00.000Z","until":"2026-11-01T00:00:00.120Z","groups":[]}\n');
    assert.deepEqual(JSON.parse(await readFile(orphanPath, "utf8")), orphan);

    const record = {
      state: "succeeded", request: { backend: "agy" }, model: "fake-model", finished_at: Date.parse(since),
      result: { structured_output: "SENTINEL-ACCOUNT@example.invalid" },
    };
    await writeFile(await metaPath("valid"), JSON.stringify({ ...record, run_id: "valid" }));
    const broken = await metaPath("broken");
    await writeFile(broken, '{"SENTINEL-ACCOUNT":');
    const partial = await report("--since", since, "--until", until);
    assert.deepEqual([partial.code, partial.stderr], [0, ""], "an unreadable record is left out (#224)");
    assert.deepEqual(JSON.parse(partial.stdout).groups.map((group: { runs: number }) => group.runs), [1]);
    assert.ok(!partial.stdout.includes("SENTINEL"));
    await writeFile(broken, JSON.stringify({ ...record, run_id: "broken", finished_at: "SENTINEL-TIME" }));
    assert.deepEqual(await report("--since", since, "--until", until), {
      code: 1, stdout: "", stderr: "agent-mcp runs report: could not read the run store\n",
    });
    const config = join(root, "broken-config.json");
    await writeFile(config, '{"SENTINEL-ACCOUNT":');
    const invalidConfig = await exec([cli, "runs", "report", "--since", since, "--until", until],
      { ...env, AGENT_MCP_CONFIG: config }, root);
    assert.equal(invalidConfig.code, 1);
    assert.equal(invalidConfig.stdout, "");
    assert.equal(invalidConfig.stderr, "agent-mcp runs: the overlay file is invalid or unreadable\n");
  });

test("Ctrl-C cancels the run", { timeout: 30_000 }, async (t) => {
  const { root, env, script } = await home(t);
  const capture = join(root, "capture");
  await mkdir(capture);
  const binary = await script("agy", `[ "$1" = --version ] && { echo 1.5.18; exit 0; }
[ "$1" = usage ] && exit 1
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(["--capture", capture, "--sleep", "60000"]))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
  }));
  const child = execFile(process.execPath,
    [cli, "run", "--backend", "agy", "--kind", "ask", "--prompt", "p", "--cwd", root], { env });
  t.after(() => { child.kill("SIGKILL"); });
  let stdout = "";
  child.stdout!.on("data", (chunk) => { stdout += chunk; });
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  while (!existsSync(join(capture, "spawns"))) await new Promise((resolve) => setTimeout(resolve, 25));
  child.kill("SIGINT");
  assert.equal(await closed, 1);
  assert.equal(JSON.parse(stdout).state, "cancelled");
});

test("runs --follow into a closed pipe exits 0 and says nothing", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const id = randomUUID();
  const run = join(stateDir, "runs", id);
  await mkdir(run, { recursive: true });
  await mkdir(join(stateDir, "active"), { recursive: true });
  await writeFile(join(stateDir, "active", id), "");
  await writeFile(join(run, "meta.json"), JSON.stringify({
    run_id: id, state: "running", created_at: Date.now(), request: { backend: "agy", kind: "ask" },
    owner: { pid: process.pid, start_time: processIdentity(process.pid)?.start_time ?? null },
  }));
  const code = join(root, "code");
  const done = exec(["-c", `{ timeout 10 ${quote(process.execPath)} ${quote(cli)} runs --follow; echo $? > ${quote(code)}; } | head -n 1`],
    env, root, undefined, "sh");
  // Only a later line meets the closed pipe.
  const more = setInterval(() => appendFileSync(join(run, "events.ndjson"), '{"t":1,"type":"tool_call"}\n'), 100);
  // Not in t.after: the folder is removed before that would run (#255).
  const result = await done.finally(() => clearInterval(more));
  assert.equal(result.stderr, "");
  assert.equal(readFileSync(code, "utf8"), "0\n");
});

for (const [when, wait, sleepMs, expected] of [
  ["while it runs", "0", 60_000, { state: "failed", reason: "run_not_found" }],
  // Its end is then known from memory only.
  ["before it ended", "10", 0, { state: "failed", reason: "run_store_failed", changed_files: [] }],
] as const) test(`run ends when its record vanished ${when}`, { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir, script } = await home(t);
  const capture = join(root, "capture");
  await mkdir(capture);
  const binary = await script("agy", `[ "$1" = --version ] && { echo 1.5.18; exit 0; }
[ "$1" = usage ] && exit 1
${sleepMs ? "" : `: > ${quote(join(capture, "spawns"))}; sleep 3; exit 0`}
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(["--capture", capture, "--sleep", String(sleepMs)]))}
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
  }));
  const child = execFile(process.execPath, [cli, "run", "--backend", "agy", "--kind", "ask", "--prompt", "p", "--cwd", root, "--wait-s", wait], { env });
  t.after(() => { child.kill("SIGKILL"); });
  let stdout = "";
  child.stdout!.on("data", (chunk) => { stdout += chunk; });
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  while (!existsSync(join(capture, "spawns"))) await new Promise((resolve) => setTimeout(resolve, 25));
  const [id] = await readdir(join(stateDir, "runs"));
  await rm(join(stateDir, "runs", id), { recursive: true, force: true, maxRetries: 3 });
  const slow = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const code = await closed;
  clearTimeout(slow);
  assert.equal(code, 1);
  const { verdict: _, error: _error, ...line } = JSON.parse(stdout);
  assert.deepEqual(line, { run_id: id, ...expected });
});

test("install agy --allow-tools checks every target folder before the first write", async (t) => {
  const { root, run } = await installing(t);
  const servers = join(root, ".gemini", "config", "mcp_config.json");
  await mkdir(dirname(servers), { recursive: true });
  // The preview does not check folders.
  assert.match(await run("agy", { allowTools: true }), /Nothing was written/);
  await assert.rejects(run("agy", { allowTools: true, yes: true }), /antigravity-cli does not exist/);
  assert.equal(existsSync(servers), false);
});

test("install reports a skill it may not link as skipped and still writes the config", async (t) => {
  const protectedDir = await mkdtemp(join(tmpdir(), "agent-mcp-protected-"));
  t.after(() => rm(protectedDir, { recursive: true, force: true }));
  const { root, run } = await installing(t, { policy: { protected_paths: [protectedDir] } });
  await mkdir(join(root, ".codex"));
  await symlink(protectedDir, join(root, ".codex", "skills"));
  const printed = await run("codex", { yes: true });
  assert.match(printed, /agent-mcp-delegate: skipped \(protected or managed by Nix\)/);
  assert.equal(await readFile(join(root, ".codex", "config.toml"), "utf8"), `${codexBlock}\n`);
  assert.deepEqual(await readdir(protectedDir), []);
});

test("worktree clean previews with a token, drops a stale record only on --confirm, and refuses an unknown action (#178)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const clean = (...args: string[]) => exec([cli, "worktree", ...args], env, root);
  assert.equal((await clean("clean", "--dry-run")).stdout, "would remove 0 worktrees\n");
  assert.equal((await clean("clean")).stdout, "would remove 0 worktrees\n");
  assert.ok(!existsSync(join(stateDir, "worktrees")), "clean never creates the record store");
  assert.ok(!existsSync(join(stateDir, "cleanup-previews")), "an empty preview writes no token");

  // A record whose worktree and repository are both gone is dropped, but only through the token.
  const id = randomUUID();
  const gone = join(root, "gone-worktree");
  const record = join(stateDir, "worktrees", `${id}.json`);
  await mkdir(join(stateDir, "worktrees"), { recursive: true });
  await writeFile(record, JSON.stringify({
    run_id: id, path: gone, branch: "agent/gone", common_dir: join(root, "gone-repo", ".git"),
    base_commit: "0".repeat(40), marker: randomUUID(), created_at: Date.now(),
  }));
  const preview = await clean("clean");
  assert.match(preview.stdout, new RegExp(`^would drop ${gone}\\nwould remove 0 worktrees\\ntoken \\S+ \\(valid 10 minutes\\)\\n`));
  assert.ok(existsSync(record), "a preview drops nothing");
  const token = /--confirm (\S+)$/m.exec(preview.stdout)?.[1];
  assert.ok(token);
  assert.equal((await clean("clean", "--confirm", token, "--dry-run")).code, 2);
  const confirmed = await clean("clean", "--confirm", token);
  assert.deepEqual([confirmed.code, confirmed.stdout], [0, `dropped ${gone}\nremoved 0 worktrees\n`], confirmed.stderr);
  assert.ok(!existsSync(record));
  const reused = await clean("clean", "--confirm", token);
  assert.deepEqual([reused.code, reused.stderr],
    [1, "agent-mcp worktree clean: token unknown, used or expired; nothing was removed\n"]);
  const unknown = await clean("purge").catch((error: { code: number; stderr: string }) => error);
  assert.equal((unknown as { code: number }).code, 2);
});

test("worktree clean: --include-dirty is preview-only, and an empty journal is finalized (#225)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const clean = (...args: string[]) => exec([cli, "worktree", ...args], env, root);
  assert.equal((await clean("clean", "--include-dirty")).stdout, "would remove 0 worktrees\n");
  const usage = await clean("clean", "--include-dirty", "--confirm", "x").catch((error: { code: number; stderr: string }) => error);
  assert.equal((usage as { code: number }).code, 2);
  assert.match((usage as { stderr: string }).stderr, /--include-dirty belongs to the preview, not --confirm/);

  const journal = join(stateDir, "worktree-patches", "confirm-00000000-0000-4000-8000-000000000001");
  await mkdir(journal, { recursive: true });
  await writeFile(join(journal, "journal.json"), JSON.stringify({ owner: { pid: process.pid, start_time: "0" }, items: [] }));
  const preview = await clean("clean");
  assert.match(preview.stdout, new RegExp(
    `^would recover ${journal} \\(finish journal\\)\\nwould recover 1 unfinished cleanups\\ntoken \\S+ \\(valid 10 minutes\\)\\n`));
  if (process.platform !== "linux") return;
  const confirmed = await clean("clean", "--confirm", /--confirm (\S+)$/m.exec(preview.stdout)![1]);
  assert.equal(confirmed.code, 0);
  assert.equal(confirmed.stdout, "recovered confirm-00000000-0000-4000-8000-000000000001\n");
});

test("worktree clean says how to recover when the confirm itself fails part-way", {
  timeout: 30_000, skip: process.platform !== "linux" || process.getuid?.() === 0,
}, async (t) => {
  const { root, env, stateDir, script } = await home(t);
  const patches = join(stateDir, "worktree-patches");
  const gone = join(root, "gone-worktree");
  const id = randomUUID();
  await mkdir(join(stateDir, "worktrees"), { recursive: true });
  await writeFile(join(stateDir, "worktrees", `${id}.json`), JSON.stringify({
    run_id: id, path: gone, branch: "agent/gone", common_dir: root,
    base_commit: "0".repeat(40), marker: randomUUID(), created_at: Date.now(),
  }));
  // Once the journal exists, git lists the worktree again, so the confirm refuses, but it can't remove the journal folder.
  await mkdir(join(root, "bin"));
  await script("bin/git", `for f in ${quote(patches)}/confirm-*/journal.json; do
  [ -e "$f" ] && chmod 500 ${quote(patches)} && printf 'worktree %s\\0' ${quote(gone)}
done
exit 0`);
  const clean = (...args: string[]) => exec([cli, "worktree", "clean", ...args], { ...env, PATH: `${join(root, "bin")}:${env.PATH}` }, root);
  const token = /--confirm (\S+)$/m.exec((await clean()).stdout)?.[1];
  assert.ok(token);
  const confirmed = await clean("--confirm", token);
  await chmod(patches, 0o700);
  assert.deepEqual([confirmed.code, confirmed.stdout, confirmed.stderr],
    [1, "", 'cleanup stopped part-way; run "agent-mcp worktree clean" again to recover\n']);
  assert.ok(existsSync(join(stateDir, "worktrees", `${id}.json`)));
});

test("worktree clean names ignored files on the preview line, escaped onto one line (#190)", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => execFile("git",
    ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args],
    (error) => error ? reject(error) : resolve()));
  const source = join(root, "repo");
  await mkdir(source);
  await git(source, "init", "-q", "-b", "main");
  await writeFile(join(source, "a.txt"), "a\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  await writeFile(join(source, ".git", "info", "exclude"), "*.log\n");
  const trees = join(root, "trees");
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({ worktrees: { root: trees } }));
  const made = await createWorktree({ source, runId: "ign00000-x", kind: "implement", base: "HEAD",
    config: configSchema.parse({ worktrees: { root: trees } }), stateDir });
  // A merged branch is removable at once, without waiting out retain_days.
  await writeFile(join(made.path, "b.txt"), "b\n");
  await git(made.path, "add", "b.txt");
  await git(made.path, "commit", "-qm", "work");
  await git(source, "merge", "-q", "--no-ff", "-m", "merge", made.branch);
  await writeFile(join(made.path, "evil\x1b[31m\nx.log"), "x");
  const preview = await exec([cli, "worktree", "clean"], env, root);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(preview.stdout.split("\n")[0], `would remove ${made.path} (1 ignored: evil\\u001b[31m\\u000ax.log)`);
  assert.match(preview.stdout, /^would remove 1 worktrees$/m);
  assert.ok(!preview.stdout.includes("\x1b"), "no raw escape reaches the terminal");
});

test("worktree clean --json prints escaped entries and a token that confirms", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const git = (cwd: string, ...args: string[]) => new Promise<void>((resolve, reject) => execFile("git",
    ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args],
    (error) => error ? reject(error) : resolve()));
  const source = join(root, "repo");
  await mkdir(source);
  await git(source, "init", "-q", "-b", "main");
  await writeFile(join(source, "a.txt"), "a\n");
  await git(source, "add", ".");
  await git(source, "commit", "-qm", "base");
  await writeFile(join(source, ".git", "info", "exclude"), "*.log\n");
  const trees = join(root, "trees\u202e\u{e0001}");
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({ worktrees: { root: trees } }));
  const clean = (...args: string[]) => exec([cli, "worktree", "clean", ...args], env, root);
  assert.equal((await clean("--json")).stdout, '{"entries":[],"token":null}\n');
  assert.equal((await clean("--json", "--confirm", "x")).code, 2);
  const before = Date.now();
  const made = await createWorktree({ source, runId: "json0000-x", kind: "implement", base: "HEAD",
    config: configSchema.parse({ worktrees: { root: trees } }), stateDir });
  await writeFile(join(made.path, "b.txt"), "b\n");
  await git(made.path, "add", "b.txt");
  await git(made.path, "commit", "-qm", "work");
  await git(source, "merge", "-q", "--no-ff", "-m", "merge", made.branch);
  await writeFile(join(made.path, "evil\x1b.log"), "x");
  const preview = await clean("--json");
  assert.equal(preview.code, 0, preview.stderr);
  for (const raw of ["\x1b", "\u202e", "\u{e0001}"]) assert.ok(!preview.stdout.includes(raw), "no raw character");
  assert.match(preview.stdout, /^[^\n]*\n$/);
  const { entries: [entry], token } = JSON.parse(preview.stdout);
  assert.deepEqual([entry.path, entry.outcome, entry.run_id, entry.branch], [made.path, "would remove", "json0000-x", made.branch]);
  assert.ok(entry.created_at >= before && entry.created_at <= Date.now());
  const confirmed = await clean("--confirm", token);
  assert.equal(confirmed.code, 0, confirmed.stderr);
  assert.ok(!existsSync(made.path));
});

test("run without --backend uses the configured default, and its probe hint names that backend (#38)", { timeout: 30_000 }, async (t) => {
  const { root, env, script } = await home(t);
  const binary = await script("agy", '[ "$1" = --version ] && { echo 9.9.9; exit 0; }\nexit 1');
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
    defaults: { kinds: { ask: "agy" } },
  }));
  const ran = await exec([cli, "run", "--kind", "ask", "--prompt", "x", "--cwd", root], env, root);
  assert.equal(ran.code, 1);
  assert.equal(JSON.parse(ran.stdout).reason, "backend_unverified");
  assert.match(ran.stderr, /agent-mcp doctor --probe --backend agy/);
  assert.doesNotMatch(ran.stderr, /undefined/);
});


test("project check explains a broken .agent-mcp.json and prints the limits of a valid one (#38)", { timeout: 30_000 }, async (t) => {
  const { root, env } = await home(t);
  const repo = join(root, "repo");
  await mkdir(join(repo, "sub"), { recursive: true });
  await new Promise((resolve, reject) => execFile("git", ["init", "-q", repo], (error) => error ? reject(error) : resolve(undefined)));
  const policy = join(repo, ".agent-mcp.json");
  const check = (dir = join(repo, "sub")) => exec([cli, "project", "check", dir], env, root);

  const absent = await check();
  assert.deepEqual([absent.code, absent.stdout], [0, "no .agent-mcp.json: the owner's policy applies\n"]);
  assert.equal((await check(root)).code, 0, "outside git");
  assert.equal((await exec([cli, "project", "nope"], env, root)).code, 2);
  await writeFile(join(root, ".git"), "gitdir: /nonexistent\n");
  const unknown = await check(root);
  assert.equal(unknown.code, 1, "a repository git cannot read (#245)");
  assert.match(unknown.stdout, /git could not tell whether this is a repository/);
  await rm(join(root, ".git"));

  await writeFile(policy, JSON.stringify({ max_depth: -1, ["bad\u0007" + "k".repeat(80)]: 1 }));
  const invalid = await check();
  assert.equal(invalid.code, 1);
  assert.match(invalid.stdout, /project_policy_invalid/);
  assert.match(invalid.stdout, /\/max_depth: /);
  assert.ok(!invalid.stdout.includes("\u0007"), "control characters are escaped");
  assert.ok(!invalid.stdout.includes("k".repeat(80)), "long keys are cut");

  await writeFile(policy, JSON.stringify({
    max_timeout_s: 60, max_concurrent_runs: 2, backends: { agy: { enabled: false } }, protected_branches: ["evil\u001b[2Jx"],
  }));
  const valid = await check();
  assert.equal(valid.code, 0);
  assert.ok(!valid.stdout.includes("\u001b"), "repository values are escaped");
  assert.match(valid.stdout, /protected_branches main, master, evil\\u001b\[2Jx/);
  assert.equal((await check(policy)).code, 2, "a file path is a usage error, not a false success");
  assert.match(valid.stdout, /max_timeout_s 60 \(default 60\)/);
  assert.match(valid.stdout, /max_concurrent_runs 2 for this project/);
  assert.match(valid.stdout, /disabled backends agy/);
});

test("doctor shows the project-policy state only inside a git work tree, never the file (#38)", async (t) => {
  const { root } = await home(t);
  const config = configSchema.parse({});
  const repo = join(root, "repo");
  await mkdir(repo);
  await new Promise((resolve, reject) => execFile("git", ["init", "-q", repo], (error) => error ? reject(error) : resolve(undefined)));
  const all = async (cwd: string) => (await doctor({ config, adapters: new Map(), stateDir: join(root, "state"), cwd }))
    .find(({ check }) => check === "project-policy");
  assert.equal(await all(root), undefined);
  assert.deepEqual([(await all(repo))?.status, (await all(repo))?.message], ["ok", "no .agent-mcp.json"]);
  await writeFile(join(repo, ".agent-mcp.json"), '{"MARKER-c4e1": true}');
  await writeFile(join(repo, ".agent-mcp.json"), "{}");
  assert.deepEqual([(await all(repo))?.status, (await all(repo))?.message], ["ok", "valid"]);
  await writeFile(join(repo, ".agent-mcp.json"), '{"MARKER-c4e1": true}');
  const bad = await all(repo);
  assert.equal(bad?.status, "fail");
  assert.ok(!JSON.stringify(bad).includes("MARKER-c4e1"));
});

test("runs list reports a read past its deadline on stderr and exits 1 (#59)", async (t) => {
  const { env } = await home(t);
  const names = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "AGENT_MCP_CONFIG"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  delete process.env.AGENT_MCP_CONFIG;
  Object.assign(process.env, { HOME: env.HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, XDG_STATE_HOME: env.XDG_STATE_HOME });
  // The stall itself is covered through the server (test/server.test.ts); this is the CLI's answer to it.
  t.mock.method(RunManager.prototype, "list", async () => { throw new PolicyError("deadline_exceeded", "the deadline passed"); });
  const out = t.mock.method(process.stdout, "write", () => true);
  const err = t.mock.method(process.stderr, "write", () => true);
  const code = await main(["runs", "list"]);
  const written = [out.mock.calls.map((call) => String(call.arguments[0])), err.mock.calls.map((call) => String(call.arguments[0]))];
  out.mock.restore();
  err.mock.restore();
  assert.equal(code, 1);
  assert.deepEqual(written, [[], ["agent-mcp runs list: deadline_exceeded\n"]]);
});

/** A home whose agy is a fake at the tested version, as for the Ctrl-C test. */
async function dryHome(t: TestContext) {
  const context = await home(t);
  const binary = await context.script("agy", `[ "$1" = --version ] && { echo ${agyTestedVersion}; exit 0; }
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  await mkdir(join(context.env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(context.env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
  }));
  const dry = (...extra: string[]) => exec([cli, "run", "--backend", "agy", "--kind", "ask", "--dry-run", "--cwd", context.root, ...extra], context.env, context.root);
  return { ...context, dry };
}

test("run --dry-run exits 0 when admitted, 1 when refused, 2 on a usage error (#65)", { timeout: 30_000 }, async (t) => {
  const { root, env, dry } = await dryHome(t);
  const admitted = await dry();
  assert.equal(admitted.code, 0, admitted.stdout + admitted.stderr);
  assert.equal(JSON.parse(admitted.stdout).admitted, true);
  const refused = await dry("--backend", "nope");
  assert.equal(refused.code, 1);
  assert.deepEqual(JSON.parse(refused.stdout), { dry_run: true, admitted: false, reason: "backend_unavailable" });
  assert.equal((await exec([cli, "run", "--dry-run"], env, root)).code, 2);
  // Ordinary `run` keeps its contract: a usage error is its JSON line and exit 1.
  assert.equal((await exec([cli, "run"], env, root)).code, 1);
});

test("run --service-tier reaches Codex-only admission", { timeout: 30_000 }, async (t) => {
  const { dry } = await dryHome(t);
  const refused = await dry("--service-tier", "priority");
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.equal(JSON.parse(refused.stdout).reason, "service_tier_unsupported");
});

test("run --route reaches routing admission: without a routing block it is refused (#118)", { timeout: 30_000 }, async (t) => {
  const { dry } = await dryHome(t);
  const refused = await dry("--route", "ask/docs");
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.deepEqual(JSON.parse(refused.stdout), { dry_run: true, admitted: false, reason: "routing_unconfigured" });
  assert.equal(JSON.parse((await dry("--route", "a/b/c")).stdout).reason, "invalid_request");
});

test("run --route --dry-run prints the same pick as runs pick, even before the store exists (#118)", { timeout: 30_000 }, async (t) => {
  const { root, env, stateDir, dry } = await dryHome(t);
  const config = join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json");
  const current = JSON.parse(await readFile(config, "utf8")) as Record<string, unknown>;
  await writeFile(config, JSON.stringify({ ...current, routing: {
    ladder: [{ id: "r0", agy: { model: "cheap" } }, { id: "r1", agy: { model: "m" } }], start: { standard: "r1" },
  } }));
  // A retry of an unknown, never-stored attempt reads an empty chain instead of failing on the missing store.
  const retry = JSON.parse((await dry("--route", "ask", "--escalated-from", "gone")).stdout);
  assert.notEqual(retry.reason, "preflight_failed", JSON.stringify(retry));
  assert.equal(existsSync(stateDir), false, "a dry run created the store");
  const admitted = await dry("--route", "ask");
  assert.equal(admitted.code, 0, admitted.stdout + admitted.stderr);
  const picked = JSON.parse((await exec([cli, "runs", "pick", "--backend", "agy", "--work-class", "ask", "--kind", "ask"], env, root)).stdout);
  assert.deepEqual([JSON.parse(admitted.stdout).model, JSON.parse(admitted.stdout).rung], [picked.model, picked.rung]);
  // An unknown backend is a usage error, not a pick.
  assert.equal((await exec([cli, "runs", "pick", "--backend", "id", "--work-class", "ask"], env, root)).code, 2);
});

test("run --skill passes each name; a role without skills refuses them (#110)", { timeout: 30_000 }, async (t) => {
  const { dry } = await dryHome(t);
  const refused = await dry("--skill", "alpha", "--skill", "beta");
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.deepEqual(JSON.parse(refused.stdout), { dry_run: true, admitted: false, reason: "skill_not_allowed" });
  const invalid = await dry("--skill", "a/b");
  assert.equal(JSON.parse(invalid.stdout).reason, "invalid_request");
});

test("run --dry-run writes no state and reaps nothing (#65)", { timeout: 30_000, skip: process.platform !== "linux" }, async (t) => {
  const { stateDir, dry } = await dryHome(t);
  const first = await dry();
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(JSON.parse(first.stdout).admitted, true);
  assert.equal(existsSync(stateDir), false, "the store was created");

  // An orphan: its owner is gone, so reconciling would rewrite it and clear its marker.
  const id = "orphan-run";
  await mkdir(join(stateDir, "runs", id), { recursive: true });
  await mkdir(join(stateDir, "active"), { recursive: true });
  const meta = JSON.stringify({
    run_id: id, request: { backend: "agy", kind: "ask", cwd: "/", role: "explorer", timeout_s: 60 }, model: "m",
    state: "running", created_at: 1, started_at: 1, owner: { pid: 2147483646, start_time: "0" }, server_id: "gone",
  });
  await writeFile(join(stateDir, "runs", id, "meta.json"), meta);
  await writeFile(join(stateDir, "active", id), "");
  const second = await dry();
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.equal(JSON.parse(second.stdout).admitted, true);
  assert.equal(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"), meta);
  assert.ok(existsSync(join(stateDir, "active", id)));
});

test("runs why still prints debug entries when the event log can't be read; usage errors are escaped (#67 review)",
  { timeout: 30_000 }, async (t) => {
    const { root, env, stateDir } = await home(t);
    const id = "5c0ffee0-0000-4000-8000-000000000067";
    const dir = join(stateDir, "runs", id);
    await mkdir(join(dir, "events.ndjson"), { recursive: true });
    await writeFile(join(dir, "meta.json"), JSON.stringify({
      run_id: id, request: { backend: "agy", kind: "ask" }, state: "failed", reason: "backend_error", created_at: 1, finished_at: 2,
    }));
    await writeFile(join(stateDir, "debug.log"),
      JSON.stringify({ t: 0, site: "event_append", run_id: id, error: "Error: EISDIR" }) + "\n", { mode: 0o600 });
    const why = await exec([cli, "runs", "why", id], env, root);
    assert.equal(why.code, 0, why.stderr);
    assert.equal(why.stdout, "state: failed  reason: backend_error\nevents: unavailable\n" +
      `1970-01-01T00:00:00.000Z event_append run_id=${id}: Error: EISDIR\n`);
    const usage = await exec([cli, "runs", "why", "--\u001bbad"], env, root);
    assert.equal(usage.code, 2);
    assert.ok(!usage.stderr.includes("\u001b"), JSON.stringify(usage.stderr));
    assert.match(usage.stderr, /\\u001bbad/);
  });

test("runs label appends to route memory first, refuses unfinished, refused and unrouted runs, and prune keeps the log (#118)",
  { timeout: 60_000 }, async (t) => {
    const { root, env, stateDir } = await home(t);
    const label = (...args: string[]) => exec([cli, "runs", "label", ...args], env, root);
    const log = join(stateDir, "route-memory.ndjson");
    const config = join(root, "config", "agent-mcp", "config.json");
    const routing = { ladder: [{ id: "r0", codex: { model: "luna", effort: "low" } }, { id: "r3", codex: { model: "sol", effort: "medium" } }] };
    const old = Date.now() - 60 * 86_400_000;
    const plant = async (id: string, meta: object) => {
      await mkdir(join(stateDir, "runs", id), { recursive: true, mode: 0o700 });
      await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({
        run_id: id, created_at: old, started_at: old, finished_at: old, model: "sol", request: { backend: "codex", kind: "implement", cwd: root, timeout_s: 60 },
        state: "succeeded", ...meta,
      }));
    };
    const meta = async (id: string) => JSON.parse(await readFile(join(stateDir, "runs", id, "meta.json"), "utf8"));
    await plant("routed", { rung: "r3", work_class: "implement-step", domain: "security", root: "first", result: { changed_files: [], usage: { total_tokens: 7 } } });
    await plant("running", { state: "running", rung: "r3", work_class: "implement-step" });
    await plant("refused", { state: "failed", refused: true, rung: "r3", work_class: "implement-step" });
    await plant("unrouted", {});

    assert.equal((await label("routed")).code, 2, "--outcome is required");
    assert.equal((await label("routed", "--outcome", "great")).code, 2);
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, "{}");
    assert.deepEqual([(await label("routed", "--outcome", "pass")).stderr], ["agent-mcp runs label: routing_unconfigured\n"]);
    await writeFile(config, JSON.stringify({ routing }));
    for (const [id, reason] of [["running", "run_not_finished"], ["refused", "run_refused"], ["unrouted", "not_routed"], ["absent", "run_not_found"]]) {
      const refused = await label(id, "--outcome", "pass");
      assert.deepEqual([refused.code, refused.stderr], [1, `agent-mcp runs label: ${reason}\n`]);
    }
    assert.ok(!existsSync(log), "a refused label writes nothing");

    const first = await label("routed", "--outcome", "model-fail", "--cause", "SENTINEL-CAUSE");
    assert.equal(first.code, 0, first.stderr);
    const lines = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((raw) => JSON.parse(raw));
    assert.deepEqual(lines().map(({ run_id, root: r, rung, work_class, domain, outcome, tokens, backend, model }) =>
      ({ run_id, root: r, rung, work_class, domain, outcome, tokens, backend, model })),
    [{ run_id: "routed", root: "first", rung: "r3", work_class: "implement-step", domain: "security", outcome: "model-fail", tokens: 7, backend: "codex", model: "sol" }]);
    assert.ok(!readFileSync(log, "utf8").includes("SENTINEL"), "no cause text in the log");
    assert.deepEqual([(await meta("routed")).label.outcome, (await meta("routed")).label.cause], ["model-fail", "SENTINEL-CAUSE"]);

    // The meta copy fails after the append: the log line stays, and labelling again resyncs the copy.
    await chmod(join(stateDir, "runs", "routed"), 0o500);
    const failed = await label("routed", "--outcome", "pass");
    await chmod(join(stateDir, "runs", "routed"), 0o700);
    assert.notEqual(failed.code, 0);
    assert.deepEqual(lines().map(({ outcome }) => outcome), ["model-fail", "pass"]);
    assert.equal((await meta("routed")).label.outcome, "model-fail");
    assert.equal((await label("routed", "--outcome", "pass")).code, 0);
    assert.equal((await meta("routed")).label.outcome, "pass");

    // Pruning never touches the log, with retain_days 0 or with old runs removed.
    const before = readFileSync(log, "utf8");
    await writeFile(config, JSON.stringify({ routing, policy: { retain_days: 0 } }));
    assert.equal((await exec([cli, "runs", "prune"], env, root)).code, 0);
    await writeFile(config, JSON.stringify({ routing }));
    const token = /--confirm (\S+)$/m.exec((await exec([cli, "runs", "prune"], env, root)).stdout)?.[1];
    assert.ok(token, "old runs are listed with a token");
    assert.match((await exec([cli, "runs", "prune", "--confirm", token], env, root)).stdout, /^pruned [1-9]/);
    assert.equal(readFileSync(log, "utf8"), before);
  });

test("runs pick, runs next and runs report --by route read route memory and retained routed runs (#118)", { timeout: 60_000 }, async (t) => {
  const { root, env, stateDir } = await home(t);
  const run = async (...args: string[]) => {
    const result = await exec([cli, "runs", ...args], env, root);
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
  const config = join(root, "config", "agent-mcp", "config.json");
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, "{}");
  assert.deepEqual([(await run("pick", "--backend", "codex", "--work-class", "w")).stderr], ["agent-mcp runs pick: routing_unconfigured\n"]);
  await writeFile(config, JSON.stringify({ routing: {
    ladder: [
      { id: "r0", codex: { model: "luna", effort: "low" } }, { id: "r1", codex: { model: "luna", effort: "medium" } },
      { id: "r3", codex: { model: "sol", effort: "medium" } },
    ],
    start: { light: "r0", standard: "r1" },
  } }));
  const at = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
  const lines: object[] = [];
  const line = (run_id: string, rootId: string, day: number, rung: string, outcome: string, extra: object = {}) =>
    lines.push({ date: at(day), run_id, root: rootId, attempt_at: at(day), backend: "codex", rung, work_class: "w", outcome, ...extra });
  const plant = async (id: string, day: number, rung: string, extra: object = {}) => {
    await mkdir(join(stateDir, "runs", id), { recursive: true, mode: 0o700 });
    await writeFile(join(stateDir, "runs", id, "meta.json"), JSON.stringify({
      run_id: id, created_at: Date.parse(at(day)), started_at: Date.parse(at(day)), finished_at: Date.parse(at(day)), model: "luna", state: "succeeded",
      request: { backend: "codex", kind: "implement", cwd: root, timeout_s: 60 }, work_class: "w", rung, ...extra,
    }));
  };
  // T1, escalated inside the window: r0 model-fail, then r1 pass; relabelled later, which leaves attempt order alone.
  line("t1", "t1", 10, "r0", "model-fail", { tokens: 5 });
  line("t1b", "t1", 11, "r1", "pass", { tokens: 7 });
  line("t1", "t1", 10, "r0", "model-fail", { date: at(20), tokens: 5 });
  // T2: the first attempt is before --since, the pass inside.
  line("t2", "t2", 1, "r0", "model-fail");
  line("t2b", "t2", 12, "r1", "pass");
  // T4: a retained unlabelled first attempt at r0, then a labelled pass at r3.
  await plant("t4", 13, "r0", { result: { usage: { total_tokens: 100 } } });
  line("t4b", "t4", 14, "r3", "pass");
  // T5: the unlabelled first attempt was pruned; the pass B names it as root.
  line("t5b", "t5", 15, "r3", "pass");
  // T3: a routed run with no label.
  await plant("t3", 16, "r0", { result: { usage: { total_tokens: 30 } } });
  await writeFile(join(stateDir, "route-memory.ndjson"), lines.map((l) => `\n${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });

  const report = await run("report", "--since", "2026-12-05T00:00:00Z", "--until", "2026-12-31T00:00:00Z", "--by", "route");
  assert.equal(report.code, 0, report.stderr);
  const rows = report.json.groups.map((g: Record<string, string | number | null>) =>
    `${g.start_rung}>${String(g.pass_rung)}:${g.tasks}t ${g.passes}p ${g.model_failures}m ${g.escalations}e ${g.unlabelled}u`);
  assert.deepEqual(rows, ["r0>null:1t 0p 0m 0e 1u", "r0>r1:2t 2p 2m 2e 0u", "r0>r3:1t 1p 0m 1e 1u", "unknown>r3:1t 1p 0m 0e 0u"]);
  assert.deepEqual(report.json.groups[1].tokens, { sum: 12, observed_attempts: 2 });
  // An unlabelled attempt brings the tokens of its retained run.
  assert.deepEqual([report.json.groups[0].tokens, report.json.groups[2].tokens],
    [{ sum: 30, observed_attempts: 1 }, { sum: 100, observed_attempts: 1 }]);
  assert.equal((await run("report", "--since", "2026-12-05T00:00:00Z", "--by", "model")).code, 2);

  // r1 has two passes for w; r0 below it has two model failures, too weak to probe, so the pick is r1.
  const picked = await run("pick", "--backend", "codex", "--work-class", "w");
  assert.equal(picked.code, 0, picked.stderr);
  assert.deepEqual([picked.json.rung, picked.json.model, picked.json.effort, picked.json.reasons], ["r1", "luna", "medium", ["w: passes at r1"]]);
  const cold = await run("pick", "--backend", "codex", "--work-class", "new", "--tier", "standard");
  assert.deepEqual([cold.json.rung, cold.json.reasons], ["r1", ["cold start at r1"]]);
  assert.equal((await run("pick", "--backend", "codex")).code, 2);

  // runs next on T3 (unlabelled): label_missing; after a model failure, the next different pair.
  const missing = await run("next", "t3");
  assert.deepEqual([missing.code, missing.json.reason], [1, "label_missing"]);
  await appendFile(join(stateDir, "route-memory.ndjson"), `\n${JSON.stringify({ date: at(17), run_id: "t3", root: "t3",
    attempt_at: at(16), backend: "codex", rung: "r0", work_class: "w", outcome: "model-fail" })}\n`);
  const climbed = await run("next", "t3");
  assert.deepEqual([climbed.code, climbed.json.rung], [0, "r1"]);
  assert.equal((await run("next", "absent")).stderr, "agent-mcp runs next: run_not_found\n");

  // Labelling an unlabelled attempt does not count its tokens twice.
  const labelled = await run("label", "t4", "--outcome", "model-fail");
  assert.equal(labelled.code, 0, labelled.stderr);
  const after = await run("report", "--since", "2026-12-05T00:00:00Z", "--until", "2026-12-31T00:00:00Z", "--by", "route");
  assert.deepEqual(after.json.groups[2].tokens, { sum: 100, observed_attempts: 1 });
});

test("a failed isolated ACP probe is refused with the doctor hint, in run and run --dry-run (#126)", { timeout: 30_000 }, async (t) => {
  const { root, env, script, stateDir } = await home(t);
  await writeFile(join(root, "scenario.json"), "{}");
  const binary = await script("agy", `exec ${quote(process.execPath)} ${quote(new URL("fixtures/agy/fake-acp.mjs", import.meta.url).pathname)} ${quote(join(root, "scenario.json"))} ${quote(join(root, "t.ndjson"))} "$@"`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "acp", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
  }));
  await recordProbe(stateDir, ACP_PROBE_KEY("agy"), "1.5.26", { ok: false });
  for (const extra of [[], ["--dry-run"]]) {
    const ran = await exec([cli, "run", "--backend", "agy", "--kind", "ask", "--prompt", "x", "--cwd", root, ...extra], env, root);
    assert.equal(ran.code, 1, extra.join(" "));
    assert.equal(JSON.parse(ran.stdout).reason, "acp_probe_failed");
    assert.match(ran.stderr, /hint: run `agent-mcp doctor --probe --backend agy`/);
  }
});

test("doctor records no ACP probe that agy settings over the bound kept from starting", { timeout: 60_000 }, async (t) => {
  const { root, env, script, stateDir } = await home(t);
  await writeFile(join(root, "scenario.json"), "{}");
  const binary = await script("agy", `exec ${quote(process.execPath)} ${quote(new URL("fixtures/agy/fake-acp.mjs", import.meta.url).pathname)} ${quote(join(root, "scenario.json"))} ${quote(join(root, "t.ndjson"))} "$@"`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "acp", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
  }));
  const skills = join(env.HOME, ".gemini/config/skills");
  await mkdir(skills, { recursive: true });
  for (let i = 0; i < 2001; i++) await writeFile(join(skills, String(i)), "");
  for (const flag of ["--probe", "--probe-if-changed"]) {
    const ran = await exec([cli, "doctor", "--backend", "agy", "--json", flag], env, root);
    const { checks } = JSON.parse(ran.stdout) as { checks: { check: string; message: string }[] };
    assert.equal(checks.find(({ check }) => check === "acp-probe")?.message,
      "not probed: the probe did not start (agy_settings_too_large)", flag);
    assert.equal(readProbes(stateDir)[ACP_PROBE_KEY("agy")], undefined, flag);
  }
});

/** An untested fake backend that counts its turns; `quota` ends every turn out of quota (#124). */
async function changing(t: TestContext, options: { quota?: boolean; startDelayMs?: number; guard?: string[]; enabled?: boolean } = {}) {
  const { root, env, stateDir } = await home(t);
  const fixture = join(root, "reply.ndjson");
  await writeFile(fixture, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok\n" } }));
  const turns = { n: 0 };
  const settings = (guard = options.guard) => configSchema.parse({
    // The Claude entry keeps a usable role while agy is disabled.
    backends: { agy: { enabled: options.enabled ?? true } },
    roles: { explorer: { agy: { model: "fake-model" }, claude: { model: "fake-model" } } },
    ...(guard && { policy: { guard_probe: { agy: guard } } }),
  });
  const run = async (version: string | undefined, extra: { quota?: boolean; error?: string; guard?: string[]; plain?: boolean } = {}) => {
    const base = { ...fakeAdapter({ args: ["--replay", fixture], startDelayMs: options.startDelayMs }), testedVersion: "1.0.0" };
    const quota = extra.quota ?? options.quota;
    const adapter: typeof base = {
      ...base,
      version: async () => version ?? "",
      probe: async () => ({ available: !!version, version, auth: "subscription" as const, problems: [] }),
      start: async (spec, sink) => {
        turns.n++;
        const handle = await base.start(spec, sink);
        const failure = quota ? { failure: "quota_exhausted" as const } : extra.error ? { error: extra.error } : undefined;
        if (!failure) return handle;
        return Object.assign(Object.create(Object.getPrototypeOf(handle)), handle,
          { done: handle.done.then((outcome) => ({ ...outcome, status: "failed" as const, ...failure })) });
      },
    };
    const probed: Probed[] = [];
    const checks = await doctor({ config: settings(extra.guard), adapters: new Map([["agy", adapter]]), stateDir, ...(extra.plain ? { probe: true } : { probeIfChanged: true }), probed, env });
    return { checks, probed, failed: checks.some(({ status }) => status === "fail") };
  };
  return { stateDir, turns, run, probes: () => readProbes(stateDir).agy as BackendProbe | undefined };
}

test("doctor --probe-if-changed probes a missing result once and never repeats a recorded one (#124)", { timeout: 60_000 }, async (t) => {
  const { stateDir, turns, run, probes } = await changing(t);
  // (a) missing: one turn, recorded.
  const first = await run("0.0.1");
  assert.equal(turns.n, 1);
  assert.deepEqual(first.probed, [{ backend: "agy", version: "0.0.1", result: "probed", probes: [{ kind: "model", result: "ok" }] }]);
  assert.equal(probeFor(probes(), "0.0.1")?.ok, true);
  // (b) recorded ok: no turn.
  const again = await run("0.0.1");
  assert.equal(turns.n, 1);
  assert.deepEqual(again.probed[0]!.result, "skipped");
  assert.deepEqual(again.probed[0]!.probes, [{ kind: "model", result: "recorded" }]);
  // (b) recorded failed: no turn, and the failure still fails.
  await recordProbe(stateDir, "agy", "0.0.2", { ok: false });
  const failed = await run("0.0.2");
  assert.equal(turns.n, 1);
  assert.equal(failed.failed, true);
  // (c) a new version is probed; a downgrade to a recorded one is not.
  await run("0.0.3");
  assert.equal(turns.n, 2);
  await run("0.0.1");
  assert.equal(turns.n, 2);
  // (c) a version evicted from the eight kept is missing again.
  for (let i = 0; i < 8; i++) await recordProbe(stateDir, "agy", `0.1.${i}`, { ok: true });
  assert.equal(probeFor(probes(), "0.0.1"), undefined);
  await run("0.0.1");
  assert.equal(turns.n, 3);
  // The tested version needs no model probe.
  const tested = await run("1.0.0");
  assert.deepEqual(tested.probed, [{ backend: "agy", version: "1.0.0", result: "skipped", probes: [] }]);
  assert.equal(turns.n, 3);
});

test("doctor --probe-if-changed skips a disabled backend and fails without recording when a probe cannot run (#124)", { timeout: 60_000 }, async (t) => {
  // (d) disabled: today's line, and skipped.
  const off = await changing(t, { enabled: false });
  const disabled = await off.run("0.0.1");
  assert.deepEqual(disabled.checks.map(({ check, status }) => [check, status]), [["backend", "warn"]]);
  assert.deepEqual(disabled.probed, [{ backend: "agy", version: null, result: "skipped", probes: [] }]);
  assert.equal(off.turns.n, 0);

  // (e) out of quota: fail, nothing recorded, and a later call that can run records the result.
  const { turns, run, probes } = await changing(t);
  const quota = await run("0.0.1", { quota: true });
  assert.equal(turns.n, 1);
  assert.equal(quota.failed, true);
  assert.equal(quota.checks.find(({ check }) => check === "version-gate")?.message, "not probed: the probe could not run (quota_exhausted)");
  assert.deepEqual(quota.probed[0], { backend: "agy", version: "0.0.1", result: "not_run", probes: [{ kind: "model", result: "not_run" }] });
  assert.equal(probes(), undefined);
  const later = await run("0.0.1");
  assert.equal(turns.n, 2);
  assert.equal(later.probed[0]!.result, "probed");
  assert.equal(probeFor(probes(), "0.0.1")?.ok, true);

  // (e) a guard command that cannot start: fail, nothing recorded; one that runs records its result.
  const guarded = await changing(t);
  await recordProbe(guarded.stateDir, "agy", "0.0.1", { ok: true });
  const missing = await guarded.run("0.0.1", { guard: [join(guarded.stateDir, "no-such-guard")] });
  assert.equal(missing.checks.find(({ check }) => check === "guard-probe")?.message, "not probed: the guard command could not run");
  assert.equal(missing.failed, true);
  assert.equal(guardFor(guarded.probes(), "0.0.1", [process.execPath, "-e", "0"]), undefined);
  const present = await guarded.run("0.0.1", { guard: [process.execPath, "-e", "0"] });
  assert.equal(present.failed, false, JSON.stringify(present.checks));
  assert.deepEqual(guardFor(guarded.probes(), "0.0.1", [process.execPath, "-e", "0"]), { version: "0.0.1", passed: true, command_hash: guardHash([process.execPath, "-e", "0"]) });
  assert.equal(guarded.turns.n, 0);
  const changed = await guarded.run("0.0.1", { guard: [process.execPath, "-e", "1"] });
  assert.equal(changed.probed[0]!.probes[0]!.result, "ok");

  // (f) no readable version: not_run and a failure.
  const unknown = await (await changing(t)).run(undefined);
  assert.equal(unknown.failed, true);
  assert.deepEqual(unknown.probed, [{ backend: "agy", version: null, result: "not_run", probes: [] }]);
});

test("doctor --probe records nothing when the probe could not run", { timeout: 60_000 }, async (t) => {
  const { turns, run, probes } = await changing(t);
  const quota = await run("0.0.1", { quota: true, plain: true });
  assert.equal(turns.n, 1);
  assert.equal(quota.failed, true);
  assert.equal(quota.checks.find(({ check }) => check === "version-gate")?.message, "not probed: the probe could not run (quota_exhausted)");
  assert.equal(probes(), undefined);
  // Codex was only slow to start.
  const slow = await run("0.0.1", { error: "backend_start_timeout", plain: true });
  assert.equal(turns.n, 2);
  assert.equal(slow.checks.find(({ check }) => check === "version-gate")?.message, "not probed: the probe could not run (backend_start_timeout)");
  assert.equal(probes(), undefined);
  const later = await run("0.0.1");
  assert.equal(turns.n, 3);
  assert.equal(probeFor(probes(), "0.0.1")?.ok, true);
  assert.equal(later.probed[0]!.result, "probed");
});

test("doctor records no Claude probe that a path without a rule spelling kept from starting", { timeout: 60_000 }, async (t) => {
  const { root, env, script, stateDir } = await home(t);
  const turn = join(root, "turn");
  const binary = await script("claude", `case "$1" in
  --version) echo "9.9.9 (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}' ;;
  -p) : > ${quote(turn)} ;;
esac`);
  const config = configSchema.parse({
    backends: { claude: { binary } }, roles: { explorer: { claude: { model: "haiku" } } },
    policy: { extra_credential_paths: ["/srv/key\\file"] },
  });
  for (const mode of [{ probe: true }, { probeIfChanged: true }]) {
    const checks = await doctor({ config, adapters: backendAdapters(config), stateDir, backend: "claude", env, ...mode });
    assert.equal(checks.find(({ check }) => check === "version-gate")?.message,
      "not probed: the probe did not start (claude_rule_path)", JSON.stringify(checks));
    assert.equal(readProbes(stateDir).claude, undefined);
  }
  assert.equal(existsSync(turn), false);
});

test("doctor --probe-if-changed probes only a legacy record's stale guard, and one of two callers probes (#124)", { timeout: 60_000 }, async (t) => {
  // (g) a file from before per-version entries: model ok for this version, guard for an older one.
  const legacy = await changing(t, { guard: [process.execPath, "-e", "0"] });
  await mkdir(legacy.stateDir, { recursive: true });
  await writeFile(join(legacy.stateDir, "probes.json"),
    JSON.stringify({ agy: { version: "0.0.1", ok: true, at: 1, guard: { version: "0.0.0", passed: true } } }));
  const repaired = await legacy.run("0.0.1");
  assert.equal(legacy.turns.n, 0);
  assert.deepEqual(repaired.probed[0]!.probes, [{ kind: "guard", result: "ok" }, { kind: "model", result: "recorded" }]);
  assert.deepEqual(guardFor(legacy.probes(), "0.0.1", [process.execPath, "-e", "0"]), { version: "0.0.1", passed: true, command_hash: guardHash([process.execPath, "-e", "0"]) });

  // (h) two overlapping calls on one missing result spend one turn.
  const racing = await changing(t, { startDelayMs: 500 });
  const [one, two] = await Promise.all([racing.run("0.0.1"), racing.run("0.0.1")]);
  assert.equal(racing.turns.n, 1);
  const results = [one.probed[0]!.result, two.probed[0]!.result].sort();
  assert.equal(results[1], "probed", JSON.stringify(results));
  const busy = [one, two].find(({ probed }) => probed[0]!.result !== "probed")!;
  if (busy.probed[0]!.result === "not_run") {
    assert.equal(busy.checks.find(({ check }) => check === "probe-lock")?.message, "not probed: another probe of this backend is running");
  }
});

test("doctor --probe-if-changed --json adds probed and keeps the exit status; plain --json is unchanged (#124)", { timeout: 30_000 }, async (t) => {
  const { root, env, script } = await home(t);
  const claude = await script("claude", `case "$1" in
  --version) echo "2.1.357 (Claude Code)" ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}' ;;
esac`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  const write = (backends: object) => writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({ backends }));
  await write({ claude: { binary: claude } });
  const plain = await exec([cli, "doctor", "--backend", "claude", "--json"], env, root);
  const changed = await exec([cli, "doctor", "--backend", "claude", "--json", "--probe-if-changed"], env, root);
  assert.deepEqual(Object.keys(JSON.parse(plain.stdout)), ["checks"]);
  assert.ok(!plain.stdout.includes("quota cannot be read"), "Claude's quota is only known after a run in the same process");
  assert.deepEqual(JSON.parse(changed.stdout).checks, JSON.parse(plain.stdout).checks);
  assert.deepEqual(JSON.parse(changed.stdout).probed, [{ backend: "claude", version: "2.1.357", result: "skipped", probes: [] }]);
  assert.equal(changed.code, plain.code);
  // A backend whose binary is missing: version null, not_run, exit 1.
  await write({ claude: { binary: join(root, "no-such-claude") } });
  const gone = await exec([cli, "doctor", "--backend", "claude", "--json", "--probe-if-changed"], env, root);
  assert.equal(gone.code, 1);
  assert.deepEqual(JSON.parse(gone.stdout).probed, [{ backend: "claude", version: null, result: "not_run", probes: [] }]);
});

test("doctor --probe-if-changed releases the probe lock when a check throws, and refuses --probe with it (#124 review)", { timeout: 30_000 }, async (t) => {
  const { env, stateDir } = await home(t);
  const config = configSchema.parse({ backends: { agy: { enabled: true } }, roles: { explorer: { agy: { model: "fake-model" } } } });
  // An ACP backend with no ACP result takes the lock, then its handshake throws.
  const adapter = { ...fakeAdapter(), handshake: () => Promise.reject(new Error("boom")), testedHandshake: "1" };
  await assert.rejects(doctor({ config, adapters: new Map([["agy", adapter]]), stateDir, probeIfChanged: true, env }), /boom/);
  const release = await tryProbeLock(stateDir, "agy");
  assert.ok(release, "the lock was left held");
  await release();

  const err = t.mock.method(process.stderr, "write", () => true);
  assert.equal(await main(["doctor", "--probe", "--probe-if-changed"]), 2);
  err.mock.restore();
});

test("every help form prints the usage and exits 0; run takes help only first", { timeout: 60_000 }, async (t) => {
  const { root, env } = await home(t);
  const forms = [["-h"], ["help"], ["run", "--help"], ["run", "-h"], ["serve", "--help"], ["doctor", "-h"], ["install", "--help"],
    ["config", "-h"], ["runs", "--help"], ["runs", "show", "x", "-h"], ["runs", "--active", "--help"], ["worktree", "--help"], ["project", "check", "-h"]];
  for (const form of forms) {
    const answer = await exec([cli, ...form], env, root);
    assert.equal(answer.code, 0, `${form.join(" ")}: ${answer.stderr}`);
    assert.match(answer.stdout, /^Usage: agent-mcp/, form.join(" "));
  }
  assert.equal((await exec([cli, "nope", "--help"], env, root)).code, 2);
  // `run` is for scripts: a later -h is a failure, so a prompt of -h can never look like success.
  const late = await exec([cli, "run", "--kind", "ask", "--prompt", "-h"], env, root);
  assert.equal(late.code, 1);
  assert.equal(late.stdout, `{"state":"failed","reason":"invalid_input"}\n`);
});

test("run takes worktree and review options and prints where it worked", { timeout: 60_000 }, async (t) => {
  const { root, env, script } = await dryHome(t);
  // A reviewer that cannot start: the test must never reach a codex on PATH.
  const codex = await script("codex", "exit 1");
  const trace = join(root, "trace.ndjson");
  await writeFile(trace, JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));
  const agy = await script("agy", `[ "$1" = --version ] && { echo ${agyTestedVersion}; exit 0; }
export FAKE_BACKEND_ARGS=${quote(JSON.stringify(["--agy", trace]))}
# Only the run itself writes: a quota probe in the worktree comes before the baseline snapshot.
case "$1 $PWD" in --input-format*/worktrees/*) echo changed > new.txt ;; esac
exec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"`);
  const repo = join(root, "repo");
  const git = (...args: string[]) => new Promise<void>((resolve, reject) => execFile("git",
    ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgSign=false", ...args],
    (error) => error ? reject(error) : resolve()));
  await mkdir(repo);
  await git("init", "-q", "-b", "main");
  await git("commit", "-qm", "base", "--allow-empty");
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "print", binary: agy, enabled: true }, codex: { binary: codex, enabled: true } },
    roles: { explorer: { agy: { model: "m" } }, worker: { agy: { model: "m" } } },
  }));
  const run = async (...args: string[]) => {
    const answer = await exec([cli, "run", "--backend", "agy", "--cwd", repo, ...args], env, root);
    return { ...answer, line: JSON.parse(answer.stdout) };
  };
  const dry = await run("--kind", "implement", "--dry-run", "--worktree", "HEAD", "--review-by", "codex");
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.deepEqual([dry.line.worktree, dry.line.review_by], ["new", "codex"]);
  // A relative read dir is resolved against the current directory, not --cwd.
  await mkdir(join(root, "extra"));
  const read = await run("--kind", "ask", "--dry-run", "--read-dir", "extra", "--read-dir", "missing");
  assert.equal(read.line.reason, "invalid_request", read.stdout);
  assert.equal((await run("--kind", "ask", "--dry-run", "--read-dir", "extra")).line.admitted, true);
  // An empty shell variable must not name the current directory.
  for (const flag of ["--read-dir", "--image", "--cwd"]) {
    const empty = await exec([cli, "run", "--backend", "agy", "--cwd", repo, "--kind", "ask", "--dry-run", "--prompt", "hi", flag, ""], env, root);
    assert.equal(empty.code, 2, flag + empty.stdout + empty.stderr);
  }
  const plain = await run("--kind", "ask", "--prompt", "hi");
  assert.deepEqual(Object.keys(plain.line).filter((key) => key === "worktree" || key === "review"), [], plain.stdout);
  const made = await run("--kind", "implement", "--prompt", "hi", "--worktree", "HEAD", "--review-by", "codex");
  assert.ok(made.line.worktree?.path, made.stdout + made.stderr);
  assert.equal((await stat(made.line.worktree.path)).isDirectory(), true);
  // The reviewer's run is named; its text is left out, and its failure does not change the exit status.
  assert.equal(made.code, 0, made.stdout);
  assert.ok(Object.keys(made.line.review).every((key) => ["run_id", "backend", "state", "reason", "error"].includes(key)), made.stdout);
  assert.deepEqual([made.line.review.backend, made.line.review.state], ["codex", "failed"], made.stdout);
});

test("install links Codex skills into the folder Codex reads for a CODEX_HOME with link/.. (#246)", async (t) => {
  const { root, env, run, skills } = await installing(t);
  await mkdir(join(root, "real", "sub"), { recursive: true });
  for (const name of ["real", "text"]) await mkdir(join(root, name, "skills"), { recursive: true });
  await symlink(join(root, "real", "sub"), join(root, "text", "link"));
  await run("codex", { yes: true, env: { ...env, CODEX_HOME: `${root}/text/link/..` } });
  assert.equal(await readlink(join(root, "real", "skills", "agent-mcp-delegate")), join(skills, "agent-mcp-delegate"));
  assert.deepEqual(await readdir(join(root, "text", "skills")), []);
});

test("install edits the config.toml Codex reads for a CODEX_HOME with link/.. (#251)", async (t) => {
  const { root, env, run } = await installing(t);
  await mkdir(join(root, "real", "sub"), { recursive: true });
  await mkdir(join(root, "text"));
  await symlink(join(root, "real", "sub"), join(root, "text", "link"));
  for (const name of ["real", "text"]) await writeFile(join(root, name, "config.toml"), `model = "${name}"\n`);
  await run("codex", { yes: true, env: { ...env, CODEX_HOME: `${root}/text/link/..` } });
  const real = await readFile(join(root, "real", "config.toml"), "utf8");
  assert.ok(real.startsWith('model = "real"\n') && real.includes("agent_mcp"), real);
  assert.equal(await readFile(join(root, "text", "config.toml"), "utf8"), 'model = "text"\n');
});

test("run names the trusted_folders setting when a retry is refused (#243)", { timeout: 30_000 }, async (t) => {
  const { root, env, script } = await home(t);
  const cwd = join(root, "checkout");
  await mkdir(cwd);
  const binary = await script("agy", `[ "$1" = --version ] && { echo 1.5.18; exit 0; }
[ "$1" = usage ] && exit 1
mkdir ${quote(join(cwd, ".agents"))} && : > ${quote(join(cwd, ".agents", "hooks.json"))}
echo "connecting to sandbox server" >&2; exit 1`);
  await mkdir(join(env.XDG_CONFIG_HOME, "agent-mcp"), { recursive: true });
  await writeFile(join(env.XDG_CONFIG_HOME, "agent-mcp", "config.json"), JSON.stringify({
    backends: { agy: { transport: "print", binary, enabled: true } }, roles: { explorer: { agy: { model: "m" } } },
  }));
  const ran = await exec([cli, "run", "--backend", "agy", "--kind", "ask", "--prompt", "p", "--cwd", cwd], env, root);
  assert.equal(JSON.parse(ran.stdout).reason, "workspace_commands", ran.stdout);
  assert.match(ran.stderr, /hint: .*backends\.agy\.trusted_folders/);
});
