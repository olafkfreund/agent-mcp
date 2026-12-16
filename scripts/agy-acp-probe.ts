// #144 live probe of `agy acp`: records only the shape of what agy sends (names, kinds, rawInput keys, usage keys).
// It spends model turns, so it never runs in `npm test`. Run it by hand, with a scratch state folder:
//   XDG_STATE_HOME=$(mktemp -d) node scripts/agy-acp-probe.ts <case|all> <output-folder>
// Cases: mcp (A-mcp), mcp2 (A2-mcp-disallowed), builtin (B), default (C), slash (D, then E-load); all = every case but mcp2.
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerPermission, INITIALIZE_PARAMS } from "../src/backends/agy-acp.ts";
const out: any[] = [];
const log = (o: any) => { out.push(o); console.log(JSON.stringify(o)); };
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/API_KEY|_TOKEN|SECRET/.test(k)) env[k] = v;
const base = await mkdtemp(join(tmpdir(), "agy-acp-probe-"));
const outDir = process.argv[3] ?? base;
function session(label: string, kind: "ask" | "implement" | "review") {
  const p = spawn("agy", ["acp", "--cli_dir_name", "agent-mcp-child"], { cwd: base, env, stdio: ["pipe", "pipe", "ignore"] });
  let id = 0, buf = ""; const waits = new Map<number, (m: any) => void>(); let updates = 0;
  p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m: any; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && m.method === undefined && waits.has(m.id)) { waits.get(m.id)!(m); waits.delete(m.id); continue; }
    if (m.method === "session/request_permission") {
      const c = m.params?.toolCall ?? {};
      const d2 = answerPermission(kind, m.params, ["context7"], [], undefined, undefined);
      log({ label, ev: "permission", name: c.name, kind: c.kind, title: String(c.title ?? "").slice(0, 60), rawKeys: Object.keys(c.rawInput ?? {}), locations: (c.locations ?? []).length,
        server: c.rawInput?.ServerName, tool: c.rawInput?.ToolName, options: (m.params?.options ?? []).map((o: any) => o.kind), allowed: d2.allowed, reason: d2.reason });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: d2.answer }) + "\n");
    } else if (m.method === "session/update") {
      updates++;
      const u = m.params?.update ?? {};
      if (u.sessionUpdate === "tool_call") log({ label, ev: "tool_call", name: u.name, kind: u.kind, title: String(u.title ?? "").slice(0, 60), rawKeys: Object.keys(u.rawInput ?? {}), ...(typeof u.rawInput?.ServerName === "string" && { serverInAllowList: ["context7"].includes(u.rawInput.ServerName), serverIsAgentMcp: u.rawInput.ServerName === "agent-mcp" }) });
      else if (u.sessionUpdate !== "agent_message_chunk" && u.sessionUpdate !== "tool_call_update" && u.sessionUpdate !== "agent_thought_chunk") log({ label, ev: "update", type: u.sessionUpdate });
      if (u.sessionUpdate === "agent_message_chunk") text += u.content?.text ?? "";
    } else if (m.id !== undefined && m.method) {
      log({ label, ev: "agent_request", method: m.method });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported" } }) + "\n");
    }
  } });
  let text = "";
  const req = (method: string, params: any, ms = 240_000) => new Promise<any>((r) => { const n = ++id; waits.set(n, r);
    setTimeout(() => { if (waits.has(n)) { waits.delete(n); r({ timeout: true }); } }, ms);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
  return { p, req, get text() { return text; }, reset() { text = ""; }, get updates() { return updates; }, zero() { updates = 0; } };
}
async function run(label: string, kind: "ask" | "implement" | "review", mode: string, prompts: string[], cwd: string, extra: string[] = []) {
  const s = session(label, kind);
  const init = await s.req("initialize", INITIALIZE_PARAMS, 60_000);
  log({ label, ev: "init", agentCapabilities: init.result?.agentCapabilities, authMethods: (init.result?.authMethods ?? []).map((a: any) => a.id) });
  const ns = await s.req("session/new", { cwd, mcpServers: [], ...(extra.length && { additionalDirectories: extra }) }, 60_000);
  if (extra.length) log({ label, ev: "session_new", error: ns.error?.message ?? "ok" });
  const sid = ns.result?.sessionId;
  log({ label, ev: "session", modes: ns.result?.modes?.availableModes?.map((m: any) => m.id), configOptions: (ns.result?.configOptions ?? []).map((o: any) => `${o.id}:${o.category}`), keys: Object.keys(ns.result ?? {}) });
  log({ label, ev: "set_mode", r: (await s.req("session/set_mode", { sessionId: sid, modeId: mode }, 30_000)).error?.message ?? "ok" });
  log({ label, ev: "set_model", r: (await s.req("session/set_model", { sessionId: sid, modelId: "gemini-4-hydrogen-low" }, 30_000)).error?.message ?? "ok" });
  for (const text of prompts) {
    s.reset();
    const r = await s.req("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] });
    log({ label, ev: "prompt_done", prompt: text.slice(0, 40), stop: r.result?.stopReason, usageKeys: Object.keys(r.result?.usage ?? {}), usage: r.result?.usage, error: r.error?.code, replyLength: s.text.length });
  }
  s.p.kill("SIGTERM");
  return sid;
}
const cwd = await mkdtemp(join(base, "ws-"));
await writeFile(join(cwd, "README.md"), "probe workspace\n");
const which = process.argv[2] ?? "all";
if (which === "mcp2") await run("A2-mcp-disallowed", "ask", "plan", ["Use the agent-mcp MCP server: first list the resources the agent-mcp server offers, then call its agents_list tool. Reply in one line with what you got."], cwd);
if (which === "all" || which === "mcp") await run("A-mcp", "ask", "plan", ["Use the context7 MCP server: call its resolve-library-id tool with libraryName 'react' and query 'hooks'. Then list the resources the context7 server offers. Reply in one line with what you got."], cwd);
if (which === "all" || which === "builtin") await run("B-builtin", "ask", "plan", ["Use your subagent tool to ask a research subagent what 2+2 is. Then use your web search tool to look up today's date. Reply in one line."], cwd);
if (which === "all" || which === "default") await run("C-default", "implement", "default", ["Create a file named hello.txt in the workspace containing the word hi. Do not run any command."], cwd);
let sid: string | undefined;
if (which === "all" || which === "slash") sid = await run("D-slash", "ask", "plan", ["Reply with exactly: ok", "/help"], cwd);
if (sid) {
  const s = session("E-load", "ask");
  await s.req("initialize", INITIALIZE_PARAMS, 60_000); s.zero();
  const r = await s.req("session/load", { sessionId: sid, cwd, mcpServers: [] }, 60_000);
  log({ label: "E-load", ev: "load_done", error: r.error?.message, updatesBeforeResponse: s.updates });
  s.p.kill("SIGTERM");
}
await writeFile(join(outDir, `result-${which}.json`), JSON.stringify(out, null, 1));
process.exit(0);
