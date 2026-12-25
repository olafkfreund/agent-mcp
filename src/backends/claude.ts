import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { pinnedBinary } from "../binary.ts";
import type { ClaudeLean, Config } from "../config.ts";
import { commandWhere, programOf, whereOf, workspacePath, type Denial, type DenialCtx } from "../denials.ts";
import { childEnv, git, toolAllowed } from "../policy.ts";
import { toolName } from "../states.ts";
import { launch, outcomeOf } from "./codex.ts";
import { UnsupportedError, type Adapter, type BackendOutcome, type EventSink, type Failure, type RunKind, type RunSpec, type Usage } from "./types.ts";

export const claudeTestedVersion = "2.1.357";

// In plan mode Claude Code answers the alias `haiku` with Sonnet, but keeps the full name (#210).
// shortcut: pinned to one version, raise it when the alias moves to a newer Haiku.
const PLAN_HAIKU = "claude-haiku-5-5";

export const WRITE_TOOLS = "Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP";
export const READ_TOOLS = "Bash,Read,Glob,Grep,ToolSearch";

// In-process subagents would bypass agent-mcp's depth, concurrency, model and run-log controls (#106).
const SUBAGENT_TOOLS = ["Task", "Agent"];
const WRITE_ONLY = ["Edit", "Write", "NotebookEdit"];
// The provider's own web tools, switched per role (#204).
const WEB_TOOLS = ["WebSearch", "WebFetch"];

export function leanParts(kind: RunKind, lean: ClaudeLean = {}, allowDelegate = false, web?: boolean) {
  const readOnly = kind !== "implement";
  const delegate = allowDelegate && !readOnly;
  const budget = lean.skill_budget ?? 1500;
  const env: Record<string, string | undefined> = {
    SLASH_COMMAND_TOOL_CHAR_BUDGET: budget === 0 ? undefined : String(budget),
  };
  if (!lean.connectors) env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  const settings = lean.connectors ? {} : { disableClaudeAiConnectors: true };

  const flags: string[] = [];
  if (lean.exclude_dynamic ?? true) flags.push("--exclude-dynamic-system-prompt-sections");
  let tools: string[] | undefined;
  const deny: string[] = [];
  if (Array.isArray(lean.tools)) {
    tools = lean.tools.filter((tool) => !(readOnly && WRITE_ONLY.includes(tool)) && (delegate || !SUBAGENT_TOOLS.includes(tool)));
  } else if (readOnly || lean.tools !== false) {
    tools = (readOnly ? READ_TOOLS : WRITE_TOOLS).split(",");
  } else if (!delegate) {
    // No --tools means every tool, so the subagent tool is denied by name instead.
    deny.push(...SUBAGENT_TOOLS);
  }
  if (web !== undefined) tools = tools?.filter((tool) => !WEB_TOOLS.includes(tool));
  if (web) tools?.push(...WEB_TOOLS);
  if (web === false) deny.push(...WEB_TOOLS);
  if (tools) flags.push("--tools", tools.join(","));
  if (deny.length) flags.push("--disallowedTools", deny.join(","));
  // Headless Claude denies the web tools outside plan mode unless a rule allows them.
  if (web) flags.push("--allowedTools", WEB_TOOLS.join(","));
  if (!(lean.slash_commands ?? !readOnly)) flags.push("--disable-slash-commands");
  return { env, flags, settings };
}

const exec = promisify(execFile);
const ownerAction = "owner_action: accept bypassPermissions once in your own Claude Code session";

type Block = { type: string; text?: string; content?: unknown; id?: string; name?: string; tool_use_id?: string; is_error?: boolean };
type Result = {
  subtype: string;
  is_error: boolean;
  result?: string;
  structured_output?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  permission_denials?: { tool_name?: string; tool_use_id?: string; tool_input?: unknown }[];
};
/** A Claude denial as fixed values and checked tokens; the tool's input text is never kept (#123). */
export function claudeDenial(logged: unknown, input: unknown, ctx: DenialCtx): Denial {
  const name = typeof logged === "string" ? logged : "unknown";
  const fields = input && typeof input === "object" ? input as Record<string, unknown> : {};
  if (Object.hasOwn(fields, "command")) {
    const where = commandWhere(fields.command, ctx);
    const program = programOf(fields.command);
    return { name, kind: "command", ...(where && { where }), ...(program && { program }) };
  }
  const key = ["file_path", "path", "notebook_path"].find((field) => Object.hasOwn(fields, field));
  if (key) {
    const where = whereOf(fields[key], ctx);
    const path = workspacePath(fields[key], ctx);
    return { name, kind: "path", ...(where && { where }), ...(path && { path }) };
  }
  if (Object.hasOwn(fields, "url")) return { name, kind: "url" };
  return { name, kind: name.startsWith("mcp__") ? "mcp" : "other" };
}

type ClaudeEvent = Partial<Result> & {
  type?: string;
  session_id?: string;
  permissionMode?: string;
  agents?: string[];
  /** On an assistant message: the CLI's API error class (`api_error:<value>` in the CLI, #89). */
  error?: unknown;
  message?: { content?: Block[] | string; model?: unknown };
  /** Set on a subagent's messages. */
  parent_tool_use_id?: unknown;
  /** On a user message: the CLI's echo of one we wrote, with the `uuid` we gave it (`--replay-user-messages`). */
  isReplay?: boolean;
  uuid?: unknown;
};

/** Sign-in and quota failures, from the assistant message's structured `error` only (#89). */
export function claudeFailure(error: unknown): Failure | undefined {
  if (error === "authentication_failed") return "auth_required";
  if (error === "rate_limit" || error === "billing_error") return "quota_exhausted";
  return undefined;
}

/** `-p` silently ignores an invalid file, so each one is read back before it is used. */
async function writeJson(path: string, value: object): Promise<string> {
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const written = await readFile(path, "utf8");
  // A parse error would quote the file, which can hold server credentials.
  let valid = false;
  try {
    valid = isDeepStrictEqual(JSON.parse(written), value);
  } catch {}
  if (!valid) throw new Error("generated Claude file is invalid");
  return path;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: unknown, key: string): unknown => isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** The cwd's real path, the checkout's top folder, and the folder Claude keys local scope by; all are the cwd outside git. */
async function checkout(cwd: string): Promise<{ real: string; top: string; main: string }> {
  const real = await realpath(cwd);
  const lines = await git(real, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"])
    .then((out) => out.split("\n"), () => []);
  const [top, gitDir, common] = lines;
  if (lines.length !== 3 || !top || !gitDir || !common) return { real, top: real, main: real };
  // A submodule or a separate git directory is its own checkout; a linked worktree of a bare repository is keyed by that repository.
  if (gitDir === common) return { real, top, main: top };
  return { real, top, main: basename(common) === ".git" ? dirname(common) : common };
}

/**
 * The allowlisted entries from Claude's user and local scope; nothing else leaves this function.
 * For "inherit" they are the local-scope entries, or undefined when there are none: Claude loads user scope itself.
 * Local scope is the main checkout's, also from a subfolder or a linked worktree (checked offline on 2.1.358).
 * `claude mcp get` prints definitions as lossy text. Project `.mcp.json` servers are not loaded without the role's
 * `project_settings`; with it and "inherit", headless Claude starts them without asking (2.1.358).
 */
async function mcpServers(spec: RunSpec, main: string): Promise<Record<string, object> | undefined> {
  const allowed = spec.child_mcp;
  if (!allowed.length) return {};
  try {
    const directory = spec.env.CLAUDE_CONFIG_DIR || spec.env.HOME;
    if (!directory) throw new Error("no config directory");
    const text = await readFile(join(directory, ".claude.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (allowed === "inherit" && error.code === "ENOENT") return "{}";
      throw error;
    });
    const file: unknown = JSON.parse(text);
    const local = own(own(own(file, "projects"), main), "mcpServers");
    if (allowed === "inherit") return isObject(local) && Object.keys(local).length ? local as Record<string, object> : undefined;
    return Object.fromEntries(allowed.map((name) => {
      // A local entry wins by presence: an invalid one must not fall back to user scope.
      const server = isObject(local) && Object.hasOwn(local, name) ? local[name] : own(own(file, "mcpServers"), name);
      if (!isObject(server)) throw new Error("server not found");
      return [name, server];
    }));
  } catch {
    // Fixed text: read and parse errors can quote the file.
    throw new Error("Claude MCP server definitions cannot be read; the allowlist cannot be enforced");
  }
}

const shellQuote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";

// "//" marks an absolute path; Claude reads a single "/" as relative to the settings file (#88).
// Checked offline on 2.1.358: a raw "[" matches nothing, while an escaped "?" breaks a rule that works.
function rulePath(path: string) {
  // No spelling names these; the path stays out of the message.
  if (/[\\\p{Cc}]|\s$/u.test(path)) throw new Error("a credential or skill path cannot be written as a Claude rule");
  return `/${path.replace(/[[\]]/g, "\\$&")}`;
}

export function claudeAdapter(config: Config): Adapter {
  const binary = pinnedBinary(config.backends.claude.binary ?? "claude");

  function settings(spec: RunSpec, nonce: string | undefined): object {
    const hooks = (config.policy.required_guards.claude ?? []).filter((guard) => guard.kind === "executable")
      .map((guard) => ({ type: "command", command: shellQuote(guard.path), timeout: 5, onFailure: "block" }));
    const preToolUse = hooks.length ? [{ matcher: "Bash", hooks }] : [];
    if (nonce) {
      const cli = fileURLToPath(new URL("../cli" + extname(fileURLToPath(import.meta.url)), import.meta.url));
      const encoded = Buffer.from(JSON.stringify(spec.child_mcp_tools)).toString("base64url");
      const command = [process.execPath, cli, "tool-gate", encoded, nonce].map(shellQuote).join(" ");
      preToolUse.push({ matcher: "mcp__.*", hooks: [{ type: "command", command, timeout: 5, onFailure: "block" }] });
    }
    // A rule on a path covers everything under it; a Read deny also blocks Edit and Write; Edit covers
    // NotebookEdit; Write(path) rules match nothing (#107).
    const deny = (spec.credential_paths ?? []).map(rulePath).flatMap((path) => [`Read(${path})`, `Edit(${path})`]);
    const skills = (spec.skill_dirs ?? []).map(rulePath);
    const allow = skills.flatMap((dir) => [`Read(${dir})`, `Read(${dir}/**)`]);
    // A skill folder holds instructions for later runs: no run may change it, even in bypassPermissions (#110).
    deny.push(...skills.map((dir) => `Edit(${dir})`));
    return {
      ...((deny.length || allow.length) && { permissions: {
        ...(deny.length && { deny }),
        ...(allow.length && { allow }),
      } }),
      ...(preToolUse.length && { hooks: { PreToolUse: preToolUse } }),
    };
  }

  async function start(spec: RunSpec, sink: EventSink) {
    const { real, top, main } = await checkout(spec.cwd);
    const servers = spec.child_mcp === "inherit" && spec.project_settings ? undefined : await mcpServers(spec, main);
    const mcpPath = join(spec.runDir, "mcp.json");
    const removeMcp = () => rm(mcpPath, { force: true });
    // A5: without a capped mode, fall back to read-only.
    const mode = spec.permission_mode ?? "plan";
    const parts = leanParts(spec.kind, spec.lean, spec.allow_delegate, spec.web);
    const rules = spec.child_mcp_tools;
    const nonce = rules && Object.keys(rules).length ? randomUUID() : undefined;
    const runSettings = {
      ...settings(spec, nonce), ...parts.settings,
      // Leaving the flag out is not enough: the owner's settings may name a fallback of their own (#208).
      ...(spec.fallback_models?.length === 0 && { fallbackModel: [] }),
    };
    const settingsArg = nonce ? JSON.stringify(runSettings) : await writeJson(join(spec.runDir, "settings.json"), runSettings);
    const argv = [
      "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
      "--model", mode === "plan" && spec.model === "haiku" ? PLAN_HAIKU : spec.model,
      // The echo of a message tells when a steer was taken (#205).
      "--permission-mode", mode, "--settings", settingsArg, "--replay-user-messages",
    ];
    if (!spec.project_settings) {
      // Repository hooks run outside every sandbox. "user" also drops the project's CLAUDE.md, which --add-dir with
      // CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD brings back without its settings (checked offline on 2.1.358).
      const folders = [real];
      if (spec.kind !== "implement") {
        while (folders[0].startsWith(`${top}/`)) folders.unshift(dirname(folders[0]));
      } else if (real !== top) {
        // An added folder may be edited without asking, so the ones above the cwd are left out.
        sink({ t: Date.now(), type: "warning", text: "CLAUDE.md files above the run's folder are not loaded" });
      }
      argv.push("--setting-sources", "user", ...folders.flatMap((folder) => ["--add-dir", folder]));
    }
    if (servers) argv.push(...(spec.child_mcp === "inherit" ? [] : ["--strict-mcp-config"]), "--mcp-config", mcpPath);
    if (spec.effort) argv.push("--effort", spec.effort);
    if (spec.fallback_models?.length) argv.push("--fallback-model", spec.fallback_models.join(","));
    // The snapshot is off so a resumed session gets the current contract, not its first one.
    if (spec.instructions) argv.push("--append-system-prompt", spec.instructions, "--system-prompt-snapshot", "off");
    if (spec.agent) argv.push("--agent", spec.agent);
    if (spec.output_schema) argv.push("--json-schema", JSON.stringify(spec.output_schema));
    argv.push(...parts.flags);
    if (spec.resume_session) argv.push("--resume", spec.resume_session);
    if (spec.fork) argv.push("--fork-session");

    // A fork's source is only a request parameter: the session is unknown until the child names a new one (#202).
    let sessionId = spec.fork ? undefined : spec.resume_session;
    let result: Result | undefined;
    let modelUsed: string | undefined;
    let pending = false;
    let closing = false;
    let cancelled = false;
    let fatal: string | undefined;
    let stderr = "";
    let transient: string | undefined;
    let usage: Usage | undefined;
    let apiError: Failure | undefined;
    let interruptTimer: NodeJS.Timeout | undefined;
    let echoTimer: NodeJS.Timeout | undefined;
    // A steer is accepted only once the CLI has echoed the first prompt: an echo is how a late steer is noticed (#205).
    let echoes = false;
    const promptId = randomUUID();
    /** Steers the CLI has not echoed yet. */
    const steers = new Set<string>();
    const denied: string[] = [];
    const queued: string[] = [];
    const tools = new Map<string, string>();

    function onStderr(text: string) {
      // Only fixed or configured text is kept: stderr may name accounts or paths.
      stderr = (stderr + text).slice(-4096);
      transient ??= config.policy.transient_errors.find((pattern) => stderr.includes(pattern));
      // The child may stay open after saying this, so it is stopped now.
      if (!fatal && mode === "bypassPermissions" && stderr.includes("skipDangerousModePermissionPrompt")) abort(ownerAction);
    }

    // mcp.json may hold credentials, so it lives only as long as the child.
    let child: Awaited<ReturnType<typeof launch>> | undefined;
    try {
      if (servers) await writeJson(mcpPath, { mcpServers: servers });
      const env: Record<string, string> = { ...spec.env, ...(!spec.project_settings && { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" }) };
      for (const [key, value] of Object.entries(parts.env)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      const options = { cwd: spec.cwd, env, herdr: { config, label: "claude" } };
      child = await launch<ClaudeEvent>(spec.binary ?? binary(), argv, options, sink, receive, onStderr);
    } catch (error) {
      await removeMcp().catch(() => {
        throw new Error("cleanup_failed");
      });
      throw error;
    }
    const running = child;
    // The diagnostic can arrive before the handle does.
    if (fatal) running.terminate();

    function send(message: object) {
      child!.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function turn() {
      pending = true;
      // A turn that never answers must not report the previous turn's answer.
      result = undefined;
      modelUsed = undefined;
      apiError = undefined;
    }

    function write(content: string, uuid?: string) {
      turn();
      send({ type: "user", message: { role: "user", content }, ...(uuid && { uuid }) });
    }

    function next(ok: boolean) {
      if (ok && queued.length) return write(queued.shift()!);
      closing = true;
      child!.shutdown();
    }

    /** Accepted steers that will not run are said once; a cancel drops them silently. */
    function dropSteers() {
      if (steers.size && !cancelled) sink({ t: Date.now(), type: "warning", text: "Claude did not take a steer" });
      steers.clear();
    }

    function abort(reason: string) {
      fatal = reason;
      closing = true;
      child?.terminate();
    }

    function receive(event: ClaudeEvent) {
      if (fatal) return;
      const t = Date.now();
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      if (spec.fork && event.session_id === spec.resume_session && (event.type === "system" || event.type === "result")) {
        return abort("claude did not fork the session");
      }
      if (event.type === "system" && event.subtype === "init") {
        sessionId = event.session_id ?? sessionId;
        // The CLI downgrades an unaccepted bypass instead of refusing, and ignores an unknown agent.
        if (mode === "bypassPermissions" && event.permissionMode !== mode) return abort(ownerAction);
        if (spec.agent && !Array.isArray(event.agents)) return abort("agent selection could not be verified");
        if (spec.agent && !event.agents!.includes(spec.agent)) return abort(`unknown claude agent: ${spec.agent}`);
        sink({ t, type: "status", status: "init" });
      } else if (event.type === "assistant") {
        // The last assistant message decides: a later one without a recognised class clears it (#89).
        apiError = claudeFailure(event.error);
        // The main thread's last named model answered; a subagent's or a synthetic one is not it (#208).
        const named = event.message?.model;
        if (!event.parent_tool_use_id && typeof named === "string" && toolName.test(named)) modelUsed = named;
        for (const block of content) {
          if (block.type === "text" && block.text) sink({ t, type: "message_delta", text: block.text });
          if (block.type === "tool_use" && block.id && block.name) {
            tools.set(block.id, block.name);
            sink({ t, type: "tool_call", name: block.name, id: block.id });
          }
        }
      } else if (event.type === "user") {
        if (event.isReplay) {
          // An echo of our own message is never run output.
          if (event.uuid === promptId) echoes = true;
          else if (typeof event.uuid === "string" && steers.delete(event.uuid) && !pending) {
            // Taken after the turn's result: the CLI now runs the steer as a turn of its own.
            clearTimeout(echoTimer);
            turn();
          }
          return;
        }
        for (const block of content) {
          if (block.type !== "tool_result" || !block.tool_use_id) continue;
          const id = block.tool_use_id;
          const flat = tools.get(id);
          sink({ t, type: "tool_result", name: flat ?? "tool", id, ok: !block.is_error });
          if (!flat || !nonce || !rules || block.is_error !== true) continue;
          const first = Array.isArray(block.content) ? block.content[0] : undefined;
          const text = first?.type === "text" ? first.text : block.content;
          const marker = `blocked by child_mcp_tools [${nonce}]: `;
          // Claude wraps the hook's stderr as "PreToolUse:<tool> hook error: [<command>]: <stderr>" (2.1.346); the
          // command holds the nonce too, but not the marker's words, so the first marker is the message.
          const at = typeof text === "string" ? text.indexOf(marker) : -1;
          if (at < 0 || !/^(PreToolUse:\S+ hook error: \[[^\n]*\]: )?$/.test(text.slice(0, at))) continue;
          // A flat name alone cannot distinguish server a from server a__b.
          const name = text.slice(at + marker.length).split(/\r?\n/, 1)[0];
          for (const server of Object.keys(rules)) {
            if (!name.startsWith(server + "/")) continue;
            const tool = name.slice(server.length + 1);
            if (flat === `mcp__${server}__${tool}` && !toolAllowed(rules, server, tool)) {
              sink({ t, type: "tool_denied", name });
              break;
            }
          }
        }
      } else if (event.type === "result") {
        // After the run's last result, another one (an untaken steer the CLI ran anyway) is not its answer.
        if (closing && !pending) return;
        result = event as Result;
        pending = false;
        sessionId = event.session_id ?? sessionId;
        const ctx = { cwd: spec.cwd, credentialPaths: spec.credential_paths ?? [], home: homedir() };
        for (const denial of result.permission_denials ?? []) {
          denied.push(denial.tool_name ?? "unknown");
          // Named by the call this run already logged, never by tool_name (#123).
          const logged = typeof denial.tool_use_id === "string" ? tools.get(denial.tool_use_id) : undefined;
          sink({ t, type: "permission_denied", ...claudeDenial(logged, denial.tool_input, ctx) });
        }
        if (result.usage) {
          // Claude reports each turn on its own, with cached input counted separately.
          const { input_tokens = 0, output_tokens = 0, cache_creation_input_tokens = 0, cache_read_input_tokens = 0 } =
            result.usage;
          const input = (usage?.input_tokens ?? 0) + input_tokens + cache_creation_input_tokens + cache_read_input_tokens;
          const output = (usage?.output_tokens ?? 0) + output_tokens;
          usage = { input_tokens: input, output_tokens: output, total_tokens: input + output };
          sink({ t, type: "usage", usage });
        }
        clearTimeout(interruptTimer);
        if (closing) return;
        const ok = !cancelled && result.subtype === "success" && !result.is_error;
        if (ok && steers.size) {
          // An untaken steer runs before the queue, as the CLI's next turn; stdin stays open until its echo.
          clearTimeout(echoTimer);
          echoTimer = setTimeout(() => {
            if (closing) return;
            dropSteers();
            // The run ends here: a follow-up written now could get the late steer's result as its own.
            next(false);
          }, 30_000).unref();
        } else {
          dropSteers();
          next(ok);
        }
      }
    }

    // Claude has no native review.
    write([spec.kind === "review" && spec.review_target && `Review target: ${spec.review_target}`, spec.prompt]
      .filter(Boolean).join("\n\n"), promptId);

    const done = outcomeOf(running, running.closed.then(async (exit): Promise<BackendOutcome> => {
      clearTimeout(interruptTimer);
      clearTimeout(echoTimer);
      dropSteers();
      const removed = await removeMcp().then(() => true, () => false);
      // A fork nobody can name cannot be resumed (#202).
      if (spec.fork && !sessionId && result?.subtype === "success") fatal ??= "claude did not fork the session";
      const answered = !fatal && !pending && !queued.length && result?.subtype === "success" && !result.is_error;
      // Our signal, or the 143 a child that traps it exits with, counts; any other code the child chose is kept.
      const exit_code = answered && running.stoppedByUs(exit) ? 0 : exit.exit_code;
      const status = cancelled ? "cancelled" : removed && answered && exit_code === 0 ? "succeeded" : "failed";
      // A signed-out or out-of-quota reply may carry account text: never returned, even when cleanup also failed (#89).
      const withheld = status === "failed" && apiError !== undefined;
      const final_text = withheld ? "" : result?.result ?? "";
      let structured_output = withheld ? undefined : result?.structured_output;
      if (spec.output_schema && structured_output === undefined && status === "succeeded") {
        try {
          structured_output = JSON.parse(final_text);
        } catch {
          sink({ t: Date.now(), type: "warning", text: "Claude final message is not valid JSON" });
        }
      }
      // Credentials left on disk outrank every other failure, and are never retried.
      const error = !removed ? "cleanup_failed" : status !== "failed" ? undefined : fatal ?? transient
        ?? (answered ? "claude exited with an error"
          : !result ? "claude exited before the turn completed"
          : queued.length && result.subtype === "success" && !result.is_error ? "claude ended before a queued follow-up ran"
          : `claude result: ${result.subtype}`);
      if (error) sink({ t: Date.now(), type: "error", text: error });
      // cleanup_failed and our own aborts outrank the backend's class.
      const failure = status === "failed" && removed && !fatal ? apiError : undefined;
      return {
        ...exit, exit_code, status, error, final_text, structured_output, denied_actions: denied, usage, session_id: sessionId,
        ...(failure && { failure }), ...(modelUsed && { model_used: modelUsed }),
      };
    }));

    return {
      pid: running.pid, sessionId: () => sessionId, done,
      async send(message: string, how: "steer" | "follow_up") {
        if (closing || cancelled || !running.stdin.writable) throw new Error("run is not accepting input");
        if (how === "steer") {
          if (!echoes) throw new UnsupportedError("steer needs a Claude Code that echoes its input");
          if (!pending) throw new UnsupportedError("steer requires an active Claude turn");
          const uuid = randomUUID();
          steers.add(uuid);
          // "next" is taken at the turn's next tool result; "now" would end the turn and lose its work.
          send({ type: "user", message: { role: "user", content: message }, priority: "next", uuid });
          // A turn waiting for a steer's echo is busy too.
        } else if (pending || steers.size) queued.push(message);
        else write(message);
      },
      async cancel() {
        if (!cancelled) {
          cancelled = true;
          steers.clear();
          clearTimeout(echoTimer);
          if (!closing) {
            send({ type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } });
            interruptTimer = setTimeout(() => {
              running.signalGroup("SIGINT");
              interruptTimer = setTimeout(running.terminate, 2_000).unref();
            }, 5_000).unref();
          }
        }
        await done;
      },
    };
  }

  async function version(path?: string) {
    const env = childEnv(process.env, "claude", config, 0);
    return Promise.resolve().then(() => exec(path ?? binary(), ["--version"], { env, timeout: 30_000 }))
      .then(({ stdout }) => /^(\d+\.\d+\.\d+\S*) \(Claude Code\)/.exec(stdout.trim())?.[1], () => undefined);
  }

  return {
    id: "claude",
    testedVersion: claudeTestedVersion,
    // mcp_server in hook input (2.1.274) and onFailure: "block" (2.1.295) carry the tool gate (#114).
    toolRulesMinVersion: "2.1.295",
    binary,
    version,
    capabilities: () => ({
      steer: true, follow_up: true, resume: true, fork: true, images: false, compact: false, native_review: false, output_schema: true, interrupt: true,
      mcp_allowlist: "enforced", credential_paths: "partial",
    }),
    async probe() {
      const found = await version();
      if (!found) return { available: false, problems: ["Claude version check failed"] };
      return { available: true, version: found, auth: "unknown", problems: [] };
    },
    // Fixed lists from `claude --help`: the CLI has no model or agent listing.
    async describe() {
      return {
        models: ["fable", "opus", "sonnet", "haiku"],
        efforts: ["low", "medium", "high", "xhigh", "max"],
        modes: ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"],
        agents: [],
      };
    },
    start,
  };
}
