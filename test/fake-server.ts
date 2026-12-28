// A real `serve` process with fake adapters, for server.test.ts. Production code cannot reach this:
// adapters are only replaceable by importing `serve`, never through the environment or config.
import { finishWaiters, serve, type ServeOptions } from "../src/server.ts";
import type { Adapter } from "../src/backends/types.ts";
import { agyAdapter } from "../src/backends/agy.ts";
import { codexAdapter } from "../src/backends/codex.ts";
import { loadConfig } from "../src/config.ts";
import { RunManager } from "../src/runs.ts";
import { fakeAdapter, type FakeOptions } from "./fake-adapter.ts";

const { fakes = [], real = [], logRecovery, logWaiters, ...options } = JSON.parse(process.argv[2]) as
  Omit<ServeOptions, "adapters" | "waiters"> & { fakes?: FakeOptions[]; real?: ("agy" | "codex")[]; logRecovery?: boolean; logWaiters?: boolean };
if (logRecovery) {
  // One stderr line for each recovery pass that is asked for, also from the constructor.
  const { reconcile } = RunManager.prototype;
  RunManager.prototype.reconcile = function (...args) {
    process.stderr.write("recovery pass\n");
    return reconcile.apply(this, args);
  };
}
const config = loadConfig();
const factories = { agy: agyAdapter, codex: codexAdapter };
const adapters = new Map<string, Adapter>([
  ...real.map((id): [string, Adapter] => [id, factories[id](config)]),
  ...fakes.map((fake): [string, Adapter] => [fake.id!, fakeAdapter(fake)]),
]);
const waiters = finishWaiters();
if (logWaiters) {
  // One stderr line with the number of waiting polls whenever a poll starts or stops waiting.
  const { next } = waiters;
  const log = () => process.stderr.write(`waiting polls: ${waiters.size()}\n`);
  waiters.next = () => {
    const { arrived, cancel } = next();
    log();
    return { arrived, cancel: () => { cancel(); log(); } };
  };
}
await serve({ ...options, adapters, waiters });
