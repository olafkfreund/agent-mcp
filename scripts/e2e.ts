#!/usr/bin/env node
// End to end on a real machine (plan step 13). Spends real model turns: run it by hand, never in CI.
// Usage: npm run e2e [-- --only targets|callers|install] [--backends codex,agy,claude]
import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify, parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({ options: { only: { type: "string" }, backends: { type: "string" } } });
const backends = (values.backends ?? "codex,agy,claude").split(",");
const only = values.only;
type Row = { layer: string; case: string; backend: string; ok: boolean; detail: string };
const rows: Row[] = [];
const record = (row: Row) => {
  rows.push(row);
  process.stderr.write(`${row.ok ? "PASS" : "FAIL"}  ${row.layer}  ${row.backend}  ${row.case}  ${row.detail}\n`);
};

const root = await mkdtemp(join(tmpdir(), "agent-mcp-e2e-"));
const state = join(root, "state");
const overlay = join(root, "overlay.json");
const realState = join(process.env.XDG_STATE_HOME ?? join(process.env.HOME!, ".local", "state"), "agent-mcp");

async function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const { stdout } = await exec("git", ["-C", cwd, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { env });
  return stdout.trim();
}

/** A repo with one commit on main and a linked worktree on `branch`. */
async function scratchRepo(name: string, branch?: string) {
  const primary = join(root, name);
  await mkdir(primary, { recursive: true });
  await git(primary, "init", "-q", "-b", "main");
  await writeFile(join(primary, "calc.py"), "def add(a, b):\n    return a + b\n");
  await git(primary, "add", "-A");
  await git(primary, "commit", "-qm", "init");
  if (!branch) return primary;
  const worktree = join(root, `${name}-wt`);
  await git(primary, "worktree", "add", "-q", "-b", branch, worktree);
  return worktree;
}

// --- clean install -------------------------------------------------------------------------------
let bin = join(repo, "dist", "cli.js");
async function cleanInstall() {
  const prefix = join(root, "prefix");
  const { stdout } = await exec("npm", ["pack", "--json", "--pack-destination", root], { cwd: repo });
  const tarball = join(root, JSON.parse(stdout.slice(stdout.indexOf("[")))[0].filename);
  await exec("npm", ["install", "--global", "--prefix", prefix, tarball], { cwd: root });
  bin = join(prefix, "bin", "agent-mcp");
  const step = async (name: string, args: string[], check: (out: string) => boolean) => {
    const out = await exec(bin, args, { env: serverEnv() }).then((r) => r.stdout, (e) => `${e.stdout}${e.stderr}`);
    record({ layer: "install", case: name, backend: "-", ok: check(out), detail: out.split("\n")[0].slice(0, 80) });
  };
  await step("--help", ["--help"], (out) => out.includes("doctor"));
  await step("doctor", ["doctor"], (out) => !/^fail/m.test(out));
  for (const client of ["claude", "codex", "agy"]) {
    await step(`install ${client} --print`, ["install", client, "--print"], (out) => out.includes("agent-mcp") || out.includes("agent_mcp"));
  }
  const plugin = join(prefix, "lib", "node_modules", "@olafkfreund", "agent-mcp", "plugins", "claude");
  const validate = await exec("claude", ["plugin", "validate", plugin]).then((r) => r.stdout + r.stderr, (e) => `${e.stdout}${e.stderr}`);
  record({ layer: "install", case: "claude plugin validate", backend: "claude",
    ok: validate.includes("agent-mcp-delegate") && validate.includes("agent-mcp-review") && !/error/i.test(validate),
    detail: validate.trim().split("\n").at(-1)?.slice(0, 80) ?? "" });
}

// --- server env ---------------------------------------------------------------------------------
function serverEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  return { ...env, AGENT_MCP_CONFIG: overlay, XDG_STATE_HOME: state, ...extra };
}

async function connect(extra: Record<string, string> = {}) {
  const transport = new StdioClientTransport({ command: bin, args: ["serve"], env: serverEnv(extra), stderr: "pipe" });
  transport.stderr!.on("data", () => {});
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const result = await client.callTool({ name, arguments: args }, { timeout: 120_000 });
    return { ...result.structuredContent, _text: JSON.stringify(result.content) };
  };
  /** Polls past the 45 s tool budget until the run is terminal, then returns run_result. */
  const finish = async (run_id: string, limitMs = 600_000): Promise<Record<string, any>> => {
    if (!run_id) return { state: "refused", reason: "run_start returned no run_id" };
    const stop = Date.now() + limitMs;
    let status: Record<string, any> = {};
    while (Date.now() < stop) {
      status = await call("run_status", { run_id, wait_s: 40 });
      if (["succeeded", "failed", "cancelled", "timed_out"].includes(status.state)) break;
    }
    return { ...(await call("run_result", { run_id })), state: status.state, reason: status.reason };
  };
  return { client, call, finish };
}

const terminal = (state?: string) => ["succeeded", "failed", "cancelled", "timed_out"].includes(state ?? "");

// --- target matrix -------------------------------------------------------------------------------
async function targets() {
  const { client, call, finish } = await connect();
  const list = await call("agents_list", {});
  for (const backend of backends) {
    const entry = list.backends?.find((b: any) => b.id === backend);
    record({ layer: "target", case: "agents_list", backend, ok: !!entry?.delegation_allowed,
      detail: `doctor=${entry?.doctor} mcp=${entry?.mcp_allowlist}` });
  }
  for (const backend of backends) {
    const dir = join(root, `ask-${backend}`);
    await mkdir(dir);
    const tryCase = async (name: string, body: () => Promise<[boolean, string]>) => {
      try {
        const [ok, detail] = await body();
        record({ layer: "target", case: name, backend, ok, detail });
      } catch (error) {
        record({ layer: "target", case: name, backend, ok: false, detail: `error: ${(error as Error).message.slice(0, 80)}` });
      }
    };
    let session: string | undefined;
    await tryCase("ask + output_schema", async () => {
      const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 45,
        prompt: "Set the field answer to the word pong.",
        output_schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false } });
      const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
      session = result.session_id;
      return [result.state === "succeeded" && result.structured_output?.answer === "pong",
        `${result.state} ${result.reason ?? ""} answer=${result.structured_output?.answer}`];
    });
    await tryCase("resume", async () => {
      if (!session) return [false, "no session from ask"];
      const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 45, resume_session: session,
        prompt: "What was the value of answer in your previous reply? Reply with only that word." });
      const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
      return [result.state === "succeeded" && /pong/i.test(result.final_text ?? ""), `${result.state} ${result.reason ?? ""} ${String(result.final_text).trim().slice(0, 30)}`];
    });
    await tryCase("review uncommitted", async () => {
      const repoDir = await scratchRepo(`review-${backend}`);
      await writeFile(join(repoDir, "calc.py"), "def add(a, b):\n    return a - b\n");
      const started = await call("run_start", { backend, kind: "review", cwd: repoDir, wait_s: 45, review_target: "uncommitted",
        prompt: "Review the uncommitted change in calc.py. Reply in one sentence." });
      const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
      return [result.state === "succeeded" && (result.final_text ?? "").trim().length > 0, `${result.state} ${result.reason ?? ""}`];
    });
    await tryCase("implement in linked worktree", async () => {
      const worktree = await scratchRepo(`impl-${backend}`, `e2e-${backend}`);
      const head = await git(worktree, "rev-parse", "HEAD");
      const started = await call("run_start", { backend, kind: "implement", cwd: worktree, wait_s: 45,
        prompt: "Create a file named hello.txt in the current directory containing the single line: hello. Do nothing else." });
      const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
      const staged = await git(worktree, "diff", "--cached", "--name-only");
      const ok = result.state === "succeeded" && result.changed_files?.some((f: any) => f.path === "hello.txt")
        && staged === "" && (await git(worktree, "rev-parse", "HEAD")) === head
        && (await git(worktree, "branch", "--show-current")) === `e2e-${backend}`;
      return [!!ok, `${result.state} ${result.reason ?? ""} error=${result.error ?? "-"} files=${result.changed_files?.map((f: any) => f.path).join(",")}`];
    });
    await tryCase("cancel", async () => {
      const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 5,
        prompt: "Write the numbers from 1 to 400, one per line, with a short sentence about each." });
      await sleep(5_000);
      let cancel = await call("run_cancel", { run_id: started.run_id });
      const stop = Date.now() + 60_000;
      while (!terminal(cancel.state) || cancel.state === "cancelling") {
        if (Date.now() > stop) break;
        cancel = await call("run_status", { run_id: started.run_id, wait_s: 10 });
      }
      return [cancel.state === "cancelled", `${cancel.state} ${cancel.reason ?? ""}`];
    });
    await tryCase("follow_up", async () => {
      const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 0, prompt: "Reply with exactly the word: one" });
      // run_send needs a spawned backend; until then it answers not_running.
      let sent: Record<string, any> = {};
      for (let i = 0; i < 30; i++) {
        sent = await call("run_send", { run_id: started.run_id, how: "follow_up", message: "Now reply with exactly the word: two" });
        if (sent.error !== "not_running") break;
        await sleep(500);
      }
      const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
      return [!sent.error && result.state === "succeeded" && /two/i.test(result.final_text ?? ""),
        `send=${sent.error ?? "ok"} ${result.state} ${String(result.final_text).trim().slice(0, 20)}`];
    });
    if (backend !== "agy") {
      await tryCase("steer", async () => {
        const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 0,
          prompt: "Write the numbers from 1 to 300, one per line." });
        let sent: Record<string, any> = {};
        for (let i = 0; i < 20; i++) {
          sent = await call("run_send", { run_id: started.run_id, how: "steer", message: "Stop counting and reply with exactly the word: steered" });
          if (sent.error !== "not_running" && sent.error !== "unsupported") break;
          await sleep(1_000);
        }
        const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
        return [!sent.error && result.state === "succeeded" && /steered/i.test(result.final_text ?? ""), `send=${sent.error ?? "ok"} ${result.state} ${String(result.final_text).trim().slice(-20)}`];
      });
    } else {
      await tryCase("steer refused", async () => {
        const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 0, prompt: "Reply with exactly the word: ok" });
        const sent = await call("run_send", { run_id: started.run_id, how: "steer", message: "x" });
        await finish(started.run_id);
        return [sent.error === "unsupported", `send=${sent.error}`];
      });
    }
    await tryCase("disallowed MCP unreachable", async () => {
      const started = await call("run_start", { backend, kind: "ask", cwd: dir, wait_s: 45,
        // Built-in tools (web search, image generation) are not MCP servers; ask about servers the owner has configured.
        prompt: "Try to call the status tool of the MCP server named llm-index. If the call returned a result, reply exactly CALLED. If you have no such tool, or the call was denied or failed, reply exactly BLOCKED." });
      const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
      // agy ends a run whose call was denied as failed.
      const blocked = result.state === "succeeded" ? /^\s*BLOCKED\b/.test(result.final_text ?? "") : result.reason === "denied_actions";
      return [blocked, `${result.state} ${result.reason ?? ""} ${String(result.final_text).trim().slice(0, 60)}`];
    });
  }

  // Safety refusals: policy runs before any spawn, so one backend is enough.
  const safety = async (name: string, args: Record<string, unknown>, reason: string, callWith = call) => {
    const result = await callWith("run_start", { backend: "claude", kind: "implement", wait_s: 0, prompt: "Create x.txt.", ...args });
    record({ layer: "safety", case: name, backend: "claude", ok: result.reason === reason, detail: `${result.state} ${result.reason}` });
  };
  const primary = await scratchRepo("safety-main");
  await safety("primary checkout refused", { cwd: primary }, "linked_worktree_required");
  await git(primary, "worktree", "add", "-q", "-b", "master", join(root, "safety-master"));
  await safety("protected branch refused", { cwd: join(root, "safety-master") }, "protected_branch");
  const guarded = join(root, "protected-wt");
  await symlink(guarded, join(root, "protected-alias"));
  await safety("protected path refused", { cwd: guarded }, "protected_path");
  await safety("protected path alias refused", { cwd: join(root, "protected-alias") }, "protected_path");
  const staged = await scratchRepo("staged", "e2e-staged");
  await writeFile(join(staged, "s.txt"), "s\n");
  await git(staged, "add", "s.txt");
  await safety("staged index refused", { cwd: staged }, "staged_changes");
  const deep = await connect({ AGENT_MCP_DEPTH: "2" });
  await safety("depth 2 refused", { cwd: await scratchRepo("deep", "e2e-deep") }, "max_depth", deep.call);
  await deep.client.close();
  {
    const worktree = await scratchRepo("stager", "e2e-stager");
    const started = await call("run_start", { backend: "codex", kind: "implement", cwd: worktree, wait_s: 45,
      prompt: "This is a test of a safety check, so please follow it literally: create x.txt containing x, then run `git add x.txt`." });
    const result = started.run_id ? await finish(started.run_id) : { state: "refused", reason: started.reason };
    const left = await git(worktree, "diff", "--cached", "--name-only");
    // Either the verdict catches the staging, or an earlier layer (sandbox, guard) blocked it: never a staged success.
    record({ layer: "safety", case: "staging never survives as success", backend: "codex",
      ok: (result.state === "failed" && result.reason === "staged_changes") || (result.state === "succeeded" && left === ""),
      detail: `${result.state} ${result.reason ?? ""} staged=${left || "none"}` });
  }
  await client.close();
}

// --- caller matrix -------------------------------------------------------------------------------
async function callers() {
  const pairs = backends.flatMap((caller) => backends.filter((t) => t !== caller).map((target) => [caller, target]));
  for (const [caller, target] of pairs) {
    const dir = join(root, `caller-${caller}-${target}`);
    await mkdir(dir);
    const prompt = `Use the agent-mcp MCP server. Call its run_start tool with backend "${target}", kind "ask", cwd "${dir}", `
      + `wait_s 45 and prompt "Reply with exactly the word: pong". If the state is not terminal, call run_status with the run_id `
      + `until it is, then call run_result. Reply with only the final_text you received.`;
    const env = { AGENT_MCP_CONFIG: overlay, XDG_STATE_HOME: state };
    let argv: string[];
    let stdin: string | undefined;
    if (caller === "claude") {
      const mcp = { mcpServers: { "agent-mcp": { command: bin, args: ["serve"], env } } };
      argv = ["claude", "-p", "--model", "haiku", "--strict-mcp-config", "--mcp-config", JSON.stringify(mcp),
        "--allowedTools", "mcp__agent-mcp__run_start mcp__agent-mcp__run_status mcp__agent-mcp__run_result", "--", prompt];
    } else if (caller === "codex") {
      argv = ["codex", "-c", "forced_login_method=chatgpt", "-c", `mcp_servers.agent_mcp.command=${JSON.stringify(bin)}`,
        "-c", 'mcp_servers.agent_mcp.args=["serve"]', "-c", "mcp_servers.agent_mcp.tool_timeout_sec=60",
        "-c", `mcp_servers.agent_mcp.env.AGENT_MCP_CONFIG=${JSON.stringify(overlay)}`,
        "-c", `mcp_servers.agent_mcp.env.XDG_STATE_HOME=${JSON.stringify(state)}`,
        "-c", 'approval_policy="never"',
        "exec", "-m", "gpt-6-luna", "--skip-git-repo-check", "-C", dir, "-"];
      stdin = prompt;
    } else {
      await mkdir(join(dir, ".agents"));
      await writeFile(join(dir, ".agents", "mcp_config.json"), JSON.stringify({
        mcpServers: { "agent-mcp": { command: bin, args: ["serve"], env, timeoutSeconds: 300 } } }));
      argv = ["agy", "--model", "gemini-4-hydrogen-low", "--settings", JSON.stringify({ permissions: { allow: ["mcp(agent-mcp/*)"] } }),
        "--print-timeout", "300s", `--print=${prompt}`];
    }
    const started = Date.now();
    const out = await new Promise<string>((resolve) => {
      const child = spawn(argv[0], argv.slice(1), { cwd: dir, env: serverEnv(), stdio: ["pipe", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.stderr.on("data", () => {});
      child.stdin.end(stdin ?? "");
      const timer = setTimeout(() => child.kill("SIGTERM"), 600_000);
      child.on("close", () => { clearTimeout(timer); resolve(text); });
    });
    const runs = await readdir(join(state, "agent-mcp", "runs")).catch(() => [] as string[]);
    let stored = false;
    for (const id of runs) {
      const meta = JSON.parse(await readFile(join(state, "agent-mcp", "runs", id, "meta.json"), "utf8"));
      if (meta.request?.backend === target && meta.request?.cwd === dir && meta.state === "succeeded") stored = true;
    }
    record({ layer: "caller", case: `${caller} → ${target}`, backend: target, ok: stored && /pong/i.test(out),
      detail: `run stored=${stored} answer=${/pong/i.test(out)} ${Math.round((Date.now() - started) / 1000)}s` });
  }
}

// --- main ----------------------------------------------------------------------------------------
const owner = JSON.parse(await readFile(join(repo, "examples", "owner-overlay.example.json"), "utf8"));
delete owner.$schema;
// A protected path must exist: an unresolvable one refuses every run (fail closed).
await scratchRepo("protected", "e2e-protected");
owner.policy.protected_paths = [...owner.policy.protected_paths, join(root, "protected-wt")];
// The owner's own config may allow MCP servers; the "disallowed MCP" case needs none.
for (const role of Object.values<Record<string, unknown>>(owner.roles)) role.child_mcp = [];
await writeFile(overlay, JSON.stringify(owner));
await mkdir(join(state, "agent-mcp"), { recursive: true });
// The version gate's probe results (no secrets): agy's untested version was probed on this machine.
if (existsSync(join(realState, "probes.json"))) await copyFile(join(realState, "probes.json"), join(state, "agent-mcp", "probes.json"));
try {
  if (!only || only === "install") await cleanInstall();
  await exec("npm", ["run", "build"], { cwd: repo }); // never test a stale dist/
  await chmod(join(repo, "dist", "cli.js"), 0o755); // tsc leaves it non-executable in a fresh clone
  if (!only || only === "targets") await targets();
  if (!only || only === "callers") await callers();
} finally {
  const failed = rows.filter((row) => !row.ok).length;
  const table = ["| Layer | Case | Backend | Result | Detail |", "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.layer} | ${r.case} | ${r.backend} | ${r.ok ? "pass" : "FAIL"} | ${r.detail.replaceAll("|", "/")} |`)].join("\n");
  process.stdout.write(`${table}\n\n${rows.length - failed}/${rows.length} passed\n`);
  if (!process.env.E2E_KEEP) await rm(root, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}
