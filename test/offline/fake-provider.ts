import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

export interface FixtureRequest {
  method?: string;
  url?: string;
  auth: boolean;
  model?: string;
  user?: string;
  output: string | null;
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
  process.send?.("ready");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
