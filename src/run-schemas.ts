import { isAbsolute } from "node:path";
import { z } from "zod";
import type { RunSpec, Usage } from "./backends/types.ts";
import type { Denial } from "./denials.ts";
import { schemaCheck, type capFor, type SkillRecord, type verdict } from "./policy.ts";
import type { ProcessOwner } from "./owner.ts";
import type { Progress } from "./report.ts";
import type { resultWire } from "./runs.ts";
import { FINAL_STATES, validId, type WaitingOn } from "./states.ts";

export type { WaitingOn } from "./states.ts";

export const serviceTier = z.enum(["default", "priority"]);
export type ServiceTier = z.infer<typeof serviceTier>;

export const waitSeconds = z.number().min(0).max(50);
export const progressFiles = z.int().nonnegative();

// Enforce nonempty names without repeating minLength in agy's size-limited tool declaration.
const name = z.string().min(1).meta({ minLength: undefined });
export const validTier = /^[A-Za-z0-9._-]{1,64}$/;
export const validSessionId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A ref that starts with a dash could be read as an option by git or a backend. */
export const validReviewTarget = /^(uncommitted|(?:base|commit):[^\s\0-][^\s\0]*)$/;

/** A session id a backend reported, or nothing when it is not one. */
export const sessionIdOf = (id: unknown) => typeof id === "string" && validSessionId.test(id) ? id : undefined;
/** "<work_class>" or "<work_class>/<domain>" (#118); each part follows the tier rule. */
export const parseRoute = (route: string): { work_class: string; domain?: string } => {
  const [work_class, domain] = route.split("/");
  return { work_class, ...(domain !== undefined && { domain }) };
};
const validRoute = (route: string) => route.split("/").length <= 2 && route.split("/").every((part) => validTier.test(part));
// A skill is a direct entry of a trusted folder: no "/" and no "..", so a name never walks out of one (#110).
export const skillName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const validVersion = /^[0-9A-Za-z.+_-]{1,64}$/;
export const tokenFields = ["input_tokens", "output_tokens", "total_tokens", "cached_input_tokens"] as const;
export const runRequestSchema = z.strictObject({
  // Optional: config.defaults supplies it by role, then kind (#38).
  backend: name.optional(),
  kind: z.enum(["implement", "review", "ask"]),
  // Optional only for a dry run (#65): start refuses a request without one otherwise.
  prompt: z.string().refine((text) => Boolean(text.trim())).optional(),
  cwd: name.refine(isAbsolute),
  role: z.enum(["manager", "reviewer", "worker", "explorer"]).optional(),
  model: name.optional(),
  effort: name.optional(),
  service_tier: serviceTier.optional(),
  tier: z.string().refine((value) => validTier.test(value)).optional(),
  // Without model and effort it asks for the automatic pick (#118). Refined on the field so .pick() keeps working.
  route: z.string().refine(validRoute).optional(),
  escalated_from: z.string().refine((value) => validId.test(value)).optional(),
  mode: name.optional(),
  agent: name.optional(),
  output_schema: z.record(z.string(), z.unknown()).refine((schema) => schemaCheck(schema) !== undefined).optional(),
  resume_session: z.string().refine((v) => validSessionId.test(v)).optional(),
  // Start from a copy of resume_session, which it needs (#202): checked in start, so .pick() keeps working.
  fork: z.boolean().optional(),
  // Compact the session first (#209); it needs resume_session too.
  compact: z.boolean().optional(),
  images: z.array(z.string().min(1)).min(1).max(8).optional(),
  read_dirs: z.array(z.string().min(1)).min(1).max(8).optional(),
  review_target: z.custom<RunSpec["review_target"]>((value) =>
    typeof value === "string" && validReviewTarget.test(value)).optional(),
  // min, not positive: agy rejects exclusiveMinimum (#15). The max keeps timeout_s * 1000 a valid setTimeout delay.
  timeout_s: z.int().min(1).max(2_147_483).optional(),
  // The base to branch a new worktree from ("HEAD" for cwd's); implement only (#34). Checked in prepare.
  worktree: z.string().optional(),
  // A second backend that reviews the implement run's diff when it succeeds (#35).
  review_by: name.optional(),
  wait_s: waitSeconds.optional(), // config.defaults.wait_s when absent (#38)
  // Run the admission checks and answer, without starting anything (#65).
  dry_run: z.boolean().optional(),
  // Skills from the owner's trusted folders, added to the run's instructions (#110).
  skills: z.array(skillName).min(1).max(8).refine((names) => new Set(names).size === names.length).optional(),
});
// Strict-mode compatible (#59): Codex sends schemas with strict: true, which needs every property required and no
// additional properties, so the optional fields are nullable instead.
export const FINDINGS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["findings", "not_checked"], properties: {
    findings: { type: "array", items: {
      type: "object", additionalProperties: false, required: ["file", "line", "severity", "summary"], properties: {
        file: { type: ["string", "null"] }, line: { type: ["integer", "null"] },
        severity: { type: "string", enum: ["important", "nit"] }, summary: { type: "string" },
      },
    } },
    not_checked: { type: ["string", "null"] },
  },
};
export const batchRequestSchema = runRequestSchema.pick({
  kind: true, prompt: true, cwd: true, role: true, timeout_s: true, wait_s: true, skills: true, read_dirs: true, route: true, tier: true,
}).extend({
  prompt: runRequestSchema.shape.prompt.unwrap(),
  kind: z.enum(["review", "ask"]),
  backends: z.array(name).min(2).max(5).refine(ids => new Set(ids).size === ids.length),
  findings: z.boolean().optional(),
});
export type BatchMember = {
  backend: string; run_id?: string; state: RunState | "pending"; reason?: string; result?: ReturnType<typeof resultWire>;
  project_policy?: "applied" | "invalid"; workspace_file?: string;
};
export type BatchRecord = {
  batch_id: string; created_at: number; admission_deadline: number; kind: "review" | "ask"; members: BatchMember[];
};
export const batchFailure = (reason: string) => ({ state: "failed" as const, reason });
export function batchReply(batch_id: string, members: BatchMember[]) {
  if (members.every(m => FINAL_STATES.has(m.state))) return { batch_id, state: "done" as const, members };
  // Answers come once, with "done": a poll before that would repeat them each time.
  return { batch_id, state: "running" as const, members: members.map(({ result: _result, ...member }): BatchMember => member) };
}

export type RunRequest = z.input<typeof runRequestSchema>;
/** Route memory labels (#118): all top-level and optional, so old records and readers keep working. */
export type RouteLabels = {
  work_class?: string;
  domain?: string;
  root?: string;
  rung?: string;
  picked?: string;
  label?: { outcome: "pass" | "model-fail" | "brief-fail" | "env-fail"; cause?: string; at: number };
  /** Only on a refusal: the floor the run's pair missed (#118). */
  floor?: { rung: string; reasons: string[] };
};
type RunLabels = Pick<RunRequest, "tier" | "escalated_from"> & RouteLabels;

export type Verdict = ReturnType<typeof verdict>;
// reviewing: the implement run has its verdict and waits for its chained review (#35).
export type RunState = Verdict["status"] | "queued" | "running" | "cancelling" | "reviewing";
export type ResultFields = {
  structured_output?: unknown;
  usage?: Usage;
  changed_files: { status: string; path: string; from?: string }[];
  /** tool_call events the backend reported (#59). */
  tool_calls?: number;
  /** The first denied calls, as fixed values only (#123). */
  denials?: Denial[];
  error?: string;
  /** Fixed text for a classified failure (#89); never backend text. */
  hint?: string;
  /** The model that answered, when the backend names it (#208); `model` stays the requested one. */
  model_used?: string;
};
type TokenTotal = { sum: number | null; observed_runs: number };
export type UsageGroup = {
  backend: string;
  model: string;
  tier: string | null;
  runs: number;
  passed: number;
  escalations: number;
  tokens: Record<(typeof tokenFields)[number], TokenTotal>;
  /** Runs per answering model, where the backend reported one. */
  models_used?: Record<string, number>;
};
export type Refusal = {
  refused?: true;
  /** A repository's .agent-mcp.json was found: "applied" when valid, "invalid" when it refused the run (#38). */
  project_policy?: "applied" | "invalid";
  gate?: { installed_version?: string; tested_version?: string; state: "unverified" | "failed" };
  /** With `workspace_commands`: the first file of the checkout that agy would run commands from (#243). Only in replies. */
  workspace_file?: string;
};
type CreatedWorktree = { path: string; branch: string };
/**
 * A dry run's answer (#65): no run_id and no state, since no run exists. `state` and `reason` are declared so callers
 * of start() can still read them on its wider result.
 */
export type DryReply = { dry_run: true; state?: undefined; project_policy?: Refusal["project_policy"] } & ({
  admitted: true; reason?: undefined; backend: string; kind: RunSpec["kind"]; role: string; model: string; effort?: string;
  service_tier?: ServiceTier;
  timeout_s: number; caps: Record<string, unknown>; would_queue: boolean; worktree?: "new"; review_by?: string;
  child_mcp: RunSpec["child_mcp"]; child_mcp_tools?: RunSpec["child_mcp_tools"];
  rung?: string; floor?: RouteLabels["floor"]; reasons?: string[];
} | { admitted: false; reason: string; reasons?: string[]; gate?: Refusal["gate"]; floor?: RouteLabels["floor"]; workspace_file?: string });
/** Lines added and deleted by the whole change; bytes of the stored diff, `cut` when it was truncated. */
export type DiffSize = { added: number; deleted: number; bytes: number; cut?: true };
/** The review chained to an implement run (#35). */
export type Review = {
  run_id?: string; backend?: string; state: RunState | "skipped"; reason?: string;
  final_text?: string; truncated?: true; final?: string;
  /** Only for a classified failure of the reviewer (#89). */
  error?: string; hint?: string;
};
export type RunResult = ResultFields & RunLabels & Refusal & {
  /** The worktree agent-mcp created for this run (#34). */
  worktree?: CreatedWorktree;
  review?: Review;
  /** Codex native review: the target replaced the prompt (#32). */
  prompt_ignored?: true;
  /** final_text was cut at policy.max_result_chars; `final` is the resource with all of it (#33). */
  truncated?: true;
  final?: string;
  diff?: string;
  diff_size?: DiffSize;
  /** The skills the run was given (#110): never their text. */
  skills?: SkillRecord[];
  final_text: string; verdict?: Verdict; reason?: string; session_id?: string; log: string;
};
export type Status = {
  service_tier?: ServiceTier;
  run_id: string;
  state: RunState;
  reason?: string;
  after_event: number;
  events: { t: number; type: string; name?: string; n?: number }[];
  elapsed_s: number;
  review?: { run_id: string };
  project_policy?: "applied" | "invalid";
  waiting_on?: WaitingOn;
  progress?: Progress;
};
export type Meta = RunLabels & Refusal & {
  skills?: SkillRecord[];
  /** The run's child_mcp_tools after delegation filtering (#114). */
  child_mcp_tools?: RunSpec["child_mcp_tools"];
  /** Why this queued run waits; cleared when it leaves the queue (#66). */
  waiting_on?: WaitingOn;
  prompt_ignored?: true;
  worktree?: CreatedWorktree;
  review?: Review;
  /** This run reviews that implement run (#35). */
  review_of?: string;
  /** diff.patch holds this run's change (#33). */
  has_diff?: true;
  diff_size?: DiffSize;
  run_id: string;
  request: Pick<RunSpec, "cwd" | "kind" | "timeout_s" | "role"> & { backend: string; review_by?: string };
  model: string;
  effort?: string;
  /** The session this run copied (#202). */
  forked_from?: string;
  /** Compaction was asked for (#209); a `compacted` status event says it worked. */
  compact?: true;
  /** How many images went with the prompt (#207). */
  images?: number;
  service_tier?: ServiceTier;
  caps?: ReturnType<typeof capFor>; // Refused runs have no capability grant.
  state: RunState;
  reason?: string;
  verdict?: Verdict;
  session_id?: string;
  created_at: number;
  started_at?: number;
  finished_at?: number;
  owner: ProcessOwner;
  server_id: string;
  pgid?: number;
  pgid_start_time?: string;
  worktree_lock?: string;
  retried?: true;
  result?: ResultFields;
};
