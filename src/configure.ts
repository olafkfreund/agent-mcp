import { createHash, randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { codexHomes, ConfigError, configDir, configSchema, expandHome, loadRawBase, parseConfigJson, stateDir, type Config } from "./config.ts";
import { apply, unifiedDiff, writable } from "./install.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

export function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const previous = isObject(base) ? base : {};
  const keys = new Set([...Object.keys(previous), ...Object.keys(patch)]);
  return Object.fromEntries([...keys].flatMap((key) => {
    if (!Object.hasOwn(patch, key)) return [[key, previous[key]]];
    if (patch[key] === null) return [];
    return [[key, mergePatch(own(previous, key), patch[key])]];
  }));
}

function includesAll(larger: unknown, smaller: unknown, valid: (value: unknown) => boolean): boolean {
  return Array.isArray(larger) && larger.every(valid) && Array.isArray(smaller) && smaller.every(valid)
    && smaller.every((item) => larger.some((other) => isDeepStrictEqual(item, other)));
}

const isString = (value: unknown): value is string => typeof value === "string";
const isGuard = (value: unknown) => isObject(value) && Object.keys(value).length === 2
  && isString(own(value, "path")) && (own(value, "kind") === "file" || own(value, "kind") === "executable");
const defaults = configSchema.parse({}).policy;
const roleShape = configSchema.shape.roles.unwrap().shape;

function safeChange(path: string[], before: unknown, after: unknown, resulting: unknown): boolean {
  const [section, key, field, leaf] = path;
  if (section === "policy" && path.length === 2) {
    if (key === "protected_paths" || key === "protected_branches" || key === "credential_paths"
      || key === "extra_credential_paths") {
      // An omitted credential_paths also protects, and resolves per run, the Codex login under CODEX_HOME;
      // any explicit list turns that off, so it is loosening while such a login exists (#150).
      if (key === "credential_paths" && before === undefined && isObject(resulting) && isObject(resulting.policy)
        && codexHomes({ policy: { coder_markers: isObject(resulting.policy.coder_markers) ? resulting.policy.coder_markers : {} } } as Pick<Config, "policy">).length) {
        return false;
      }
      return includesAll(after, before === undefined ? defaults[key] : before, isString);
    }
    if (key === "max_depth" || key === "max_timeout_s") {
      return typeof before === "number" && typeof after === "number" && after < before;
    }
  }
  // A new cap, or a lower one, only narrows what runs at once; raising or removing one widens it (#38).
  if (section === "policy" && path.length === 3 && (key === "max_concurrent_per_backend" || key === "max_concurrent_per_role")) {
    return typeof after === "number" && (before === undefined || (typeof before === "number" && after < before));
  }
  // How long on_finish may run is not a loosening; what it runs is (#40).
  if (section === "notifications" && key === "timeout_s" && path.length === 2) return true;
  // Defaults only choose among backends the config already allows.
  if (section === "defaults") return true;
  if (section === "policy" && path.length === 3 && key === "required_guards") {
    return includesAll(after, before === undefined ? [] : before, isGuard);
  }
  if (section === "backends" && path.length === 3 && (field === "enabled" || field === "allow_unverified")) {
    return before === true && after === false;
  }
  // The first folder holding a name wins, so only dropping folders from the end can never make another copy win (#110).
  if (section === "skills" && key === "folders" && path.length === 2) {
    return Array.isArray(before) && Array.isArray(after) && after.length > 0 && after.every((item, at) => item === before[at]);
  }
  if (section === "roles" && Object.hasOwn(roleShape, key)) {
    if (path.length === 3) {
      if (field === "allow_delegate") return before === true && after === false;
      // ["*"] admits every name, so trading it for a list of names narrows the role.
      if (field === "skills" && isDeepStrictEqual(before, ["*"])) return Array.isArray(after) && after.every((item) => isString(item) && item !== "*");
      if (field === "child_mcp" || field === "allowed_models" || field === "skills") return includesAll(before, after, isString);
    }
    // Tool rules (#114): a new rule, a shorter allow list or a longer block list only narrows.
    if (field === "child_mcp_tools") {
      if (path.length === 3 || path.length === 4) return before === undefined && isObject(after);
      if (path.length === 5 && path[4] === "allow") return includesAll(before, after, isString) && Array.isArray(after) && after.length > 0;
      if (path.length === 5 && path[4] === "block") return includesAll(after, before, isString);
      return false;
    }
    if (path.length === 4 && !["allow_delegate", "allowed_models", "child_mcp", "skills"].includes(field)) {
      if (leaf === "effort") return after === undefined || isString(after);
      // A model is safe only when the role's resulting list admits it; no list admits nothing.
      if (leaf === "model") {
        const roles = isObject(resulting) ? own(resulting, "roles") : undefined;
        const role = isObject(roles) ? own(roles, key) : undefined;
        const allowed = isObject(role) ? own(role, "allowed_models") : undefined;
        return isString(after) && Array.isArray(allowed) && allowed.includes(after);
      }
    }
  }
  return false;
}

/** `resulting` is the effective config after the change, whose role lists decide model changes. */
export function loosening(before: unknown, after: unknown, resulting: unknown = after): string[] {
  const changed: string[] = [];
  function visit(path: string[], previous: unknown, next: unknown): void {
    if (isDeepStrictEqual(previous, next) || safeChange(path, previous, next, resulting)) return;
    // Report a new role or binding as a whole before considering model and effort.
    const binding = path[0] === "roles" && (path.length === 2 || path.length === 3);
    if (isObject(next) && (isObject(previous) || (previous === undefined && !binding))) {
      const old = isObject(previous) ? previous : {};
      const keys = new Set([...Object.keys(old), ...Object.keys(next)]);
      if (keys.size > 0) {
        for (const key of keys) visit([...path, key], own(old, key), own(next, key));
        return;
      }
    }
    changed.push(path.join(".") || "$");
  }
  visit([], before, after);
  return changed;
}

export function redact(config: unknown): unknown {
  if (!isObject(config) || !isObject(config.policy)) return config;
  const policy = { ...config.policy };
  // A loaded config's generated Codex logins can carry a coder-marker value (#150).
  const { generated_credentials: generated, ...rest } = config;
  if (Array.isArray(generated) && isObject(policy.coder_markers) && Array.isArray(policy.credential_paths)) {
    const markerLogins = new Set(Object.values(policy.coder_markers).flatMap((markers) =>
      isObject(markers) && typeof markers.CODEX_HOME === "string" ? [markers.CODEX_HOME.replace(/(?<=.)\/+$/, "")] : [])
      .map((home) => (home === "/" ? "/auth.json" : `${home}/auth.json`)));
    policy.credential_paths = policy.credential_paths.filter((path) => !markerLogins.has(path as string));
  }
  if (isObject(policy.coder_markers)) {
    policy.coder_markers = Object.fromEntries(Object.entries(policy.coder_markers)
      .map(([backend, markers]) => [backend, isObject(markers) ? Object.keys(markers) : []]));
  }
  if (isObject(policy.guard_probe)) {
    policy.guard_probe = Object.fromEntries(Object.keys(policy.guard_probe).map((backend) => [backend, "[redacted]"]));
  }
  return { ...rest, policy };
}

export async function isManaged(target: string, config: Config, env = process.env): Promise<boolean> {
  try {
    // A symlinked config belongs to whatever manages the link (Home Manager, a dotfiles checkout).
    if ((await lstat(target).catch(() => undefined))?.isSymbolicLink()) return true;
    const protected_paths = config.policy.protected_paths.map((path) => expandHome(path, env));
    const path = await writable(target, { ...config, policy: { ...config.policy, protected_paths } }, env);
    let current = path;
    while (true) {
      const info = await stat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (info) {
        if (current !== path) {
          if (!info.isDirectory()) return true;
          await access(current, constants.W_OK | constants.X_OK);
        } else {
          if (!info.isFile() || (info.mode & 0o222) === 0) return true;
          await access(path, constants.W_OK);
          await access(dirname(path), constants.W_OK | constants.X_OK);
        }
        return false;
      }
      const parent = dirname(current);
      if (parent === current) return true;
      current = parent;
    }
  } catch {
    return true;
  }
}

const json = z.json();
export const previewSchema = z.strictObject({
  // Keep the exact JSON patch, including keys Zod strips when parsing a record.
  patch: z.unknown().refine((value) => json.safeParse(value).success, "expected a JSON value"),
  sha256_of_base_bytes: z.string().regex(/^[0-9a-f]{64}$/),
  loosening: z.array(z.string()),
  created_at: z.iso.datetime(),
});
type Preview = z.infer<typeof previewSchema>;

export async function savePreview(
  { patch, sha256_of_base_bytes, loosening }: Omit<Preview, "patch" | "created_at"> & { patch: unknown },
  now = new Date(),
  env = process.env,
): Promise<string> {
  const directory = join(stateDir(env), "config-previews");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("invalid config preview directory");
  await chmod(directory, 0o700);
  const id = randomUUID();
  const preview = previewSchema.parse({ patch, sha256_of_base_bytes, loosening, created_at: now.toISOString() });
  await writeFile(join(directory, id + ".json"), JSON.stringify(preview), { mode: 0o600, flag: "wx" });
  return id;
}

export async function loadPreview(id: string, now = new Date(), env = process.env): Promise<Preview | undefined> {
  if (!z.uuidv4().safeParse(id).success) return undefined;
  try {
    const directory = join(stateDir(env), "config-previews");
    if (!(await lstat(directory)).isDirectory()) return undefined;
    const bytes = await readFile(join(directory, id + ".json"), { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    const preview = previewSchema.parse(JSON.parse(bytes.toString("utf8")));
    const age = now.getTime() - Date.parse(preview.created_at);
    if (age >= -60_000 && age <= 60 * 60 * 1000) return preview;
  } catch {
    // Treat an unreadable or malformed preview the same as a missing one.
  }
}

/** Text a config value controls, made safe for a form or terminal: no control characters (C0, DEL, C1). */
export function printable(text: string): string {
  // oxlint-disable-next-line no-control-regex -- this regex matches control characters so they can be escaped
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** One line per loosening key; JSON quoting keeps a key with newlines on its own line. */
export const looseningLines = (keys: string[]) => keys.map((key) => printable(`Loosening: ${JSON.stringify(key)}`));

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const settingsJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// Like loadConfig, overlay objects merge and arrays and scalars replace.
function mergeOverlay(base: unknown, overlay: unknown, overrides?: string[], path = ""): unknown {
  if (!isObject(overlay) || (Object.keys(overlay).length === 0 && !isObject(base))) {
    if (!isDeepStrictEqual(base, overlay)) overrides?.push(path);
    return overlay;
  }
  const previous = isObject(base) ? base : {};
  return {
    ...previous,
    ...Object.fromEntries(Object.entries(overlay).map(([key, value]) => [
      key, mergeOverlay(Object.hasOwn(previous, key) ? previous[key] : undefined, value, overrides, path ? `${path}.${key}` : key),
    ])),
  };
}

function readOverlay(): Record<string, unknown> {
  const path = process.env.AGENT_MCP_CONFIG;
  if (!path) return {};
  try {
    const overlay = parseConfigJson(readFileSync(expandHome(path), "utf8"));
    if (!isObject(overlay)) throw new Error("expected a JSON object");
    return overlay;
  } catch (error) {
    throw new ConfigError("overlay", (error as Error).message);
  }
}

function configChange(base: ReturnType<typeof loadRawBase>, patch: unknown, overlay: Record<string, unknown>, target: string) {
  const text = settingsJson(mergePatch(base.raw, patch));
  let raw: unknown;
  try {
    raw = parseConfigJson(text);
  } catch {
    return undefined;
  }
  const before = configSchema.safeParse(mergeOverlay(base.raw, overlay));
  const overlay_overrides: string[] = [];
  const after = configSchema.safeParse(mergeOverlay(raw, overlay, overlay_overrides));
  // loadConfig validates the base on its own before loading an overlay.
  if (!configSchema.safeParse(raw).success || !before.success || !after.success) return undefined;
  return {
    raw, text, before: before.data, after: after.data, overlay_overrides,
    diff: unifiedDiff(target, settingsJson(redact(base.raw)), settingsJson(redact(raw))),
    loosening: [...new Set([...loosening(base.raw, raw, after.data), ...loosening(before.data, after.data)])],
  };
}

/** The parsed base config, or undefined when the file is unreadable or invalid. */
export function baseConfig(): Config | undefined {
  try {
    return configSchema.safeParse(loadRawBase().raw).data;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
  }
}

export async function previewConfig(patch: unknown) {
  const target = join(configDir(), "config.json");
  let file = target;
  let change, base;
  try {
    base = loadRawBase();
    // The base on its own first, as loadConfig does: an overlay or the patch could hide its error (#223).
    if (!configSchema.safeParse(base.raw).success) return { reason: "invalid_config", target };
    file = process.env.AGENT_MCP_CONFIG || target;
    const overlay = readOverlay();
    change = configChange(base, patch, overlay, target);
    if (!change) {
      if (!configSchema.safeParse(mergeOverlay(base.raw, overlay)).success) return { reason: "invalid_config", target: file };
      return { reason: "invalid_patch" };
    }
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { reason: "invalid_config", target: file }; // The file only: its contents can hold anything.
  }
  const { before, after, diff, loosening, overlay_overrides } = change;
  const managed = await isManaged(target, before);
  const preview_id = await savePreview({ patch, sha256_of_base_bytes: sha256(base.bytes), loosening });
  return {
    preview_id, target, managed, config: redact(after) as z.infer<ReturnType<typeof z.json>>, diff, loosening,
    next: managed ? "Call config_apply to get settings for the configuration manager."
      : "Call config_apply with this preview_id to continue.",
    overlay_overrides: overlay_overrides.length ? overlay_overrides : undefined,
  };
}

function confirmationLines(previous: unknown, next: unknown): string[] {
  function section(value: unknown, key: string) {
    const entry = isObject(value) ? own(value, key) : undefined;
    return isObject(entry) ? entry : {};
  }
  const lines: string[] = [];
  function compare(path: string[], before: Record<string, unknown>, after: Record<string, unknown>) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const value = own(after, key);
      if (isDeepStrictEqual(own(before, key), value)) continue;
      const entry = [...path, key].map((part) => JSON.stringify(part)).join(".");
      lines.push(printable(value === undefined ? `Removed: ${entry}` : `Set: ${entry} = ${JSON.stringify(value)}`));
    }
  }
  const before = section(previous, "policy"), after = section(next, "policy");
  compare(["policy", "guard_probe"], section(before, "guard_probe"), section(after, "guard_probe"));
  const oldMarkers = section(before, "coder_markers"), markers = section(after, "coder_markers");
  for (const id of new Set([...Object.keys(oldMarkers), ...Object.keys(markers)])) {
    compare(["policy", "coder_markers", id], section(oldMarkers, id), section(markers, id));
  }
  return lines;
}

export async function prepareConfigApply(id: string) {
  // Fail closed: any depth other than unset, empty or 0, malformed values included, is a delegated run.
  if (!["", "0"].includes(process.env.AGENT_MCP_DEPTH ?? "")) return { reason: "delegated" } as const;
  const preview = await loadPreview(id);
  if (!preview) return { reason: "preview_expired" } as const;
  const target = join(configDir(), "config.json");
  let base, overlay;
  try {
    base = loadRawBase();
    if (sha256(base.bytes) !== preview.sha256_of_base_bytes) return { reason: "target_changed" } as const;
    overlay = readOverlay();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { reason: "invalid_config" } as const; // The reason only: the parser's message can quote the file.
  }
  const change = configChange(base, preview.patch, overlay, target);
  if (!change) return { reason: "invalid_patch" } as const;
  const managed = { reason: "managed", config: settingsJson(redact(change.raw)) } as const;
  return {
    id, target, base, preview, overlay, change, managed,
    confirmationLines: confirmationLines(base.raw, change.raw),
    loosening: [...new Set([...preview.loosening, ...change.loosening])],
    digest: sha256(Buffer.from(JSON.stringify([preview, overlay]))),
  };
}

type PreparedConfigApply = Exclude<Awaited<ReturnType<typeof prepareConfigApply>>, { reason: string }>;

export async function writeConfigPreview(
  { id, target, base, preview, overlay, change, managed }: PreparedConfigApply,
  cancelled = () => false,
) {
  if (await isManaged(target, change.before)) return managed;
  const policy = {
    ...change.before.policy, protected_paths: change.before.policy.protected_paths.map((path) => expandHome(path)),
  };
  const destination = await writable(target, { ...change.before, policy }, process.env).catch(() => undefined);
  if (!destination) return managed;
  if (cancelled()) return;
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  if (cancelled()) return;
  let unchanged = false;
  try {
    unchanged = isDeepStrictEqual(readOverlay(), overlay) && sha256(loadRawBase().bytes) === preview.sha256_of_base_bytes;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
  }
  if (!unchanged) return { reason: "target_changed" };
  const backup = await apply({
    path: target, before: base.bytes.toString("utf8"), after: change.text, snippet: "",
  }, destination, new Date());
  // shortcut: another process can write between the hash check above and the rename; its write survives in the .bak.
  await unlink(join(stateDir(), "config-previews", `${id}.json`)).catch(() => {});
  return { backup };
}
