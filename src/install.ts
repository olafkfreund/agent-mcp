// `agent-mcp install`: the only command that writes client configuration, and only with --yes.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, readdir, readFile, readlink, realpath, rename, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { NESTED_ENV } from "./backends/codex.ts";
import { expandHome, followed, type Config } from "./config.ts";
import { skillDirectory } from "./config.ts";

export const clients = ["claude", "codex", "agy"] as const;
export type Client = (typeof clients)[number];

const skillNames = ["agent-mcp-delegate", "agent-mcp-review"];
const olderBuild = /^\/nix\/store\/[^/]*agent-mcp[^/]*(\/|$)/;
const agyTools = ["agents_list", "run_start", "run_status", "run_result", "run_send", "run_cancel"];
// agy 1.5.29 drops an eager run_start, and reaches a lazy one through call_mcp_tool (#112).
const eagerTools = agyTools.filter((tool) => tool !== "run_start");
/** Codex passes no environment to MCP servers unless told to: the delegation depth, the overlay and the state must reach it. */
export const codexEnvVars = ["AGENT_MCP_DEPTH", ...NESTED_ENV];
const envVarsLine = (names: string[]) => `env_vars = [${names.map((name) => `"${name}"`).join(", ")}]`;
export const codexBlock = [
  "[mcp_servers.agent_mcp]",
  'command = "agent-mcp"',
  'args = ["serve"]',
  "tool_timeout_sec = 60",
  envVarsLine(codexEnvVars),
].join("\n");
const agyEntry = {
  command: "agent-mcp", args: ["serve"], timeoutSeconds: 300,
  tools: Object.fromEntries(eagerTools.map((tool) => [tool, { eager: true }])),
};
const claudeCommand = "claude mcp add --scope user agent-mcp -- agent-mcp serve";

type Change = { path: string; before: string; after: string; snippet: string; note?: string };

async function readText(path: string): Promise<string> {
  return readFile(path, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
}

/** The same entry for a file that already gives `mcp_servers` one inline value. */
const codexInline = `agent_mcp = { ${codexBlock.split("\n").slice(1).join(", ")} }`;
class InlineServersError extends Error {}

/** Appends the table when it is absent. An existing one is never rewritten: TOML is edited by hand then. */
function codexChange(text: string): Pick<Change, "after" | "note"> {
  const header = /^[ \t]*\[mcp_servers\.agent_mcp\][ \t]*(#.*)?$/m.exec(text);
  if (!header) {
    // A root `mcp_servers = { … }` is closed: a table added after it makes the whole file invalid (#223).
    // shortcut: an escaped spelling of the key ("mcp\u005fservers") is not caught, nor one after an array whose last line is
    // a bare `["a"]`; use a TOML parser if one ever turns up.
    // Comments and multi-line strings can hold any text, so they are taken out first.
    const code = text.replace(/"""(?:\\[^]|[^\\])*?"""|'''[^]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#.*/g,
      (part) => /^(?:"""|'''|#)/.test(part) ? "" : part);
    const root = code.slice(0, /^[ \t]*\[[^\n]*\][ \t]*$/m.exec(code)?.index);
    if (/^[ \t]*(?:mcp_servers|"mcp_servers"|'mcp_servers')[ \t]*=/m.test(root)) {
      throw new InlineServersError("config.toml sets mcp_servers in one value, so agent_mcp must be added inside it by hand");
    }
    // Another spelling of the same table would make a second definition, which Codex rejects.
    if (/^[^#\n]*\bagent_mcp\b/m.test(text)) throw new Error("config.toml already mentions agent_mcp in another form");
    const gap = !text ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    const after = `${text}${gap}${codexBlock}\n`;
    // Nothing but our block, at the end.
    if (!after.startsWith(text) || after.slice(text.length).trim() !== codexBlock) throw new Error("the edit is not an append");
    return { after };
  }
  const rest = text.slice(header.index + header[0].length);
  const next = /^[ \t]*\[/m.exec(rest);
  const section = header[0] + rest.slice(0, next ? next.index : rest.length);
  const settings = (block: string) => block.split("\n").map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#")).join("\n");
  // An older version wrote only the depth. That table is left alone too; doctor names what it lacks.
  const older = codexBlock.replace(envVarsLine(codexEnvVars), envVarsLine(["AGENT_MCP_DEPTH"]));
  if (settings(section) === settings(codexBlock)) return { after: text };
  if (settings(section) !== settings(older)) throw new Error("config.toml already has a different [mcp_servers.agent_mcp] table");
  return { after: text, note: "(table from an older version left unchanged; replace its env_vars line by hand with the one above)" };
}

type Json = Record<string, any>;

function parseJson(text: string, path: string): Json {
  let value: unknown = {};
  try {
    if (text.trim()) value = JSON.parse(text);
  } catch {
    // The parser's message would quote the file.
    throw new Error(`${basename(path)} is not valid JSON; fix it by hand`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${basename(path)} is not a JSON object`);
  return value as Json;
}

const json = (value: Json) => `${JSON.stringify(value, null, 2)}\n`;

/** A JSON edit; `shown` is the old text in the same layout, so the diff holds only real changes. */
async function jsonChange(path: string, snippet: Json, edit: (value: Json) => void): Promise<Change & { shown: string }> {
  const before = await readText(path);
  const value = parseJson(before, path);
  const shown = before.trim() ? json(value) : "";
  edit(value);
  const after = json(value);
  return { path, before, shown, after: after === shown ? before : after, snippet: json(snippet) };
}

/** A single-hunk unified diff with three lines of context. */
export function unifiedDiff(path: string, before: string, after: string): string {
  if (before === after) return "";
  const lines = (text: string) => text ? text.replace(/\n$/, "").split("\n") : [];
  const a = lines(before);
  const b = lines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.max(0, head - 3);
  const after3 = Math.min(3, tail);
  const oldEnd = a.length - tail + after3;
  const newEnd = b.length - tail + after3;
  const range = (end: number) => `${end > from ? from + 1 : from},${end - from}`;
  return [
    `--- ${path}`, `+++ ${path}`, `@@ -${range(oldEnd)} +${range(newEnd)} @@`,
    ...a.slice(from, head).map((line) => ` ${line}`),
    ...a.slice(head, a.length - tail).map((line) => `-${line}`),
    ...b.slice(head, b.length - tail).map((line) => `+${line}`),
    ...a.slice(a.length - tail, oldEnd).map((line) => ` ${line}`),
  ].join("\n");
}

/**
 * Client config files hold tokens, so only the lines we add or remove ourselves are printed. Anything
 * else, unchanged context included, becomes a fixed marker.
 */
function mask(diff: string, snippet: string): string {
  const bare = (line: string) => line.trim().replace(/,$/, "");
  const ours = new Set(snippet.split("\n").map(bare));
  return diff.split("\n").map((line, i) =>
    i < 3 || (line[0] !== " " && ours.has(bare(line.slice(1)))) ? line : `${line[0]}[unchanged line]`).join("\n");
}

function inside(path: string, root: string): boolean {
  const from = relative(root, path);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/** The real path, resolving symlinks on whatever part of it exists. */
async function resolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (await lstat(path).then((found) => found.isSymbolicLink(), () => false)) {
      return resolved(resolve(dirname(path), await readlink(path)));
    }
    const parent = dirname(path);
    return parent === path ? path : join(await resolved(parent), basename(path));
  }
}

/** The path to write, refusing anything the owner manages declaratively or has protected. */
export async function writable(path: string, config: Config, env: NodeJS.ProcessEnv): Promise<string> {
  const target = await resolved(path);
  const roots = [expandHome("~/.config/nixos", env), ...config.policy.protected_paths];
  for (const root of [...roots, ...await Promise.all(roots.map(resolved)), "/nix/store"]) {
    if (inside(resolve(path), root) || inside(target, root)) {
      throw new Error(`refusing to write ${path}: it is protected or managed by Nix. Add agent-mcp in your Home Manager module instead`);
    }
  }
  return target;
}

export async function apply(change: Change, target: string, now: Date): Promise<string | undefined> {
  const existing = await stat(target).catch(() => undefined);
  let backup: string | undefined;
  if (existing) {
    backup = `${target}.${now.toISOString().replace(/[:.]/g, "-")}.bak`;
    // Exclusive: an existing file or symlink at that path is never written over or through.
    await copyFile(target, backup, constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      throw new Error("the backup path already exists; nothing was written to this file");
    });
  }
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, change.after, { mode: existing ? existing.mode & 0o777 : 0o600, flag: "wx" });
  await rename(temp, target);
  return backup;
}

export interface InstallOptions {
  client: Client;
  config: Config;
  yes?: boolean;
  allowTools?: boolean;
  env?: NodeJS.ProcessEnv;
  /** The package's skills directory. */
  skills?: string;
  out?: (line: string) => void;
  /** Names the backup files. */
  now?: () => Date;
}

const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

/** A value of another shape would be silently destroyed by the merge. */
function expect(path: string, valid: boolean): void {
  if (!valid) throw new Error(`${basename(path)} has an unexpected shape; fix it by hand`);
}

const optional = (value: unknown, valid: (value: unknown) => boolean) => value === undefined || valid(value);

export async function install(options: InstallOptions): Promise<void> {
  const { client, config, yes = false, env = process.env, out = (line) => process.stdout.write(`${line}\n`) } = options;
  const home = env.HOME || homedir();
  const changes: (Change & { shown?: string })[] = [];

  if (client === "codex") {
    const path = join(env.CODEX_HOME ? followed(env.CODEX_HOME) : join(home, ".codex"), "config.toml");
    const before = await readText(path);
    try {
      changes.push({ path, before, ...codexChange(before), snippet: `${codexBlock}\n` });
    } catch (error) {
      out(error instanceof InlineServersError
        ? `${path} was left unchanged. Add this inside the existing mcp_servers value:\n\n${codexInline}`
        : `${path} was left unchanged. Make this table read:\n\n${codexBlock}`);
      throw error;
    }
  } else if (client === "agy") {
    const servers = join(home, ".gemini", "config", "mcp_config.json");
    changes.push(await jsonChange(servers, { mcpServers: { "agent-mcp": agyEntry } }, (value) => {
      expect(servers, optional(value.mcpServers, isObject));
      const current = value.mcpServers?.["agent-mcp"];
      expect(servers, optional(current, isObject) && optional(current?.tools, isObject)
        && agyTools.every((tool) => optional(current?.tools?.[tool], isObject)));
      const tools = { ...current?.tools,
        ...Object.fromEntries(eagerTools.map((tool) => [tool, { ...current?.tools?.[tool], eager: true }])) };
      if (tools.run_start && Object.hasOwn(tools.run_start, "eager")) {
        // Replacing the value keeps the key in place, so an entry already without eager is never rewritten.
        const { eager: _eager, ...rest } = tools.run_start;
        if (Object.keys(rest).length) tools.run_start = rest;
        else delete tools.run_start;
      }
      value.mcpServers = { ...value.mcpServers, "agent-mcp": { ...current, ...agyEntry, tools } };
    }));
    if (options.allowTools) {
      const settings = join(home, ".gemini", "antigravity-cli", "settings.json");
      const allow = agyTools.map((tool) => `mcp(agent-mcp/${tool})`);
      changes.push(await jsonChange(settings, { permissions: { allow } }, (value) => {
        expect(settings, optional(value.permissions, isObject) && optional(value.permissions?.allow,
          (list) => Array.isArray(list) && list.every((rule) => typeof rule === "string")));
        const current: string[] = value.permissions?.allow ?? [];
        value.permissions = { ...value.permissions, allow: [...current, ...allow.filter((rule) => !current.includes(rule))] };
      }));
    }
  } else {
    // Claude Code owns its config files, so it makes this change itself.
    out("Register agent-mcp with Claude Code by running:");
    out(`  ${claudeCommand}`);
    out("or load the plugin directory from this package:");
    out(`  claude --plugin-dir ${fileURLToPath(new URL("../plugins/claude", import.meta.url))}`);
  }
  if (options.allowTools && client !== "agy") out("--allow-tools applies to agy only; nothing to do.");

  // Every target is checked before the first one is written.
  const targets = new Map<string, string>();
  for (const change of changes) {
    if (change.before === change.after) continue;
    const target = await writable(change.path, config, env);
    targets.set(change.path, target);
    // Only with --yes: the preview also runs where no client has ever started.
    if (yes) await stat(dirname(target)).catch(() => {
      throw new Error(`${dirname(change.path)} does not exist; run the client once first`);
    });
  }
  for (const change of changes) {
    out(`\n${change.path}:`);
    out(change.snippet.replace(/\n$/, ""));
    const target = targets.get(change.path);
    if (!target) {
      out(change.note ?? "(already up to date)");
      continue;
    }
    out("");
    out(mask(unifiedDiff(change.path, change.shown ?? change.before, change.after), change.snippet));
    if (!yes) continue;
    const backup = await apply(change, target, options.now?.() ?? new Date());
    out(backup ? `written; backup at ${backup}` : "written (new file)");
  }

  await linkSkills(options.skills ?? fileURLToPath(new URL("../skills", import.meta.url)),
    skillDirectory(client, env), config, env, yes, out);
  if (!yes) out("\nNothing was written. Run again with --yes to apply.");
}

async function linkSkills(
  source: string, directory: string, config: Config, env: NodeJS.ProcessEnv, yes: boolean, out: (line: string) => void,
): Promise<void> {
  out("\nSkills:");
  if (!await stat(directory).then((found) => found.isDirectory(), () => false)) {
    out(`  ${directory} does not exist; skills skipped`);
    return;
  }
  const available = await readdir(source, { withFileTypes: true })
    .then((entries) => entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), (): string[] => []);
  for (const name of skillNames.filter((name) => !available.includes(name))) out(`  ${name}: not in this package yet`);
  for (const name of available) {
    const link = join(directory, name);
    const target = join(source, name);
    const present = await lstat(link).catch(() => undefined);
    const current = present?.isSymbolicLink() ? await readlink(link) : undefined;
    // A link into an older Nix build of this package is ours to update; anything else is left alone.
    const outdated = current !== undefined && olderBuild.test(normalize(current));
    if (present && !outdated) {
      out(`  ${name}: ${current === target ? "already linked" : "something else is there; left alone"}`);
      continue;
    }
    if (current === target) {
      out(`  ${name}: already linked`);
      continue;
    }
    // An existing link resolves into the store, so its directory is what must be writable.
    const allowed = await writable(outdated ? directory : link, config, env).then(() => true, (error: Error) => {
      if (!error.message.startsWith("refusing to write ")) throw error;
      return false;
    });
    if (!allowed) {
      out(`  ${name}: skipped (protected or managed by Nix)`);
      continue;
    }
    if (yes) {
      const temp = `${link}.${randomUUID()}.tmp`;
      await symlink(target, temp);
      await rename(temp, link);
    }
    const action = outdated ? (yes ? "replaced" : "would replace") : yes ? "linked" : "would link";
    out(`  ${name}: ${action} ${link} -> ${target}`);
  }
}
