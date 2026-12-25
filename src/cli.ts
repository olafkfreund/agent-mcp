#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: agent-mcp <command> [options]

Commands:
  serve     Run the MCP server on stdio (default)
  doctor    Check backends, auth and guards
  install   Register agent-mcp with a client
  config    Show, preview or apply agent-mcp settings
  run       Run one agent and print a JSON verdict
  runs      List, show, diagnose, report on or prune runs
  worktree  Remove worktrees agent-mcp created, once merged or abandoned
  project   Check a repository's .agent-mcp.json

  doctor  [--backend X] [--json] [--probe | --probe-if-changed]
          --probe-if-changed: only the probes this CLI version has no result for
  install <claude|codex|agy> [--print] [--yes] [--allow-tools]
  config  show | preview <patch.json> | apply <preview_id> [--yes]
  run     [--backend X] --kind implement|review|ask (--prompt P | --prompt-file F)
          [--cwd D] [--role R] [--model M] [--effort E] [--mode M] [--agent A]
          [--service-tier default|priority] [--tier T] [--route C[/D]] [--escalated-from ID] [--skill NAME]...
          [--review-target T] [--resume-session S [--fork]] [--output-schema F]
          [--timeout-s N] [--wait-s N]
          [--worktree <base>] [--review-by <backend>] [--read-dir <dir>]...
          [--image F]... [--compact]
  run     --dry-run [--backend X] --kind K [the run options above]: admission
          only, no prompt needed; exit 0 admitted, 1 refused, 2 usage
  runs    [list [--state S] [--limit N] [--backend B] [--kind K] [--project <dir>]
          [--since T] [--unlabelled]] | show <id>
  runs    --active [--short] | result <id> [--full] | diff <id> | news --project <dir>
  runs    --follow [<id> [--replay]]
  runs    wait <id>... [--any]: exit 0 succeeded, 1 ended otherwise, 2 usage, 3 gone or unknown
  runs    cancel <id>: ask the server that owns the run to stop it; exit 0 once it has ended
  runs    observe [--limit N | <id> [--after-event N]]: run and event metadata as JSON
  runs    report --since <UTC timestamp> [--until <UTC timestamp>] [--by route]
          --since and --until also take an age: 30m, 24h or 7d
  runs    prune [--dry-run] | prune --confirm <token>: a preview prints a token,
          valid 10 minutes; only --confirm removes what it listed
  runs    why <id> | --last [n]
  runs    label <id> --outcome pass|model-fail|brief-fail|env-fail [--cause <text>]
  runs    labels export | labels import <file|->: move labels between hosts with the same ladder
  runs    pick --backend B --work-class C [--domain D] [--tier T] [--role R] [--kind K] | next <id>
  worktree clean [--dry-run] [--include-dirty] [--json] | clean --confirm <token>: the same preview and token
  project check [dir]

Options:
  --help      Show this help
  --version   Show the version
`;

/** The commands that take help anywhere among their arguments. Not `tool-gate`, and `run` has its own rule. */
const HELPABLE = { serve: 1, doctor: 1, install: 1, config: 1, runs: 1, worktree: 1, project: 1 };

/** A parse error's own message can quote the file; such errors carry a fixed one to print instead. */
const printable = (error: Error & { publicMessage?: string }) => error.publicMessage ?? error.message;
const terminalSafe = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));

export function main(argv: string[]): number | Promise<number> {
  const [command = "serve", ...rest] = argv;
  const isHelp = (arg: string | undefined) => arg === "--help" || arg === "-h";
  // `run` is for scripts: help only as its first argument, so a prompt of -h can never look like success.
  const help = isHelp(command) || command === "help"
    || (command === "run" ? isHelp(rest[0]) : Object.hasOwn(HELPABLE, command) && rest.some(isHelp));
  if (help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (argv.length === 0 && process.stdin.isTTY) process.stderr.write("agent-mcp: serving MCP on stdin; see agent-mcp --help\n");
  switch (command) {
    case "--version": {
      const pkg = readFileSync(new URL("../package.json", import.meta.url), "utf8");
      process.stdout.write(`${JSON.parse(pkg).version}\n`);
      return 0;
    }
    case "tool-gate":
      return import("./tool-gate.ts").then(({ toolGate }) => {
        const { code, message } = toolGate(argv[1], readFileSync(0, "utf8"), argv[2]);
        if (message) process.stderr.write(message + "\n");
        return code;
      });
    case "serve":
      // Resolves once the server is listening; stdin keeps the process alive from then on.
      return import("./server.ts").then(({ serve }) => serve()).then(() => 0, (error: Error) => {
        process.stderr.write(`agent-mcp serve: ${printable(error)}\n`);
        return 1;
      });
    case "runs":
      // Read-only views skip configuration and the run manager.
      if (argv[1] === "observe") return import("./active.ts").then(({ observeCommand }) => observeCommand(argv.slice(2)));
      if (argv[1] === "wait") return import("./active.ts").then(({ waitCommand }) => waitCommand(argv.slice(2)));
      if (argv[1] !== "why") {
        if (argv.includes("--follow")) return import("./active.ts").then(({ followCommand }) => followCommand(argv.slice(1)));
        if (argv.includes("--active")) return import("./active.ts").then(({ activeCommand }) => activeCommand(argv.slice(1)));
      }
    // falls through
    case "doctor":
    case "install":
    case "config":
    case "run":
    case "worktree":
    case "project":
      return import("./commands.ts").then(async ({ commands, UsageError }) => {
        try {
          return await commands[command]!(argv.slice(1));
        } catch (error) {
          // Escaped: a usage error can quote an argument the caller typed.
          process.stderr.write(`agent-mcp ${command}: ${terminalSafe(printable(error as Error))}\n`);
          return error instanceof UsageError ? 2 : 1;
        }
      });
    default:
      process.stderr.write(`agent-mcp: unknown command '${command}'\n\n${USAGE}`);
      return 2;
  }
}

// realpath: npm and nix invoke the bin through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  // A reader that closes early (`| head`) is not a failure. The server's stdout is its protocol, so it keeps the default.
  if (args[0] !== undefined && args[0] !== "serve") {
    process.stdout.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") throw error; });
  }
  process.exitCode = await main(args);
}
