import { tokenFields, validTier, type Meta, type UsageGroup } from "./run-schemas.ts";
import { eventType, FINAL_STATES, terminal, toolName, validId } from "./states.ts";

/** What a running run is doing, from its events log (#66). */
export type Progress = { tool_calls: number; last_event_at?: number; last_event?: string; last_tool?: string };
const parsed = (line: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

export function progress() {
  let tool_calls = 0;
  let last_tool: string | undefined;
  let lastLine: string | undefined;
  return {
    add(line: string) {
      lastLine = line;
      // Tool types can also be written with JSON unicode escapes.
      if (!line.includes('"tool_') && !line.includes("\\u")) return;
      const event = parsed(line);
      if (event?.type === "tool_call") tool_calls++;
      if ((event?.type === "tool_call" || event?.type === "tool_result") && typeof event.name === "string" && toolName.test(event.name)) {
        last_tool = event.name;
      }
    },
    value(): Progress {
      const last = lastLine && parsed(lastLine);
      return {
        tool_calls,
        ...(last && typeof last.t === "number" && Number.isFinite(last.t) && { last_event_at: last.t }),
        ...(last && { last_event: typeof last.type === "string" && eventType.test(last.type) ? last.type : "?" }),
        ...(last_tool && { last_tool }),
      };
    },
  };
}

export const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

export function aggregate(metas: Meta[], since: number, until: number) {
  const groups = new Map<string, UsageGroup>();
  for (const meta of metas) {
    if (!terminal(meta.state)) continue;
    const { finished_at, model, state, tier, escalated_from } = meta;
    const backend = meta.request?.backend;
    if (!FINAL_STATES.has(state)
      || finished_at === undefined || !Number.isInteger(finished_at)
      || !Number.isFinite(new Date(finished_at).getTime())
      || typeof backend !== "string" || !backend || typeof model !== "string" || !model
      || (tier !== undefined && (typeof tier !== "string" || !validTier.test(tier)))
      || (escalated_from !== undefined && (typeof escalated_from !== "string" || !validId.test(escalated_from)))) {
      throw new Error("invalid terminal run metadata");
    }
    if (finished_at < since || finished_at >= until) continue;

    const key = JSON.stringify([backend, model, tier ?? null]);
    let group = groups.get(key);
    if (!group) {
      group = {
        backend, model, tier: tier ?? null, runs: 0, passed: 0, escalations: 0,
        tokens: {
          input_tokens: { sum: null, observed_runs: 0 },
          output_tokens: { sum: null, observed_runs: 0 },
          total_tokens: { sum: null, observed_runs: 0 },
        },
      };
      groups.set(key, group);
    }
    group.runs++;
    if (state === "succeeded") group.passed++;
    if (escalated_from !== undefined) group.escalations++;
    for (const field of tokenFields) {
      const value = meta.result?.usage?.[field];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) continue;
      const total = group.tokens[field];
      total.sum = (total.sum ?? 0) + value;
      total.observed_runs++;
    }
  }
  return {
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    groups: [...groups.values()].sort((a, b) =>
      compare(a.backend, b.backend) || compare(a.model, b.model) || compare(a.tier ?? "", b.tier ?? ""))
      .map((group) => ({ ...group, pass_rate: group.passed / group.runs, escalation_rate: group.escalations / group.runs })),
  };
}
