import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { absolutePath, credentialPath, type Config } from "./config.ts";
import { git, noWorktree, PolicyError } from "./policy.ts";
import { terminalSafe } from "./terminal.ts";

const name = z.string().min(1);
const positive = z.int().positive();
const schema = z.strictObject({
  $schema: z.string().optional(),
  protected_paths: z.array(z.string()).max(64).optional(),
  protected_branches: z.array(name).max(64).optional(),
  // Appends only: a project can't remove a credential path (#88).
  credential_paths: z.array(absolutePath).max(64).optional(),
  max_timeout_s: positive.optional(),
  max_concurrent_runs: positive.optional(),
  max_depth: z.int().nonnegative().optional(),
  backends: z.record(name, z.strictObject({ enabled: z.literal(false) })).optional(),
});
type Value = z.infer<typeof schema>;

export function renderProjectSchema(): string {
  return `${JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2)}\n`;
}

export function effectiveConfig(config: Config, value: Value, top: string): Config {
  const effective = structuredClone(config);
  const policy = effective.policy;
  for (const path of value.protected_paths ?? []) {
    policy.protected_paths.push(isAbsolute(path) ? path : resolve(top, path));
  }
  policy.protected_branches.push(...(value.protected_branches ?? []));
  policy.extra_credential_paths.push(...(value.credential_paths ?? []).map((path) => credentialPath(path)));
  policy.max_depth = Math.min(policy.max_depth, value.max_depth ?? policy.max_depth);
  policy.max_timeout_s = Math.min(policy.max_timeout_s, value.max_timeout_s ?? policy.max_timeout_s);
  policy.default_timeout_s = Math.min(policy.default_timeout_s, policy.max_timeout_s);
  if (value.backends) {
    for (const [id, backend] of Object.entries(effective.backends)) {
      if (Object.hasOwn(value.backends, id)) backend.enabled = false;
    }
  }
  return effective;
}

/** Repository text made safe for the owner's terminal: control, C1 and bidi characters escaped. */
export function displayText(text: string): string {
  return terminalSafe(JSON.stringify(text).slice(1, -1));
}

// JSON Pointer segments, escaped and bounded for display on a terminal.
function problem(path: PropertyKey[], rule: string): string {
  // Cut by code points before escaping, so an escape or a surrogate pair is never split.
  // oxlint-disable-next-line typescript/no-misused-spread -- slicing by code point keeps surrogate pairs intact
  const parts = path.map((key) => displayText([...String(key)].slice(0, 64).join(""))
    .replaceAll("~", "~0").replaceAll("/", "~1"));
  return `/${parts.join("/")}: ${rule}`;
}

// True when the issue's last path segment is absent from its plain-object parent in the raw input.
function missing(raw: unknown, path: PropertyKey[]): boolean {
  if (!path.length) return false;
  let parent = raw;
  for (const key of path.slice(0, -1)) {
    if (parent === null || typeof parent !== "object" || !Object.hasOwn(parent, key)) return false;
    parent = (parent as Record<PropertyKey, unknown>)[key];
  }
  return parent !== null && typeof parent === "object" && !Array.isArray(parent) && !Object.hasOwn(parent, path.at(-1)!);
}

function diagnostics(issue: z.core.$ZodIssue, raw: unknown): string[] {
  const path = issue.path;
  if (issue.code === "unrecognized_keys") return issue.keys.map((key) => problem([...path, key], "unknown key"));
  let rule: string;
  if (missing(raw, path)) rule = "required";
  else if (path[0] === "max_timeout_s" || path[0] === "max_concurrent_runs") rule = "must be a positive integer";
  else if (path[0] === "max_depth") rule = "must be a nonnegative integer";
  else if (issue.code === "too_big") rule = "must have at most 64 entries";
  else if (issue.code === "too_small" || issue.code === "invalid_key") rule = "must be a nonempty string";
  else if (issue.code === "invalid_value") rule = "must be false";
  else if (issue.code === "invalid_format") rule = "must be an absolute path or start with ~/";
  else if (issue.code === "invalid_type") rule = `must be ${issue.expected === "array" || issue.expected === "object" ? "an" : "a"} ${issue.expected}`;
  else rule = "invalid field";
  return [problem(path, rule)];
}

export async function inspectProject(cwd: string, config: Config) {
  let top: string;
  try {
    top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch (error) {
    if (noWorktree(error)) return undefined;
    // A repository git could not read may have a policy: only git's own "no" drops it (#245).
    return { top: cwd, key: cwd, state: "invalid" as const, problems: ["/: git could not tell whether this is a repository"] };
  }
  // Every linked worktree of one repository shares its common git directory: the key of the project cap (#59).
  let key: string | undefined;
  try {
    key = await realpath(resolve(cwd, await git(cwd, ["rev-parse", "--git-common-dir"])));
  } catch {}
  const invalid = (...problems: string[]) => ({ top, key: key ?? top, state: "invalid" as const, problems });
  // Git already found a work tree: failing to name its repository must not drop the project's policy (#59).
  if (key === undefined) return invalid("/: could not identify the repository");
  try {
    top = await realpath(top);
    const fromTop = relative(top, cwd);
    if (fromTop === ".." || fromTop.startsWith(`..${sep}`) || isAbsolute(fromTop)) {
      return invalid("/: git top level must contain cwd");
    }
    let handle;
    try {
      handle = await open(join(top, ".agent-mcp.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { top, key: key!, state: "absent" as const };
      throw error;
    }
    let raw;
    try {
      if (!(await handle.stat()).isFile()) return invalid("/: must be a regular file");
      const bytes = Buffer.alloc(65537);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset === bytes.length) return invalid("/: must be at most 65536 bytes");
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, offset)));
      } catch {
        return invalid("/: must be valid JSON");
      }
    } finally {
      await handle.close();
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return invalid(...parsed.error.issues.flatMap((issue) => diagnostics(issue, raw)));
    // Zod drops __proto__ from record output. Check the input keys after structural validation.
    const problems = Object.keys(raw.backends ?? {}).filter((id) => !Object.hasOwn(config.backends, id))
      .map((id) => problem(["backends", id], "unknown backend"));
    if (problems.length) return invalid(...problems);
    const value = parsed.data;
    return { top, key, state: "applied" as const, value, effective: effectiveConfig(config, value, top),
      ...(value.max_concurrent_runs === undefined ? {} : { cap: value.max_concurrent_runs }) };
  } catch {
    return invalid("/: could not read project policy");
  }
}

export type ProjectPolicy = { value: Value; top: string };

export async function loadProjectPolicy(cwd: string, config: Config): Promise<{
  config: Config; project?: { key: string; cap?: number }; state?: "applied"; policy?: ProjectPolicy;
}> {
  const result = await inspectProject(cwd, config);
  if (!result) return { config };
  if (result.state === "invalid") throw new PolicyError("project_policy_invalid", "the project policy file is invalid");
  if (result.state === "absent") return { config, project: { key: result.key } };
  return { config: result.effective, state: "applied", policy: { value: result.value, top: result.top },
    project: { key: result.key, ...(result.cap === undefined ? {} : { cap: result.cap }) } };
}
