// agy over the Agent Client Protocol (#87): `agy acp` speaks JSON-RPC 2.0 on stdio, and agent-mcp answers every
// permission request agy sends. Probed on agy 1.5.26: shell commands and MCP tool calls ask; workspace edits don't.
import { createHash } from "node:crypto";
import { constants as F, realpathSync, type BigIntStats } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, open, opendir, readdir, readFile, readlink, realpath, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { activeStateDir } from "../active.ts";
import { git, stripSecrets, toolAllowed } from "../policy.ts";
import { homedir, tmpdir, userInfo } from "node:os";
import type { Config } from "../config.ts";
import { commandWhere, programOf, type Denial, type DenialReason } from "../denials.ts";
import { reviewDiff } from "../diff.ts";
import { launch, outcomeOf } from "./codex.ts";
import { UnsupportedError, type BackendOutcome, type EventSink, type RunHandle, type RunSpec, type ToolRules, type Usage } from "./types.ts";

/** The handshake agent-mcp was tested with; the gate compares this, not the CLI version (#87). */
export const acpTestedHandshake = "acp-1";
export const ACP_PROTOCOL = 1;
export const ACP_AGENT_NAME = "Antigravity ACP Server";
/** agy's `thought_level` config option values (probe 1c). */
export const ACP_EFFORTS = ["low", "medium", "high", "xhigh"];
/** Implement modes in which agy still asks before commands and MCP calls; `auto` may not ask, so it is refused. */
export const ACP_IMPLEMENT_MODES = ["accept-edits", "default"];
/** ACP's stop reasons; anything else is reported as "other", so agy's text never reaches an error. */
const ACP_STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];

type Id = number | string;
type Message = { jsonrpc?: string; id?: Id; method?: string; params?: any; result?: any; error?: unknown };
type ToolCall = { toolCallId?: unknown; name?: unknown; kind?: unknown; status?: unknown; rawInput?: any };
type Option = { optionId?: unknown; kind?: unknown };
export type PermissionAnswer = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };

const safeName = /^[\w.-]{1,64}$/;
const DELEGATION = ["invoke_subagent", "run_workflow", "swarm"];
const isImageCall = (kind: RunSpec["kind"], call: ToolCall) =>
  kind === "implement" && call.name === "invoke_subagent" && call.rawInput?.TypeName === "image-generator";

function serverAllowed(server: unknown, childMcp: RunSpec["child_mcp"]): server is string {
  return typeof server === "string" && safeName.test(server) && (childMcp === "inherit" || childMcp.includes(server));
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** `agy mcp list` prints a table only; anything unrecognised is an error, so the allowlist fails closed. */
export function parseServers(text: string): string[] {
  const [header, ...rows] = lines(text);
  if (header === "No MCP servers configured." && !rows.length) return [];
  if (!/^NAME\s+TYPE\s+STATUS\b/.test(header ?? "")) throw new Error("unexpected MCP server list");
  return rows.map((row) => {
    const fields = row.split(/\s+/);
    if (!/^(enabled|disabled)$/.test(fields[2] ?? "")) throw new Error("unexpected MCP server row");
    return fields[0];
  });
}

// `agy mcp list` omits workspace servers, which agy still starts.
export async function workspaceServers(cwd: string): Promise<string[]> {
  const names: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    const text = await readFile(join(dir, ".agents", "mcp_config.json"), "utf8").catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return "";
    });
    if (text.trim()) names.push(...Object.keys(JSON.parse(text).mcpServers ?? {}));
    if (dirname(dir) === dir) return names;
  }
}

/**
 * Every MCP server agy may start for this run: `agy mcp list` plus workspace servers (#144). Names are kept as
 * listed, safe or not, so a prefix shared with any of them stays ambiguous; any failure gives undefined (all eager calls denied).
 */
async function configuredServers(binary: string, cwd: string, env: Record<string, string>): Promise<string[] | undefined> {
  try {
    const { stdout } = await promisify(execFile)(binary, ["mcp", "list"], { cwd, env: stripSecrets(env), timeout: 10_000, killSignal: "SIGKILL" });
    return [...new Set([...parseServers(stdout), ...await workspaceServers(cwd)])];
  } catch {
    return undefined;
  }
}

function mcpInput(call: ToolCall | undefined, servers: string[]): { ServerName?: unknown; ToolName?: unknown } | undefined {
  if (call?.name === "call_mcp_tool") return call.rawInput ?? {};
  if (typeof call?.name !== "string" || !call.name.startsWith("mcp_")) return undefined;
  const rest = call.name.slice(4);
  const matches = servers.filter(server => rest.startsWith(server + "_"));
  if (matches.length !== 1) return {};
  return { ServerName: matches[0], ToolName: rest.slice(matches[0].length + 1) };
}

const nameOf = (call: ToolCall | undefined) => typeof call?.name === "string" && safeName.test(call.name) ? call.name : "tool";
const mcpNameOf = (call: ToolCall | undefined, servers: string[]) => {
  const { ServerName: server, ToolName: tool } = mcpInput(call, servers) ?? {};
  return typeof server === "string" && safeName.test(server) && typeof tool === "string" && safeName.test(tool)
    ? `${server}/${tool}` : undefined;
};

/**
 * The answer to one `session/request_permission` (#87). review and ask: only MCP calls to a listed server are allowed.
 * implement: shell commands are allowed too. Anything unparsed, unlisted or without the needed option is denied.
 */
/**
 * True when a command line names a credential path, written expanded or from home as ~, ~user, $HOME or ${HOME} (#88).
 * shortcut: a substring match; a symlink or another variable that reaches the path is not caught.
 */
export function namesCredential(line: string, paths: string[], home: string): boolean {
  const homes = [...tildes(home), "$HOME", "${HOME}", '"$HOME"', '"${HOME}"'];
  return paths.some((path) => {
    const rest = path === home ? "" : path.startsWith(home + "/") ? path.slice(home.length) : undefined;
    return [path, ...rest === undefined ? [] : homes.map((form) => form + rest)].some((form) => line.includes(form));
  });
}

/** The home folder as a shell's tilde prefix: `~`, and `~user` for the folder's own name and the login name. */
function tildes(home: string): string[] {
  const names = ["", basename(home)];
  try { names.push(userInfo().username); } catch { /* no passwd entry for this uid */ }
  return [...new Set(names.map((name) => "~" + name))];
}

/** True when a word of the line resolves into one of `paths`, or to exactly one of `folders`. */
function credentialWords(line: string, cwd: string, directory: string, home: string, paths: string[], folders: string[]): boolean {
  const homes = [...tildes(home), "$HOME", "${HOME}"];
  const expand = (word: string) => {
    const form = homes.find((form) => word === form || word.startsWith(form + "/"));
    return form === undefined ? word : home + word.slice(form.length);
  };
  const canonical = (path: string): string => {
    // Any other word, such as an inline script, need not be a path at all: its nearest real parent decides.
    const trim = (end: number) => { while (end > 1 && path[end - 1] === "/") end--; return end; };
    // The path itself, then the length of each parent as `dirname` gives it; 0 is the root.
    const heads = [path.length];
    for (let end = path.length; end > 0; heads.push(end)) end = Math.max(0, path.lastIndexOf("/", trim(end) - 1));
    // A parent that does not resolve makes every longer one fail too, so bisect for the longest that does.
    let real: string | undefined, length = 0;
    for (let low = 0, high = heads.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      try {
        real = realpathSync.native(path.slice(0, heads[middle]) || (isAbsolute(path) ? "/" : "."));
        length = heads[middle];
        high = middle - 1;
      } catch { low = middle + 1; }
    }
    return real === undefined ? path : join(real, path.slice(length, trim(path.length)));
  };
  try {
    const forms = (path: string) => [resolve(path), canonical(isAbsolute(path) ? path : resolve(path))];
    const roots = paths.flatMap(forms);
    const exact = folders.flatMap(forms);
    const from = (base: string, word: string) => isAbsolute(word) ? word : base + "/" + word;
    const base = from(cwd, expand(directory));
    const protectedPath = (word: string, whole: string[] = []) => {
      const path = from(base, expand(word));
      return [resolve(path), canonical(path)].some(candidate => whole.includes(candidate)
        || roots.some(root => candidate === root || candidate.startsWith(root === "/" ? "/" : root + "/")));
    };
    if (protectedPath(".")) return true;
    let word = "", quote = "";
    const matches = () => !!word && (protectedPath(word, exact) || (word.includes("=") && protectedPath(word.slice(word.indexOf("=") + 1), exact)));
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === "\\" && quote !== "'" && i + 1 < line.length && (!quote || /["\\$\x60\n]/.test(line[i + 1]))) {
        const escaped = line[++i];
        if (escaped !== "\n") word += escaped;
      } else if (!quote && (char === "'" || char === '"')) quote = char;
      else if (quote && char === quote) quote = "";
      else if (!quote && /[\s;&|<>()]/.test(char)) {
        if (matches()) return true;
        word = "";
      } else word += char;
    }
    return matches();
  } catch {
    return true;
  }
}

export function agySettingsPaths(home: string): string[] {
  const config = join(home, ".gemini/config");
  return [join(home, ".gemini/antigravity-cli/settings.json"), join(config, "config.json"), join(config, "hooks.json"),
    join(config, "mcp_config.json"), join(config, "hooks"), join(config, "plugins")];
}

const settingsFileLimit = 16 * 1024 * 1024;
const settingsTreeLimit = 2000;
const fileType = (info: BigIntStats) => (info.mode & BigInt(F.S_IFMT)).toString(8);

function fingerprintError(err: unknown): string {
  const code = errorCode(err);
  if (!code) throw new Error("agy settings fingerprint failed");
  return code === "ENOENT" || code === "ENOTDIR" ? "absent" : `error:${code}`;
}

async function fingerprintFile(path: string): Promise<string> {
  const target = await stat(path, { bigint: true });
  if (!target.isFile()) return `type:${fileType(target)}`;
  if (target.size > settingsFileLimit) return "over";
  // Check the opened target too: a replacement FIFO must never block a run.
  const file = await open(path, F.O_RDONLY | F.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) return `type:${fileType(info)}`;
    if (info.size > settingsFileLimit) return "over";
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let size = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > settingsFileLimit) return "over";
      hash.update(buffer.subarray(0, bytesRead));
    }
    return `${info.size}:${info.mtimeNs}:${hash.digest("hex")}`;
  } finally {
    await file.close();
  }
}

async function fingerprintTree(path: string): Promise<string> {
  const root = await realpath(path);
  // A folder replaced by a file must not read as absent, which opendir's ENOTDIR would give.
  const rootInfo = await stat(root, { bigint: true });
  if (!rootInfo.isDirectory()) return `type:${fileType(rootInfo)}`;
  const visited = new Set<string>();
  const rows: string[] = [];
  let count = 0;
  async function walk(dir: string, relative: string) {
    if (visited.has(dir)) {
      rows.push(JSON.stringify([relative, "cycle"]));
      return;
    }
    visited.add(dir);
    const names: string[] = [];
    for await (const entry of await opendir(dir)) {
      if (++count > settingsTreeLimit) return;
      names.push(entry.name);
    }
    // Stable visit order assigns each shared directory's descendants to the same alias.
    for (const name of names.sort()) {
      const entry = join(dir, name);
      const rel = join(relative, name);
      try {
        const info = await lstat(entry, { bigint: true });
        const fields = [rel, fileType(info), String(info.size), String(info.mtimeNs)];
        let target = info;
        if (info.isSymbolicLink()) {
          fields.push(await readlink(entry));
          try {
            target = await stat(entry, { bigint: true });
            if (target.isFile()) fields.push(String(target.size), String(target.mtimeNs));
          } catch (err) {
            fields.push(fingerprintError(err));
          }
        }
        rows.push(JSON.stringify(fields));
        if (target.isDirectory()) await walk(await realpath(entry), rel);
        if (count > settingsTreeLimit) return;
      } catch (err) {
        rows.push(JSON.stringify([rel, fingerprintError(err)]));
      }
    }
  }
  await walk(root, "");
  return count > settingsTreeLimit ? "over" : JSON.stringify([root, ...rows.sort()]);
}

export async function settingsFingerprint(home: string): Promise<Map<string, string>> {
  const paths = [...agySettingsPaths(home), join(home, ".gemini/config/skills")];
  const values = new Map<string, string>();
  for (const path of paths) {
    const name = basename(path);
    const tree = !name.endsWith(".json");
    const label = tree ? name + "/" : name;
    try {
      values.set(label, tree ? await fingerprintTree(path) : await fingerprintFile(path));
    } catch (err) {
      values.set(label, fingerprintError(err));
    }
  }
  return values;
}

export function settingsChanges(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...before].filter(([label, value]) => value === "over" || value !== after.get(label)).map(([label]) => label);
}

function namesAgySetting(line: unknown, settingsHome?: string): boolean {
  // namesCredential matches `~` forms by `home + "/"`, so a trailing slash on HOME must go first.
  const home = settingsHome?.replace(/(?<=.)\/+$/, "");
  return typeof line === "string" && !!home && namesCredential(line, agySettingsPaths(home), home);
}

/** An ACP denial as fixed values (#123): the command's program only for this run's own live request. */
function acpDenial(name: string, reason: DenialReason | undefined, liveCall: ToolCall | undefined, spec: RunSpec): Denial {
  const kind = name === "run_command" ? "command"
    : name === "call_mcp_tool" || name.startsWith("mcp_") || name === "list_resources" || name === "read_resource" ? "mcp" : "other";
  const line = kind === "command" ? liveCall?.rawInput?.CommandLine : undefined;
  const ctx = { cwd: spec.cwd, credentialPaths: spec.credential_paths ?? [], home: homedir() };
  const where = reason === "credential_path" || namesAgySetting(line, spec.env.HOME ?? homedir()) ? "credential" : commandWhere(line, ctx);
  const program = programOf(line);
  return { name, kind, ...(where && { where }), ...(program && { program }), ...(reason && { reason }) };
}

export function answerPermission(
  kind: RunSpec["kind"],
  params: unknown,
  childMcp: RunSpec["child_mcp"],
  credentialPaths: string[] = [],
  home = homedir(),
  rules?: ToolRules,
  servers: string[] = [],
  settingsHome?: string,
  allowDelegate = false,
  cwd = process.cwd(),
): { answer: PermissionAnswer; allowed: boolean; name: string; ruleDenied?: string; reason?: DenialReason } {
  const request = params && typeof params === "object" ? params as { toolCall?: ToolCall; options?: unknown } : {};
  const call = request.toolCall && typeof request.toolCall === "object" ? request.toolCall : undefined;
  const name = nameOf(call);
  let allowed = false;
  let ruleDenied: string | undefined;
  // Why a call is refused, as a fixed value (#123); the default covers every tool a read-only kind refuses.
  let reason: DenialReason = "read_only";
  const input = mcpInput(call, servers);
  if (input) {
    const server = input.ServerName;
    if (serverAllowed(server, childMcp)) {
      if (!rules || !Object.hasOwn(rules, server)) {
        allowed = true;
      } else {
        const tool = input.ToolName;
        if (typeof tool === "string" && toolAllowed(rules, server, tool)) allowed = true;
        else if (typeof tool === "string" && safeName.test(tool)) ruleDenied = `${server}/${tool}`;
        reason = "tool_rule";
      }
    } else {
      reason = "server_not_allowed";
    }
  } else if (DELEGATION.includes(name)) {
    allowed = allowDelegate && kind === "implement";
    if (!allowDelegate) reason = "delegation";
  } else if (kind === "implement" && call?.name === "run_command" && call.kind === "execute") {
    const line = call.rawInput?.CommandLine;
    const directory = typeof call.rawInput?.Cwd === "string" ? call.rawInput.Cwd : ".";
    // The command's shell expands ~ to its own HOME, which can differ from the server's.
    const childHome = settingsHome ?? home;
    allowed = typeof line === "string" && ![home, childHome].some((at) => namesCredential(line, credentialPaths, at))
      && !namesAgySetting(line, childHome)
      && !credentialWords(line, cwd, directory, childHome, [...credentialPaths, ...agySettingsPaths(childHome)],
        [".gemini", ".gemini/config", ".gemini/antigravity-cli"].map((folder) => join(childHome, folder)));
    if (typeof line === "string" && !allowed) reason = "credential_path";
  }
  const options = Array.isArray(request.options) ? request.options as Option[] : [];
  const offered = (kind: string) => options.find((item) => item?.kind === kind && typeof item.optionId === "string");
  const allow = offered("allow_once");
  const reject = offered("reject_once");
  // A request agy does not let us refuse is not answered: cancelled, which agy treats as a refusal.
  if (!reject || (allowed && !allow)) {
    // A permitted call cancelled for want of an allow option has no listed reason.
    return { answer: { outcome: { outcome: "cancelled" } }, allowed: false, name, ...(ruleDenied && { ruleDenied }),
      ...(!reject ? { reason: "no_option" as const } : !allowed && { reason }) };
  }
  return {
    answer: { outcome: { outcome: "selected", optionId: (allowed ? allow! : reject).optionId as string } },
    allowed, name, ...(ruleDenied && { ruleDenied }), ...(!allowed && { reason }),
  };
}

/** The handshake value for the gate: `acp-1` when agy answers `initialize` as tested, else undefined. */
export function handshakeOf(result: unknown): string | undefined {
  const value = result as { protocolVersion?: unknown; agentInfo?: { name?: unknown } } | undefined;
  return value?.protocolVersion === ACP_PROTOCOL && value.agentInfo?.name === ACP_AGENT_NAME ? acpTestedHandshake : undefined;
}

const NO_SHELL_NOTE = "agent-mcp: this run is read-only and has no shell. Do not run any command (run_command, git, npm or any " +
  "other): every command is denied, and one denied command fails the whole run. Work only from file reads and " +
  "the MCP tools you are allowed. If the prompt names a review target or a git range, review the files and any " +
  "diff the prompt gives; do not try to run git to see it.";

/** The first ACP prompt, with a no-shell note for review, ask and `plan` implement runs outside the doctor probe. */
export function firstPrompt(spec: RunSpec, diff?: string): string {
  let diffBlock: string | undefined;
  if (typeof diff === "string") {
    let fenceLength = 3;
    for (const [run] of diff.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, run.length + 1);
    const fence = "`".repeat(fenceLength);
    const newline = diff.endsWith("\n") ? "" : "\n";
    diffBlock = `Diff for ${spec.review_target}, produced by agent-mcp:\n${fence}\n${diff}${newline}${fence}`;
  }
  return [(spec.kind !== "implement" || spec.mode === "plan") && !spec.acp_probe && NO_SHELL_NOTE,
    spec.read_dirs?.length && `Readable folders: ${JSON.stringify([spec.cwd, ...spec.read_dirs])}. Reads elsewhere are denied and fail the run.`,
    spec.instructions, spec.kind === "review" && spec.review_target && `Review target: ${spec.review_target}`,
    diffBlock, spec.output_schema && `Output JSON schema: ${JSON.stringify(spec.output_schema)}`, spec.prompt]
    .filter(Boolean).join("\n\n");
}

export const INITIALIZE_PARAMS = {
  protocolVersion: ACP_PROTOCOL,
  // agy ignores these, but it is told the truth: agent-mcp serves no files or terminals.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
};

// agent-mcp's child gets its own agy CLI settings, so the owner's interactive permission rules never answer for it (#126).
const ACP_SETTINGS = ["--cli_dir_name", "agent-mcp-child"];

/**
 * The gate's no-turn handshake (#87): `initialize` only, no session. Returns `acp-1` when agy answers as tested, else
 * undefined. The process group is killed after the answer or after `limitMs`.
 */
export async function acpHandshake(binary: string, env: Record<string, string>, limitMs = 10_000): Promise<string | undefined> {
  let answer: (result: unknown) => void = () => {};
  const reply = new Promise<unknown>((resolve) => { answer = resolve; });
  let child: Awaited<ReturnType<typeof launch<Message>>>;
  try {
    child = await launch<Message>(binary, ["acp", ...ACP_SETTINGS], { cwd: tmpdir(), env }, () => {}, (message) => {
      if (message.id === 1 && message.method === undefined) answer(message.error === undefined ? message.result : undefined);
    });
  } catch {
    return undefined;
  }
  const timer = setTimeout(() => answer(undefined), limitMs);
  void child.closed.then(() => answer(undefined));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE_PARAMS })}\n`);
  const result = await reply;
  clearTimeout(timer);
  child.signalGroup("SIGKILL");
  return handshakeOf(result);
}

const dirFlags = F.O_RDONLY | F.O_DIRECTORY | F.O_NOFOLLOW;
const imageName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(png|jpe?g)$/;
const imageLimit = 20 * 1024 * 1024;
const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`;
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const errorCode = (err: unknown) => (err as NodeJS.ErrnoException).code;
type Warn = (text: string) => void;

export function openImageSource(session: FileHandle, name: string) {
  if (!imageName.test(name)) throw new Error("invalid image name");
  return open(join(fdPath(session), name), F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
}

async function withDirectory(path: string, use: (dir: FileHandle) => Promise<void>, expected?: BigIntStats) {
  const dir = await open(path, dirFlags);
  try {
    if (expected && !sameFile(expected, await dir.stat({ bigint: true }))) throw new Error("directory changed");
    await use(dir);
  } finally {
    await dir.close();
  }
}

async function copyImage(session: FileHandle, tree: FileHandle, name: string, since: number) {
  const source = await openImageSource(session, name);
  try {
    const info = await source.stat();
    if (!info.isFile() || info.nlink !== 1 || info.mtimeMs < since || info.size > imageLimit) throw new Error("invalid image");
    const buffer = Buffer.alloc(64 * 1024);
    let { bytesRead } = await source.read(buffer);
    const header = buffer.subarray(0, bytesRead);
    if (!header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) &&
        !header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("invalid image header");

    const folder = join(fdPath(tree), "agy-images");
    await mkdir(folder, { mode: 0o700 }).catch((err: unknown) => { if (errorCode(err) !== "EEXIST") throw err; });
    await withDirectory(folder, async dest => {
      const path = join(fdPath(dest), name);
      const file = await open(path, F.O_CREAT | F.O_EXCL | F.O_NOFOLLOW | F.O_WRONLY, 0o600);
      let written: BigIntStats | undefined;
      try {
        try {
          written = await file.stat({ bigint: true });
          let size = 0;
          while (bytesRead) {
            size += bytesRead;
            if (size > imageLimit) throw new Error("image too large");
            await file.writeFile(buffer.subarray(0, bytesRead));
            ({ bytesRead } = await source.read(buffer));
          }
          if (!sameFile(await lstat(folder, { bigint: true }), await dest.stat({ bigint: true }))) throw new Error("image directory changed");
        } finally {
          await file.close();
        }
      } catch (err) {
        if (written && sameFile(await lstat(path, { bigint: true }), written)) await unlink(path);
        throw err;
      }
    });
  } finally {
    await source.close();
  }
}

/** True when an earlier turn delivered this image: an old source whose name is already a regular file in `agy-images/`. */
async function delivered(session: FileHandle, tree: FileHandle, name: string, since: number): Promise<boolean> {
  try {
    const source = await lstat(join(fdPath(session), name));
    if (!source.isFile() || source.mtimeMs >= since) return false;
    let found = false;
    await withDirectory(join(fdPath(tree), "agy-images"), async dest => { found = (await lstat(join(fdPath(dest), name))).isFile(); });
    return found;
  } catch {
    return false;
  }
}

async function copyCandidates(session: FileHandle, tree: FileHandle, since: number, warn: Warn) {
  for (const entry of await readdir(fdPath(session), { withFileTypes: true })) {
    if (!imageName.test(entry.name)) continue;
    try {
      if (!entry.isFile()) throw new Error("invalid image type");
      await copyImage(session, tree, entry.name, since);
    } catch {
      if (!await delivered(session, tree, entry.name, since)) warn(`refused image ${entry.name}`);
      continue;
    }
    try {
      await git(`/proc/${process.pid}/fd/${tree.fd}`, ["check-ignore", "-q", "--", `agy-images/${entry.name}`]);
      warn(`agy-images/${entry.name} is ignored and will not appear in changed_files`);
    } catch (err) {
      if ((err as { code?: number }).code !== 1) warn("could not check git ignore status for image");
    }
  }
}

async function copyImages(spec: RunSpec, sessionId: string, since: number, cwd: BigIntStats | undefined, warn: Warn) {
  if (!spec.env.HOME || !isAbsolute(spec.env.HOME) || !cwd) throw new Error("missing image root");
  const brain = await realpath(join(spec.env.HOME, ".gemini", "antigravity-cli", "brain"));
  const expected = await stat(brain, { bigint: true });
  await withDirectory(brain, root =>
    withDirectory(join(fdPath(root), sessionId), session =>
      withDirectory(spec.cwd, tree => copyCandidates(session, tree, since, warn), cwd)), expected);
}

export async function startAcp(spec: RunSpec, sink: EventSink, config: Config, binary: string): Promise<RunHandle & { discovery: Promise<unknown> }> {
  const implement = spec.kind === "implement";
  const mode = implement ? spec.mode ?? "accept-edits" : "plan";
  // `plan` implement is read-only: its permission requests are answered as for an ask.
  const answerKind = mode === "plan" ? "ask" : spec.kind;
  if (implement && mode !== "plan" && !ACP_IMPLEMENT_MODES.includes(mode)) throw new UnsupportedError(`mode ${mode} is not supported by agy acp`);
  if (spec.effort && !ACP_EFFORTS.includes(spec.effort)) throw new UnsupportedError(`effort ${spec.effort} is not supported by agy acp`);

  const diff = spec.kind === "review" && spec.review_target && !spec.acp_probe
    ? await reviewDiff(spec.cwd, spec.review_target) : undefined;

  const argv = ["acp", ...ACP_SETTINGS];
  if (spec.agent) argv.push("--agent", spec.agent);
  if (spec.sandbox === true) argv.push("--sandbox");

  let sessionId = spec.fork ? undefined : spec.resume_session;
  let next = 1;
  let cancelled = false;
  let childExited = false;
  let closing = false;
  let compacting = false;
  let answered = false;
  const commandsBySession = new Map<string, Set<string>>();
  const commandWaiters = new Map<string, () => void>();
  let prompting = false;
  let policyStopped = false;
  let servers: string[] = [];
  let failure: string | undefined;
  let transient: string | undefined;
  let rpcError: string | undefined;
  let stderr = "";
  let turnText = "";
  let finalText = "";
  let usage: Usage | undefined;
  let cancelTimer: NodeJS.Timeout | undefined;
  const denied: string[] = [];
  const queued: string[] = [];
  const tools = new Map<string, string>();
  const finished = new Set<string>();
  const mcpCalls = new Map<string, string>();
  const pending = new Map<Id, { method: string; resolve: (value: any) => void; reject: (error: Error) => void }>();
  const env = { ...spec.env, ...(implement && { AGY_WORKTREE: spec.cwd }) };

  const cwd = implement ? await stat(spec.cwd, { bigint: true }).catch(() => undefined) : undefined;
  const warn: Warn = (text) => sink({ t: Date.now(), type: "warning", text });
  const imageStarts = new Set<string>();
  let imageCompleted = false;

  const child = await launch<Message>(binary, argv, { cwd: spec.cwd, env, run_id: spec.run_id, herdr: { config, label: "agy" } }, sink, receive, (text) => {
    // Only the configured pattern is kept: stderr may name accounts or paths.
    stderr = (stderr + text).slice(-4096);
    transient ??= config.policy.transient_errors.find((pattern) => stderr.includes(pattern));
  });

  function write(message: object) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  function stopTurn() {
    if (cancelTimer) return;
    if (sessionId && child.stdin.writable) write({ method: "session/cancel", params: { sessionId } });
    cancelTimer = setTimeout(child.terminate, 5_000).unref();
  }

  function request<T>(method: string, params: object): Promise<T> {
    const id = next++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { method, resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error && pending.delete(id)) reject(new Error(`agy acp request failed: ${method}`));
      });
    });
  }

  function receive(message: Message) {
    const t = Date.now();
    const live = prompting && !compacting && !closing && !cancelled && !policyStopped && message.params?.sessionId === sessionId;
    if (message.id !== undefined && typeof message.method === "string") {
      // A request from agy. Its text never reaches events: only the decision and the tool name.
      if (message.method === "session/request_permission") {
        // Only during this run's own turn: before the prompt, after a cancel or for another session, nothing is allowed.
        const decided = answerPermission(answerKind, message.params, spec.child_mcp, spec.credential_paths, undefined,
          spec.child_mcp_tools, servers, spec.env.HOME, spec.allow_delegate, spec.cwd);
        if (live) {
          const permCall = message.params?.toolCall as ToolCall | undefined;
          const permId = typeof permCall?.toolCallId === "string" ? permCall.toolCallId.slice(0, 128) : undefined;
          const permName = mcpNameOf(permCall, servers);
          if (permId && permName && !mcpCalls.has(permId)) mcpCalls.set(permId, permName);
        }
        const { answer, allowed, name, ruleDenied, reason } = live ? decided
          : { answer: { outcome: { outcome: "cancelled" } } as PermissionAnswer, allowed: false, name: decided.name, ruleDenied: undefined,
            reason: undefined };
        if (!allowed && !cancelled && !compacting) {
          denied.push(name);
          sink({ t, type: "warning", text: `denied ${name}` });
          if (ruleDenied) sink({ t, type: "tool_denied", name: ruleDenied });
          sink({ t, type: "permission_denied", ...acpDenial(name, reason, live ? message.params?.toolCall : undefined, spec) });
        }
        write({ id: message.id, result: answer });
      } else {
        write({ id: message.id, error: { code: -32601, message: "Method not supported" } });
      }
      return;
    }
    if (message.id !== undefined) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (waiter.method === "session/prompt") prompting = false;
      // agy's error text is never kept: fixed text only. The integer code goes to debug.log.
      const code = (message.error as { code?: unknown } | null | undefined)?.code;
      if (typeof code === "number" && Number.isInteger(code)) rpcError ??= `agy acp error code ${code} on ${waiter.method}`;
      // A response with neither an error nor a result is not a success.
      if (message.error !== undefined || !("result" in message)) waiter.reject(new Error(`agy acp request failed: ${waiter.method}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "session/update") {
      const sid = message.params?.sessionId;
      const update = message.params?.update;
      if (typeof sid === "string" && update && typeof update === "object" && update.sessionUpdate === "available_commands_update") {
        const list = Array.isArray(update.availableCommands) ? update.availableCommands : [];
        const names = new Set<string>();
        for (const entry of list) {
          if (typeof entry?.name === "string") names.add(entry.name.replace(/^\//, ""));
        }
        commandsBySession.set(sid, names);
        commandWaiters.get(sid)?.();
        commandWaiters.delete(sid);
      }
    }
    if (message.method !== "session/update" || !prompting || compacting || cancelled || message.params?.sessionId !== sessionId) return;
    const update = message.params?.update;
    if (!update || typeof update !== "object") return;
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      sink({ t, type: "message_delta", text: update.content.text, ...(!turnText && { first: true }) });
      turnText += update.content.text;
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const call = update as ToolCall;
      if (live && update.sessionUpdate === "tool_call") {
        const name = nameOf(call);
        let reason: DenialReason | undefined;
        if ((name === "list_resources" || name === "read_resource") && !serverAllowed(call.rawInput?.ServerName, spec.child_mcp)) {
          reason = "server_not_allowed";
        } else if ((spec.allow_delegate !== true || (implement && mode === "plan")) && DELEGATION.includes(name)
          && !isImageCall(spec.kind, call)) {
          reason = spec.allow_delegate === true ? "read_only" : "delegation";
        }
        if (reason) {
          policyStopped = true;
          denied.push(name);
          sink({ t, type: "permission_denied", ...acpDenial(name, reason, call, spec) });
          stopTurn();
        }
      }
      const id = typeof call.toolCallId === "string" ? call.toolCallId.slice(0, 128) : undefined;
      if (!id) return;
      const mcpName = mcpNameOf(call, servers);
      if (mcpName && !mcpCalls.has(id)) mcpCalls.set(id, mcpName);
      const name = mcpCalls.get(id) ?? tools.get(id) ?? nameOf(call);
      if (implement && live && typeof call.toolCallId === "string") {
        if (update.sessionUpdate === "tool_call") {
          imageStarts.delete(call.toolCallId);
          if (isImageCall(spec.kind, call)) imageStarts.add(call.toolCallId);
        }
        if (call.status === "completed" && imageStarts.has(call.toolCallId)) imageCompleted = true;
        if (call.status === "failed" || call.status === "completed") imageStarts.delete(call.toolCallId);
      }
      if (!tools.has(id)) {
        tools.set(id, name);
        sink({ t, type: "tool_call", name, id });
      }
      if ((call.status === "completed" || call.status === "failed") && !finished.has(id)) {
        finished.add(id);
        sink({ t, type: "tool_result", name, id, ok: call.status === "completed" });
      }
    }
  }

  async function prompt(text: string, images?: RunSpec["images"]) {
    turnText = "";
    finalText = "";
    const blocks: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> = [
      { type: "text", text },
      ...(images ?? []).map(({ mime, data }) => ({ type: "image" as const, mimeType: mime, data })),
    ];
    const result = await request<{ stopReason?: unknown; usage?: Record<string, unknown> }>("session/prompt",
      { sessionId, prompt: blocks });
    const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
    const figures = result?.usage;
    const inputTokens = finite(figures?.inputTokens);
    const cacheRead = finite(figures?.cachedReadTokens);
    const cacheWrite = finite(figures?.cachedWriteTokens);
    const outputTokens = finite(figures?.outputTokens);
    const thoughts = finite(figures?.thoughtTokens);
    if ([inputTokens, cacheRead, cacheWrite, outputTokens, thoughts].some(value => value !== undefined)) {
      const input = (usage?.input_tokens ?? 0) + (inputTokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
      const output = (usage?.output_tokens ?? 0) + (outputTokens ?? 0) + (thoughts ?? 0);
      const cached = cacheRead === undefined ? usage?.cached_input_tokens : (usage?.cached_input_tokens ?? 0) + cacheRead;
      usage = { input_tokens: input, output_tokens: output, total_tokens: input + output,
        ...(cached !== undefined && { cached_input_tokens: cached }) };
      sink({ t: Date.now(), type: "usage", usage });
    }
    finalText = turnText;
    return ACP_STOP_REASONS.find((reason) => reason === result?.stopReason) ?? "other";
  }

  async function compactSession(session: string) {
    if (!commandsBySession.has(session) && !cancelled && !childExited) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          commandWaiters.delete(session);
          resolve();
        }, 5_000);
        commandWaiters.set(session, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (cancelled || childExited) return;
    if (!commandsBySession.get(session)?.has("compact")) {
      throw new Error("unsupported: agy acp cannot compact");
    }
    compacting = true;
    prompting = true;
    try {
      const result = await request<{ stopReason?: unknown }>("session/prompt", {
        sessionId: session,
        prompt: [{ type: "text", text: "/compact" }],
      }).catch(() => {
        if (cancelled) return undefined;
        throw new Error("session compaction failed");
      });
      if (cancelled) return;
      if (result?.stopReason !== "end_turn") {
        throw new Error("session compaction failed");
      }
      sink({ t: Date.now(), type: "status", status: "compacted" });
    } finally {
      compacting = false;
      prompting = false;
    }
  }

  async function runTurn(text: string, session: string, images?: RunSpec["images"]) {
    let lock: string | undefined;
    const validSession = /^[0-9a-f-]{36}$/.test(session) && !!spec.env.HOME;
    if (implement && validSession) {
      const dir = join(activeStateDir(spec.env), "agy-image-sessions");
      const path = join(dir, session);
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const handle = await open(path, "wx", 0o600);
        lock = path;
        await handle.close();
      } catch {
        warn(`could not acquire image session lock agy-image-sessions/${session}`);
      }
    }
    try {
      if (cancelled) return;
      imageStarts.clear();
      imageCompleted = false;
      prompting = true;
      const since = Date.now();
      const stop = await prompt(text, images);
      if (policyStopped) return;
      if (imageCompleted && !cancelled) {
        if (lock) await copyImages(spec, session, since, cwd, warn).catch(() => warn("image copy unavailable (check session, worktree and /proc/self/fd)"));
        else if (!validSession) warn("invalid image session id or missing home");
      }
      if (stop !== "end_turn") throw new Error(`agy acp turn ended: ${stop}`);
    } finally {
      prompting = false;
      if (lock) await unlink(lock).catch(() => warn("could not release image session lock"));
    }
  }

  // `agy mcp list` is its own process: a failed initialize must not end the run while it can still write (#159).
  const discovery = configuredServers(binary, spec.cwd, env);
  const flow = (async () => {
    const [init, names] = await Promise.all([
      request<{
        agentCapabilities?: {
          loadSession?: unknown; load_session?: unknown; sessionCapabilities?: { fork?: unknown };
          promptCapabilities?: { image?: unknown };
        };
      }>("initialize", INITIALIZE_PARAMS),
      discovery]);
    servers = names ?? [];
    // Fixed text: the error may carry agy's stderr.
    if (!names && (spec.child_mcp === "inherit" || spec.child_mcp.length)) warn("mcp_discovery_failed");
    if (!handshakeOf(init)) throw new Error("agy acp handshake failed");
    const caps = init.agentCapabilities;
    if (spec.images?.length && caps?.promptCapabilities?.image !== true) {
      throw new Error("unsupported: agy acp takes no images");
    }
    if (spec.fork) {
      const forkCap = caps?.sessionCapabilities?.fork;
      if (!forkCap || typeof forkCap !== "object" || Array.isArray(forkCap)) {
        throw new Error("unsupported: agy acp cannot fork");
      }
    } else if (spec.resume_session && caps?.loadSession !== true && caps?.load_session !== true) {
      throw new Error("unsupported: agy acp cannot resume");
    }
    const session = await request<{ sessionId?: unknown; modes?: { availableModes?: unknown }; configOptions?: unknown }>(
      spec.fork ? "session/fork" : spec.resume_session ? "session/load" : "session/new",
      { ...(spec.resume_session && { sessionId: spec.resume_session }), cwd: spec.cwd, mcpServers: [],
        ...(spec.read_dirs?.length && { additionalDirectories: spec.read_dirs }) });
    if (spec.fork) {
      if (cancelled) return;
      if (typeof session?.sessionId !== "string" || !session.sessionId || session.sessionId === spec.resume_session) {
        throw new Error("agy acp request failed: session/fork");
      }
      sessionId = session.sessionId;
    } else if (!spec.resume_session) {
      if (typeof session?.sessionId !== "string") throw new Error("agy acp request failed: session/new");
      sessionId = session.sessionId;
    }
    const availableModes = session?.modes?.availableModes;
    if (Array.isArray(availableModes) && !availableModes.some(entry => entry?.id === mode)) {
      throw new Error("unsupported: agy acp does not offer the requested mode");
    }
    if (spec.effort && Array.isArray(session?.configOptions)) {
      const thoughtLevel = session.configOptions.find(entry => entry?.id === "thought_level");
      if (thoughtLevel) {
        const advertised: unknown = thoughtLevel.options;
        const options = Array.isArray(advertised)
          ? advertised.flatMap(entry => Array.isArray(entry?.options) ? entry.options : [entry]) : [];
        if (!options.some(option => option?.value === spec.effort)) {
          throw new Error("unsupported: agy acp does not offer the requested effort");
        }
      }
    }
    sink({ t: Date.now(), type: "status", status: "init" });
    await request("session/set_mode", { sessionId, modeId: mode });
    await request("session/set_model", { sessionId, modelId: spec.model });
    if (spec.effort) await request("session/set_config_option", { sessionId, configId: "thought_level", value: spec.effort });
    // A cancel during startup sends no prompt.
    if (cancelled) return;
    if (spec.compact) await compactSession(sessionId!);
    if (cancelled) return;
    queued.unshift(firstPrompt(spec, diff));
    let first = true;
    while (!cancelled && !policyStopped && queued.length) {
      await runTurn(queued.shift()!, sessionId!, first ? spec.images : undefined);
      first = false;
    }
    answered = !cancelled;
  })().catch((error: unknown) => {
    failure = error instanceof Error ? error.message : "agy acp failed";
  }).finally(() => {
    closing = true;
    child.shutdown();
  });

  const done = outcomeOf(child, child.closed.then(async (exit): Promise<BackendOutcome> => {
    await flow;
    await discovery;
    clearTimeout(cancelTimer);
    for (const [, waiter] of pending) waiter.reject(new Error(`agy acp request failed: ${waiter.method}`));
    pending.clear();
    // A shutdown the server started counts as success: our signal, or the 143 a child that traps it exits with;
    // any other code the child chose is kept (#158).
    // A policy stop completes the transport so verdict() reports its recorded denial.
    const exit_code = policyStopped || (answered && child.stoppedByUs(exit)) ? 0 : exit.exit_code;
    const status = cancelled ? "cancelled" : (policyStopped || answered) && exit_code === 0 ? "succeeded" : "failed";
    let structured_output: unknown;
    if (spec.output_schema && status === "succeeded" && !policyStopped) {
      try {
        // agy has no native schema output and often fences its JSON.
        structured_output = JSON.parse(/^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(finalText)?.[1] ?? finalText);
      } catch {
        sink({ t: Date.now(), type: "warning", text: "agy final message is not valid JSON" });
      }
    }
    const error = status !== "failed" ? undefined
      // A fixed failure names the cause itself: a stderr match must not relabel it.
      : (/^(unsupported:|agy acp turn ended:)/.test(failure ?? "") ? failure : undefined) ?? transient ?? failure ?? (answered ? "agy exited with an error" : "agy exited before the turn completed");
    if (error) sink({ t: Date.now(), type: "error", text: error });
    return {
      ...exit, exit_code, status, error, final_text: finalText,
      structured_output, denied_actions: denied, ...(status === "failed" && rpcError && { diagnostic: rpcError }), ...(usage && { usage }), session_id: sessionId,
    };
  }));
  // A child that exits mid-request must not leave the flow waiting forever.
  void child.closed.then(() => {
    childExited = true;
    for (const wake of commandWaiters.values()) wake();
    commandWaiters.clear();
    for (const [, waiter] of pending) waiter.reject(new Error(`agy acp request failed: ${waiter.method}`));
    pending.clear();
  });

  return {
    pid: child.pid, sessionId: () => sessionId, done, discovery,
    async send(message: string, how: "steer" | "follow_up") {
      if (how === "steer") throw new UnsupportedError("steer is not supported by agy");
      if (closing || cancelled || policyStopped || !child.stdin.writable) throw new Error("run is not accepting input");
      // Sent after the current turn, as on the print transport.
      queued.push(message.trimStart().startsWith("/") ? "agent-mcp: the next line is a message, not a command.\n" + message : message);
    },
    async cancel() {
      if (!cancelled) {
        cancelled = true;
        for (const wake of commandWaiters.values()) wake();
        commandWaiters.clear();
        stopTurn();
      }
      await done;
    },
  };
}
