#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const USAGE = `Usage: agent-mcp <command> [options]

Commands:
  serve     Run the MCP server on stdio (default)
  doctor    Check backends, auth and guards
  install   Register agent-mcp with a client
  run       Run one agent and print a JSON verdict
  runs      List or show runs

Options:
  --help      Show this help
  --version   Show the version
`;

export function main(argv: string[]): number | Promise<number> {
  const [command = "serve"] = argv;
  switch (command) {
    case "--help":
      process.stdout.write(USAGE);
      return 0;
    case "--version": {
      const pkg = readFileSync(new URL("../package.json", import.meta.url), "utf8");
      process.stdout.write(`${JSON.parse(pkg).version}\n`);
      return 0;
    }
    case "serve":
      // Resolves once the server is listening; stdin keeps the process alive from then on.
      return import("./server.ts").then(({ serve }) => serve()).then(() => 0, (error: Error) => {
        process.stderr.write(`agent-mcp serve: ${error.message}\n`);
        return 1;
      });
    case "doctor":
    case "install":
    case "run":
    case "runs":
      process.stderr.write(`agent-mcp ${command}: not yet implemented\n`);
      return 1;
    default:
      process.stderr.write(`agent-mcp: unknown command '${command}'\n\n${USAGE}`);
      return 2;
  }
}

// realpath: npm and nix invoke the bin through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
