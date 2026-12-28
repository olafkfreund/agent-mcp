import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { serviceTier, skillName, waitSeconds } from "./run-schemas.ts";

const name = z.string().min(1);
// A relative protected or guard path would silently match nothing.
export const absolutePath = z.string().regex(/^(\/|~(\/|$))/, "must be an absolute path or start with ~/");
// A relative command would run a file of whatever folder the server or doctor is in.
const isCommand = (path: string): boolean => !path.includes("/") || isAbsolute(path) || path.startsWith("~/");
const commandRule = "must be a command name or an absolute path";

/**
 * An absolute path with the part up to its last `..` resolved as the system does it: join() drops `link/..` before the
 * link is followed. A part that does not exist stays as written (#246).
 */
export const followed = (path: string): string => {
  const parts = path.split("/");
  const end = parts.lastIndexOf("..") + 1;
  if (!end || !isAbsolute(path)) return path;
  // Not realpathSync(): without .native it drops `link/..` too.
  try { return join(realpathSync.native(parts.slice(0, end).join("/")), ...parts.slice(end)); } catch { return path; }
};

export const skillDirectory = (backend: string, env: NodeJS.ProcessEnv): string => {
  const home = env.HOME || homedir();
  if (backend === "codex") return join(env.CODEX_HOME ? followed(env.CODEX_HOME) : join(home, ".codex"), "skills");
  if (backend === "agy") return join(home, ".gemini", "config", "skills");
  // Claude itself drops `link/..`, so join() finds its folder (checked on 2.1.358, #246).
  return join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "skills");
};

/** The trusted skill folders in search order: the configured list, else the shared and per-backend folders. */
export const skillFolders = (config: Pick<Config, "skills">, env: NodeJS.ProcessEnv): string[] =>
  config.skills.folders ?? [join(env.HOME || homedir(), ".agents", "skills"),
    // A relative CODEX_HOME or CLAUDE_CONFIG_DIR would trust a folder of wherever the server started.
    ...["claude", "codex", "agy"].map((backend) => skillDirectory(backend, env))].filter((folder) => isAbsolute(folder));

const roleBackend = z.strictObject({
  model: name,
  effort: name.optional(),
  mode: name.optional(),
  sandbox: z.union([name, z.boolean()]).optional(),
  permission_mode: name.optional(),
  agent: name.optional(),
  profile: name.optional(),
});

// How lean a Claude run starts (#106). Unset fields take the run kind's default (src/backends/claude.ts).
// One tool name per element: Claude Code splits --tools on commas and reads "default" as every tool.
const claudeLean = z.strictObject({
  connectors: z.boolean().optional(),
  exclude_dynamic: z.boolean().optional(),
  skill_budget: z.int().nonnegative().optional(),
  tools: z.union([
    z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).refine((tool) => tool !== "default", "default is not a tool name")),
    z.boolean(),
  ]).optional(),
  slash_commands: z.boolean().optional(),
});
export type ClaudeLean = z.infer<typeof claudeLean>;

// A child MCP tool pattern (#114): `*` matches any run of characters, and the pattern must match the whole name.
const toolPatterns = z.array(z.string().regex(/^[A-Za-z0-9_.*-]{1,128}$/)).min(1).max(64);
export const childMcpTools = z.record(name, z.union([
  z.strictObject({ allow: toolPatterns }),
  z.strictObject({ block: toolPatterns }),
]));

const role = z
  .object({
    child_mcp: z.union([z.array(name), z.literal("inherit")]).default([]),
    // Per-tool rules for the servers above; they only narrow (#114).
    child_mcp_tools: childMcpTools.optional(),
    allow_delegate: z.boolean().default(false),
    allowed_models: z.array(name).optional(),
    // The skills runs of this role may be given (#110); ["*"] is any skill in the trusted folders.
    skills: z.union([z.tuple([z.literal("*")]), z.array(skillName)]).optional(),
    claude: roleBackend.extend({
      sandbox: z.never().optional(),
      lean: claudeLean.optional(),
      web: z.boolean().optional(),
      // Off, a run ignores the checkout's settings, hooks and .mcp.json and keeps its CLAUDE.md.
      project_settings: z.boolean().optional(),
      // Tried in order when the model is overloaded, on unrouted runs only (#208). Claude Code splits the flag on commas.
      fallback_models: z.array(z.string().regex(/^\w[\w.:@/-]{0,63}$/)).min(1).max(3).optional(),
    }).optional(),
    codex: roleBackend
      .extend({ sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(), service_tier: serviceTier.optional(), web: z.boolean().optional() })
      .optional(),
    agy: roleBackend.extend({ sandbox: z.boolean().optional() }).optional(),
  })
  .catchall(roleBackend)
  .superRefine((value, ctx) => {
    // A fallback is a model the role may run: it must not step around allowed_models (#208).
    for (const [at, model] of (value.claude?.fallback_models ?? []).entries()) {
      if (value.allowed_models && !value.allowed_models.includes(model)) {
        ctx.addIssue({ code: "custom", path: ["claude", "fallback_models", at], message: "is not in allowed_models" });
      }
    }
    // A rule can never add a server: under a list, it may name only listed servers.
    if (value.child_mcp === "inherit" || !value.child_mcp_tools) return;
    for (const server of Object.keys(value.child_mcp_tools)) {
      if (!value.child_mcp.includes(server)) {
        ctx.addIssue({ code: "custom", path: ["child_mcp_tools", server], message: "names a server that child_mcp does not list" });
      }
    }
  });

const backend = z.strictObject({
  enabled: z.boolean().default(true),
  binary: name.regex(/^(\/|~\/|[^/]+$)/, "must be a bare name, an absolute path or start with ~/").optional(),
  extra_env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
  allow_unverified: z.boolean().default(false),
});

const backends = z
  .object({
    claude: backend.prefault({}),
    codex: backend.extend({
      profile_mode: z.enum(["app-server", "exec"]).default("app-server"),
    }).prefault({}),
    // #87: "acp" runs `agy acp`, where agent-mcp answers each permission request; "print" is the earlier stream-json path.
    agy: backend.extend({
      transport: z.enum(["acp", "print"]).default("acp"),
      // Folders whose own MCP servers, hooks and plugins agy may run (#243).
      trusted_folders: z.array(absolutePath).default([]),
    }).prefault({}),
  })
  .catchall(backend);

// A Node timer holds at most 2^31 - 1 ms.
const seconds = z.int().positive().max(2_147_483);

// Credential files a child must not read (#88); `credential_paths: []` turns the default off.
const credentialDefaults = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/.netrc", "~/.git-credentials", "~/.kube/config",
  "~/.docker/config.json", "~/.config/gh/hosts.yml", "~/.config/gcloud", "~/.azure",
  "~/.npmrc", "~/.pypirc", "~/.vault-token",
  "~/.config/sops/age", "~/.config/op", "~/.password-store", "~/.local/share/keyrings", "~/.config/rclone/rclone.conf",
  "~/.terraform.d/credentials.tfrc.json", "~/.cargo/credentials.toml", "~/.config/glab-cli",
  "~/.codex/auth.json", "~/.claude.json", "~/.claude/.credentials.json", "~/.gemini/oauth_creds.json",
  "~/.gemini/antigravity-cli/settings.json", "~/.gemini/config/config.json", "~/.gemini/config/hooks.json",
  "~/.gemini/config/mcp_config.json", "~/.gemini/config/hooks", "~/.gemini/config/plugins",
];

const policy = z.strictObject({
  protected_paths: z.array(absolutePath).default([]),
  credential_paths: z.array(absolutePath).default(credentialDefaults),
  extra_credential_paths: z.array(absolutePath).default([]),
  protected_branches: z.array(name).default(["main", "master"]),
  max_depth: z.int().nonnegative().default(2),
  default_timeout_s: seconds.default(1200),
  max_timeout_s: seconds.default(3600),
  max_concurrent_runs: z.int().positive().default(4),
  max_queued_runs: z.int().positive().default(100), // a run beyond it is refused
  queue_timeout_s: seconds.optional(), // unset: a queued run waits as long as it takes
  retain_days: z.int().nonnegative().default(30), // 0 keeps runs forever (#33)
  max_result_chars: z.int().positive().default(20000),
  quota_check: z.boolean().default(true), // refuse a run whose quota is used up (#201)
  required_guards: z
    .record(name, z.array(z.strictObject({ path: absolutePath, kind: z.enum(["executable", "file"]) })))
    .default({}),
  guard_probe: z.record(name, z.array(name).min(1).refine(([command]) => !command || isCommand(command), commandRule)).default({}),
  // An empty string would make every error transient.
  transient_errors: z.array(name).default(["connecting to sandbox server"]),
  coder_markers: z.record(name, z.record(name, z.string())).default({}),
  // Caps under max_concurrent_runs (#38): a run waits for a slot of its backend and of its role.
  max_concurrent_per_backend: z.record(name, z.int().positive()).default({}),
  max_concurrent_per_role: z.strictObject({
    manager: z.int().positive().optional(),
    reviewer: z.int().positive().optional(),
    worker: z.int().positive().optional(),
    explorer: z.int().positive().optional(),
  }).default({}),
});

// The backend and wait used when a request leaves them out (#38): the request, then its role, then its kind.
const defaults = z.strictObject({
  kinds: z.strictObject({ implement: name.optional(), review: name.optional(), ask: name.optional() }).prefault({}),
  roles: z.strictObject({
    manager: name.optional(), reviewer: name.optional(), worker: name.optional(), explorer: name.optional(),
  }).prefault({}),
  wait_s: waitSeconds.default(20),
});

// A path inside the checkout: relative, normalized, never above it, never git's own directory, never an option.
export function safeRelative(path: string): boolean {
  const parts = path.split("/");
  return !path.startsWith("-") && parts.every((part) => part !== "" && part !== "." && part !== "..") && parts[0] !== ".git";
}
const checkoutPath = name.refine(safeRelative, "must be a relative path inside the checkout");

const worktrees = z.strictObject({
  root: absolutePath.optional(),
  copy: z.array(checkoutPath).default([]),
  symlink: z.array(checkoutPath).default([]),
  retain_days: z.int().nonnegative().default(7), // 0 never removes a worktree by age (#34)
});

// The owner's command for a finished run (#40). Its first word is a command name or an absolute path, never a
// path relative to wherever the server runs (a checkout's `./hook`).
const notifications = z.strictObject({
  on_finish: z.array(name).min(1).max(16)
    .meta({ description: "The command and its arguments; the first is a command name or an absolute path, never a relative path." })
    .refine((argv) => argv[0] === undefined || !argv[0].includes("/") || isAbsolute(argv[0]), "must start with a command name or an absolute path")
    .optional(),
  timeout_s: z.int().min(1).max(60).default(10),
});

// Cheapest-first routing (#118): rungs cheapest first; agy puts the effort in its model name.
const rungPair = z.strictObject({ model: name, effort: name.optional() });
const routing = z.strictObject({
  ladder: z.array(z.strictObject({ id: name, claude: rungPair.optional(), codex: rungPair.optional(), agy: rungPair.optional() })
    .refine((rung) => rung.claude || rung.codex || rung.agy, "a rung needs at least one backend")).min(2).max(16),
  start: z.strictObject({ light: name.optional(), standard: name.optional(), heavy: name.optional() }).prefault({}),
  floors: z.strictObject({
    roles: z.strictObject({ manager: name.optional(), reviewer: name.optional(), worker: name.optional(), explorer: name.optional() }).prefault({}),
    tiers: z.record(name, name).prefault({}),
    domains: z.record(name, name).prefault({}),
  }).prefault({}),
  memory_days: z.int().min(1).max(3650).default(90),
}).superRefine((routing, ctx) => {
  const ids = new Set<string>();
  routing.ladder.forEach(({ id }, i) => {
    if (ids.has(id)) ctx.addIssue({ code: "custom", path: ["ladder", i, "id"], message: "duplicate rung id" });
    ids.add(id);
  });
  const refs: [PropertyKey[], string | undefined][] = [
    ...Object.entries(routing.start).map(([k, id]): [PropertyKey[], string | undefined] => [["start", k], id]),
    ...(["roles", "tiers", "domains"] as const).flatMap((group) => Object.entries(routing.floors[group])
      .map(([k, id]): [PropertyKey[], string | undefined] => [["floors", group, k], id])),
  ];
  for (const [path, id] of refs) {
    if (id !== undefined && !ids.has(id)) ctx.addIssue({ code: "custom", path, message: "unknown rung id" });
  }
});
export type Routing = z.infer<typeof routing>;

export const configSchema = z
  .strictObject({
    $schema: z.string().optional(),
    roles: z
      .strictObject({
        manager: role.optional(),
        reviewer: role.optional(),
        worker: role.optional(),
        explorer: role.optional(),
      })
      .prefault({}),
    backends: backends.prefault({}),
    policy: policy.prefault({}),
    worktrees: worktrees.prefault({}),
    defaults: defaults.prefault({}),
    notifications: notifications.prefault({}),
    skills: z.strictObject({ folders: z.array(absolutePath).min(1).optional() }).prefault({}),
    herdr: z
      .strictObject({ enabled: z.boolean().default(false), wrapper: name.refine(isCommand, commandRule).default("herdr-run") })
      .prefault({}),
    routing: routing.optional(),
  })
  .superRefine((config, ctx) => {
    const { policy } = config;
    if (policy.default_timeout_s > policy.max_timeout_s) {
      ctx.addIssue({ code: "custom", path: ["policy", "default_timeout_s"], message: "exceeds max_timeout_s" });
    }
    // A misspelt backend name would silently drop its guards.
    for (const key of ["required_guards", "guard_probe", "coder_markers", "max_concurrent_per_backend"] as const) {
      for (const id of Object.keys(policy[key])) {
        if (!Object.hasOwn(config.backends, id)) {
          ctx.addIssue({ code: "custom", path: ["policy", key, id], message: "unknown backend" });
        }
      }
    }
    for (const group of ["kinds", "roles"] as const) {
      for (const [key, id] of Object.entries(config.defaults[group])) {
        if (id !== undefined && !Object.hasOwn(config.backends, id)) {
          ctx.addIssue({ code: "custom", path: ["defaults", group, key], message: "unknown backend" });
        }
      }
    }
  });

export type Config = z.infer<typeof configSchema> & { generated_credentials?: string[] };

export function renderSchema(): string {
  return `${JSON.stringify(z.toJSONSchema(configSchema, { io: "input" }), null, 2)}\n`;
}

type Env = Record<string, string | undefined>;

function home(env: Env): string {
  return env.HOME || homedir();
}

// The XDG spec says to ignore relative values.
function xdg(env: Env, variable: string, fallback: string): string {
  const value = env[variable];
  return join(value && isAbsolute(value) ? value : join(home(env), fallback), "agent-mcp");
}

export const configDir = (env: Env = process.env): string => xdg(env, "XDG_CONFIG_HOME", ".config");
export const stateDir = (env: Env = process.env): string => xdg(env, "XDG_STATE_HOME", ".local/state");
export const worktreeRoot = (env: Env = process.env): string => join(xdg(env, "XDG_DATA_HOME", ".local/share"), "worktrees");

/** A credential path, expanded and without a trailing slash, so `~/.ssh/` matches like `~/.ssh` (#88). */
export function credentialPath(path: string, env: Env = process.env): string {
  return expandHome(path, env).replace(/(?<=.)\/+$/, "");
}

/** Candidate CODEX_HOME values from the server environment and coder_markers, trimmed and deduped (#150). */
export function codexHomes(config: Pick<Config, "policy">, env: Env = process.env): string[] {
  const candidates = [
    env.CODEX_HOME,
    ...Object.values(config.policy.coder_markers).map((markers) =>
      Object.hasOwn(markers, "CODEX_HOME") ? markers.CODEX_HOME : undefined),
  ];
  return [...new Set(candidates.filter((value): value is string => Boolean(value)).map((value) => value.replace(/(?<=.)\/+$/, "")))];
}

export function expandHome(path: string, env: Env = process.env): string {
  return path === "~" || path.startsWith("~/") ? home(env) + path.slice(1) : path;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Objects merge; arrays and scalars replace.
function merge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return over;
  const keys = new Set([...Object.keys(base), ...Object.keys(over)]);
  return Object.fromEntries(
    [...keys].map((key) => [
      key,
      !Object.hasOwn(over, key) ? base[key] : Object.hasOwn(base, key) ? merge(base[key], over[key]) : over[key],
    ]),
  );
}

/** The message is for the config's author; command output prints `publicMessage`, which quotes nothing. */
export class ConfigError extends Error {
  readonly publicMessage: string;

  constructor(kind: "config" | "overlay", message: string) {
    super(message);
    this.name = "ConfigError";
    this.publicMessage = `the ${kind} file is invalid or unreadable`;
  }
}

export function parseConfigJson(text: string): unknown {
  // zod skips a __proto__ key without validating it, so a rule keyed by it would vanish (#114 review).
  return JSON.parse(text, (key, item) => {
    if (key === "__proto__") throw new Error("__proto__ is not allowed as a key");
    return item;
  });
}

function readJsonBytes(file: string, kind: "config" | "overlay") {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ConfigError(kind, `${file}: ${(error as Error).message}`);
  }
  let value: unknown;
  try {
    value = parseConfigJson(bytes.toString("utf8"));
  } catch (error) {
    throw new ConfigError(kind, `${file}: invalid JSON: ${(error as Error).message}`);
  }
  if (!isObject(value)) throw new ConfigError(kind, `${file}: invalid config: expected a JSON object`);
  return { raw: value, bytes };
}

function readJson(file: string, kind: "config" | "overlay"): unknown {
  return readJsonBytes(file, kind)?.raw;
}

export function loadRawBase(env: Env = process.env): { raw: Record<string, unknown>; bytes: Buffer } {
  return readJsonBytes(join(configDir(env), "config.json"), "config") ?? { raw: {}, bytes: Buffer.alloc(0) };
}

export function configFiles(env: Env = process.env): string[] {
  const files = [join(configDir(env), "config.json")];
  if (env.AGENT_MCP_CONFIG) files.push(resolve(expandHome(env.AGENT_MCP_CONFIG, env)));

  return files;
}

export function loadConfig(env: Env = process.env): Config {
  let raw: unknown = {};
  let config: Config = configSchema.parse(raw);
  // Validating after each file attributes an error to the file that introduced it.
  for (const [i, file] of configFiles(env).entries()) {
    const kind = i > 0 ? "overlay" : "config";
    const value = readJson(file, kind);
    // The overlay was named explicitly; a typo must not silently drop guards and protected paths.
    if (value === undefined && i > 0) {
      throw new ConfigError(kind, `${file}: AGENT_MCP_CONFIG names a file that does not exist`);
    }
    if (value === undefined) continue;
    raw = merge(raw, value);
    const result = configSchema.safeParse(raw);
    if (!result.success) throw new ConfigError(kind, `${file}: invalid config:\n${z.prettifyError(result.error)}`);
    config = result.data;
  }

  const expand = (path: string) => expandHome(path, env);
  const { policy } = config;
  policy.protected_paths = policy.protected_paths.map(expand);
  policy.credential_paths = policy.credential_paths.map((path) => credentialPath(path, env));
  policy.extra_credential_paths = policy.extra_credential_paths.map((path) => credentialPath(path, env));
  // The Codex login follows CODEX_HOME, the server's and any a child gets from coder_markers; it is resolved per run.
  if (!(isObject(raw) && isObject(raw.policy) && Object.hasOwn(raw.policy, "credential_paths"))) {
    const generated = codexHomes(config, env).map((homeDir) => (homeDir === "/" ? "/auth.json" : `${homeDir}/auth.json`));
    if (generated.length) {
      config.generated_credentials = generated;
      for (const path of generated) {
        if (isAbsolute(path) && !policy.credential_paths.includes(path)) policy.credential_paths.push(path);
      }
    }
  }
  for (const guard of Object.values(policy.required_guards).flat()) guard.path = expand(guard.path);
  for (const entry of Object.values(config.backends) as Config["backends"]["claude"][]) {
    if (entry.binary) entry.binary = expand(entry.binary);
  }
  config.backends.agy.trusted_folders = config.backends.agy.trusted_folders.map(expand);
  config.herdr.wrapper = expand(config.herdr.wrapper);
  if (config.skills.folders) config.skills.folders = config.skills.folders.map(expand);
  config.worktrees.root = config.worktrees.root ? expand(config.worktrees.root) : worktreeRoot(env);
  return config;
}
