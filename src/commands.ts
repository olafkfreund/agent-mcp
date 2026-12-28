// The argument handling of `doctor`, `install`, `config`, `run`, `runs` and `worktree`.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { requestCancel, takeCancel } from "./cancel.ts";
import { ConfigError, loadConfig, stateDir } from "./config.ts";
import { isManaged, looseningLines, prepareConfigApply, previewConfig, printable, redact, writeConfigPreview } from "./configure.ts";
import { readDebugLog, type DebugEntry } from "./debuglog.ts";
import { doctor, ProbeInterrupted, type Check, type Probed } from "./doctor.ts";
import { displayText, inspectProject } from "./project.ts";
import { inProject } from "./project-filter.ts";
import { clients, install, type Client } from "./install.ts";
import { exportLabels, importLabels } from "./label-transfer.ts";
import { PolicyError, WORKSPACE_COMMANDS_HINT } from "./policy.ts";
import { ownerGone } from "./owner.ts";
import { RunManager, resultWire, type Meta, type RunState } from "./runs.ts";
import type { RouteOutcome } from "./routing.ts";
import type { RunEvent } from "./backends/types.ts";
import { parsed } from "./report.ts";
import { readJson, readNewLines } from "./run-store.ts";
import { backendAdapters } from "./backends/all.ts";
import { BACKENDS, FINAL_STATES, KINDS, neverStarted, RUN_STATES, UNFINISHED, validId } from "./states.ts";
import { cleanConfirmed, cleanWorktrees } from "./worktrees.ts";
import { saveCleanupToken, useCleanupToken, type CleanupKind } from "./cleanup.ts";

export class UsageError extends Error {}

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

// JSON.stringify leaves DEL, C1, format characters and the line separators raw (bidi overrides reach a terminal).
const jsonLine = (value: unknown) => `${JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
  Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""))}\n`;

/** Writes the confirm token for a non-empty preview and prints how to use it (#178). */
async function printToken(kind: CleanupKind, items: Record<string, unknown>[], command: string): Promise<void> {
  if (!items.length) return;
  const id = await saveCleanupToken(stateDir(), kind, items);
  process.stdout.write(`token ${id} (valid 10 minutes)\nagent-mcp ${command} --confirm ${id}\n`);
}
const deadline = () => ({ deadlineAt: Date.now() + 50_000 });

function parse<T extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: T, positionals = 0) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, strict: true, allowPositionals: positionals > 0 });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  if (parsed.positionals.length > positionals) throw new UsageError("too many arguments");
  return parsed;
}

function integer(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return;
  if (!/^\d+$/.test(value)) throw new UsageError(`--${name} must be a whole number`);
  return Number(value);
}

const AGE_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A UTC timestamp, or an age such as 24h, counted back from now. */
function utcTimestamp(value: string, option: string): number {
  const past = /^(\d+)([mhd])$/.exec(value);
  const at = past ? Date.now() - Number(past[1]) * AGE_MS[past[2]!]! : -1;
  if (at >= 0) return at;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (match) {
    const normalized = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
    const date = new Date(normalized);
    if (Number.isFinite(date.getTime()) && date.toISOString() === normalized) return date.getTime();
  }
  throw new UsageError(`--${option} must be an ISO 8601 UTC timestamp ending in Z, or an age such as 24h`);
}

/** The same construction as `serve`. */
function manage({ reconcileOnStart, createStore }: { reconcileOnStart?: boolean; createStore?: boolean } = {}) {
  const config = loadConfig();
  const adapters = backendAdapters(config);
  return { config, adapters, manager: new RunManager({ config, adapters, stateDir: stateDir(), reconcileOnStart, createStore }) };
}

async function doctorCommand(args: string[]): Promise<number> {
  const { values } = parse(args, {
    backend: { type: "string" }, json: { type: "boolean" }, probe: { type: "boolean" }, "probe-if-changed": { type: "boolean" },
  });
  const config = loadConfig();
  const changed = values["probe-if-changed"];
  if (values.probe && changed) throw new UsageError("--probe and --probe-if-changed exclude each other");
  const probed: Probed[] = [];
  let checks: Check[];
  try {
    checks = await doctor({
      config, adapters: backendAdapters(config), stateDir: stateDir(), backend: values.backend, probe: values.probe,
      probeIfChanged: changed, probed, cwd: process.cwd(),
    });
  } catch (error) {
    if (error instanceof ProbeInterrupted) return 130;
    throw error;
  }
  if (values.json) print(changed ? { checks, probed } : { checks });
  else {
    for (const { status, backend, check, message } of checks) {
      process.stdout.write(`${status.padEnd(4)}  ${backend}  ${check}  ${message}\n`);
    }
  }
  return checks.some((check) => check.status === "fail") ? 1 : 0;
}

async function installCommand(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    print: { type: "boolean" }, yes: { type: "boolean" }, "allow-tools": { type: "boolean" },
  }, 1);
  const client = positionals[0] as Client;
  if (!clients.includes(client)) throw new UsageError(`install needs one of ${clients.join(", ")}`);
  if (values.print && values.yes) throw new UsageError("--print and --yes exclude each other");
  await install({ client, config: loadConfig(), yes: values.yes, allowTools: values["allow-tools"] });
  return 0;
}

/** `run` is for scripts: whatever goes wrong, stdout gets exactly one JSON line. */
async function runCommand(args: string[]): Promise<number> {
  try {
    return await runOnce(args);
  } catch (error) {
    const reason = error instanceof ConfigError ? "config_error"
      : error instanceof UsageError ? "invalid_input" : "internal_error";
    // Fixed reasons only: other messages can quote paths or file contents.
    print({ state: "failed", reason });
    if (error instanceof UsageError) process.stderr.write(`agent-mcp run: ${error.message}\n`);
    if (error instanceof ConfigError) process.stderr.write(`agent-mcp run: ${error.publicMessage}\n`);
    // A dry run's usage error is 2, so a script can tell it from a refusal (#65); `run` keeps 1.
    return error instanceof UsageError && args.includes("--dry-run") ? 2 : 1;
  }
}

/** Reads an input file; the failure names the option, never the path. */
async function input<T>(option: string, path: string, read: (text: string) => T): Promise<T> {
  try {
    return read(await readFile(path, "utf8"));
  } catch {
    throw new UsageError(`--${option} cannot be read`);
  }
}

/** For a run's own refusal and for that of its chained review. */
function workspaceHint(...reasons: unknown[]): void {
  if (reasons.includes("workspace_commands")) process.stderr.write(`hint: ${WORKSPACE_COMMANDS_HINT}\n`);
}

async function runOnce(args: string[]): Promise<number> {
  const text = { type: "string" } as const;
  const { values } = parse(args, {
    backend: text, kind: text, prompt: text, "prompt-file": text, cwd: text, role: text, model: text, effort: text,
    "service-tier": text, tier: text, route: text, "escalated-from": text,
    mode: text, agent: text, "review-target": text, "resume-session": text, fork: { type: "boolean" }, compact: { type: "boolean" }, image: { type: "string", multiple: true }, "output-schema": text,
    "timeout-s": text, "wait-s": text, "dry-run": { type: "boolean" }, skill: { type: "string", multiple: true },
    worktree: text, "review-by": text, "read-dir": { type: "string", multiple: true },
  });
  const dry = values["dry-run"] === true;
  if (!values.kind) throw new UsageError("run needs --kind");
  if (values.prompt !== undefined && values["prompt-file"] !== undefined) {
    throw new UsageError("run takes only one of --prompt and --prompt-file");
  }
  if (!dry && values.prompt === undefined && values["prompt-file"] === undefined) {
    throw new UsageError("run needs exactly one of --prompt and --prompt-file");
  }
  const prompt = values["prompt-file"] === undefined ? values.prompt
    : await input("prompt-file", values["prompt-file"], (content) => content);
  const schema = values["output-schema"] === undefined ? undefined
    : await input("output-schema", values["output-schema"], (content): unknown => JSON.parse(content));
  // An empty path would name the current directory, which nobody asked for.
  for (const flag of ["cwd", "read-dir", "image"] as const) {
    if ([values[flag] ?? []].flat().includes("")) throw new UsageError(`--${flag} needs a path`);
  }
  const absolute = (path: string) => isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  const request = {
    backend: values.backend, kind: values.kind, prompt, cwd: resolve(values.cwd ?? process.cwd()),
    role: values.role, model: values.model, effort: values.effort, mode: values.mode, agent: values.agent,
    service_tier: values["service-tier"], tier: values.tier, route: values.route, escalated_from: values["escalated-from"], skills: values.skill,
    review_target: values["review-target"], resume_session: values["resume-session"], fork: values.fork, compact: values.compact, images: values.image?.map(absolute), output_schema: schema,
    worktree: values.worktree, review_by: values["review-by"], read_dirs: values["read-dir"]?.map(absolute),
    timeout_s: integer(values["timeout-s"], "timeout-s"),
    // Omitted: the manager uses config.defaults.wait_s, as for an MCP call (#38).
    wait_s: values["wait-s"] === undefined ? undefined : Math.min(50, integer(values["wait-s"], "wait-s")!),
    ...(dry && { dry_run: true }),
  };
  if (dry) {
    // No reconcile and no store (#65): a dry run must not touch other runs' records, markers or locks.
    const { manager } = manage({ reconcileOnStart: false, createStore: false });
    const answer = await manager.start(request, deadline());
    print(answer);
    workspaceHint(answer.reason);
    if (answer.reason === "backend_unverified" || answer.reason === "acp_probe_failed") {
      // Backend names in a hint, not run ids.
      const id = request.backend && /^[A-Za-z0-9_-]{1,64}$/.test(request.backend) ? ` --backend ${request.backend}` : "";
      process.stderr.write(`hint: run \`agent-mcp doctor --probe${id}\`\n`);
    }
    return "admitted" in answer && answer.admitted ? 0 : 1;
  }
  const { manager } = manage();
  // Cancels the run, and kills it if it does not stop at once.
  const stop = () => { void manager.shutdown({ deadlineAt: Date.now() + 1_500 }); };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  // The manager's waits use unref'd timers; without a ref'd handle Node can exit mid-await
  // once the backend child is gone, before the verdict is printed (#7).
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    const started = await manager.start(request, deadline());
    // A refusal is final: print it with its gate detail instead of waiting on it.
    if (!("run_id" in started) || ("refused" in started && started.refused)) {
      print(started);
      workspaceHint(started.reason);
      if (started.reason === "backend_unverified" || started.reason === "acp_probe_failed") {
        // The backend may come from config.defaults (#38): the refusal record names the one used.
        const used = request.backend ?? ("run_id" in started ? (await manager.get(started.run_id))?.request.backend : undefined);
        // Backend names in a hint, not run ids.
        const id = used && /^[A-Za-z0-9_-]{1,64}$/.test(used) ? ` --backend ${used}` : "";
        process.stderr.write(`hint: run \`agent-mcp doctor --probe${id}\`\n`);
      }
      return 1;
    }
    const { run_id } = started;
    // The record was removed under us: nothing can finish it, so stop the backend and say so.
    const vanished = async () => {
      await manager.shutdown({ deadlineAt: Date.now() + 1_500 });
      print({ run_id, state: "failed", reason: "run_not_found" });
      return 1;
    };
    for (;;) {
      const status = await manager.status(run_id, { ...deadline(), wait_s: 50, after_event: Number.MAX_SAFE_INTEGER });
      if (status) {
        if (!(UNFINISHED as readonly string[]).includes(status.state)) break;
      } else {
        // A slow disk gives no status for a live run too; only a record that reads as absent is gone.
        const found = await manager.get(run_id, deadline()).catch(() => null);
        if (found === undefined) return await vanished();
        if (found && FINAL_STATES.has(found.state)) break;
      }
      // Whatever status() answers at once must not make this loop spin.
      await sleep(200);
    }
    const result = await manager.result(run_id, deadline());
    const run = await manager.get(run_id, deadline());
    if (!run) return await vanished();
    print({
      run_id, state: run.state, reason: run.reason, error: result?.error, verdict: result?.verdict,
      session_id: result?.session_id, changed_files: result?.changed_files ?? [],
      // The review's text is another agent's output: left out.
      worktree: result?.worktree, review: result?.review && {
        run_id: result.review.run_id, backend: result.review.backend, state: result.review.state,
        reason: result.review.reason, error: result.review.error,
      },
    });
    workspaceHint(run.reason, result?.review?.reason);
    return run.state === "succeeded" ? 0 : 1;
  } finally {
    clearInterval(keepAlive);
    for (const signal of signals) process.off(signal, stop);
  }
}

// Only values from these sets reach the SessionStart notice, which enters a model's context (#37).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pick = (value: unknown, set: readonly string[]) => typeof value === "string" && set.includes(value) ? value : "?";

function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function newsLine(meta: Meta, now: number): string {
  const review = meta.review
    ? `, review ${meta.review.backend === undefined ? "" : `${pick(meta.review.backend, BACKENDS)} `}${pick(meta.review.state, [...FINAL_STATES, "skipped"] as string[])}`
    : "";
  return `- ${UUID.test(meta.run_id) ? meta.run_id : "?"} ${pick(meta.request?.backend, BACKENDS)} ${pick(meta.request?.kind, KINDS)}`
    + ` ${pick(meta.state, [...FINAL_STATES] as string[])}${review}, ${age(now - meta.finished_at!)} ago`;
}

/** `runs news --project <dir>`: what finished in this project since the last session started here (#37). */
async function news(args: string[]): Promise<number> {
  const { values } = parse(args, { project: { type: "string" } });
  if (!values.project || !isAbsolute(values.project)) return 0;
  const project = await realpath(values.project);
  if (!(await stat(project)).isDirectory()) return 0;
  const dir = join(stateDir(), "sessions");
  const marker = join(dir, `${createHash("sha256").update(project).digest("hex")}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // One session at a time per project: a second one starting at the same moment prints nothing.
  const lock = `${marker}.lock`;
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // shortcut: a lock older than 60 s is taken as left by a killed session; a scan running longer could race.
    if (Date.now() - (await stat(lock)).mtimeMs <= 60_000) return 0;
    await rmdir(lock);
    await mkdir(lock, { mode: 0o700 });
  }
  try {
    // Missing or malformed: a first use. Any other read error: stop, and leave the marker for the next start.
    const saved = await readFile(marker, "utf8").then((text) => {
      try {
        return JSON.parse(text) as { since?: unknown; seen?: unknown };
      } catch {
        return undefined;
      }
    }, (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    const since = Number.isFinite(saved?.since) ? saved!.since as number : undefined;
    const seen = new Set(Array.isArray(saved?.seen) ? saved!.seen.filter((id) => typeof id === "string") : []);
    const now = Date.now();
    const { manager } = manage({ reconcileOnStart: false, createStore: false });
    const records = await manager.newsRecords(since ?? now);
    const isHere = await inProject(stateDir(), project);
    const here = (meta: Meta) => {
      const belongs = isHere(meta);
      // Before the marker moves, so the run is still news once its record is repaired.
      if (belongs === undefined) throw new Error("unreadable worktree record");
      return belongs;
    };
    const done = records.finished.filter(here);
    const pending = records.pending.filter(here);
    const shown = since === undefined ? [] : done.filter((meta) => !seen.has(meta.run_id));
    // A run still going may publish a finished_at earlier than now; the next window starts before it, and
    // `seen` keeps what this one already reported from being reported again.
    const next = Math.min(now, ...pending.map((meta) => meta.created_at - 1));
    const state = { since: next, seen: done.filter((meta) => meta.finished_at! > next).map((meta) => meta.run_id) };
    const temp = join(dir, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
      await rename(temp, marker);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    // Printed only once the marker has moved, so a failed write never shows a notice twice.
    if (shown.length) {
      process.stdout.write([
        `agent-mcp: ${shown.length} runs finished since your last session in this project:`,
        ...shown.slice(0, 5).map((meta) => newsLine(meta, now)),
        ...(shown.length > 5 ? [`… and ${shown.length - 5} more`] : []),
        "Use /agent-mcp:result <id> (or agent-mcp runs result <id>) to read one.",
      ].join("\n") + "\n");
    }
    return 0;
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

async function runsWhy(args: string[]): Promise<number> {
  const { values, positionals: [id] } = parse(args, { last: { type: "boolean" } }, 1);
  const printDebug = ({ t, site, run_id, error }: DebugEntry) => {
    const run = run_id === undefined ? "" : ` run_id=${displayText(run_id)}`;
    process.stdout.write(`${new Date(t).toISOString()} ${displayText(site)}${run}: ${displayText(error)}\n`);
  };
  if (values.last) {
    if (args[0] !== "--last") throw new UsageError("runs why takes a run id or --last [n]");
    const count = integer(id, "last") ?? 10;
    const entries = await readDebugLog(stateDir());
    for (const entry of entries.reverse().slice(0, count)) printDebug(entry);
    return 0;
  }
  if (!id) throw new UsageError("runs why needs a run id or --last [n]");

  const { manager } = manage({ reconcileOnStart: false, createStore: false });
  const record = await manager.get(id);
  const entries = (await readDebugLog(stateDir())).filter((entry) => entry.run_id === id);
  if (!record && !entries.length) {
    process.stderr.write("no record and no debug entries for this run\n");
    return 1;
  }
  if (record) {
    const result = await manager.result(id).catch(() => undefined);
    const fields = Object.entries({ state: record.state, reason: record.reason, error: result?.error, hint: result?.hint });
    process.stdout.write(fields.flatMap(([key, value]) => value === undefined ? [] : `${key}: ${displayText(value)}`)
      .join("  ") + "\n");
    // One pass: events() reads the whole log again for every page.
    const diagnose = (line: string) => {
      const event = parsed(line) as RunEvent | undefined;
      if (event?.type === "error" || event?.type === "warning") {
        process.stdout.write(`${new Date(event.t).toISOString()} ${event.type}: ${displayText(event.text)}\n`);
      }
    };
    // An unreadable event log is itself a diagnosis: the debug entries below may explain it (#67 review).
    await readNewLines(join(stateDir(), "runs", id, "events.ndjson"), { offset: 0, partial: Buffer.alloc(0) }, diagnose)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") process.stdout.write("events: unavailable\n");
      });
  }
  for (const entry of entries) printDebug(entry);
  return 0;
}

/** The list() filters of `runs list`, checked; `where` holds the ones list() does not have. */
async function listFilter(values: { backend?: string; kind?: string; since?: string; project?: string; unlabelled?: boolean }) {
  const { backend, kind, unlabelled } = values;
  if (backend !== undefined && !(BACKENDS as readonly string[]).includes(backend)) throw new UsageError("--backend is not a backend");
  if (kind !== undefined && !(KINDS as readonly string[]).includes(kind)) throw new UsageError("--kind is not a run kind");
  const since = values.since === undefined ? undefined : utcTimestamp(values.since, "since");
  let here: Awaited<ReturnType<typeof inProject>> | undefined;
  if (values.project !== undefined) {
    const project = await realpath(values.project).catch(() => undefined);
    if (!project || !(await stat(project)).isDirectory()) throw new UsageError("--project must be an existing directory");
    here = await inProject(stateDir(), project);
  }
  const where = (meta: Meta): boolean => {
    if (since !== undefined && !(meta.created_at >= since)) return false;
    // What `runs label` accepts and has not had yet.
    if (unlabelled && !(meta.rung && meta.work_class && !meta.label && !meta.refused && FINAL_STATES.has(meta.state) && !neverStarted(meta))) return false;
    if (!here) return true;
    const belongs = here(meta);
    if (belongs === undefined) process.stderr.write(`agent-mcp runs list: left out ${meta.run_id}: its worktree record is unreadable\n`);
    return belongs ?? false;
  };
  return { backend, kind, where };
}

/** `agent-mcp runs cancel <id>`: asks the server that owns the run to stop it, and waits for the end (cli:7). */
export async function cancelCommand(args: string[], { tickMs = 200, pickupMs = 10_000, stopMs = 50_000 } = {}): Promise<number> {
  const [id] = parse(args, {}, 1).positionals;
  if (!id) throw new UsageError("runs cancel needs a run id");
  const refuse = (reason: string) => {
    process.stderr.write(`agent-mcp runs cancel: ${reason}\n`);
    return 1;
  };
  // As config apply: against mistakes only, because a child of the same user can write the request itself.
  if (!["", "0"].includes(process.env.AGENT_MCP_DEPTH ?? "")) return refuse("delegated");
  const read = async () => validId.test(id) ? readJson<Meta>(join(stateDir(), "runs", id, "meta.json")) : undefined;

  let askedAt: number | undefined;
  let pickup: "waiting" | "taken" | "withdrawn" = "waiting";
  while (true) {
    let meta = await read();
    const orphan = meta && !FINAL_STATES.has(meta.state) && ownerGone(meta.owner);
    if (orphan) {
      await manage({ reconcileOnStart: false }).manager.reconcile().catch(() => {});
      meta = await read();
    }
    if (!meta) return refuse("no such run");
    const { state } = meta;
    const failed = (reason: string) => {
      print({ run_id: id, state, reason });
      return 1;
    };
    const final = FINAL_STATES.has(state);
    if (final || orphan) {
      // The run may have ended before its server saw the request.
      if (askedAt !== undefined) await takeCancel(stateDir(), id);
      if (!final) return failed("not_recovered");
      print({ run_id: id, state });
      return 0;
    }
    if (pickup === "withdrawn") return failed("not_picked_up");
    if (askedAt === undefined) {
      if (!await requestCancel(stateDir(), id)) return failed("request_failed");
      askedAt = Date.now();
    } else if (pickup === "waiting" && Date.now() - askedAt >= pickupMs) {
      pickup = await takeCancel(stateDir(), id) ? "withdrawn" : "taken";
      // The run may have ended meanwhile: one more look before the answer.
      if (pickup === "withdrawn") continue;
    }
    if (Date.now() - askedAt >= stopMs) return failed("still_stopping");
    await sleep(tickMs);
  }
}

async function runsCommand(args: string[]): Promise<number> {
  const [action = "list", ...rest] = args[0]?.startsWith("-") ? ["list", ...args] : args;
  if (action === "list") {
    const { values } = parse(rest, {
      state: { type: "string" }, limit: { type: "string" }, backend: { type: "string" }, kind: { type: "string" },
      since: { type: "string" }, project: { type: "string" }, unlabelled: { type: "boolean" },
    });
    const limit = integer(values.limit, "limit");
    if (limit !== undefined && (limit < 1 || limit > 200)) throw new UsageError("--limit must be 1 to 200");
    if (values.state !== undefined && !(RUN_STATES as readonly string[]).includes(values.state)) {
      throw new UsageError(`--state must be one of ${RUN_STATES.join(", ")}`);
    }
    const filter = await listFilter(values);
    let runs;
    try {
      const { manager } = manage({ reconcileOnStart: false });
      // Awaited, so this first read already shows orphans as ended.
      await manager.reconcile().catch(() => {});
      runs = await manager.list({ ...filter, state: values.state as RunState | undefined, limit });
    } catch (error) {
      if (!(error instanceof PolicyError)) throw error;
      process.stderr.write(`agent-mcp runs list: ${error.reason}\n`);
      return 1;
    }
    for (const run of runs) print(run);
    return 0;
  }
  if (action === "report") {
    const { values } = parse(rest, { since: { type: "string" }, until: { type: "string" }, by: { type: "string" } });
    if (values.since === undefined) throw new UsageError("runs report needs --since");
    if (values.by !== undefined && values.by !== "route") throw new UsageError("--by takes route");
    const since = utcTimestamp(values.since, "since");
    const until = values.until === undefined ? Date.now() : utcTimestamp(values.until, "until");
    if (since >= until) throw new UsageError("--since must be before --until");
    const { manager } = manage({ reconcileOnStart: false });
    try {
      print(values.by === "route" ? await manager.routeReport({ since, until }) : await manager.report({ since, until }));
      return 0;
    } catch {
      process.stderr.write("agent-mcp runs report: could not read the run store\n");
      return 1;
    }
  }
  if (action === "prune") {
    const { values } = parse(rest, { "dry-run": { type: "boolean" }, confirm: { type: "string" } });
    const confirm = values.confirm;
    if (confirm !== undefined && values["dry-run"]) throw new UsageError("--confirm and --dry-run can't be used together");
    // No reconcile and no store creation: a preview changes nothing but its token file, and a confirm only
    // removes items that already exist (#178).
    const { manager } = manage({ reconcileOnStart: false, createStore: false });
    try {
      if (confirm === undefined) {
        const items = await manager.previewPrune();
        const count = { run: 0, batch: 0, preview: 0 };
        for (const item of items) {
          count[item.kind]++;
          const finished = item.kind === "run" ? ` (finished ${new Date(item.finished_at).toISOString()})` : "";
          process.stdout.write(`would prune ${item.kind} ${item.id}${finished}\n`);
        }
        process.stdout.write(`would prune ${count.run} runs, ${count.batch} batches, ${count.preview} previews\n`);
        // Claims a prune keeps: older versions' leftovers and those whose owner can't be proven dead (#183).
        const kept = await manager.previewClaims();
        if (kept.length) {
          process.stdout.write(`left in place:\n${kept.map(({ path, reason }) => `  ${printable(path)} (${reason})\n`).join("")}`);
        }
        await printToken("runs-prune", items, "runs prune");
        return 0;
      }
      const used = await useCleanupToken(stateDir(), confirm, "runs-prune");
      if ("reason" in used) {
        process.stderr.write(`agent-mcp runs prune: ${used.reason}; nothing was removed\n`);
        return 1;
      }
      const result = await manager.pruneConfirmed(used.token);
      const left = result.left.map(({ id, path }) => `${id}: left at ${printable(path)}\n`).join("");
      if (result.reason !== undefined) {
        process.stderr.write(`agent-mcp runs prune: ${result.reason}\n${left}`);
        return 1;
      }
      const pruned = result.runs + result.batches + result.previews;
      if (left) {
        process.stderr.write(`agent-mcp runs prune: pruned ${pruned} of ${result.total}\n${left}`);
        return 1;
      }
      process.stdout.write(`pruned ${result.runs} runs, ${result.batches} batches, ${result.previews} previews\n`);
      return 0;
    } catch {
      process.stderr.write("agent-mcp runs prune: could not read the run store\n");
      return 1;
    }
  }
  if (action === "news") {
    // A SessionStart hook must never break a session: any failure prints nothing.
    return news(rest).catch(() => 0);
  }
  if (action === "why") return runsWhy(rest);
  if (action === "cancel") return cancelCommand(rest);
  if (action === "pick" || action === "next") {
    // What routing would choose (#118), without starting anything.
    const { manager } = manage({ reconcileOnStart: false });
    let answer: Awaited<ReturnType<RunManager["routeNext"]>>;
    try {
      if (action === "next") {
        const [id] = parse(rest, {}, 1).positionals;
        if (!id) throw new UsageError("runs next needs a run id");
        answer = await manager.routeNext(id);
      } else {
        const text = { type: "string" } as const;
        const { values } = parse(rest, { backend: text, "work-class": text, domain: text, tier: text, role: text, kind: text });
        if (!values.backend || !values["work-class"]) throw new UsageError("runs pick needs --backend and --work-class");
        if (!(BACKENDS as readonly string[]).includes(values.backend)) throw new UsageError("--backend is not a backend");
        const { role, kind } = values;
        if (role !== undefined && !["manager", "reviewer", "worker", "explorer"].includes(role)) throw new UsageError("--role is not a role");
        if (kind !== undefined && !(KINDS as readonly string[]).includes(kind)) throw new UsageError("--kind is not a run kind");
        answer = await manager.routePick({
          backend: values.backend, work_class: values["work-class"], domain: values.domain, tier: values.tier,
          role: role as "worker" | undefined, kind: kind as "implement" | undefined,
        });
      }
    } catch (error) {
      if (!(error instanceof PolicyError)) throw error;
      process.stderr.write(`agent-mcp runs ${action}: ${error.reason}\n`);
      return 1;
    }
    print(answer);
    return "reason" in answer ? 1 : 0;
  }
  if (action === "label") {
    // The manager's verdict on a finished attempt, for route memory (#118).
    const { values, positionals: [id] } = parse(rest, { outcome: { type: "string" }, cause: { type: "string" } }, 1);
    if (!id) throw new UsageError("runs label needs a run id");
    if (!["pass", "model-fail", "brief-fail", "env-fail"].includes(values.outcome ?? "")) {
      throw new UsageError("--outcome must be pass, model-fail, brief-fail or env-fail");
    }
    try {
      print({ run_id: id, label: await manage({ reconcileOnStart: false }).manager.label(id, values.outcome as RouteOutcome, values.cause) });
      return 0;
    } catch (error) {
      if (!(error instanceof PolicyError)) throw error;
      process.stderr.write(`agent-mcp runs label: ${error.reason}\n`);
      return 1;
    }
  }
  if (action === "labels") {
    const [direction, file] = parse(rest, {}, 2).positionals;
    if (direction === "export" ? file !== undefined : direction !== "import" || !file) {
      throw new UsageError("runs labels takes export, or import <file|->");
    }
    try {
      const { routing } = loadConfig();
      if (!routing) throw new PolicyError("routing_unconfigured", "the config has no routing block");
      if (!file) process.stdout.write(await exportLabels(stateDir(), routing));
      else print(await importLabels(stateDir(), routing, (file === "-" ? process.stdin : createReadStream(file)).setEncoding("utf8"), Date.now()));
      return 0;
    } catch (error) {
      if (!(error instanceof PolicyError)) throw error;
      process.stderr.write(`agent-mcp runs labels: ${error.reason}\n`);
      return 1;
    }
  }
  if (action === "diff") {
    const [id] = parse(rest, {}, 1).positionals;
    if (!id) throw new UsageError("runs diff needs a run id");
    const diff = await manage({ reconcileOnStart: false }).manager.diffText(id);
    if (diff === undefined) {
      process.stderr.write("agent-mcp runs: no stored diff\n");
      return 1;
    }
    // A child wrote this text: a terminal must not act on it. printable() would escape tabs too, which every diff may hold.
    process.stdout.write(process.stdout.isTTY ? diff.split("\t").map(printable).join("\t") : diff);
    return 0;
  }
  if (action !== "show" && action !== "result") throw new UsageError("runs takes list, show, result, diff, cancel, label, labels, pick, next, news, report, prune or why");
  const { values, positionals: [id] } = parse(rest, action === "result" ? { full: { type: "boolean" } } : {}, 1);
  if (!id) throw new UsageError(`runs ${action} needs a run id`);
  if (action === "result") {
    // The answer text, on request: show leaves it out (#37). Same shape as the run_result tool.
    const { manager } = manage({ reconcileOnStart: false });
    const run = await manager.get(id);
    if (!run) {
      process.stderr.write("agent-mcp runs: no such run\n");
      return 1;
    }
    const result = await manager.result(id);
    if (result) {
      const whole = values.full && result.truncated ? await manager.finalText(id) : undefined;
      if (whole !== undefined) {
        result.final_text = whole;
        delete result.truncated;
        delete result.final;
      }
      print(resultWire(run, id, result));
      return 0;
    }
    const unfinished = (UNFINISHED as readonly string[]).includes(run.state);
    print({ run_id: id, state: run.state, reason: unfinished ? "not_finished" : "deadline_exceeded" });
    return unfinished ? 0 : 1;
  }
  const { manager } = manage({ reconcileOnStart: false });
  await manager.reconcile().catch(() => {});
  const run = await manager.get(id);
  if (!run) {
    process.stderr.write("agent-mcp runs: no such run\n");
    return 1;
  }
  // No answer text: it can quote the prompt.
  const result = await manager.result(id);
  print({ ...run, error: result?.error, usage: result?.usage, gate: result?.gate, changed_files: result?.changed_files, skills: result?.skills, log: result?.log });
  return 0;
}

async function configCommand([action, ...args]: string[]): Promise<number> {
  if (action === "show") {
    parse(args, {});
    print(redact(loadConfig()));
    return 0;
  }
  if (action === "preview") {
    const [path] = parse(args, {}, 1).positionals;
    if (!path) throw new UsageError("config preview needs a JSON patch file");
    let patch: unknown;
    try {
      patch = JSON.parse(await readFile(path, "utf8"));
    } catch {
      print({ reason: "invalid_patch" });
      return 1;
    }
    const result = await previewConfig(patch).catch(() => ({ reason: "internal_error" }));
    print(result);
    return result.reason ? 1 : 0;
  }
  if (action !== "apply") throw new UsageError("config takes show, preview or apply");
  const { values, positionals: [id] } = parse(args, { yes: { type: "boolean" } }, 1);
  if (!id) throw new UsageError("config apply needs a preview id");
  const prepared = await prepareConfigApply(id);
  if (prepared.reason) throw new Error(prepared.reason);
  const { change, loosening, target } = prepared;
  const summary = [
    change.diff || "No visible changes in the redacted diff.",
    ...(loosening.length ? looseningLines(loosening) : ["Loosening: none"]),
  ].join("\n");
  process.stdout.write(printable(summary) + "\n");
  if (await isManaged(target, change.before)) throw new Error("managed");
  if (values.yes && loosening.length) throw new Error("--yes cannot confirm loosening changes");
  if (!values.yes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("confirmation requires a TTY on stdin and stdout");
    for (const line of prepared.confirmationLines) process.stdout.write(line + "\n");
    const code = loosening.length ? randomBytes(3).toString("hex") : undefined;
    const lines = createInterface({ input: process.stdin });
    try {
      process.stdout.write(code ? `Type ${code} to apply this preview: ` : "Apply this preview? [y/N] ");
      const { value } = await lines[Symbol.asyncIterator]().next();
      if (code ? value !== code : !/^y(es)?$/i.test(value?.trim() ?? "")) throw new Error("confirmation refused");
    } finally {
      lines.close();
    }
  }
  const result = await writeConfigPreview(prepared);
  if (result?.reason) throw new Error(result.reason);
  print(result);
  return 0;
}

async function worktreeCommand(args: string[]): Promise<number> {
  const [action, ...rest] = args;
  if (action !== "clean") throw new UsageError("worktree takes clean");
  const { values } = parse(rest, {
    "dry-run": { type: "boolean" }, confirm: { type: "string" }, "include-dirty": { type: "boolean" }, json: { type: "boolean" },
  });
  const confirm = values.confirm;
  if (confirm !== undefined && values["dry-run"]) throw new UsageError("--confirm and --dry-run can't be used together");
  // The token already says which trees are dirty: the flag belongs to the preview only (#182).
  if (confirm !== undefined && values["include-dirty"]) throw new UsageError("--include-dirty belongs to the preview, not --confirm");
  if (confirm !== undefined && values.json) throw new UsageError("--json belongs to the preview, not --confirm");
  const config = loadConfig();
  try {
    if (confirm === undefined) {
      const { entries, items } = await cleanWorktrees(
        { stateDir: stateDir(), config, includeDirty: values["include-dirty"], detail: values.json });
      if (values.json) {
        const token = items.length ? await saveCleanupToken(stateDir(), "worktree-clean", items) : null;
        process.stdout.write(jsonLine({ entries, token }));
        return 0;
      }
      for (const { path, outcome, why } of entries) {
        process.stdout.write(`${outcome} ${printable(path)}${why ? ` (${printable(why)})` : ""}\n`);
      }
      const recovering = items.filter((item) => item.kind === "recover").length;
      if (recovering) process.stdout.write(`would recover ${recovering} unfinished cleanups\n`);
      if (!recovering || recovering < items.length) {
        process.stdout.write(`would remove ${items.filter((item) => item.kind === "remove" || item.kind === "remove-dirty").length} worktrees\n`);
      }
      await printToken("worktree-clean", items, "worktree clean");
      return 0;
    }
    const used = await useCleanupToken(stateDir(), confirm, "worktree-clean");
    if ("reason" in used) {
      process.stderr.write(`agent-mcp worktree clean: ${used.reason}; nothing was removed\n`);
      return 1;
    }
    const total = used.token.items.filter((item) => item.kind !== "drop" && item.kind !== "recover").length;
    const result = await cleanConfirmed({ token: used.token.items, stateDir: stateDir(), config }).catch(() => undefined);
    if (!result) {
      process.stderr.write('cleanup stopped part-way; run "agent-mcp worktree clean" again to recover\n');
      return 1;
    }
    const left = [...result.leftClaims, ...result.leftLocks].map((path) => `left at ${printable(path)}\n`).join("");
    if (result.refused !== undefined) {
      process.stderr.write(`agent-mcp worktree clean: ${printable(result.refused)}; nothing was removed\n${left}`);
      return 1;
    }
    for (const journal of result.recovered ?? []) process.stdout.write(`recovered ${printable(journal)}\n`);
    for (const note of result.recoveryNotes ?? []) process.stdout.write(`${printable(note)}\n`);
    for (const { path, branchKept, patches } of result.removed) {
      process.stdout.write(`removed ${printable(path)}${patches ? ` (work saved in ${printable(patches)})` : ""}${branchKept ? " (branch kept)" : ""}\n`);
    }
    for (const path of result.dropped) process.stdout.write(`dropped ${printable(path)}\n`);
    if (result.failures.length || left) {
      const failed = result.failures.map(({ path, reason }) => `${printable(path)}: ${printable(reason)}\n`).join("");
      if (total || !result.recovered) process.stderr.write(`agent-mcp worktree clean: removed ${result.removed.length} of ${total}\n`);
      process.stderr.write(failed + left);
      return 1;
    }
    if (total || !result.recovered) process.stdout.write(`removed ${result.removed.length} worktrees\n`);
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    process.stderr.write("agent-mcp worktree clean: could not read the worktree records\n");
    return 1;
  }
}

/** `agent-mcp project check [dir]`: why a repository's .agent-mcp.json refuses runs, for the owner's terminal (#38). */
async function projectCommand(args: string[]): Promise<number> {
  const { positionals } = parse(args, {}, 2);
  if (positionals[0] !== "check") throw new UsageError("usage: agent-mcp project check [dir]");
  const dir = await realpath(positionals[1] ?? process.cwd()).catch(() => {
    throw new UsageError("the directory does not exist");
  });
  // A file path would make git fail and read as "not in a git work tree".
  if (!(await stat(dir)).isDirectory()) throw new UsageError("project check takes a directory");
  const config = loadConfig();
  const found = await inspectProject(dir, config);
  const out = (line: string) => process.stdout.write(`${line}\n`);
  if (!found) {
    out("not in a git work tree: no project policy applies");
    return 0;
  }
  if (found.state === "absent") {
    out("no .agent-mcp.json: the owner's policy applies");
    return 0;
  }
  if (found.state === "invalid") {
    out(".agent-mcp.json is invalid; every run in this repository is refused (project_policy_invalid):");
    for (const problem of found.problems) out(`  ${problem}`);
    return 1;
  }
  const { policy, backends } = found.effective;
  const disabled = Object.keys(backends).filter((id) => backends[id]?.enabled === false);
  out(".agent-mcp.json is valid; in force for runs in this repository:");
  out(`  max_timeout_s ${policy.max_timeout_s} (default ${policy.default_timeout_s})`);
  out(`  max_depth ${policy.max_depth}`);
  out(`  max_concurrent_runs ${found.cap ?? "-"} for this project, ${policy.max_concurrent_runs} overall`);
  // Repository text: escaped before it reaches the terminal.
  const list = (values: string[]) => values.map(displayText).join(", ") || "-";
  out(`  protected_branches ${list(policy.protected_branches)}`);
  out(`  protected_paths ${list(policy.protected_paths)}`);
  out(`  disabled backends ${list(disabled)}`);
  return 0;
}

export const commands: Record<string, (args: string[]) => Promise<number>> = {
  project: projectCommand,
  doctor: doctorCommand, install: installCommand, config: configCommand, run: runCommand, runs: runsCommand,
  worktree: worktreeCommand,
};
