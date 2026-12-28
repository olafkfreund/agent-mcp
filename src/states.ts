// Shared run state names, identifiers and summary projection. No imports, so the status line stays dependency-free.

export const RUN_STATES = [
  "queued", "running", "cancelling", "reviewing", "succeeded", "failed", "cancelled", "timed_out",
] as const;
export type RunState = (typeof RUN_STATES)[number];

/** Active states in the status line's display order. */
export const UNFINISHED = ["queued", "running", "reviewing", "cancelling"] as const;
export type UnfinishedState = (typeof UNFINISHED)[number];
export type FinalState = Exclude<RunState, UnfinishedState>;

/** The persisted terminal states; unlike terminal(), anything else (missing, unknown) is not finished. */
export const FINAL_STATES = new Set<unknown>(["succeeded", "failed", "cancelled", "timed_out"]);

/** The states a run has a process or a review for, so its log can say what it does (#66). */
export const ACTIVE = new Set<unknown>(["running", "cancelling", "reviewing"]);

export const terminal = (state: RunState): state is FinalState =>
  !(UNFINISHED as readonly string[]).includes(state);

/** Ended in the queue: it used no model, so it is no attempt and needs no label (#244). */
export const neverStarted = (meta: { state: RunState; started_at?: unknown }): boolean =>
  FINAL_STATES.has(meta.state) && meta.started_at === undefined;

/** The limit a queued run waits on (#66). */
export type WaitingOn = "global" | "backend" | "role" | "project";
export const WAITING = new Set<unknown>(["global", "backend", "role", "project"]);
/** A stored reason is shown only when it is one of the four names: meta.json is read unchecked. */
export const validWaiting = (value: unknown): WaitingOn | undefined =>
  WAITING.has(value) ? value as WaitingOn : undefined;

export const BACKENDS = ["codex", "agy", "claude"] as const;
export const KINDS = ["implement", "review", "ask"] as const;

export const validId = /^[A-Za-z0-9_-]{1,128}$/;
export const toolName = /^[\w.:@/-]{1,64}$/;
// Discard the whole untrusted name before persisting it (#133).
export const safeToolName = (name: unknown): string =>
  typeof name === "string" && toolName.test(name) ? name : "unknown";
export const eventType = /^[a-z_]{1,32}$/;

/** What may leave the store about a run: no owner, process or lock details, and never the prompt. */
export type SummaryInput = {
  run_id: string;
  request?: unknown;
  state: string;
  reason?: unknown;
  model?: unknown;
  effort?: unknown;
  tier?: unknown;
  escalated_from?: unknown;
  work_class?: unknown;
  domain?: unknown;
  root?: unknown;
  rung?: unknown;
  picked?: unknown;
  label?: unknown;
  created_at: number;
  started_at?: unknown;
  finished_at?: unknown;
  retried?: unknown;
  refused?: unknown;
  review_of?: unknown;
  review?: unknown;
  project_policy?: unknown;
  waiting_on?: unknown;
};

export function summary<T extends SummaryInput>(meta: T): {
  run_id: string;
  request: T["request"];
  state: T["state"];
  reason: T["reason"];
  model: T["model"];
  effort: T["effort"];
  tier: T["tier"];
  escalated_from: T["escalated_from"];
  created_at: number;
  started_at: T["started_at"];
  finished_at: T["finished_at"];
  retried: T["retried"];
  waiting_on?: WaitingOn;
  refused?: T["refused"];
  project_policy?: T["project_policy"];
  review_of?: T["review_of"];
  review_run?: string;
  work_class?: T["work_class"];
  domain?: T["domain"];
  root?: T["root"];
  rung?: T["rung"];
  picked?: T["picked"];
  label?: T["label"];
} {
  const waiting = meta.state === "queued" ? validWaiting(meta.waiting_on) : undefined;
  const reviewId = meta.review && typeof meta.review === "object" ? (meta.review as { run_id?: string }).run_id : undefined;
  return {
    run_id: meta.run_id,
    request: meta.request,
    state: meta.state,
    reason: meta.reason,
    model: meta.model,
    effort: meta.effort,
    tier: meta.tier,
    escalated_from: meta.escalated_from,
    created_at: meta.created_at,
    started_at: meta.started_at,
    finished_at: meta.finished_at,
    retried: meta.retried,
    ...(waiting && { waiting_on: waiting }),
    ...(meta.refused ? { refused: meta.refused } : {}),
    ...(meta.project_policy ? { project_policy: meta.project_policy } : {}),
    ...(meta.review_of ? { review_of: meta.review_of } : {}),
    ...(reviewId ? { review_run: reviewId } : {}),
    // Route labels (#118): only when set, so old records list unchanged.
    ...(meta.work_class ? { work_class: meta.work_class } : {}),
    ...(meta.domain ? { domain: meta.domain } : {}),
    ...(meta.root ? { root: meta.root } : {}),
    ...(meta.rung ? { rung: meta.rung } : {}),
    ...(meta.picked ? { picked: meta.picked } : {}),
    ...(meta.label ? { label: meta.label } : {}),
  };
}
