import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeAdapter, claudeDenial, leanParts } from "../src/backends/claude.ts";
import { UnsupportedError, type RunEvent, type RunHandle, type RunSpec } from "../src/backends/types.ts";
import { configSchema } from "../src/config.ts";
import { capFor, git } from "../src/policy.ts";
import { fakeBackend } from "./fake-adapter.ts";
import { fakeGit } from "./fake-git.ts";

const ndjson = <T>(text: string): T[] => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const recorded = ndjson<any>(readFileSync(new URL("fixtures/claude/strict-mcp-interrupt.ndjson", import.meta.url), "utf8"));
/** The first recorded turn only. */
const ask = recorded.slice(0, recorded.findIndex((line, i) => i > 0 && line.note?.send));
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const init = (extra: object = {}) => ({ type: "system", subtype: "init", session_id: "s", permissionMode: "plan", ...extra });
const answer = (result: string, extra: object = {}) =>
  ({ type: "result", subtype: "success", is_error: false, result, session_id: "s", ...extra });

async function harness(
  t: TestContext,
  records: object[] = ask,
  { fakeFlags = [], policy = {} }: { fakeFlags?: string[]; policy?: object } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-claude-"));
  const handles: RunHandle[] = [];
  t.after(async () => {
    await Promise.all(handles.map((handle) => handle.cancel()));
    await rm(cwd, { force: true, recursive: true });
  });
  const binary = join(cwd, "claude");
  const trace = join(cwd, "fixture.ndjson");
  await writeFile(trace, records.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const args = ["--capture", cwd, "--claude", trace, ...fakeFlags];
  const seen = quote(join(cwd, "mcp-seen"));
  const mcp = quote(join(cwd, "mcp.json"));
  await writeFile(binary, `#!/bin/sh\n[ -f ${mcp} ] && { cat ${mcp} > ${seen}; stat -c %a ${mcp} > ${seen}-mode; }\nexport FAKE_BACKEND_ARGS=${quote(JSON.stringify(args))}\nexec ${quote(process.execPath)} ${quote(fakeBackend)} "$@"\n`,
    { mode: 0o700 });
  const config = configSchema.parse({ backends: { claude: { binary } }, policy });
  const adapter = claudeAdapter(config);
  const spec: RunSpec = {
    kind: "ask", cwd, runDir: cwd, prompt: "Test prompt", model: "haiku", permission_mode: "plan",
    timeout_s: 7, env: { PATH: process.env.PATH ?? "", HOME: cwd, AGENT_MCP_DEPTH: "1" }, child_mcp: [], depth: 1,
  };
  const events: RunEvent[] = [];
  const read = (name: string) => readFile(join(cwd, name), "utf8");
  return {
    adapter, spec, cwd, events, read,
    exists: (name: string) => existsSync(join(cwd, name)),
    async runs() { return ndjson<string[]>(await read("argv.ndjson")); },
    async input() { return ndjson<any>(await read("stdin.ndjson")); },
    async start(overrides: Partial<RunSpec> = {}, event?: (event: RunEvent) => void) {
      const handle = await adapter.start({ ...spec, ...overrides }, (value) => {
        events.push(value);
        event?.(value);
      });
      handles.push(handle);
      return handle;
    },
  };
}
const uuidShape = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** `seen` resolves at the first event that matches; `on` is the event callback. */
function gate(match: (event: RunEvent) => boolean) {
  let open!: () => void;
  const seen = new Promise<void>((resolve) => { open = resolve; });
  return { seen, on: (event: RunEvent) => { if (match(event)) open(); } };
}
const isInit = (event: RunEvent) => event.type === "status";
const used = { usage: { input_tokens: 1, output_tokens: 1 } };
const isUsage = (event: RunEvent) => event.type === "usage";
const warnings = (events: RunEvent[]) => events.flatMap((event) => event.type === "warning" ? [event.text] : []);
const valueOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];
const valuesOf = (argv: string[], flag: string) => argv.filter((_, at) => argv[at - 1] === flag);

const readTools = "Bash,Read,Glob,Grep,ToolSearch";
const writeTools = "Bash,Read,Edit,Write,Glob,Grep,ToolSearch,LSP";

test("a record Claude's handler cannot take fails the run, and its MCP file is still deleted (#224)", { timeout: 20_000 }, async (t) => {
  for (const type of ["status", "usage"] as const) {
    const fake = await harness(t, [init(), answer("done", used)]);
    let thrown = false;
    const handle = await fake.start({}, (event) => {
      if (event.type !== type || thrown) return;
      thrown = true;
      throw new Error("SENTINEL transient");
    });
    const outcome = await handle.done;
    assert.deepEqual([outcome.status, outcome.error, outcome.diagnostic, outcome.session_id],
      ["failed", "backend_event_unhandled", "Error: SENTINEL transient", "s"], type);
    assert.equal(fake.events.filter((event) => event.type === "error" && event.text === "backend_event_unhandled").length, 1, type);
    assert.ok(!JSON.stringify(fake.events).includes("SENTINEL"), type);
    assert.equal(fake.exists("mcp.json"), false, type);
  }
});

test("Claude lean defaults follow the run kind", () => {
  for (const kind of ["implement", "review", "ask"] as const) {
    const flags = ["--exclude-dynamic-system-prompt-sections", "--tools", kind === "implement" ? writeTools : readTools];
    if (kind !== "implement") flags.push("--disable-slash-commands");
    assert.deepEqual(leanParts(kind), {
      flags, env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false", SLASH_COMMAND_TOOL_CHAR_BUDGET: "1500" },
      settings: { disableClaudeAiConnectors: true },
    });
  }
});

test("Claude filters write tools on read-only runs, including empty selections", () => {
  for (const kind of ["ask", "review"] as const) {
    for (const [tools, expected] of [
      [["Read", "Edit", "Write", "NotebookEdit"], "Read"], [["Edit"], ""], [false, readTools],
    ] satisfies [string[] | false, string][]) {
      assert.equal(valueOf(leanParts(kind, { tools }).flags, "--tools"), expected);
    }
  }
  assert.ok(!leanParts("implement", { tools: false }).flags.includes("--tools"));
});

test("Claude review can override each lean setting", () => {
  const connectors = leanParts("review", { connectors: true });
  assert.deepEqual(connectors.settings, {});
  assert.deepEqual(connectors.env, { SLASH_COMMAND_TOOL_CHAR_BUDGET: "1500" });
  assert.deepEqual(leanParts("review", { skill_budget: 0 }).env, {
    ENABLE_CLAUDEAI_MCP_SERVERS: "false", SLASH_COMMAND_TOOL_CHAR_BUDGET: undefined,
  });
  assert.ok(!leanParts("review", { exclude_dynamic: false }).flags.includes("--exclude-dynamic-system-prompt-sections"));
  assert.ok(!leanParts("review", { slash_commands: true }).flags.includes("--disable-slash-commands"));
});

test("Claude removes an inherited skill budget from the child environment", async (t) => {
  const fake = await harness(t);
  const env = { ...fake.spec.env, SLASH_COMMAND_TOOL_CHAR_BUDGET: "4321" };
  await (await fake.start({ env, lean: { skill_budget: 0 } })).done;
  const names: string[] = JSON.parse(await fake.read("env.json"));
  assert.ok(!names.includes("SLASH_COMMAND_TOOL_CHAR_BUDGET"));
  assert.ok(names.includes("ENABLE_CLAUDEAI_MCP_SERVERS"));
});

test("Claude ask maps argv and stdin, writes private files and closes stdin", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const handle = await fake.start({ instructions: "Answer only.", effort: "low" });
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.exit_code, 0);
  assert.match(result.final_text, /^None\./);
  assert.equal(result.session_id, "145e1e13-24b4-4c40-b143-70865e9f8f0b");
  assert.equal(handle.sessionId(), result.session_id);
  assert.deepEqual(result.usage, { input_tokens: 38010, output_tokens: 288, total_tokens: 38298, cached_input_tokens: 11848 });
  assert.equal(await fake.read("eof"), "stdin closed\n");
  const [{ uuid, ...prompt }, ...rest] = await fake.input();
  assert.deepEqual([prompt, ...rest], [{ type: "user", message: { role: "user", content: "Test prompt" } }]);
  assert.match(uuid, uuidShape);
  assert.deepEqual((await fake.runs())[0], [
    "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--model", "claude-haiku-5-5",
    "--permission-mode", "plan", "--settings", join(fake.cwd, "settings.json"), "--replay-user-messages",
    "--setting-sources", "user", "--add-dir", await realpath(fake.cwd), "--strict-mcp-config", "--mcp-config", join(fake.cwd, "mcp.json"), "--effort", "low",
    "--append-system-prompt", "Answer only.", "--system-prompt-snapshot", "off",
    "--exclude-dynamic-system-prompt-sections", "--tools", readTools, "--disable-slash-commands",
  ]);
  assert.equal((await stat(join(fake.cwd, "settings.json"))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await fake.read("settings.json")), { disableClaudeAiConnectors: true });
  assert.deepEqual(JSON.parse(await fake.read("mcp-seen")), { mcpServers: {} });
  assert.equal(await fake.read("mcp-seen-mode"), "600\n");
  assert.ok(!fake.exists("mcp.json"));
  for (const type of ["status", "message_delta", "usage"]) assert.ok(fake.events.some((event) => event.type === type));
  await assert.rejects(handle.send("late", "follow_up"), /not accepting input/);
});

test("Claude forks a session and reports only the new id", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [init({ session_id: "new" }), answer("ok", { session_id: "new" })]);
  assert.equal(fake.adapter.capabilities().fork, true);
  const handle = await fake.start({ resume_session: "source", fork: true });
  assert.equal(handle.sessionId(), undefined);
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.session_id, "new");
  assert.equal(handle.sessionId(), "new");
  assert.deepEqual((await fake.runs())[0].slice(-3), ["--resume", "source", "--fork-session"]);
  await (await fake.start({ resume_session: "source" })).done;
  assert.ok(!(await fake.runs())[1].includes("--fork-session"));

  // An init or a result naming the source means nothing was copied.
  for (const records of [[init({ session_id: "source" }), answer("ok", { session_id: "source" })], [answer("ok", { session_id: "source" })]]) {
    const same = await harness(t, records);
    const run = await same.start({ resume_session: "source", fork: true });
    const failed = await run.done;
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "claude did not fork the session");
    assert.equal(failed.session_id, undefined);
    assert.equal(run.sessionId(), undefined);
    assert.ok(!same.events.some((event) => event.type === "status"));
  }

  const nameless = await harness(t, [init({ session_id: undefined }), answer("ok", { session_id: undefined })]);
  const unnamed = await (await nameless.start({ resume_session: "source", fork: true })).done;
  assert.deepEqual([unnamed.status, unnamed.error], ["failed", "claude did not fork the session"]);

  const dead = await harness(t, [{ note: { exit: 1, now: true } }]);
  const run = await dead.start({ resume_session: "source", fork: true });
  const died = await run.done;
  assert.equal(died.status, "failed");
  assert.equal(died.session_id, undefined);
  assert.equal(run.sessionId(), undefined);
});

test("Claude applies the capped permission mode to every kind and to resume", { timeout: 10_000 }, async (t) => {
  const fake = await harness(t);
  const role = { permission_mode: "acceptEdits" };
  for (const [kind, resume, expected] of [
    ["review", undefined, "plan"], ["ask", undefined, "plan"], ["implement", undefined, "acceptEdits"],
    ["review", "written-session", "plan"],
  ] as const) {
    await (await fake.start({ kind, ...capFor(kind, "claude", role), resume_session: resume, instructions: "Role." })).done;
    const argv = (await fake.runs()).at(-1)!;
    assert.equal(valueOf(argv, "--permission-mode"), expected);
    assert.equal(valueOf(argv, "--append-system-prompt"), "Role.");
    assert.ok(argv.includes("--strict-mcp-config"));
    assert.ok(!argv.includes("--bare"));
    assert.equal(argv.includes("--resume"), Boolean(resume));
    assert.equal(argv.includes("--disable-slash-commands"), kind !== "implement");
    assert.equal(valueOf(argv, "--tools"), kind === "implement" ? writeTools : readTools);
    if (resume) {
      assert.deepEqual(argv.slice(-2), ["--resume", resume]);
      assert.equal(valueOf(argv, "--tools"), valueOf((await fake.runs())[0], "--tools"));
    }
  }
  await (await fake.start({ kind: "review", review_target: "base:main", child_mcp: "inherit" })).done;
  const argv = (await fake.runs()).at(-1)!;
  assert.ok(!argv.includes("--strict-mcp-config") && !argv.includes("--mcp-config"));
  assert.equal((await fake.input()).at(-1).message.content, "Review target: base:main\n\nTest prompt");
});

test("Claude adds the guard hook only for configured executable guards", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, ask, { policy: { required_guards: { claude: [
    { path: "/opt/it's/guard", kind: "executable" }, { path: "/opt/hooks.json", kind: "file" },
  ] } } });
  await (await fake.start()).done;
  assert.deepEqual(JSON.parse(await fake.read("settings.json")), { disableClaudeAiConnectors: true, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [
    { type: "command", command: "'/opt/it'\\''s/guard'", timeout: 5, onFailure: "block" },
  ] }] } });
});

test("Claude denies Read and Edit on each credential path in absolute // form, keeping the guard hook (#88, #107)",
  { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, ask, { policy: { required_guards: { claude: [{ path: "/opt/guard", kind: "executable" }] } } });
  await (await fake.start({ credential_paths: ["/tmp/cred", "/home/u/.claude.json"] })).done;
  // A Read deny also blocks Edit and Write; Edit covers NotebookEdit; Write(path) rules match nothing (#107).
  const deny = ["Read(//tmp/cred)", "Edit(//tmp/cred)", "Read(//home/u/.claude.json)", "Edit(//home/u/.claude.json)"];
  assert.deepEqual(JSON.parse(await fake.read("settings.json")), {
    disableClaudeAiConnectors: true,
    permissions: { deny },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "'/opt/guard'", timeout: 5, onFailure: "block" }] }] },
  });
  // The default list names Claude's credential files, never ~/.claude itself, which the CLI needs.
  const home = "/home/u";
  const defaults = configSchema.parse({}).policy.credential_paths.map((path) => path.replace(/^~/, home));
  await (await fake.start({ credential_paths: defaults })).done;
  const rules: string[] = JSON.parse(await fake.read("settings.json")).permissions.deny;
  assert.equal(fake.adapter.capabilities().credential_paths, "partial");
  assert.deepEqual(rules, defaults.flatMap((path) => [`Read(/${path})`, `Edit(/${path})`]));
  assert.equal(rules.length, 31 * 2);
  assert.ok(!rules.some((rule) => /\(\/\/home\/u\/\.claude(\/\*\*)?\)$/.test(rule)));
});

test("Claude deny rules escape brackets, and a path no rule can name refuses the run", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  await (await fake.start({ credential_paths: ["/srv/a[b", "/srv/[c]", "/srv/a(b)*?"], skill_dirs: ["/skills/[d]"] })).done;
  assert.deepEqual(JSON.parse(await fake.read("settings.json")).permissions, {
    allow: ["Read(//skills/\\[d\\])", "Read(//skills/\\[d\\]/**)"],
    deny: [
      "Read(//srv/a\\[b)", "Edit(//srv/a\\[b)", "Read(//srv/\\[c\\])", "Edit(//srv/\\[c\\])",
      "Read(//srv/a(b)*?)", "Edit(//srv/a(b)*?)", "Edit(//skills/\\[d\\])",
    ],
  });
  // With tool rules the settings travel as an argument instead of a file.
  const tools = { local: { allow: ["read"] } };
  for (const path of ["/srv/a\\b", "/srv/a\nb", "/srv/a "]) {
    for (const spec of [{ credential_paths: [path] }, { skill_dirs: [path] }, { credential_paths: [path], child_mcp_tools: tools }]) {
      await assert.rejects(fake.start(spec), { message: "a credential or skill path cannot be written as a Claude rule" },
        JSON.stringify(spec));
    }
  }
  assert.equal((await fake.runs()).length, 1, "a refused run was spawned");
});

test("Claude may read assigned skill directories but never edit them, beside credential denials", async (t) => {
  const fake = await harness(t);
  await (await fake.start({ skill_dirs: ["/skills/a", "/skills/b"], credential_paths: ["/tmp/cred"] })).done;
  assert.deepEqual(JSON.parse(await fake.read("settings.json")).permissions, {
    allow: ["Read(//skills/a)", "Read(//skills/a/**)", "Read(//skills/b)", "Read(//skills/b/**)"],
    deny: ["Read(//tmp/cred)", "Edit(//tmp/cred)", "Edit(//skills/a)", "Edit(//skills/b)"],
  });
  const [argv] = await fake.runs();
  assert.deepEqual(valuesOf(argv, "--add-dir"), [await realpath(fake.cwd)]);
});

const sentinel = "SENTINEL-account@example.invalid";
const server = (arg: string) => ({ type: "stdio", command: "/bin/server", args: ["-c", arg], env: { TOKEN: "t" } });
async function claudeJson(directory: string, cwd: string, value: { mcpServers?: object; local?: object }) {
  await writeFile(join(directory, ".claude.json"), JSON.stringify({
    oauthAccount: { emailAddress: sentinel },
    mcpServers: value.mcpServers,
    projects: { [await realpath(cwd)]: { mcpServers: value.local, history: [sentinel] }, "/elsewhere": { mcpServers: { other: {} } } },
  }));
}

test("Claude copies only the allowlisted definitions, local over user scope", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  await claudeJson(fake.cwd, fake.cwd, {
    mcpServers: { user: server("a b; c"), both: server("user"), unlisted: server(sentinel) },
    local: { both: server("local") },
  });
  const handle = await fake.start({ child_mcp: ["user", "both"] });
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.deepEqual(JSON.parse(await fake.read("mcp-seen")), { mcpServers: { user: server("a b; c"), both: server("local") } });
  assert.equal(await fake.read("mcp-seen-mode"), "600\n");
  assert.ok(!fake.exists("mcp.json"));
  for (const text of [await fake.read("mcp-seen"), await fake.read("argv.ndjson"), JSON.stringify([fake.events, result])]) {
    assert.ok(!text.includes(sentinel) && !text.includes("oauthAccount"));
  }
  assert.ok(!(await fake.read("argv.ndjson")).includes("/bin/server"));
});

test("Claude's local scope is looked up under the main checkout in git, and under the exact folder outside it", { timeout: 30_000 }, async (t) => {
  const fake = await harness(t);
  const root = await realpath(fake.cwd);
  const at = (...parts: string[]) => join(root, ...parts);
  const commit = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "a"];
  await git(root, ["init", "-q", "main"]);
  await git(at("main"), commit);
  await git(at("main"), ["worktree", "add", "-q", at("linked"), "-b", "linked"]);
  await git(root, ["clone", "-q", "--bare", "main", "bare.git"]);
  await git(at("main"), ["--git-dir", at("bare.git"), "worktree", "add", "-q", at("bare-linked"), "-b", "bare-linked"]);
  await mkdir(at("store"));
  await git(root, ["init", "-q", "--separate-git-dir", at("store", ".git"), "separate"]);
  for (const folder of ["main/sub", "linked/sub", "bare-linked/sub", "separate/sub", "plain/sub"]) await mkdir(at(folder), { recursive: true });

  // Each folder's own entry is one Claude Code 2.1.358 does not use there.
  const cases: [cwd: string, key: string, unused: string[]][] = [
    ["main", "main", []],
    ["main/sub", "main", ["main/sub"]],
    ["linked", "main", ["linked"]],
    ["linked/sub", "main", ["linked", "linked/sub"]],
    ["bare-linked/sub", "bare.git", ["bare-linked", "bare-linked/sub"]],
    ["separate/sub", "separate", ["store", "store/.git", "separate/sub"]],
    ["plain/sub", "plain/sub", ["plain"]],
  ];
  for (const [cwd, key, unused] of cases) {
    const entry = (name: string) => ({ mcpServers: { db: server(name) } });
    await writeFile(at(".claude.json"), JSON.stringify({
      ...entry("user"),
      projects: Object.fromEntries([...unused.map((name) => [at(name), entry("unused")]), [at(key), entry("local")]]),
    }));
    assert.equal((await (await fake.start({ cwd: at(cwd), child_mcp: ["db"] })).done).status, "succeeded", cwd);
    assert.deepEqual(JSON.parse(await fake.read("mcp-seen")), { mcpServers: { db: server("local") } }, cwd);
  }

  await writeFile(at(".claude.json"), JSON.stringify({ projects: { [at("plain")]: { mcpServers: { db: server("parent") } } } }));
  await assert.rejects(fake.start({ cwd: at("plain/sub"), child_mcp: ["db"] }), /the allowlist cannot be enforced/);
});

const claudeMdVar = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD";

test("Claude loads no project settings but keeps CLAUDE.md, unless the role opts in", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  for (const kind of ["ask", "review", "implement"] as const) {
    await (await fake.start({ kind })).done;
    const argv = (await fake.runs()).at(-1)!;
    assert.deepEqual(valuesOf(argv, "--setting-sources"), ["user"], kind);
    assert.deepEqual(valuesOf(argv, "--add-dir"), [await realpath(fake.cwd)], kind);
    // --add-dir takes every word up to the next flag.
    assert.match(argv[argv.lastIndexOf("--add-dir") + 2], /^--/, kind);
    assert.ok(JSON.parse(await fake.read("env.json")).includes(claudeMdVar), kind);

    await (await fake.start({ kind, project_settings: true })).done;
    const opted = (await fake.runs()).at(-1)!;
    assert.ok(!opted.includes("--setting-sources") && !opted.includes("--add-dir"), kind);
    assert.ok(!JSON.parse(await fake.read("env.json")).includes(claudeMdVar), kind);
  }
  assert.deepEqual(warnings(fake.events), []);
});

test("Claude below the checkout's top: a read-only run adds the folders above it, an implement run only warns", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const top = join(await realpath(fake.cwd), "repo");
  const cwd = join(top, "a", "b");
  await mkdir(cwd, { recursive: true });
  await git(top, ["init", "-q"]);
  const folders = async (overrides: Partial<RunSpec>) => {
    fake.events.length = 0;
    await (await fake.start({ cwd, ...overrides })).done;
    return valuesOf((await fake.runs()).at(-1)!, "--add-dir");
  };
  for (const kind of ["ask", "review"] as const) {
    assert.deepEqual(await folders({ kind }), [top, join(top, "a"), cwd], kind);
    assert.deepEqual(warnings(fake.events), [], kind);
  }
  assert.deepEqual(await folders({ kind: "implement" }), [cwd]);
  assert.deepEqual(warnings(fake.events), ["CLAUDE.md files above the run's folder are not loaded"]);
  assert.deepEqual(await folders({ kind: "implement", cwd: top }), [top]);
  assert.deepEqual(warnings(fake.events), []);
  assert.deepEqual(await folders({ kind: "implement", project_settings: true }), []);
  assert.deepEqual(warnings(fake.events), []);

  // A git config that puts the work tree somewhere else adds nothing but the run's folder.
  await git(top, ["config", "core.worktree", await realpath(tmpdir()) + "/elsewhere"]);
  assert.deepEqual(await folders({ kind: "ask" }), [cwd]);
});

test("Claude with child_mcp inherit gets every local-scope server, which user-only sources would drop", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const start = async (overrides: Partial<RunSpec> = {}) => {
    await rm(join(fake.cwd, "mcp-seen"), { force: true });
    assert.equal((await (await fake.start({ child_mcp: "inherit", ...overrides })).done).status, "succeeded");
    assert.ok(!fake.exists("mcp.json"));
    const argv = (await fake.runs()).at(-1)!;
    assert.ok(!argv.includes("--strict-mcp-config"));
    return valuesOf(argv, "--mcp-config");
  };
  assert.deepEqual(await start(), [], "no .claude.json");
  await claudeJson(fake.cwd, fake.cwd, { mcpServers: { user: server("u") } });
  assert.deepEqual(await start(), [], "no local servers");

  const local = { one: server("1"), two: server("2") };
  await claudeJson(fake.cwd, fake.cwd, { mcpServers: { user: server("u") }, local });
  assert.deepEqual(await start(), [join(fake.cwd, "mcp.json")]);
  assert.deepEqual(JSON.parse(await fake.read("mcp-seen")), { mcpServers: local });
  assert.equal(await fake.read("mcp-seen-mode"), "600\n");
  assert.deepEqual(await start({ project_settings: true }), [], "Claude loads local scope itself");

  const broken = claudeAdapter(configSchema.parse({ backends: { claude: { binary: join(fake.cwd, "missing") } } }));
  await assert.rejects(broken.start({ ...fake.spec, child_mcp: "inherit" }, () => {}));
  assert.ok(!fake.exists("mcp.json"));

  await writeFile(join(fake.cwd, ".claude.json"), `{"oauthAccount": "${sentinel}`);
  await assert.rejects(fake.start({ child_mcp: "inherit" }),
    { message: "Claude MCP server definitions cannot be read; the allowlist cannot be enforced" });
});

test("Claude reads CLAUDE_CONFIG_DIR instead of HOME when it is set", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const directory = join(fake.cwd, "config");
  await mkdir(directory);
  await claudeJson(fake.cwd, fake.cwd, { mcpServers: { named: server("home") } });
  await claudeJson(directory, fake.cwd, { mcpServers: { named: server("dir") } });
  await (await fake.start({ child_mcp: ["named"], env: { ...fake.spec.env, CLAUDE_CONFIG_DIR: directory } })).done;
  assert.deepEqual(JSON.parse(await fake.read("mcp-seen")), { mcpServers: { named: server("dir") } });
});

test("Claude's servers come from the folder Claude itself takes for link/.. (#246)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const [real, text] = [join(fake.cwd, "real"), join(fake.cwd, "text")];
  await mkdir(join(real, "sub"), { recursive: true });
  await mkdir(text);
  await symlink(join(real, "sub"), join(text, "link"));
  await claudeJson(real, fake.cwd, { mcpServers: { named: server("real") } });
  await claudeJson(text, fake.cwd, { mcpServers: { named: server("text") } });
  // Claude 2.1.358 lists the servers of `text` for this path: it drops `link/..` before the link is followed.
  await (await fake.start({ child_mcp: ["named"], env: { ...fake.spec.env, CLAUDE_CONFIG_DIR: `${text}/link/..` } })).done;
  assert.deepEqual(JSON.parse(await fake.read("mcp-seen")), { mcpServers: { named: server("text") } });
});

test("Claude refuses a server outside user and local scope, before spawning", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  const refused = async (name: string) => {
    await assert.rejects(fake.start({ child_mcp: [name] }), (error: Error) => {
      assert.equal(error.message, "Claude MCP server definitions cannot be read; the allowlist cannot be enforced");
      return true;
    });
  };
  await refused("missing-file");
  await writeFile(join(fake.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { project: server("p") } }));
  await claudeJson(fake.cwd, fake.cwd, { mcpServers: { user: server("u") } });
  for (const name of ["project", "other", "constructor"]) await refused(name);
  for (const invalid of [null, "text", []]) {
    await claudeJson(fake.cwd, fake.cwd, { mcpServers: { user: server("u") }, local: { user: invalid } });
    await refused("user");
  }
  await writeFile(join(fake.cwd, ".claude.json"), `{"oauthAccount": "${sentinel}`);
  await refused("user");
  assert.ok(!fake.exists("spawns") && !fake.exists("mcp.json"));
});

test("Claude removes mcp.json after a failure, a cancel and a failed spawn", { timeout: 20_000 }, async (t) => {
  const failing = await harness(t, [init(), answer("no", { subtype: "error_max_turns", is_error: true })]);
  assert.equal((await (await failing.start()).done).status, "failed");
  assert.ok(failing.exists("mcp-seen") && !failing.exists("mcp.json"));

  const hanging = await harness(t, [init(), { note: { send: 1 } }, { note: { send: 2 } },
    answer("", { subtype: "error_during_execution", is_error: true })]);
  const handle = await hanging.start();
  await handle.cancel();
  assert.equal((await handle.done).status, "cancelled");
  assert.ok(!hanging.exists("mcp.json"));

  const broken = claudeAdapter(configSchema.parse({ backends: { claude: { binary: join(failing.cwd, "missing") } } }));
  await assert.rejects(broken.start(failing.spec, () => {}));
  assert.ok(!failing.exists("mcp.json"));
});

test("Claude returns structured output and warns when it is not JSON", { timeout: 10_000 }, async (t) => {
  const schema = { type: "object" };
  for (const [last, expected] of [
    [answer("prose", { structured_output: { b: 2 } }), { b: 2 }],
    [answer('{"a":1}'), { a: 1 }],
    [answer("prose"), undefined],
  ] as const) {
    const fake = await harness(t, [init(), last]);
    const result = await (await fake.start({ output_schema: schema })).done;
    assert.equal(result.status, "succeeded");
    assert.deepEqual(result.structured_output, expected);
    assert.equal(valueOf((await fake.runs())[0], "--json-schema"), JSON.stringify(schema));
    assert.equal(fake.events.some((event) => event.type === "warning"), expected === undefined);
  }
});

test("Claude maps tools and denials, and logs noise", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    init(),
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "no" }] } },
    answer("done", { permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "x" } }] }),
  ], { fakeFlags: ["--noise"] });
  const result = await (await fake.start()).done;
  assert.deepEqual(result.denied_actions, ["Bash"]);
  // #123: the denial is named by its logged call and carries the program, never the input.
  assert.deepEqual(fake.events.filter((event) => event.type === "permission_denied")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, ...event }) => event), [{ type: "permission_denied", name: "Bash", kind: "command", program: "x" }]);
  assert.deepEqual(fake.events.filter((event) => event.type === "tool_call" || event.type === "tool_result")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, ...event }) => event), [
    { type: "tool_call", name: "Bash", id: "t1" },
    { type: "tool_result", name: "Bash", id: "t1", ok: false },
  ]);
  assert.ok(fake.events.some((event) => event.type === "warning" && event.text === "ignored a non-JSON output line"));
  assert.ok(!JSON.stringify(fake.events).includes("warning: not JSON"));
});

test("Claude queues a follow-up until the result, and refuses steer without an echo", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, init(), answer("one"), { note: { send: 2 } }, init(), answer("two"),
  ]);
  const handle = await fake.start();
  await assert.rejects(handle.send("now", "steer"), UnsupportedError);
  await handle.send("again", "follow_up");
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.final_text, "two");
  assert.deepEqual((await fake.input()).map(({ message }) => message.content), ["Test prompt", "again"]);
});

test("Claude steers the turn at its next tool result", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { note: { echo: 0 } }, init(),
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
    { note: { send: 2 } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { note: { echo: 1 } }, answer("steered"),
  ]);
  const init1 = gate(isInit);
  const handle = await fake.start({}, init1.on);
  await init1.seen;
  await handle.send("stop at five", "steer");
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.final_text, "steered");
  const { uuid, ...steer } = (await fake.input())[1];
  assert.deepEqual(steer, { type: "user", message: { role: "user", content: "stop at five" }, priority: "next" });
  assert.match(uuid, uuidShape);
  // Neither echo is run output.
  assert.deepEqual(fake.events.map(({ type }) => type), ["status", "tool_call", "tool_result"]);
  assert.equal(fake.adapter.capabilities(fake.spec).steer, true);
  await assert.rejects(handle.send("too late", "steer"), /not accepting input/);
});

test("Claude runs a late steer as the next turn, before queued follow-ups", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { note: { echo: 0 } }, init(), { note: { send: 2 } }, answer("one", used),
    // The echo waits for the test, which first looks at stdin.
    { note: "SIGINT" }, { note: { echo: 1 } }, answer("two"), { note: { send: 3 } }, answer("three"), { note: { send: 4 } }, answer("four"),
  ]);
  const init1 = gate(isInit);
  const result1 = gate(isUsage);
  let handle!: RunHandle;
  let gap: Promise<void> | undefined;
  handle = await fake.start({}, (event) => {
    init1.on(event);
    result1.on(event);
    // Between the first result and the steer's echo the run is still busy.
    if (event.type === "usage") gap ??= handle.send("in the gap", "follow_up");
  });
  await init1.seen;
  await handle.send("before", "follow_up");
  await handle.send("steer", "steer");
  await result1.seen;
  // shortcut: absence is checked after a fixed wait, so a slow pipe could hide an early follow-up; gate on a
  // round trip through the fake if this ever passes wrongly.
  await sleep(300);
  assert.deepEqual((await fake.input()).map(({ message }) => message.content), ["Test prompt", "steer"]);
  process.kill(handle.pid!, "SIGINT");
  const result = await handle.done;
  await gap;
  assert.equal(result.status, "succeeded");
  // A follow-up written before the steer's turn would end the run one result early.
  assert.equal(result.final_text, "four");
  assert.deepEqual((await fake.input()).map(({ message }) => message.content),
    ["Test prompt", "steer", "before", "in the gap"]);
  assert.ok(!fake.events.some((event) => event.type === "warning"));
});

test("Claude drops an open steer on cancel and on a child that exits", { timeout: 20_000 }, async (t) => {
  const open = [{ note: { send: 1 } }, { note: { echo: 0 } }, init(), { note: { send: 2 } }, answer("one", used)];
  const interrupted = await harness(t, [
    ...open, { note: { send: 3 } }, answer("", { subtype: "error_during_execution", is_error: true }),
  ]);
  const result1 = gate(isUsage);
  const init1 = gate(isInit);
  const handle = await interrupted.start({}, (event) => { init1.on(event); result1.on(event); });
  await init1.seen;
  await handle.send("steer", "steer");
  await result1.seen;
  await handle.cancel();
  assert.equal((await handle.done).status, "cancelled");
  assert.equal((await interrupted.input()).at(-1).request.subtype, "interrupt");
  assert.deepEqual(warnings(interrupted.events), []);

  const gone = await harness(t, [...open, { note: { exit: 0, now: true } }]);
  const init2 = gate(isInit);
  const exiting = await gone.start({}, init2.on);
  await init2.seen;
  await exiting.send("steer", "steer");
  const result = await exiting.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.final_text, "one");
  assert.deepEqual(warnings(gone.events), ["Claude did not take a steer"]);

  const failing = await harness(t, [
    ...open.slice(0, -1), answer("", { subtype: "error_during_execution", is_error: true }),
  ]);
  const init3 = gate(isInit);
  const failed = await failing.start({}, init3.on);
  await init3.seen;
  await failed.send("steer", "steer");
  assert.equal((await failed.done).status, "failed");
  assert.deepEqual(warnings(failing.events), ["Claude did not take a steer"]);
});

test("Claude closes the run when a steer is never echoed", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { note: { echo: 0 } }, init(), { note: { send: 2 } }, answer("one", used),
  ]);
  const init1 = gate(isInit);
  const result1 = gate(isUsage);
  const handle = await fake.start({}, (event) => { init1.on(event); result1.on(event); });
  await init1.seen;
  await handle.send("steer", "steer");
  // Only the wait for the echo runs on the mocked clock.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await result1.seen;
  assert.equal(fake.exists("eof"), false);
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.final_text, "one");
  assert.deepEqual(warnings(fake.events), ["Claude did not take a steer"]);
});

test("Claude ends at once when cancelled in the wait for a steer's echo", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { note: { echo: 0 } }, init(), { note: { send: 2 } }, answer("one", used),
  ]);
  const init1 = gate(isInit);
  const result1 = gate(isUsage);
  const handle = await fake.start({}, (event) => { init1.on(event); result1.on(event); });
  await init1.seen;
  await handle.send("steer", "steer");
  await result1.seen;
  const from = Date.now();
  await handle.cancel();
  assert.ok(Date.now() - from < 2_000);
  assert.equal((await handle.done).status, "cancelled");
  assert.equal((await fake.input()).at(-1).request.subtype, "interrupt");
});

test("Claude ends the run at the echo timeout without writing a queued follow-up", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { note: { echo: 0 } }, init(), { note: { send: 2 } }, answer("one", used),
    // Reached only if the follow-up is written.
    { note: { send: 3 } }, answer("two"),
  ]);
  const init1 = gate(isInit);
  const result1 = gate(isUsage);
  const handle = await fake.start({}, (event) => { init1.on(event); result1.on(event); });
  await init1.seen;
  await handle.send("steer", "steer");
  await handle.send("after", "follow_up");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await result1.seen;
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  const result = await handle.done;
  assert.equal(result.status, "failed");
  assert.equal(result.error, "claude ended before a queued follow-up ran");
  assert.equal(result.final_text, "one");
  assert.deepEqual((await fake.input()).map(({ message }) => message.content), ["Test prompt", "steer"]);
  assert.deepEqual(warnings(fake.events), ["Claude did not take a steer"]);
});

test("Claude keeps one echo timer over two results", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { send: 1 } }, { note: { echo: 0 } }, init(), { note: { send: 2 } }, answer("one", used),
    { note: "SIGINT" }, answer("again", used),
  ]);
  const init1 = gate(isInit);
  const result1 = gate(isUsage);
  const result2 = gate((event) => event.type === "usage" && event.usage.total_tokens === 4);
  const handle = await fake.start({}, (event) => { init1.on(event); result1.on(event); result2.on(event); });
  await init1.seen;
  await handle.send("steer", "steer");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await result1.seen;
  t.mock.timers.tick(20_000);
  process.kill(handle.pid!, "SIGINT");
  await result2.seen;
  // A first timer left running would fire here, 40 s after the first result.
  t.mock.timers.tick(20_000);
  assert.deepEqual(warnings(fake.events), []);
  t.mock.timers.tick(10_000);
  t.mock.timers.reset();
  const result = await handle.done;
  assert.equal(result.status, "succeeded");
  assert.equal(result.final_text, "again");
  assert.deepEqual(warnings(fake.events), ["Claude did not take a steer"]);
});

test("Claude interrupts through the protocol and reports cancelled", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, recorded);
  let turns = 0;
  let counting!: () => void;
  const secondTurn = new Promise<void>((resolve) => { counting = resolve; });
  const handle = await fake.start({}, (event) => {
    if (event.type === "status" && ++turns === 2) counting();
  });
  await handle.send("Count.", "follow_up");
  await secondTurn;
  await handle.cancel();
  const result = await handle.done;
  assert.equal(result.status, "cancelled");
  assert.equal(result.exit_code, 1);
  assert.equal(result.error, undefined);
  // The interrupted turn's `usage` is all zeros; its figures are in `model_usage_since_last_result`.
  assert.deepEqual(result.usage, { input_tokens: 76376, output_tokens: 476, total_tokens: 76852, cached_input_tokens: 49856 });
  const { type, request } = (await fake.input()).at(-1);
  assert.deepEqual({ type, request }, { type: "control_request", request: { subtype: "interrupt" } });
});

test("Claude reports no usage for an interrupted turn without figures", { timeout: 10_000 }, async (t) => {
  const zeros = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const fake = await harness(t, [
    init(), { type: "result", subtype: "error_during_execution", is_error: true, usage: zeros },
  ]);
  const result = await (await fake.start()).done;
  assert.equal(result.usage, undefined);
  assert.equal(fake.events.filter(isUsage).length, 0);
});

test("Claude surfaces an unaccepted bypass and an unknown agent", { timeout: 10_000 }, async (t) => {
  const downgraded = await harness(t, [init({ permissionMode: "default" }), answer("ran anyway")]);
  const bypass = await (await downgraded.start({ kind: "implement", permission_mode: "bypassPermissions" })).done;
  assert.equal(bypass.status, "failed");
  assert.match(bypass.error!, /^owner_action: /);
  assert.equal(bypass.final_text, "");

  const refused = await harness(t, [
    { note: { stderr: 'user@example needs "skipDangerousModePermissionPrompt": true\n' } }, { note: { exit: 1, now: true } },
  ]);
  const exited = await (await refused.start({ kind: "implement", permission_mode: "bypassPermissions" })).done;
  assert.match(exited.error!, /^owner_action: [^@]*$/);

  const open = await harness(t, [{ note: { stderr: "skipDangerousModePermissionPrompt\n" } }, { note: "SIGINT" }]);
  const stopped = await (await open.start({ kind: "implement", permission_mode: "bypassPermissions" })).done;
  assert.equal(stopped.signal, "SIGTERM");
  assert.match(stopped.error!, /^owner_action: /);

  // The recorded init carries no `agents` list.
  const unlisted = await harness(t);
  const unverified = await (await unlisted.start({ agent: "known" })).done;
  assert.equal(unverified.status, "failed");
  assert.equal(unverified.error, "agent selection could not be verified");

  const fake = await harness(t, [init({ agents: ["known"] }), answer("ok")]);
  const unknown = await (await fake.start({ agent: "nope" })).done;
  assert.equal(unknown.error, "unknown claude agent: nope");
  assert.equal((await (await fake.start({ agent: "known" })).done).status, "succeeded");
  assert.equal(valueOf((await fake.runs()).at(-1)!, "--agent"), "known");
});

test("Claude keeps no raw stderr from a failed turn", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    { note: { stderr: "user@example secret\n" } }, init(),
    answer("API error", { subtype: "error_max_turns", is_error: true }), { note: { exit: 1 } },
  ]);
  const result = await (await fake.start()).done;
  assert.equal(result.status, "failed");
  assert.equal(result.error, "claude result: error_max_turns");
});

test("Claude never copies a non-JSON output line into events", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [init(), answer("ok")], { fakeFlags: ["--raw", "SENTINEL raw line"] });
  const result = await (await fake.start()).done;
  assert.equal(result.status, "succeeded");
  assert.ok(fake.events.some((event) => event.type === "warning" && event.text === "ignored a non-JSON output line"));
  assert.ok(!JSON.stringify([fake.events, result]).includes("SENTINEL"));
});

test("Claude fails a run that cannot remove mcp.json", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [init(), answer("ok")]);
  const runDir = join(fake.cwd, "run");
  await mkdir(runDir);
  try {
    const handle = await fake.start({ runDir });
    // Synchronous, so the directory is read-only before the child can finish.
    chmodSync(runDir, 0o500);
    const result = await handle.done;
    assert.equal(result.status, "failed");
    assert.equal(result.error, "cleanup_failed");
  } finally {
    chmodSync(runDir, 0o700);
  }
});

test("Claude probe reads the version; describe runs nothing", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  assert.deepEqual(await fake.adapter.probe(), { available: true, version: "2.1.332", auth: "unknown", problems: [] });
  const broken = claudeAdapter(configSchema.parse({ backends: { claude: { binary: join(fake.cwd, "missing") } } }));
  assert.deepEqual(await broken.probe(), { available: false, problems: ["Claude version check failed"] });
  assert.ok((await broken.describe()).modes.includes("plan"));
});

test("Claude classifies sign-in and quota failures from the assistant error field only (#89)", { timeout: 30_000 }, async (t) => {
  const signedOut = ndjson<any>(readFileSync(new URL("fixtures/claude/signed-out.ndjson", import.meta.url), "utf8"));
  const out = await (await (await harness(t, signedOut)).start()).done;
  assert.equal(out.status, "failed");
  assert.equal(out.failure, "auth_required");

  const assistant = (error: unknown) => ({ type: "assistant", error, message: { content: [{ type: "text", text: "x" }] } });
  for (const [error, failure] of [["rate_limit", "quota_exhausted"], ["billing_error", "quota_exhausted"],
    ["server_error", undefined], [{ type: "authentication_failed" }, undefined]] as const) {
    const fake = await harness(t, [init(), assistant(error), answer("x", { is_error: true }), { note: { exit: 1 } }]);
    // oxlint-disable-next-line typescript/no-base-to-string -- assertion label only
    assert.equal((await (await fake.start()).done).failure, failure, String(error));
  }

  // Free text that names a class is not a class.
  const text = await harness(t, [init(), answer("auth_required", { subtype: "error_during_execution", is_error: true }), { note: { exit: 1 } }]);
  assert.equal((await (await text.start()).done).failure, undefined);

  // A run that succeeds keeps no class, even after an assistant error.
  const ok = await harness(t, [init(), assistant("rate_limit"), answer("fine")]);
  const done = await (await ok.start()).done;
  assert.equal(done.status, "succeeded");
  assert.equal(done.failure, undefined);
});

test("Claude withholds a classified reply even when cleanup also fails, and only the last assistant error counts (#89)", { timeout: 30_000 }, async (t) => {
  const signedOut = ndjson<any>(readFileSync(new URL("fixtures/claude/signed-out.ndjson", import.meta.url), "utf8"));
  const fake = await harness(t, signedOut);
  // mcp.json becomes a directory, so removing it fails: cleanup_failed outranks the class, the reply is still withheld.
  const binary = join(fake.cwd, "claude");
  const script = readFileSync(binary, "utf8");
  const mcp = quote(join(fake.cwd, "mcp.json"));
  await writeFile(binary, script.replace("\nexport FAKE_BACKEND_ARGS", `\nrm -f ${mcp} && mkdir ${mcp}\nexport FAKE_BACKEND_ARGS`), { mode: 0o700 });
  t.after(() => rm(join(fake.cwd, "mcp.json"), { recursive: true, force: true }));
  const out = await (await fake.start()).done;
  assert.equal(out.status, "failed");
  assert.equal(out.error, "cleanup_failed");
  assert.equal(out.failure, undefined);
  assert.equal(out.final_text, "");
  assert.ok(!JSON.stringify(out).includes("SENTINEL_ACCOUNT"));

  const assistant = (error?: unknown) => ({ type: "assistant", ...(error !== undefined && { error }), message: { content: [{ type: "text", text: "x" }] } });
  const later = await harness(t, [init(), assistant("rate_limit"), assistant("server_error"), answer("x", { is_error: true }), { note: { exit: 1 } }]);
  assert.equal((await (await later.start()).done).failure, undefined);
  const last = await harness(t, [init(), assistant("server_error"), assistant("rate_limit"), answer("x", { is_error: true }), { note: { exit: 1 } }]);
  assert.equal((await (await last.start()).done).failure, "quota_exhausted");
});

test("Claude withholds a classified reply from a cancelled run too", { timeout: 20_000 }, async (t) => {
  const signedOut = ndjson<any>(readFileSync(new URL("fixtures/claude/signed-out.ndjson", import.meta.url), "utf8"));
  const fake = await harness(t, signedOut, { fakeFlags: ["--term-exit", "143"] });
  const text = gate((event) => event.type === "message_delta");
  const handle = await fake.start({}, text.on);
  await text.seen;
  await handle.cancel();
  const out = await handle.done;
  assert.equal(out.status, "cancelled");
  assert.equal(out.final_text, "");
  assert.equal(out.failure, undefined);
  assert.ok(!JSON.stringify(out).includes("SENTINEL_ACCOUNT"));
});

test("Claude names an API failure by its class and status only", { timeout: 30_000 }, async (t) => {
  const assistant = (error?: unknown, extra: object = {}) =>
    ({ type: "assistant", ...(error !== undefined && { error }), message: { content: [{ type: "text", text: "x" }] }, ...extra });
  const cases: [object[], unknown, string][] = [
    [[assistant("server_error")], 529, "claude api error: server_error 529"],
    [[assistant("server_error")], null, "claude api error: server_error"],
    [[assistant("Overloaded SENTINEL@example")], 529, "claude api error: 529"],
    [[assistant("Overloaded SENTINEL@example")], "529 SENTINEL", "claude result: success"],
    [[assistant({ type: "server_error" })], 200, "claude result: success"],
    // A later message without a class clears it; a subagent's message does not count.
    [[assistant("server_error"), assistant()], undefined, "claude result: success"],
    [[assistant("server_error"), assistant("unknown", { parent_tool_use_id: "t1" })], 500, "claude api error: server_error 500"],
    // A sign-in or quota class keeps its own path.
    [[assistant("rate_limit")], 429, "claude result: success"],
  ];
  for (const [messages, api_error_status, error] of cases) {
    const fake = await harness(t, [init(), ...messages, answer("x", { is_error: true, api_error_status }), { note: { exit: 1 } }]);
    const out = await (await fake.start()).done;
    assert.equal(out.error, error);
    assert.ok(!JSON.stringify([out, fake.events]).includes("SENTINEL"));
  }
});

test("Claude's own turn limit wins over a transient stderr match", { timeout: 20_000 }, async (t) => {
  for (const [subtype, error] of [["error_max_turns", "claude result: error_max_turns"], ["error_during_execution", "socket hang up"]]) {
    const fake = await harness(t, [
      { note: { stderr: "socket hang up\n" } }, init(), answer("", { subtype, is_error: true }), { note: { exit: 1 } },
    ], { policy: { transient_errors: ["socket hang up"] } });
    assert.equal((await (await fake.start()).done).error, error);
  }
});

test("Claude gets no subagent tool unless the role allows delegation; review and ask never (#106)", () => {
  const delegating = ["Read", "Task", "Agent"];
  for (const kind of ["review", "ask"] as const) {
    for (const allow of [false, true]) {
      const flags = leanParts(kind, { tools: delegating }, allow).flags;
      assert.equal(valueOf(flags, "--tools"), "Read");
      assert.ok(!flags.includes("--disallowedTools"));
    }
  }
  assert.equal(valueOf(leanParts("implement", { tools: delegating }).flags, "--tools"), "Read");
  assert.equal(valueOf(leanParts("implement", { tools: delegating }, true).flags, "--tools"), "Read,Task,Agent");
  const closed = leanParts("implement", { tools: false }).flags;
  assert.ok(!closed.includes("--tools"));
  assert.equal(valueOf(closed, "--disallowedTools"), "Task,Agent");
  const open = leanParts("implement", { tools: false }, true).flags;
  assert.ok(!open.includes("--tools") && !open.includes("--disallowedTools"));
});

test("Claude appends a command gate after Bash and records only matching hook denials (#114)", async (t) => {
  const pairs = [
    ["a", "write", "a/write", true, "NONCE"],
    ["a", "write", "a/write", true, "wrong"],
    ["a", "read", "a/read", true, "NONCE"],
    ["a__b", "c", "", true, "NONCE"],
    ["a", "write", "a/write", false, "NONCE"],
    ["a", "write", "a/write_more", true, "NONCE"],
    // Claude 2.1.346's own wrapping of the hook's stderr.
    ["a", "write", "a/write", true, "NONCE", "PreToolUse:mcp__a__write hook error: ['node' 'cli.js' 'tool-gate' 'e30' 'NONCE']: "],
    ["a", "write", "a/write", true, "NONCE", "tool said: "],
  ] as const;
  const records = pairs.flatMap(([server, tool, label, is_error, token, prefix = ""], i) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id: String(i), name: `mcp__${server}__${tool}` }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: String(i), is_error,
      content: label ? `${prefix}blocked by child_mcp_tools [${token}]: ${label}\n` : "ordinary error" }] } },
  ]);
  const fake = await harness(t, [init(), ...records, answer("done")], {
    policy: { required_guards: { claude: [{ path: "/opt/guard", kind: "executable" }] } },
  });
  // Echo the nonce supplied to this fake Claude process into the replayed hook results.
  const binary = join(fake.cwd, "claude");
  const script = await fake.read("claude");
  await writeFile(binary, script.replace("export FAKE_BACKEND_ARGS", `nonce=$(printf '%s\\n' "$@" | sed -nE 's/.*([a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}).*/\\1/p')
sed -i "s/NONCE/$nonce/g" ${quote(join(fake.cwd, "fixture.ndjson"))}
export FAKE_BACKEND_ARGS`));
  const runDir = join(fake.cwd, "run");
  await mkdir(runDir);
  await (await fake.start({ runDir, child_mcp_tools: { a: { allow: ["read"] } } })).done;
  const arg = valueOf((await fake.runs())[0], "--settings");
  assert.ok(arg.startsWith("{"), "ruled settings must travel in argv");
  const [guard, gate] = JSON.parse(arg).hooks.PreToolUse;
  assert.equal(guard.matcher, "Bash");
  assert.deepEqual(guard.hooks, [{ type: "command", command: "'/opt/guard'", timeout: 5, onFailure: "block" }]);
  assert.match(gate.hooks[0].command, /tool-gate.*[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/);
  assert.deepEqual(gate, { matcher: "mcp__.*", hooks: [
    { type: "command", command: gate.hooks[0].command, timeout: 5, onFailure: "block" },
  ] });
  assert.deepEqual(await readdir(runDir), []);
  assert.deepEqual(fake.events.filter(e => e.type === "tool_denied").map(e => e.name), ["a/write", "a/write"]);
});

test("Claude denials keep no input text and never copy tool_name (#123)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [
    init(),
    { type: "assistant", message: { content: [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "cat /run/secrets/team SENT" } },
      { type: "tool_use", id: "t2", name: "Read", input: {} },
      { type: "tool_use", id: "t3", name: "WebFetch", input: {} },
      { type: "tool_use", id: "t4", name: { SENT: 1 }, input: {} },
    ] } },
    answer("done", { permission_denials: [
      { tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "cat /run/secrets/team SENT" } },
      { tool_name: "Read", tool_use_id: "t2", tool_input: { file_path: "docs/a.md" } },
      { tool_name: "WebFetch", tool_use_id: "t3", tool_input: { url: "https://u:SENT@h/x?k=SENT" } },
      { tool_name: "ghp_SENT0123456789", tool_use_id: "nope", tool_input: { password: "SENT" } },
      { tool_name: "Bash", tool_use_id: "t4", tool_input: { command: "FOO=SENT git push" } },
    ] }),
  ]);
  const result = await (await fake.start()).done;
  assert.equal(result.denied_actions.length, 5);
  const denials = fake.events.filter((event) => event.type === "permission_denied")
    // oxlint-disable-next-line no-unused-vars -- drops the timestamp before comparing
    .map(({ t: _, type: _type, ...event }) => event);
  assert.deepEqual(denials, [
    { name: "Bash", kind: "command", program: "cat" },
    { name: "Read", kind: "path", where: "workspace", path: "docs/a.md" },
    { name: "WebFetch", kind: "url" },
    { name: "unknown", kind: "other" },
    { name: "unknown", kind: "command" },
  ]);
  assert.ok(!JSON.stringify(denials).includes("SENT"));
  assert.deepEqual(claudeDenial("mcp__srv__tool", {}, { cwd: "/w", credentialPaths: [], home: "/h" }), { name: "mcp__srv__tool", kind: "mcp" });
  assert.deepEqual(claudeDenial("Read", { file_path: "~/.ssh/id" }, { cwd: "/w", credentialPaths: ["/h/.ssh"], home: "/h" }),
    { name: "Read", kind: "path", where: "credential" });
});

// #264: the shape Claude Code 2.1.358 sends when a hook refuses a call, with made-up ids and paths.
const byHook = { refused_by: "hook", permission_decision: { decision: "reject", source: "hook", reason_type: "hook" } };
const byRule = { refused_by: "rule", permission_decision: { decision: "reject", source: "config", reason_type: "rule" } };
type Refusal = { id?: string; name?: string; input?: object; meta?: unknown; error?: boolean; denial?: object };
function refusedRun(...calls: Refusal[]) {
  const all = calls.map(({ id = "t1", name = "Read", input = { file_path: "docs/big.md" }, meta = [{ id, ...byHook }], error = true, denial = {} }) =>
    ({ id, name, input, meta, error, denial }));
  return [
    init(),
    { type: "assistant", message: { content: all.map(({ id, name, input }) => ({ type: "tool_use", id, name, input })) } },
    ...all.map(({ id, meta, error }) => ({
      type: "user", tool_result_meta: meta,
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: "PreToolUse:Read hook error: too large" }] },
    })),
    answer("done", { permission_denials: all.map(({ id, name, input, denial }) =>
      ({ tool_name: name, tool_use_id: id, tool_input: input, ...denial })) }),
  ];
}
async function judge(t: TestContext, records: object[], overrides: Partial<RunSpec> = {}) {
  const fake = await harness(t, records);
  const { denied_actions, status } = await (await fake.start({ kind: "implement", credential_paths: ["/c/keys"], ...overrides })).done;
  assert.equal(status, "succeeded");
  return { denied_actions, logged: fake.events.filter((event) => event.type === "permission_denied").length };
}

test("#264 claude: a Read that a hook refused does not fail an implement run, and is still logged", { timeout: 20_000 }, async (t) => {
  assert.deepEqual(await judge(t, refusedRun({})), { denied_actions: [], logged: 1 });
  assert.deepEqual(await judge(t, refusedRun({}, { id: "t2", name: "Bash", input: { command: "git stash" } })),
    { denied_actions: ["Bash"], logged: 2 });
});

const stillFails: [string, Refusal, Partial<RunSpec>?][] = [
  ["a deny rule", { meta: [{ id: "t1", ...byRule }] }],
  ["only refused_by says hook", { meta: [{ id: "t1", ...byHook, permission_decision: byRule.permission_decision }] }],
  ["only the decision says hook", { meta: [{ id: "t1", ...byHook, refused_by: "rule" }] }],
  ["a decision that allows", { meta: [{ id: "t1", ...byHook, permission_decision: { ...byHook.permission_decision, decision: "allow" } }] }],
  ["no decision", { meta: [{ id: "t1", refused_by: "hook" }] }],
  ["no metadata", { meta: null }],
  ["metadata that is not a list", { meta: { id: "t1", ...byHook } }],
  ["metadata of wrong types", { meta: [null, "t1", 1, { id: 1, ...byHook }, { id: "t1", refused_by: ["hook"], permission_decision: "hook" }] }],
  ["metadata for another call", { meta: [{ id: "t9", ...byHook }] }],
  ["a hook and then a rule", { meta: [{ id: "t1", ...byHook }, { id: "t1", ...byRule }] }],
  ["a rule and then a hook", { meta: [{ id: "t1", ...byRule }, { id: "t1", ...byHook }] }],
  ["a result that is not an error", { error: false }],
  ["a credential path", { input: { file_path: "/c/keys/id" } }],
  ["a secret path", { input: { file_path: "/run/secrets/team" } }],
  ["no path", { input: {} }],
  ["another tool's path field", { input: { path: "/c/keys/id" }, denial: { tool_input: { path: "docs/big.md" } } }],
  ["a path that is not text", { input: { file_path: 1 } }],
  ["Grep", { name: "Grep", input: { path: "docs" } }],
  ["Edit", { name: "Edit" }],
  ["Bash", { name: "Bash", input: { command: "cat docs/big.md" } }],
  ["an MCP tool", { name: "mcp__srv__Read" }],
  ["a denial that names another tool", { denial: { tool_name: "Edit" } }],
  ["a denial that names another file", { denial: { tool_input: { file_path: "docs/other.md" } } }],
  ["a credential path the denial leaves out", { input: { file_path: "/c/keys/id" }, denial: { tool_input: { file_path: "docs/big.md" } } }],
  ["a denial without input", { denial: { tool_input: null } }],
  ["a denial for a call the run never logged", { denial: { tool_use_id: "t9" } }],
  ["a denial without an id", { denial: { tool_use_id: undefined } }],
  ["a review run", {}, { kind: "review" }],
  ["an ask run", {}, { kind: "ask" }],
];
test("#264 claude: results of one call that disagree across events still fail the run", { timeout: 20_000 }, async (t) => {
  const [start, call, hook, end] = refusedRun({});
  const rule = { ...hook, tool_result_meta: [{ id: "t1", ...byRule }] };
  for (const results of [[rule, hook], [hook, rule], [rule, hook, hook], [rule, call, hook]]) {
    assert.deepEqual(await judge(t, [start, call, ...results, end]), { denied_actions: ["Read"], logged: 1 });
  }
});

test("#264 claude: every other refusal still fails the run", { timeout: 60_000 }, async (t) => {
  await Promise.all(stillFails.map(([name, call, overrides]) => t.test(name, async (t) => {
    const { denied_actions, logged } = await judge(t, refusedRun(call), overrides);
    assert.deepEqual([denied_actions.length, logged], [1, 1]);
  })));
});

for (const [code, status] of [[143, "succeeded"], [1, "failed"]] as const) {
  test(`#158 claude: a finished turn whose child exits ${code} on our SIGTERM ends ${status}`, { timeout: 20_000 }, async (t) => {
    const fake = await harness(t, [init(), answer("ok")], { fakeFlags: ["--term-exit", String(code)] });
    const result = await (await fake.start()).done;
    assert.equal(result.status, status);
    assert.equal(result.exit_code, code === 143 ? 0 : 1);
  });
}

test("Claude gets Haiku's full name in plan mode only, and every other model name unchanged (#210)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  await (await fake.start({ permission_mode: undefined })).done;
  await (await fake.start({ model: "sonnet" })).done;
  await (await fake.start({ kind: "implement", permission_mode: "acceptEdits" })).done;
  assert.deepEqual((await fake.runs()).map((argv) => [valueOf(argv, "--permission-mode"), valueOf(argv, "--model")]), [
    ["plan", "claude-haiku-5-5"], ["plan", "sonnet"], ["acceptEdits", "haiku"],
  ]);
});

test("Claude passes the fallback models as one comma-joined flag, and none without a list (#208)", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t);
  await (await fake.start({ fallback_models: ["sonnet", "haiku"] })).done;
  await (await fake.start()).done;
  assert.ok(!("fallbackModel" in JSON.parse(await fake.read("settings.json"))));
  // An empty list also turns off a fallback from the owner's own settings.
  await (await fake.start({ fallback_models: [] })).done;
  assert.deepEqual(JSON.parse(await fake.read("settings.json")).fallbackModel, []);
  const [withList, without, off] = await fake.runs();
  assert.equal(valueOf(withList, "--fallback-model"), "sonnet,haiku");
  assert.ok(!without.includes("--fallback-model") && !off.includes("--fallback-model"));
});

test("Claude reports the model of the turn's last main-thread assistant message (#208)", { timeout: 30_000 }, async (t) => {
  const assistant = (model?: unknown, extra: object = {}) =>
    ({ type: "assistant", message: { ...(model !== undefined && { model }), content: [{ type: "text", text: "x" }] }, ...extra });
  const used = async (records: object[], followUp = false) => {
    const handle = await (await harness(t, records)).start();
    if (followUp) await handle.send("again", "follow_up");
    return (await handle.done).model_used;
  };
  // A switch mid-run: the last one answered.
  assert.equal(await used([init(), assistant("claude-opus-4-5"), assistant("claude-sonnet-4-5"), answer("x")]), "claude-sonnet-4-5");
  // A subagent's message, a synthetic model and an unsafe name are not the answer's model.
  assert.equal(await used([init(), assistant("claude-opus-4-5"), assistant("claude-haiku-4-5", { parent_tool_use_id: "toolu_1" }),
    assistant("<synthetic>"), assistant("bad name\n"), assistant(7), answer("x")]), "claude-opus-4-5");
  assert.equal(await used([init(), assistant("<synthetic>"), answer("x")]), undefined);
  // A follow-up that names no model does not inherit the first turn's.
  assert.equal(await used([{ note: { send: 1 } }, init(), assistant("claude-opus-4-5"), answer("one"),
    { note: { send: 2 } }, init(), assistant(), answer("two")], true), undefined);
  assert.equal(await used([{ note: { send: 1 } }, init(), assistant("claude-opus-4-5"), answer("one"),
    { note: { send: 2 } }, init(), assistant("claude-sonnet-4-5"), answer("two")], true), "claude-sonnet-4-5");
});

test("Claude web tools follow the role's setting: allowed, denied by name, or untouched (#204)", async (t) => {
  const web = "WebSearch,WebFetch";
  const named = ["Read", "WebSearch"];
  // [kind, lean.tools, delegate, then for web true / false / unset: --tools, --disallowedTools]
  const cases: [("implement" | "ask"), string[] | false | undefined, boolean, (string | undefined)[][]][] = [
    ["ask", undefined, false, [[`${readTools},${web}`, undefined], [readTools, web], [readTools, undefined]]],
    ["implement", undefined, false, [[`${writeTools},${web}`, undefined], [writeTools, web], [writeTools, undefined]]],
    ["implement", named, false, [[`Read,${web}`, undefined], ["Read", web], ["Read,WebSearch", undefined]]],
    ["implement", false, false, [[undefined, "Task,Agent"], [undefined, `Task,Agent,${web}`], [undefined, "Task,Agent"]]],
    ["implement", false, true, [[undefined, undefined], [undefined, web], [undefined, undefined]]],
  ];
  const flag = (flags: string[], name: string) => {
    assert.ok(flags.filter((value) => value === name).length <= 1, `one ${name}`);
    return flags.includes(name) ? valueOf(flags, name) : undefined;
  };
  for (const [kind, tools, delegate, expected] of cases) {
    const lean = tools === undefined ? {} : { tools };
    for (const [i, setting] of [true, false, undefined].entries()) {
      const flags = leanParts(kind, lean, delegate, setting).flags;
      const label = JSON.stringify([kind, tools, delegate, setting]);
      assert.deepEqual([flag(flags, "--tools"), flag(flags, "--disallowedTools")], expected[i], label);
      assert.equal(flag(flags, "--allowedTools"), setting ? web : undefined, label);
      if (setting === undefined) assert.deepEqual(flags, leanParts(kind, lean, delegate).flags, label);
    }
  }

  // A run sends the flags of its spec.
  for (const setting of [true, false, undefined]) {
    const fake = await harness(t);
    await (await fake.start({ web: setting })).done;
    const [argv] = await fake.runs();
    const flags = leanParts("ask", {}, false, setting).flags;
    assert.deepEqual(argv!.slice(argv!.indexOf(flags[0]!), argv!.indexOf(flags[0]!) + flags.length), flags);
    assert.equal(argv!.includes("--allowedTools"), setting === true);
    assert.equal(argv!.includes("--disallowedTools"), setting === false);
  }
});

test("an output_schema over Linux's argument limit is refused before anything starts", async (t) => {
  const fake = await harness(t, [init(), answer("done")]);
  const sized = (bytes: number) => ({ type: "object", title: "x".repeat(bytes - '{"type":"object","title":""}'.length) });
  assert.equal(Buffer.byteLength(JSON.stringify(sized(131_072))), 131_072);
  await assert.rejects(fake.start({ output_schema: sized(131_072) }), UnsupportedError);
  assert.ok(!fake.exists("spawns") && !fake.exists("mcp.json"));
  await (await fake.start({ output_schema: sized(131_071) })).done;
  assert.ok(fake.exists("spawns"));
});

test("an unexpected MCP server in the init event is warned about once, and the run succeeds", async (t) => {
  const mcp_servers = [
    { name: "allowed", status: "connected" }, { name: "extra" }, "other", { name: "off", status: "disabled" },
    { name: "a b\nc" }, 7,
  ];
  const warned = async (overrides: Partial<RunSpec>, extra: object = { mcp_servers }, scopes: object = {}) => {
    const fake = await harness(t, [init(extra), init(extra), answer("done")]);
    await claudeJson(fake.cwd, fake.cwd, { mcpServers: { allowed: { command: "x" } }, ...scopes });
    const outcome = await (await fake.start({ child_mcp: ["allowed"], ...overrides })).done;
    assert.equal(outcome.status, "succeeded");
    return fake.events.flatMap((event) => event.type === "warning" ? [event.text] : []);
  };
  assert.deepEqual(await warned({}), ["mcp_inventory_unexpected: extra, other, ?"]);
  assert.deepEqual(await warned({ child_mcp: "inherit" }), []);
  assert.deepEqual(await warned({ child_mcp: "inherit" }, undefined, { local: { mine: { command: "x" } } }), [], "with local servers too");
  assert.deepEqual(await warned({ lean: { connectors: true } }), []);
  assert.deepEqual(await warned({}, {}), []);
});

test("Claude quota windows come from the last run's rate_limit_event", { timeout: 20_000 }, async (t) => {
  const reset = 1_796_482_800_000;
  const unknown = { message: "Claude quota is not known" };
  t.mock.timers.enable({ apis: ["Date"], now: reset - 7_200_000 });
  const fake = await harness(t);
  const launch = { binary: "claude", env: fake.spec.env, cwd: fake.cwd };
  await assert.rejects(fake.adapter.quota!(launch), unknown);
  await (await fake.start()).done;
  const windows = await fake.adapter.quota!(launch);
  assert.deepEqual(windows.map((window) => ({ ...window, used_percent: Math.round(window.used_percent) })),
    [{ name: "seven_day", used_percent: 13, resets_at: reset }]);
  await assert.rejects(fake.adapter.quota!({ ...launch, env: { ...fake.spec.env, HOME: join(fake.cwd, "other") } }), unknown);
  t.mock.timers.setTime(reset - 3_600_000 + 1);
  await assert.rejects(fake.adapter.quota!(launch), unknown, "over an hour old");
  // A run shortly before the reset, so that the reset passes while the entry is still fresh.
  t.mock.timers.setTime(reset - 60_000);
  await (await fake.start()).done;
  assert.equal((await fake.adapter.quota!(launch)).length, 1);
  t.mock.timers.setTime(reset + 1);
  await assert.rejects(fake.adapter.quota!(launch), unknown, "reset passed");
});

test("Claude quota is 100 only when the account and the window are both rejected", { timeout: 20_000 }, async (t) => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  for (const [status, expected] of [["rejected", 100], ["allowed", 99]] as const) {
    const window = { utilization: 1, resetsAt, status: "rejected" };
    const fake = await harness(t, [init(), { type: "rate_limit_event", rate_limit_info: {
      status, unifiedWindows: { five_hour: window, SENTINEL_window: window, seven_day: { resetsAt } },
    } }, answer("done", used)]);
    await (await fake.start()).done;
    assert.deepEqual(await fake.adapter.quota!({ binary: "claude", env: fake.spec.env, cwd: fake.cwd }),
      [{ name: "five_hour", used_percent: expected, resets_at: resetsAt * 1000 }], status);
  }
});

test("Claude: a denial list that is not a list is a record that cannot be handled", { timeout: 20_000 }, async (t) => {
  const fake = await harness(t, [init(), answer("done", { permission_denials: "Bash" })]);
  const outcome = await (await fake.start()).done;
  assert.deepEqual([outcome.status, outcome.error, outcome.denied_actions], ["failed", "backend_event_unhandled", []]);
  assert.ok(!fake.events.some((event) => event.type === "permission_denied"));
});

/** Puts a git first in PATH that hangs on the calls whose arguments match `pattern`. */
async function hangingGit(t: TestContext, pattern: string) {
  const bin = await mkdtemp(join(tmpdir(), "agent-mcp-git-"));
  const PATH = process.env.PATH;
  t.after(async () => {
    process.env.PATH = PATH;
    await rm(bin, { force: true, recursive: true });
  });
  await writeFile(join(bin, "git"), `#!/bin/sh\ncase "$*" in ${pattern}) exec sleep 20 ;; esac\nPATH=${quote(PATH ?? "")} exec git "$@"\n`, { mode: 0o700 });
  process.env.PATH = `${bin}:${PATH}`;
}

test("Claude does not start on a guessed checkout when git does not answer", { timeout: 40_000 }, async (t) => {
  const fake = await harness(t);
  await hangingGit(t, "*--show-toplevel*");
  const began = Date.now();
  await assert.rejects(fake.start(), { message: "git did not answer in time; Claude's local MCP scope is unknown" });
  const took = Date.now() - began;
  assert.ok(took < 15_000, `${took} ms`);
  assert.equal(fake.exists("argv.ndjson"), false);
});

test("Claude does not start on a guessed checkout when git fails, but does outside a repository (#245)", { timeout: 40_000 }, async (t) => {
  const fake = await harness(t);
  const restore = fakeGit(t, "--show-toplevel", "exit 1");
  await assert.rejects(fake.start(), { message: "git could not name the checkout; Claude's local MCP scope is unknown" });
  assert.equal(fake.exists("argv.ndjson"), false);
  restore();
  await fake.start();
});
