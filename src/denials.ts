import { tmpdir, userInfo } from "node:os";
import { basename, relative, resolve } from "node:path";

/**
 * How a denied call is recorded (#123): every value is from a fixed list, a single token that passes a whole-value
 * rule, or a tool name the run already logs. No input text is kept, so nothing here needs redacting.
 */
export const KINDS = ["command", "path", "url", "mcp", "patch", "permissions", "elicitation", "other"] as const;
export const WHERES = ["workspace", "credential", "secret", "home", "tmp", "other"] as const;
/** Only where agent-mcp itself made the decision: agy over ACP. */
export const REASONS = ["credential_path", "server_not_allowed", "tool_rule", "read_only", "no_option", "delegation"] as const;
export type DenialKind = (typeof KINDS)[number];
export type DenialWhere = (typeof WHERES)[number];
export type DenialReason = (typeof REASONS)[number];
export type Denial = {
  name: string; kind: DenialKind; where?: DenialWhere; program?: string; path?: string; reason?: DenialReason;
};
export type DenialCtx = { cwd: string; credentialPaths: string[]; home: string };

/** The most denials a run's result lists; later ones are in the event log only. */
export const MAX_DENIALS = 20;

const PROGRAM = /^[a-z][a-z0-9_.+-]{0,23}$/;
const WORKSPACE_PATH = /^[\w./@+-]{1,200}$/;
const SECRET_DIRS = ["/run/agenix", "/run/secrets"];

/** A command's first word, its basename when it has a `/`; none when that word fails the rule (`FOO=x git`). */
export function programOf(command: unknown): string | undefined {
  const line = Array.isArray(command) ? command[0] : command;
  if (typeof line !== "string") return undefined;
  const word = line.trimStart().split(/\s/, 1)[0];
  const program = word.includes("/") ? basename(word) : word;
  return PROGRAM.test(program) ? program : undefined;
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(prefix === "/" ? "/" : prefix + "/");

/** A path value as written, with a leading ~, $HOME or ${HOME} expanded and resolved against the run's cwd. */
function absolute(path: string, ctx: DenialCtx): string {
  const lead = /^(~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(path);
  return resolve(ctx.cwd, lead ? ctx.home + path.slice(lead[0].length) : path);
}

/** Where a whole path value points; computed from the value, never by scanning text. */
export function whereOf(path: unknown, ctx: DenialCtx): DenialWhere | undefined {
  if (typeof path !== "string" || !path) return undefined;
  const target = absolute(path, ctx);
  if (ctx.credentialPaths.some((credential) => under(target, resolve(credential)))) return "credential";
  if (SECRET_DIRS.some((dir) => under(target, dir))) return "secret";
  if (under(target, resolve(ctx.cwd))) return "workspace";
  if (under(target, resolve(ctx.home))) return "home";
  if (under(target, "/tmp") || under(target, resolve(tmpdir()))) return "tmp";
  return "other";
}

/** The workspace-relative path, only for a workspace path that passes the rule. */
export function workspacePath(path: unknown, ctx: DenialCtx): string | undefined {
  if (whereOf(path, ctx) !== "workspace") return undefined;
  const rel = relative(resolve(ctx.cwd), absolute(path as string, ctx)) || ".";
  return WORKSPACE_PATH.test(rel) ? rel : undefined;
}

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
export function tildes(home: string): string[] {
  const names = ["", basename(home)];
  try { names.push(userInfo().username); } catch { /* no passwd entry for this uid */ }
  return [...new Set(names.map((name) => "~" + name))];
}

/** `credential` when a command line names a credential path, as the ACP guard checks it (#88). */
export function commandWhere(command: unknown, ctx: DenialCtx): "credential" | undefined {
  return typeof command === "string" && namesCredential(command, ctx.credentialPaths, ctx.home) ? "credential" : undefined;
}
