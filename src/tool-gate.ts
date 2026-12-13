import { childMcpTools } from "./config.ts";
import { toolAllowed } from "./policy.ts";

export function toolGate(encodedRules: string, input: string, nonce: string): { code: 0 | 2; message?: string } {
  try {
    const bytes = Buffer.from(encodedRules, "base64url");
    // Buffer's decoder silently skips invalid characters.
    if (!nonce || bytes.toString("base64url") !== encodedRules) return { code: 2 };
    const rules = childMcpTools.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    const hook = JSON.parse(input);
    const server = hook?.mcp_server?.name;
    if (typeof server !== "string" || !server || typeof hook.tool_name !== "string") return { code: 2 };
    const prefix = `mcp__${server}__`;
    if (!hook.tool_name.startsWith(prefix)) return { code: 2 };
    const tool = hook.tool_name.slice(prefix.length);
    if (!toolAllowed(rules, server, tool)) {
      return { code: 2, message: `blocked by child_mcp_tools [${nonce}]: ${server}/${tool}` };
    }
    return { code: 0 };
  } catch {
    return { code: 2 };
  }
}
