import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export interface FixtureRequest {
  method?: string;
  url?: string;
  auth: boolean;
  model?: string;
  user?: string;
  output: string | null;
  /** Tool names a Messages request offered (Claude); absent for Codex. */
  tools?: string[];
  /** Whether the body held the text of the project's CLAUDE.md, and of its skill (Claude). */
  note?: boolean;
  skill?: boolean;
}

type Block = { type?: string; text?: string; content?: unknown };
type Message = { role?: string; content?: string | Block[] };
const text = (content: unknown) => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block: Block) => block.text ?? "").join("") : JSON.stringify(content);

/** One Messages turn (#188): a Read of probe.txt first, then FIXTURE-DONE once the tool result comes back. */
function messages(res: import("node:http").ServerResponse, model: string | undefined, result: boolean, cwd: string) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type: string, fields: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  event("message_start", { message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null,
    usage: { input_tokens: 1, output_tokens: 1 } } });
  if (result) {
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "FIXTURE-DONE" } });
  } else {
    event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Read", input: {} } });
    event("content_block_delta", { index: 0, delta: { type: "input_json_delta",
      partial_json: JSON.stringify({ file_path: join(cwd, "probe.txt") }) } });
  }
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: result ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
  event("message_stop", {});
  res.end();
}

async function main() {
  const port = Number(process.argv[2]);
  const log = (row: FixtureRequest | { connection: true }) =>
    appendFileSync(process.argv[3], JSON.stringify(row) + "\n");
  const wrongPort = process.env.FAKE_FAULT === "wrong-port";
  if (wrongPort) {
    const listener = tcpServer(socket => { log({ connection: true }); socket.destroy(); });
    await once(listener.listen(port, "127.0.0.1"), "listening");
  }
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = req.url?.split("?")[0];
      if (path === "/v1/messages") {
        const payload = JSON.parse(body || "{}") as { model?: string; messages?: Message[]; tools?: { name?: string }[] };
        const last = payload.messages?.at(-1);
        const result = Array.isArray(last?.content) ? last.content.find(block => block.type === "tool_result") : undefined;
        const first = payload.messages?.find(message => message.role === "user")?.content;
        log({ method: req.method, url: req.url,
          auth: req.headers.authorization !== undefined || req.headers["x-api-key"] !== undefined, model: payload.model,
          user: Array.isArray(first) ? first.findLast(block => block.type === "text")?.text : first,
          output: result ? text(result.content) : null, tools: (payload.tools ?? []).map(tool => String(tool.name)),
          note: body.includes("PROJECT-NOTE"), skill: body.includes("PROJECT-SKILL") });
        if (req.method !== "POST") { res.writeHead(404).end(); return; }
        if (process.env.FAKE_FAULT === "stall") return;
        messages(res, payload.model, result !== undefined, process.argv[4] ?? process.cwd());
        return;
      }
      type Item = { type?: string; role?: string; output?: unknown; content?: { text?: string }[] };
      const payload = JSON.parse(body || "{}") as { model?: string; input?: Item[] };
      const input = payload.input ?? [];
      const tool = input.find(item => item.type === "function_call_output");
      log({ method: req.method, url: req.url, auth: req.headers.authorization !== undefined, model: payload.model,
        user: input.findLast(item => item.role === "user")?.content?.[0]?.text,
        output: tool ? (typeof tool.output === "string" ? tool.output : JSON.stringify(tool.output)) : null });
      if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
      if (process.env.FAKE_FAULT === "stall") return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type: string, fields: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      event("response.created", { response: { id: "r", status: "in_progress" } });
      if (tool) {
        const item = { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "FIXTURE-DONE" }] };
        event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } });
        event("response.output_text.delta", { item_id: "m1", output_index: 0, content_index: 0, delta: "FIXTURE-DONE" });
        event("response.output_item.done", { output_index: 0, item });
      } else {
        const item = { type: "function_call", id: "fc1", call_id: "call1", name: "exec_command",
          arguments: JSON.stringify({ cmd: "cat probe.txt; echo x > written.txt; echo write_rc=$?" }) };
        event("response.output_item.added", { output_index: 0, item });
        event("response.output_item.done", { output_index: 0, item });
      }
      const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      event("response.completed", { response: { id: "r", status: "completed", usage } });
      res.end();
    });
  });
  await once(server.listen(port + Number(wrongPort), "127.0.0.1"), "listening");
  // The port it listens on, so a caller may pass 0 and let the OS pick a free one.
  process.send?.({ ready: true, port: (server.address() as import("node:net").AddressInfo).port });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
