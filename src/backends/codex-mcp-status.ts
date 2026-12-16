// mcpServerStatus/list, hand-written for #114 and #146: the generated 0.172 closure does not have it (Codex 0.177/0.178 does).
// Only the fields the inventory and tool-rule checks read are typed; parseStatusPage validates them at runtime.

export type StatusParams = {
  cursor?: string | null;
  detail?: "full" | "toolsAndAuthOnly";
  threadId?: string | null;
  serverName?: string | null;
};

export type StatusRow = {
  name: string;
  tools: string[];
  toolsError: string | null;
  environmentId: string | null;
  pluginId: string | null;
  runtimeStatus: unknown;
};

const nullableString = (value: unknown) => value === null || typeof value === "string";
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One page of mcpServerStatus/list. Throws on any shape it does not expect; an absent environmentId is null. */
export function parseStatusPage(value: unknown): { rows: StatusRow[]; next: string | null } {
  if (!isObject(value) || !Array.isArray(value.data) || !nullableString(value.nextCursor)) {
    throw new Error("invalid mcpServerStatus/list page");
  }
  const rows = value.data.map((row): StatusRow => {
    if (!isObject(row) || typeof row.name !== "string" || !isObject(row.tools) || !nullableString(row.toolsError)
      || !nullableString(row.pluginId) || !(row.environmentId === undefined || nullableString(row.environmentId))) {
      throw new Error("invalid mcpServerStatus/list row");
    }
    return {
      name: row.name, tools: Object.keys(row.tools), toolsError: row.toolsError as string | null,
      environmentId: (row.environmentId ?? null) as string | null, pluginId: row.pluginId as string | null,
      runtimeStatus: row.runtimeStatus,
    };
  });
  return { rows, next: value.nextCursor as string | null };
}
