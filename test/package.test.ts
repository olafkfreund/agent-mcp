// The files other clients read: the skills, the Claude plugin and the registry metadata.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const root = fileURLToPath(new URL("..", import.meta.url));
const text = (path: string) => readFile(join(root, path), "utf8");
const json = async (path: string) => JSON.parse(await text(path));
const exec = promisify(execFile);
const skills = ["agent-mcp-delegate", "agent-mcp-review"];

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

  for (const skill of skills) {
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
    const named = new Set(content.match(/\b(?:agents|runs?)_[a-z_]+\b/g));
    // `run_id` is the one field that looks like a tool.
    assert.deepEqual([...named].filter((name) => name !== "run_id" && !tools.includes(name)), [], skill);
    assert.ok(named.has("run_start") && named.has("run_result"), skill);
  }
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

test("the package holds the skills twice, as real files, and the repository keeps its symlink", { timeout: 60_000 }, async () => {
  const link = join(root, "plugins/claude/skills");
  const { stdout } = await exec("npm", ["pack", "--dry-run", "--json"], { cwd: root });
  const packed: string[] = JSON.parse(stdout.slice(stdout.indexOf("[")))[0].files.map(({ path }: { path: string }) => path);
  for (const skill of skills) {
    assert.ok(packed.includes(`skills/${skill}/SKILL.md`));
    assert.ok(packed.includes(`plugins/claude/skills/${skill}/SKILL.md`));
  }
  assert.ok(packed.includes("plugins/claude/.mcp.json") && packed.includes("plugins/claude/.claude-plugin/plugin.json"));
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.equal(await readlink(link), "../../skills");
});
