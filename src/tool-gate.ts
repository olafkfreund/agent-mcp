import { toolAllowed, type ToolRules } from "./policy.ts";

const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `childMcpTools` of src/config.ts by hand, because this runs before every MCP call of a child and zod is slow to load.
 * test/tool-gate.test.ts keeps the two equal, except that a `__proto__` server, which zod drops, is refused here.
 */
function validRules(value: unknown): value is ToolRules {
  return plain(value) && Object.entries(value).every(([server, rule]) => {
    if (!server || server === "__proto__" || !plain(rule)) return false;
    const [[kind, patterns] = [], ...others] = Object.entries(rule);
    return others.length === 0 && (kind === "allow" || kind === "block")
      && Array.isArray(patterns) && patterns.length >= 1 && patterns.length <= 64
      && patterns.every((pattern) => typeof pattern === "string" && /^[A-Za-z0-9_.*-]{1,128}$/.test(pattern));
  });
}

export function toolGate(encodedRules: string, input: string, nonce: string): { code: 0 | 2; message?: string } {
  try {
    const bytes = Buffer.from(encodedRules, "base64url");
    // Buffer's decoder silently skips invalid characters.
    if (!nonce || bytes.toString("base64url") !== encodedRules) return { code: 2 };
    const rules: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!validRules(rules)) return { code: 2 };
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
