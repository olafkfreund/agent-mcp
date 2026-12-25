// The three adapters by backend name, apart from server.ts so the command line does not load the MCP SDK.
import type { Config } from "../config.ts";
import { agyAdapter } from "./agy.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import type { Adapter } from "./types.ts";

export const backendAdapters = (config: Config) => new Map<string, Adapter>([
  ["codex", codexAdapter(config)], ["agy", agyAdapter(config)], ["claude", claudeAdapter(config)],
]);
