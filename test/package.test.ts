// The files other clients read: the skills, the Claude plugin and the registry metadata.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, lstat, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = fileURLToPath(new URL("..", import.meta.url));
const text = (path: string) => readFile(join(root, path), "utf8");
const json = async (path: string) => JSON.parse(await text(path));
const exec = promisify(execFile);
const skillTools = {
  "agent-mcp-configure": ["config_apply", "config_preview"],
  "agent-mcp-delegate": ["agents_list", "run_cancel", "run_result", "run_send", "run_start", "run_status", "runs_list"],
  "agent-mcp-review": ["agents_list", "batch_status", "run_batch", "run_result", "run_start", "run_status"],
};
const skills = Object.keys(skillTools);

test("each skill has plain frontmatter, no client syntax and only registered tool names", { timeout: 20_000 }, async (t) => {
  assert.deepEqual((await readdir(join(root, "skills"))).sort(), skills);
  const home = await mkdtemp(join(tmpdir(), "agent-mcp-skills-"));
  const client = new Client({ name: "test", version: "0" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, "src/cli.ts"), "serve"],
    env: { PATH: process.env.PATH ?? "", HOME: home },
  }));
  const tools = (await client.listTools()).tools.map(({ name }) => name);

  for (const [skill, expectedTools] of Object.entries(skillTools)) {
    const content = await text(`skills/${skill}/SKILL.md`);
    assert.ok(content.split("\n").length <= 150, `${skill} is too long`);
    const [, frontmatter, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(content) ?? [];
    assert.ok(frontmatter && body.trim(), skill);
    const fields = Object.fromEntries(frontmatter.split("\n").map((line) => {
      const [, key, value] = /^([a-z]+): (.+)$/.exec(line) ?? [];
      // A plain YAML scalar must not hold ": " or " #".
      assert.ok(key && !/: | #/.test(value), line);
      return [key, value];
    }));
    assert.deepEqual(Object.keys(fields), ["name", "description"]);
    assert.equal(fields.name, skill);
    assert.ok(fields.description.length > 40 && fields.description.length <= 1024);

    assert.ok(!content.includes("mcp__"), `${skill} uses a client's tool prefix`);
    assert.doesNotMatch(content, /(^|[\s`("])\/[a-z][\w:-]*/m, `${skill} uses slash-command syntax`);
    const named = new Set(content.match(/\b(?:agents|batch|runs?|config)_[a-z_]+\b/g));
    // These identifiers are fields.
    named.delete("batch_id");
    named.delete("run_id");
    assert.deepEqual([...named].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), expectedTools, skill);
    assert.ok(expectedTools.every((name) => tools.includes(name)), skill);
  }
});

test("the delegate skill names only run_start fields that exist, and says steer is Codex-only nowhere", { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "agent-mcp-skills-"));
  const client = new Client({ name: "test", version: "0" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, "src/cli.ts"), "serve"],
    env: { PATH: process.env.PATH ?? "", HOME: home },
  }));
  const runStart = (await client.listTools()).tools.find(({ name }) => name === "run_start");
  const fields = Object.keys(runStart?.inputSchema.properties ?? {});
  const content = await text("skills/agent-mcp-delegate/SKILL.md");
  for (const field of ["tier", "escalated_from", "dry_run", "fork", "compact"]) {
    assert.ok(fields.includes(field), field);
    assert.match(content, new RegExp(`\`${field}[\`:]`), field);
  }
  assert.ok(!content.includes("Only Codex supports"));
});

test("the plugin and the registry metadata agree with package.json", async () => {
  const pkg = await json("package.json");
  const plugin = await json("plugins/claude/.claude-plugin/plugin.json");
  const server = await json("server.json");
  assert.deepEqual([plugin.name, plugin.version, plugin.license], ["agent-mcp", pkg.version, pkg.license]);
  assert.deepEqual((await json("plugins/claude/.mcp.json")).mcpServers,
    { "agent-mcp": { command: "agent-mcp", args: ["serve"] } });
  assert.equal(server.name, pkg.mcpName);
  assert.ok(server.description.length <= 100);
  const [published] = server.packages;
  assert.deepEqual([server.version, published.version, published.identifier], [pkg.version, pkg.version, pkg.name]);
  assert.deepEqual([published.transport.type, published.packageArguments[0].value], ["stdio", "serve"]);
});

test("the plugin's SessionStart hook and commands are registered exactly (#37)", async () => {
  assert.deepEqual(await json("plugins/claude/hooks/hooks.json"), { hooks: { SessionStart: [{
    matcher: "startup|resume",
    hooks: [{ type: "command", command: "agent-mcp runs news --project \"$CLAUDE_PROJECT_DIR\"", timeout: 10 }],
  }] } });
  const expected: Record<string, { tools: string; hint: boolean }> = {
    runs: { tools: "Bash(agent-mcp runs list:*)", hint: false },
    status: { tools: "Bash(agent-mcp runs show:*)", hint: true },
    result: { tools: "Bash(agent-mcp runs result:*)", hint: true },
    cancel: { tools: "mcp__plugin_agent-mcp_agent-mcp__run_cancel", hint: true },
  };
  assert.deepEqual((await readdir(join(root, "plugins/claude/commands"))).sort(), Object.keys(expected).map((name) => `${name}.md`).sort());
  for (const [name, { tools, hint }] of Object.entries(expected)) {
    const content = await text(`plugins/claude/commands/${name}.md`);
    const front = content.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
    const field = (key: string) => front.match(new RegExp(`^${key}: (.+)$`, "m"))?.[1];
    assert.ok(field("description"), name);
    assert.equal(field("allowed-tools"), tools, name);
    assert.equal(field("argument-hint") !== undefined, hint, name);
  }
});

const docs = [
  "README.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "CHANGELOG.md", "docs/notes/spikes.md",
  ...["install", "tools", "config", "guided-setup", "security", "adapters", "onboarding", "showcase", "workflow", "project-policy"].map((name) => `docs/${name}.md`),
];

/** The lines GitHub renders as Markdown: fenced code blocks (GFM rules) are left out. */
function prose(text: string): string[] {
  const lines: string[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      // Only a bare marker of the same kind, at least as long, closes a fence; `~~~js` inside one does not.
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = undefined;
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (open) fence = { char: open[1][0], length: open[1].length };
    else lines.push(line);
  }
  return lines;
}

/** GitHub's heading anchors: rendered text, lower-cased, punctuation dropped, spaces to `-`, repeats numbered. */
function anchors(text: string): Set<string> {
  const result = new Set<string>();
  for (const line of prose(text)) {
    for (const [, id] of line.matchAll(/<a\b[^>]*\b(?:id|name)=["']([^"']+)["']/gi)) result.add(id);
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!heading) continue;
    // Code spans keep their text as written; elsewhere emphasis markers are not part of the rendered text.
    const rendered = heading[1].split(/(`[^`]*`)/).map((part) => part.startsWith("`") ? part.slice(1, -1)
      : part.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/<[^>]+>/g, "").replace(/\*+/g, "")
        .replace(/(^|[^\p{L}\p{N}_])_+|_+(?=[^\p{L}\p{N}_]|$)/gu, "$1")).join("");
    const slug = rendered.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
    let id = slug;
    for (let n = 1; result.has(id); n++) id = `${slug}-${n}`;
    result.add(id);
  }
  return result;
}

test("doc anchors follow GitHub's rules for fences, repeats, emphasis and code spans (#175)", () => {
  const fenced = ["~~~", "~~~js", "# Inside", "~~~", "# Outside"].join("\n");
  assert.deepEqual([...anchors(fenced)], ["outside"]);
  assert.deepEqual(prose("```md\n[x](#gone)\n```\nafter"), ["after"]);
  assert.deepEqual([...anchors("# Foo\n# Foo-1\n# Foo")], ["foo", "foo-1", "foo-2"]);
  assert.ok(anchors("## __Setup__ and *more*").has("setup-and-more"));
  assert.ok(anchors("### `child_mcp_tools` rules").has("child_mcp_tools-rules"));
});

test("the install output in the docs is what install prints", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "agent-mcp-docs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const blocks = [...(await text("docs/install.md")).matchAll(/<!-- output: (.+) -->\n```text\n([\s\S]*?)```/g)];
  assert.deepEqual(blocks.map(([, args]) => args), ["codex", "agy --allow-tools", "claude"]);
  for (const [, args, documented] of blocks) {
    const { stdout } = await exec(process.execPath, [join(root, "src/cli.ts"), "install", ...args.split(" "), "--print"],
      { env: { PATH: process.env.PATH ?? "", HOME: home } });
    assert.equal(stdout.replaceAll(home, "$HOME").replaceAll(root.replace(/\/$/, ""), "<package>"), documented, args);
  }
  assert.deepEqual(await readdir(home), []);
});

test("relative links in the docs resolve, and nothing names the owner's machines", async () => {
  const anchorCache = new Map<string, Set<string>>();
  const getAnchors = async (absPath: string) => {
    let set = anchorCache.get(absPath);
    if (!set) {
      set = anchors(await readFile(absPath, "utf8"));
      anchorCache.set(absPath, set);
    }
    return set;
  };
  for (const doc of docs) {
    const content = await text(doc);
    anchorCache.set(join(root, doc), anchors(content));
    for (const [, target] of prose(content).join("\n").matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(target)) continue;
      const hash = target.indexOf("#");
      const filePart = decodeURIComponent((hash === -1 ? target : target.slice(0, hash)).split("?")[0]);
      const fragment = hash === -1 ? "" : decodeURIComponent(target.slice(hash + 1));
      const resolved = filePart ? join(root, dirname(doc), filePart) : join(root, doc);
      if (filePart) await access(resolved).catch(() => assert.fail(`${doc}: ${target}`));
      if (fragment) {
        const targetAnchors = await getAnchors(resolved);
        assert.ok(targetAnchors.has(fragment), `${doc}: ${target} (missing #${fragment})`);
      }
    }
    if (doc === "docs/notes/spikes.md") continue;
    assert.doesNotMatch(content, /\bp(510|620)\b|\/home\/|\/run\/agenix|[\w.+-]+@[\w-]+\.[a-z]{2,}/i, doc);
  }
});

test("the config reference names every key in the schema", async () => {
  const reference = await text("docs/config.md");
  const keys = new Set<string>();
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "properties") for (const name of Object.keys(value as object)) keys.add(name);
      walk(value);
    }
  };
  walk(await json("schema/config.schema.json"));
  keys.delete("$schema");
  assert.deepEqual([...keys].filter((key) => !reference.includes(`\`${key}\``) && !reference.includes(`.${key}\``)), []);
});

const documented = (await Promise.all(["README.md", "docs/adapters.md", "docs/config.md", "docs/install.md", "docs/security.md", "docs/tools.md"]
  .map(text))).join("\n");
const sources = async () => (await Promise.all((await readdir(join(root, "src"), { recursive: true }))
  .filter((file) => file.endsWith(".ts") && !file.includes("codex-protocol/")).map((file) => text(`src/${file}`)))).join("\n");

/** The subcommands and options in the usage text that no table row of the same command and subcommand names. */
const undocumentedOptions = (usage: string, reference: string) => {
  const has = (row: string, name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(row);
  const commands = reference.split("\n").filter((line) => line.startsWith("| `agent-mcp "));
  const missing = [...usage.split("\n\n")[1]!.matchAll(/^ {2}([a-z]+) /gm)].map((match) => match[1]!)
    .filter((command) => !commands.some((row) => has(row, `agent-mcp ${command}`)));
  // The third block lists the options; its descriptions follow deeper on the same entry.
  for (const [, command, body] of usage.split("\n\n")[2]!.matchAll(/^ {2}([a-z]+) +(\S.*(?:\n {10}.*)*)/gm)) {
    const rows = commands.filter((row) => has(row.split(" | ")[0]!, `agent-mcp ${command}`));
    const parts = [""];
    let depth = 0;
    for (const char of body!) {
      depth += Number("[(<".includes(char)) - Number("])>".includes(char));
      // " | " outside brackets separates subcommands.
      if (char === "|" && depth === 0 && parts.at(-1)!.endsWith(" ")) parts.push("");
      else parts[parts.length - 1] += char;
    }
    const plain = ["doctor", "install", "run"].includes(command!);
    for (const part of parts) {
      const name = plain ? undefined : /(?:--)?[a-z]+(?: [a-z]+)*/.exec(part)![0];
      const own = rows.filter((row) => !name || has(row, name));
      if (!own.length) missing.push(`${command} ${name ?? ""}`);
      for (const option of part.match(/--[a-z][a-z-]*/g) ?? []) {
        if (own.length && !own.some((row) => has(row, option))) missing.push(`${command} ${name ?? ""} ${option}`);
      }
    }
  }
  return missing;
};

test("the docs name every tool, command, option, environment variable and error reason (#258)", { timeout: 30_000 }, async () => {
  const source = await sources();
  const named = (pattern: RegExp, from = source) => [...new Set([...from.matchAll(pattern)].map((match) => (match[1] ?? match[2])!))];
  const missing = (names: string[], docs: string) => names.filter((name) => !new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(docs));
  const reference = await text("docs/tools.md");

  const tools = named(/\btool\(\s*"([a-z_]+)"/g);
  assert.ok(tools.length >= 12);
  assert.deepEqual(missing(tools, reference), []);

  const { stdout: usage } = await exec(process.execPath, [join(root, "src/cli.ts"), "--help"]);
  const parsed = named(/(?:"([a-z][a-z-]+)"|\b([a-z]+)): (?:\{ type: "(?:string|boolean)"|text\b)/g, await text("src/commands.ts") + await text("src/active.ts"));
  assert.ok(parsed.includes("cause") && parsed.includes("fork"));
  assert.deepEqual(parsed.filter((name) => !usage.includes(`--${name}`)), [], "options --help leaves out");
  assert.deepEqual(undocumentedOptions(usage, reference), []);

  // Set for git by agent-mcp itself, or an error code of Node: nothing a user sets.
  const internal = ["GIT_INDEX_FILE", "GIT_WORK_TREE", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"];
  const variables = named(/(?:"|\benv\.|\^)([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g).filter((name) => !internal.includes(name));
  for (const name of ["AGENT_MCP_CONFIG", "NIX_CONFIG", "HERDR_TAB_ID"]) assert.ok(variables.includes(name), name);
  assert.deepEqual(missing(variables, documented), []);

  // Also those a condition picks: `reason = x ? "a" : "b"`.
  const picked = [...source.matchAll(/\breason(?: =|:)\s([^;,}]*)/g)].map((match) => match[1]).join("\n");
  const reasons = [...named(/\bPolicyError\(\s*"([a-z_]+)"/g), ...named(/"([a-z]+(?:_[a-z]+)+)"/g, picked)];
  for (const name of ["workspace_commands", "invalid_input"]) assert.ok(reasons.includes(name), name);
  assert.deepEqual(missing(reasons, documented), []);
});

test("the modules of src import each other without a cycle", async () => {
  const files = (await readdir(join(root, "src"), { recursive: true }))
    .filter((file) => file.endsWith(".ts") && !file.includes("codex-protocol/"));
  const imports = new Map<string, string[]>();
  for (const file of files) {
    const found = (await text(`src/${file}`)).matchAll(/^(?:import|export)\s+(?!type\b)(?:([\w\s,{}*$]*?)\s+from\s+)?"(\.[^"]+)";/gm);
    // Types are gone at run time, so a list of only `type` names is no value import.
    imports.set(file, [...found].filter(([, names]) => !/^\{(?:\s*type\s[^,}]+,?)+\s*\}$/.test(names ?? ""))
      .map(([, , target]) => join(dirname(file), target!)));
  }
  assert.ok(imports.get("policy.ts")?.includes("git-env.ts") && imports.get("runs.ts")?.includes("policy.ts"), "the scan reads imports");
  const cycles: string[] = [];
  const done = new Set<string>();
  const visit = (file: string, path: string[]) => {
    if (path.includes(file)) cycles.push([...path.slice(path.indexOf(file)), file].join(" > "));
    else if (!done.has(file)) {
      for (const next of imports.get(file) ?? []) visit(next, [...path, file]);
      done.add(file);
    }
  };
  for (const file of files) visit(file, []);
  assert.deepEqual(cycles, []);
});

test("the package holds the skills twice, as real files, and the repository keeps its symlink", { timeout: 60_000 }, async () => {
  const link = join(root, "plugins/claude/skills");
  const { stdout } = await exec("npm", ["pack", "--dry-run", "--json"], { cwd: root });
  const packed: string[] = JSON.parse(stdout.slice(stdout.indexOf("[")))[0].files.map(({ path }: { path: string }) => path);
  for (const skill of skills) {
    assert.ok(packed.includes(`skills/${skill}/SKILL.md`));
    assert.ok(packed.includes(`plugins/claude/skills/${skill}/SKILL.md`));
  }
  assert.ok(packed.includes("plugins/claude/.mcp.json") && packed.includes("plugins/claude/.claude-plugin/plugin.json"));
  for (const file of ["hooks/hooks.json", ...["runs", "status", "result", "cancel"].map((name) => `commands/${name}.md`)]) {
    assert.ok(packed.includes(`plugins/claude/${file}`), file);
  }
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.equal(await readlink(link), "../../skills");
});
