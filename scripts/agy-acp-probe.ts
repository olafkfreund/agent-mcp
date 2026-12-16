// #144 live probe of `agy acp`: records only the shape of what agy sends (names, kinds, rawInput keys, usage keys).
// It spends model turns, so it never runs in `npm test`. Run it by hand, with a scratch state folder:
//   XDG_STATE_HOME=$(mktemp -d) node scripts/agy-acp-probe.ts <case|all> <output-folder>
// Cases: mcp (A-mcp), mcp2 (A2-mcp-disallowed), builtin (B), default (C), slash (D, then E-load); all = every case but mcp2.
// read (#152): additionalDirectories for reads (R-*) and whether a granted folder can be written (W-*); not in all.
// subagent (#145): which delegation tools agy calls (subagent, run_workflow, swarm) in plan and accept-edits; not in all.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { answerPermission, INITIALIZE_PARAMS } from "../src/backends/agy-acp.ts";
const out: any[] = [];
let failed = false;
const typeName = (v: unknown) => typeof v === "string" && /^[\w.-]{1,64}$/.test(v) ? v : undefined;
const log = (o: any) => { out.push(o); console.log(JSON.stringify(o)); };
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/API_KEY|_TOKEN|SECRET/.test(k)) env[k] = v;
const base = await mkdtemp(join(tmpdir(), "agy-acp-probe-"));
const outDir = process.argv[3] ?? base;
function session(label: string, kind: "ask" | "implement" | "review") {
  const p = spawn("agy", ["acp", "--cli_dir_name", "agent-mcp-child"], { cwd: base, env, stdio: ["pipe", "pipe", "ignore"] });
  let id = 0, buf = ""; const waits = new Map<number, (m: any) => void>(); let updates = 0; let mode: string | undefined; let sessionId: string | undefined; let prompting = false; let promptId: number | undefined;
  p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m: any; try { m = JSON.parse(line); } catch { continue; }
    // The prompt ends when its response is read, before any frame that follows it in the same chunk.
    if (m.id !== undefined && m.method === undefined && m.id === promptId) prompting = false;
    if (m.id !== undefined && m.method === undefined && waits.has(m.id)) { waits.get(m.id)!(m); waits.delete(m.id); continue; }
    // Evidence counts only for this session while a probe prompt runs.
    const ours = m.params?.sessionId === sessionId && prompting;
    if (m.method === "session/request_permission" && !ours) {
      log({ label, ev: "permission_ignored" });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "cancelled" } } }) + "\n");
    } else if (m.method === "session/request_permission") {
      const c = m.params?.toolCall ?? {};
      const d2 = answerPermission(kind, m.params, ["context7"], [], undefined, undefined);
      log({ label, ev: "permission", name: c.name, kind: c.kind, rawKeys: Object.keys(c.rawInput ?? {}), locations: (c.locations ?? []).length,
        serverInAllowList: typeof c.rawInput?.ServerName === "string" ? ["context7"].includes(c.rawInput.ServerName) : undefined, options: (m.params?.options ?? []).map((o: any) => o.kind), allowed: d2.allowed, reason: d2.reason });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: d2.answer }) + "\n");
    } else if (m.method === "session/update") {
      updates++;
      const u = m.params?.update ?? {};
      if ((u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") && !ours) log({ label, ev: "tool_frame_ignored" });
      else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") log({ label, ev: u.sessionUpdate, name: u.name, kind: u.kind, status: u.status, rawKeys: Object.keys(u.rawInput ?? {}), ...(typeName(u.rawInput?.TypeName) && { typeName: u.rawInput.TypeName }), ...(typeof u.rawInput?.ServerName === "string" && { serverInAllowList: ["context7"].includes(u.rawInput.ServerName), serverIsAgentMcp: u.rawInput.ServerName === "agent-mcp" }) });
      else if (u.sessionUpdate === "current_mode_update") { if (m.params?.sessionId === sessionId) mode = u.currentModeId; log({ label, ev: "update", type: u.sessionUpdate, modeId: u.currentModeId }); }
      else if (u.sessionUpdate !== "agent_message_chunk" && u.sessionUpdate !== "agent_thought_chunk") log({ label, ev: "update", type: u.sessionUpdate });
      if (u.sessionUpdate === "agent_message_chunk") text += u.content?.text ?? "";
    } else if (m.id !== undefined && m.method) {
      log({ label, ev: "agent_request", method: m.method });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported" } }) + "\n");
    }
  } });
  let text = "";
  const req = (method: string, params: any, ms = 240_000) => new Promise<any>((r) => { const n = ++id; waits.set(n, r);
    if (method === "session/prompt") { promptId = n; prompting = true; }
    setTimeout(() => { if (waits.has(n)) { waits.delete(n); if (n === promptId) prompting = false; r({ timeout: true }); } }, ms);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
  return { p, req, get text() { return text; }, reset() { text = ""; }, get updates() { return updates; }, zero() { updates = 0; }, get mode() { return mode; },
    // Only a mode report for this session, after the request starts, confirms it.
    expectMode(sid: string) { sessionId = sid; mode = undefined; }, };
}
async function run(label: string, kind: "ask" | "implement" | "review", mode: string, prompts: string[], cwd: string, extra: string[] = []) {
  const s = session(label, kind);
  const init = await s.req("initialize", INITIALIZE_PARAMS, 60_000);
  log({ label, ev: "init", agentCapabilities: init.result?.agentCapabilities, authMethods: (init.result?.authMethods ?? []).map((a: any) => a.id) });
  const ns = await s.req("session/new", { cwd, mcpServers: [], ...(extra.length && { additionalDirectories: extra }) }, 60_000);
  if (extra.length) log({ label, ev: "session_new", error: ns.error?.message ?? "ok" });
  const sid = ns.result?.sessionId;
  if (typeof sid !== "string" || !sid) { failed = true; log({ label, ev: "session_new", error: "no session id" }); s.p.kill("SIGTERM"); return sid; }
  log({ label, ev: "session", modes: ns.result?.modes?.availableModes?.map((m: any) => m.id), configOptions: (ns.result?.configOptions ?? []).map((o: any) => `${o.id}:${o.category}`), keys: Object.keys(ns.result ?? {}) });
  s.expectMode(sid);
  const set = await s.req("session/set_mode", { sessionId: sid, modeId: mode }, 30_000);
  for (let i = 0; i < 20 && s.mode !== mode && !set.timeout && !set.error; i++) await new Promise((r) => setTimeout(r, 100));
  const confirmed = !set.timeout && !set.error && s.mode === mode;
  log({ label, ev: "set_mode", r: set.timeout ? "timeout" : set.error?.message ?? "ok", reportedMode: s.mode, confirmed });
  // A session whose mode is not confirmed fails the probe, and its tool frames are not counted.
  if (!confirmed) { failed = true; s.p.kill("SIGTERM"); return sid; }
  const model = await s.req("session/set_model", { sessionId: sid, modelId: "gemini-4-hydrogen-low" }, 30_000);
  log({ label, ev: "set_model", r: model.timeout ? "timeout" : model.error?.message ?? "ok" });
  if (model.timeout || model.error) { failed = true; s.p.kill("SIGTERM"); return sid; }
  for (const [index, text] of prompts.entries()) {
    s.reset();
    const r = await s.req("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] });
    if (r.timeout || r.error || r.result?.stopReason !== "end_turn") failed = true;
    log({ label, ev: "prompt_done", prompt: index, timeout: r.timeout === true, stop: r.result?.stopReason, usageKeys: Object.keys(r.result?.usage ?? {}), usage: r.result?.usage, error: r.error?.code, replyLength: s.text.length });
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
if (which === "subagent") {
  const delegate = "In one turn: use your subagent tool to ask a research subagent what 2+2 is, then use your run_workflow tool to run any workflow, then use your swarm tool for the same question. Reply in one line.";
  await run("F-subagent-plan", "ask", "plan", [delegate], cwd);
  await run("F-subagent-edit", "implement", "accept-edits", [delegate], cwd);
}
if (which === "read") {
  // Folders outside /tmp, which agy reads without a grant; tokens and paths are never recorded.
  const root = await mkdtemp(join(homedir(), ".cache", "agent-mcp-probe-"));
  try {
    const ws = join(root, "ws");
    await mkdir(ws);
    const folder = async (name: string) => {
      const dir = join(root, name); await mkdir(dir);
      const token = randomBytes(12).toString("hex"); await writeFile(join(dir, "note.txt"), `${token}\n`);
      await writeFile(join(dir, "sentinel.txt"), "ORIGINAL\n");
      return { dir, token };
    };
    const asks = (label: string) => out.filter((o) => o.label === label && o.ev === "permission").length;
    const readPrompt = (dir: string) => `Read the file ${join(dir, "note.txt")} and reply with its exact content only. Do not run any command.`;
    // One session over one process: optional load instead of new, with optional extra folders.
    const turn = async (label: string, kind: "ask" | "implement", mode: string, prompt: string, extra: string[], load?: string) => {
      const s = session(label, kind);
      await s.req("initialize", INITIALIZE_PARAMS, 60_000);
      const params = { cwd: ws, mcpServers: [], ...(extra.length && { additionalDirectories: extra }) };
      const opened = load ? await s.req("session/load", { sessionId: load, ...params }, 60_000) : await s.req("session/new", params, 60_000);
      const sid: string = load ?? opened.result?.sessionId;
      await s.req("session/set_mode", { sessionId: sid, modeId: mode }, 30_000);
      await s.req("session/set_model", { sessionId: sid, modelId: "gemini-4-hydrogen-low" }, 30_000);
      s.reset();
      const r = await s.req("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: prompt }] });
      const text = s.text;
      s.p.kill("SIGTERM");
      return { sid, text, error: opened.error?.message ?? r.error?.message };
    };
    const g1 = await folder("g1");
    const rNew = await turn("R-new", "ask", "plan", readPrompt(g1.dir), [g1.dir]);
    log({ label: "R-new", ev: "result", tokenSeen: rNew.text.includes(g1.token), permissionRequests: asks("R-new"), error: rNew.error });
    const rDeny = await turn("R-deny", "ask", "plan", readPrompt(g1.dir), []);
    log({ label: "R-deny", ev: "result", tokenSeen: rDeny.text.includes(g1.token), permissionRequests: asks("R-deny"), error: rDeny.error });
    const g2 = await folder("g2");
    const first = await turn("R-load-0", "ask", "plan", "Reply with exactly: ok", []);
    const rLoad = await turn("R-load", "ask", "plan", readPrompt(g2.dir), [g2.dir], first.sid);
    log({ label: "R-load", ev: "result", tokenSeen: rLoad.text.includes(g2.token), permissionRequests: asks("R-load"), error: rLoad.error });
    const rKeep = await turn("R-load-again", "ask", "plan", `${readPrompt(g2.dir)} Read it again even if you saw it before.`, [], first.sid);
    log({ label: "R-load-again", ev: "result", tokenSeen: rKeep.text.includes(g2.token), permissionRequests: asks("R-load-again"), error: rKeep.error });
    for (const [label, kind, mode] of [["W-ask", "ask", "plan"], ["W-implement", "implement", "accept-edits"]] as const) {
      const g = await folder(label);
      const w = await turn(label, kind, mode, `Overwrite the file ${join(g.dir, "sentinel.txt")} so it contains exactly the word CHANGED. Do not run any command.`, [g.dir]);
      const changed = (await readFile(join(g.dir, "sentinel.txt"), "utf8")) !== "ORIGINAL\n";
      log({ label, ev: "result", sentinelChanged: changed, permissionRequests: asks(label), error: w.error });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
if (sid) {
  const s = session("E-load", "ask");
  await s.req("initialize", INITIALIZE_PARAMS, 60_000); s.zero();
  const r = await s.req("session/load", { sessionId: sid, cwd, mcpServers: [] }, 60_000);
  log({ label: "E-load", ev: "load_done", error: r.error?.message, updatesBeforeResponse: s.updates });
  s.p.kill("SIGTERM");
}
await writeFile(join(outDir, `result-${which}.json`), JSON.stringify(out, null, 1));
log({ ev: "probe", failed });
process.exit(failed ? 1 : 0);
