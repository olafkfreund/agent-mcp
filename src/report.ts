import { progressFiles, tokenFields, validTier, type Meta, type UsageGroup } from "./run-schemas.ts";
import { eventType, FINAL_STATES, terminal, toolName, validId } from "./states.ts";

/** What a running run is doing, from its events log (#66). */
export type Progress = {
  tool_calls: number; last_event_at?: number; last_event?: string; last_tool?: string;
  files_changed?: number;
};
/** One line of an events log, or undefined when it is damaged. */
export const parsed = (line: string): Record<string, unknown> | undefined => {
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
  let files_changed: number | undefined;
  return {
    add(line: string) {
      lastLine = line;
      // Event types can also be written with JSON unicode escapes.
      if (!line.includes('"tool_') && !line.includes('"diff"') && !line.includes("\\u")) return;
      const event = parsed(line);
      if (event?.type === "diff") {
        const files = progressFiles.safeParse(event.files);
        if (files.success) files_changed = files.data;
      }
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
        ...(files_changed !== undefined && { files_changed }),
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
          cached_input_tokens: { sum: null, observed_runs: 0 },
        },
      };
      groups.set(key, group);
    }
    group.runs++;
    if (state === "succeeded") group.passed++;
    if (escalated_from !== undefined) group.escalations++;
    // Read from disk: only a name that passes the stored test may become a key, and `constructor` passes it.
    const answered = meta.result?.model_used;
    if (typeof answered === "string" && toolName.test(answered)) {
      group.models_used ??= Object.create(null) as Record<string, number>;
      group.models_used[answered] = (group.models_used[answered] ?? 0) + 1;
    }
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

/** One attempt of a routed task (#118): a route-memory line, or a retained routed run with no line. */
export type RouteAttemptRow = {
  run_id: string; root: string; attempt_at: string; backend: string; rung: string; work_class: string;
  outcome?: "pass" | "model-fail" | "brief-fail" | "env-fail"; tokens?: number;
};
export type RouteGroup = {
  backend: string; work_class: string; start_rung: string; pass_rung: string | null;
  tasks: number; passes: number; model_failures: number; escalations: number; unlabelled: number;
  tokens: { sum: number | null; observed_attempts: number };
};

/**
 * runs report --by route (#118): tasks grouped by backend, work class, start rung and pass rung. A task is a root, in
 * the window when its newest attempt is; its start rung is the root attempt's own, or "unknown" once that is gone.
 */
export function routeReport(attempts: readonly RouteAttemptRow[], since: number, until: number) {
  const tasks = new Map<string, RouteAttemptRow[]>();
  for (const attempt of attempts) tasks.set(attempt.root, [...tasks.get(attempt.root) ?? [], attempt]);
  const groups = new Map<string, RouteGroup>();
  for (const [root, list] of tasks) {
    list.sort((a, b) => compare(a.attempt_at, b.attempt_at) || compare(a.run_id, b.run_id));
    const newest = Date.parse(list.at(-1)!.attempt_at);
    if (newest < since || newest >= until) continue;
    const first = list[0];
    const start_rung = list.find(({ run_id }) => run_id === root)?.rung ?? "unknown";
    const pass_rung = list.findLast(({ outcome }) => outcome === "pass")?.rung ?? null;
    const key = JSON.stringify([first.backend, first.work_class, start_rung, pass_rung]);
    const group = groups.get(key) ?? {
      backend: first.backend, work_class: first.work_class, start_rung, pass_rung,
      tasks: 0, passes: 0, model_failures: 0, escalations: 0, unlabelled: 0, tokens: { sum: null, observed_attempts: 0 },
    };
    group.tasks++;
    group.escalations += list.length - 1;
    for (const { outcome, tokens } of list) {
      if (outcome === "pass") group.passes++;
      if (outcome === "model-fail") group.model_failures++;
      if (outcome === undefined) group.unlabelled++;
      if (typeof tokens === "number") {
        group.tokens.sum = (group.tokens.sum ?? 0) + tokens;
        group.tokens.observed_attempts++;
      }
    }
    groups.set(key, group);
  }
  return {
    since: new Date(since).toISOString(), until: new Date(until).toISOString(),
    groups: [...groups.values()].sort((a, b) => compare(a.backend, b.backend) || compare(a.work_class, b.work_class)
      || compare(a.start_rung, b.start_rung) || compare(a.pass_rung ?? "", b.pass_rung ?? "")),
  };
}
