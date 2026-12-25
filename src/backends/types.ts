// The contract between the run manager and a backend. Policy and the verdict live outside adapters.
import type { ClaudeLean } from "../config.ts";
import type { Denial } from "../denials.ts";
import type { ServiceTier } from "../run-schemas.ts";

export type RunKind = "implement" | "review" | "ask";
export type ReviewTarget = "uncommitted" | `base:${string}` | `commit:${string}`;

/** The run's error when agent-mcp could not handle a record of the backend (#224); never retried. */
export const EVENT_UNHANDLED = "backend_event_unhandled";

/** One backend. A new backend is one file implementing this, plus its tests. */
export interface Adapter {
  readonly id: string;
  /** The exact backend version this adapter was tested on; others need a passed probe. */
  readonly testedVersion: string;
  /** The binary's current real path; throws when it is not found. */
  binary(): string;
  /** The version of `binary` (default: the current one), without any handshake; undefined when it cannot be read. */
  version(binary?: string): Promise<string | undefined>;
  /** The transport's protocol handshake, when it has one (agy on ACP); undefined when it fails. Gates instead of the version. */
  handshake?(binary?: string): Promise<string | undefined>;
  /** The handshake this adapter was tested with. */
  readonly testedHandshake?: string;
  /** The oldest version that can enforce child_mcp_tools (#114), when the backend needs one. */
  readonly toolRulesMinVersion?: string;
  /** Binary, version and login, for doctor and version gating. */
  probe(): Promise<ProbeResult>;
  /** What a caller may ask for. */
  describe(): Promise<BackendInfo>;
  /** Quota windows, read without a model turn (#201); a launch reads the account that run would use. May reject. */
  quota?(launch?: QuotaLaunch): Promise<QuotaWindow[]>;
  /** quota() only knows what this process's own runs reported, so a fresh process such as doctor cannot read it. */
  quotaFromRuns?: true;
  /** Without a spec: the configured defaults. With one: what that run would get (e.g. exec mode). */
  capabilities(spec?: RunSpec): Capabilities;
  /** Spawns the backend; rejects if it cannot be started. */
  start(spec: RunSpec, sink: EventSink): Promise<RunHandle>;
}

export interface RunHandle {
  /** Process-group leader, recorded so an orphaned run can be terminated (A6). */
  readonly pid: number | undefined;
  /** Backend session id, once known; pass it back as `resume_session`. */
  sessionId(): string | undefined;
  /** Rejects with UnsupportedError for a `how` the backend lacks. */
  send(message: string, how: "steer" | "follow_up"): Promise<void>;
  /** Graceful stop, then process-group kill; resolves once the process has ended. */
  cancel(): Promise<void>;
  /** Always resolves, also for failed and cancelled runs. */
  readonly done: Promise<BackendOutcome>;
  /** Run by RunManager once the process group is stopped; an error code to record, or undefined (#159). */
  afterStop?(): Promise<string | undefined>;
}

/** A validated, policy-capped request. The adapter maps it and never widens it. */
/** An image's type and its base64 content. */
export type RunImage = { mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string };

export interface RunSpec {
  kind: RunKind;
  prompt: string;
  cwd: string;
  /** Role name, if any (Codex turns memories off for reviewers). */
  role?: string;
  /** Role and reviewer contract text for the backend's system instructions. */
  instructions?: string;
  model: string;
  effort?: string;
  service_tier?: ServiceTier;
  mode?: string;
  sandbox?: string | boolean;
  permission_mode?: string;
  agent?: string;
  profile?: string;
  output_schema?: Record<string, unknown>;
  resume_session?: string;
  /** Work in a copy of `resume_session`, which stays as it was; `sessionId()` then names only the new one (#202). */
  fork?: true;
  /** Compact the resumed (or forked) session before the first turn (#209). */
  compact?: true;
  /** Checked image files to show with the first prompt (#207), in memory only: never write them to disk or a log. */
  images?: RunImage[];
  read_dirs?: string[];
  review_target?: ReviewTarget;
  /** Set only for doctor's ACP probe run (#136). */
  acp_probe?: true;
  timeout_s: number;
  /** The complete child environment; nothing else is inherited. */
  env: Record<string, string>;
  /** Only for launch(), which tags the child with it: a helper that stays in the server's session must not carry it. */
  run_id?: string;
  /** MCP servers the child may use (A1). */
  child_mcp: string[] | "inherit";
  /** Per-tool rules for those servers, after delegation filtering (#114); absent when there are none. */
  child_mcp_tools?: ToolRules;
  /** The child's AGENT_MCP_DEPTH. */
  depth: number;
  /** Private directory for generated files (settings, MCP config, schema). */
  runDir: string;
  /** The executable whose version passed the gate; the adapter launches this one. */
  binary?: string;
  /** Expanded, unique credential paths the child must not read (#88). */
  credential_paths?: string[];
  /** Absolute directories of assigned skills Claude may read. */
  skill_dirs?: string[];
  /** Claude only: the role's lean start settings (#106), from config, never from the request. */
  lean?: ClaudeLean;
  /** Claude only: load the checkout's own settings, hooks and .mcp.json, from the role's config only. */
  project_settings?: true;
  /** Claude only: the role's fallback models, from config only and never on a routed run (#208).
   *  Empty turns off a fallback from the owner's own Claude settings; absent leaves it. */
  fallback_models?: string[];
  /** The provider's own web tools on or off, from the role (#204). Unset leaves the backend's default. */
  web?: boolean;
  /** The role's allow_delegate, from config only. Every backend reads it: Claude keeps its subagent tool out (#106),
   * Codex disables its multi-agent features and agy ACP stops on its delegation tools (#145). */
  allow_delegate?: boolean;
}

export interface Capabilities {
  steer: boolean;
  follow_up: boolean;
  resume: boolean;
  /** Can start a run from a copy of an earlier session (#202). */
  fork: boolean;
  /** Takes image files with the prompt (#207). */
  images: boolean;
  /** Can compact a session before the prompt (#209). */
  compact: boolean;
  native_review: boolean;
  output_schema: boolean;
  /** Can stop a turn through the protocol rather than only by signal. */
  interrupt: boolean;
  mcp_allowlist: "enforced" | "unenforced";
  /** How far the child is kept from credential paths (#88); docs/security.md lists each gap. */
  credential_paths: "enforced" | "partial" | "unenforced";
}

export interface ProbeResult {
  available: boolean;
  version?: string;
  /** Never carries account identifiers. */
  auth?: "subscription" | "api_key" | "none" | "unknown";
  problems: string[];
}

export interface BackendInfo {
  models: string[];
  efforts: string[];
  modes: string[];
  agents: string[];
  model_tiers?: Record<string, string[]>;
  model_efforts?: Record<string, { supported: string[]; default?: string }>;
}

export interface QuotaLaunch {
  binary: string;
  env: Record<string, string>;
  cwd: string;
}

export interface QuotaWindow {
  /** From a fixed set in the adapter, never text from the reply. */
  name: string;
  /** 100 only when the backend would refuse a run. */
  used_percent: number;
  /** Unix time in milliseconds. */
  resets_at?: number;
  /** Prefixes of the model names it covers; absent for every model. */
  models?: string[];
}

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  /** A part of `input_tokens`, not an addition to it. */
  cached_input_tokens?: number;
}
/** A backend event in common form; `t` is Unix time in milliseconds. */
export type RunEvent = { t: number } & (
  // `first` marks the first piece of a message, which is not joined to the text before it. It is not logged.
  | { type: "message_delta"; text: string; first?: boolean }
  | { type: "message" | "warning" | "error"; text: string }
  | { type: "tool_call"; name: string; id?: string; input?: unknown }
  | { type: "tool_result"; name: string; id?: string; ok: boolean; output?: string }
  | { type: "subagent"; name: string; status: string }
  | { type: "usage"; usage: Usage }
  | { type: "diff"; files: number }
  | { type: "status"; status: string; model?: string; provider?: string }
  // A tool call refused by child_mcp_tools, named server/tool (#114).
  | { type: "tool_denied"; name: string }
  // The exact tools a backend registered for a ruled server (#114).
  | { type: "tool_rules"; name: string; tools: string[] }
  // A denied call, as fixed values and checked tokens only (#123).
  | ({ type: "permission_denied" } & Denial)
);

/** child_mcp_tools: one allow or block list of whole-name patterns per server (#114). */
export type ToolRules = Record<string, { allow: string[] } | { block: string[] }>;

export type EventSink = (event: RunEvent) => void;

/** What the backend reported; the verdict decides whether the run really succeeded. */
export interface BackendOutcome {
  status: "succeeded" | "failed" | "cancelled" | "timed_out";
  exit_code: number | null;
  signal: string | null;
  final_text: string;
  structured_output?: unknown;
  denied_actions: string[];
  usage?: Usage;
  session_id?: string;
  /** The model that answered the last turn, when the backend names it (#208). */
  model_used?: string;
  /** Matched against `transient_errors` for the one retry. */
  error?: string;
  /** Private detail written to debug.log by the manager; never part of a result or event (#146). */
  diagnostic?: string;
  /** Set only from a structured backend field (#89): never retried, and the run returns no answer text. */
  failure?: Failure;
}

export type Failure = "auth_required" | "quota_exhausted";

export class UnsupportedError extends Error {
  override name = "UnsupportedError";
}
