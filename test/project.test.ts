import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { configSchema } from "../src/config.ts";
import { checkProtected, git, PolicyError } from "../src/policy.ts";
import { displayText, inspectProject, loadProjectPolicy, renderProjectSchema } from "../src/project.ts";
import { fakeGit, HANG, LATE, lowLimits } from "./fake-git.ts";

const owner = configSchema.parse({ policy: { protected_paths: ["/owner"], protected_branches: ["stable"] },
  backends: { codex: { extra_env: ["KEEP"] } } });
const fixtures = new URL("./fixtures/project/", import.meta.url);

async function setup(t: TestContext) {
  const top = await realpath(await mkdtemp(join(tmpdir(), "project-")));
  t.after(() => rm(top, { recursive: true, force: true }));
  await git(top, ["init", "-q"]);
  return { top, file: join(top, ".agent-mcp.json") };
}

test("discovers the project from below and merges only the specified restrictions", async (t) => {
  const { top, file } = await setup(t);
  const sub = join(top, "sub");
  await mkdir(sub);
  const before = structuredClone(owner);
  const key = join(top, ".git");
  assert.deepEqual(await inspectProject(sub, owner), { top, key, state: "absent" });
  assert.deepEqual(await loadProjectPolicy(sub, owner), { config: owner, project: { key } });
  await writeFile(file, await readFile(new URL("valid-all.json", fixtures)));
  const loaded = await loadProjectPolicy(sub, owner);
  assert.deepEqual(loaded.project, { key, cap: 2 });
  assert.equal(loaded.state, "applied");
  const { policy, backends } = loaded.config;
  assert.deepEqual(policy, { ...owner.policy, protected_paths: ["/owner", join(top, "private"), "/srv/../srv/private"],
    protected_branches: ["stable", "release"], max_depth: 0, max_timeout_s: 10, default_timeout_s: 10 });
  assert.deepEqual(backends.codex, { ...owner.backends.codex, enabled: false });
  assert.deepEqual(owner, before);
  await writeFile(file, '{"backends":{"codex":{"enabled":false}}}');
  const partial = await loadProjectPolicy(sub, owner);
  assert.deepEqual(partial.config.backends, { ...owner.backends, codex: { ...owner.backends.codex, enabled: false } });
  await writeFile(file, '{"max_depth":9999,"max_timeout_s":9999}');
  assert.deepEqual(await loadProjectPolicy(top, owner), {
    state: "applied", config: owner, project: { key }, policy: { top, value: { max_depth: 9999, max_timeout_s: 9999 } },
  });
  await writeFile(file, '{"protected_paths":["missing"]}');
  const effective = (await loadProjectPolicy(top, configSchema.parse({}))).config;
  await assert.rejects(checkProtected(top, effective), { reason: "protected_path_unresolved" });
  const other = await setup(t);
  assert.deepEqual((await loadProjectPolicy(other.top, owner)).config, before);
  await rm(join(other.top, ".git"), { recursive: true });
  assert.equal(await inspectProject(other.top, owner), undefined);
  assert.deepEqual(await loadProjectPolicy(other.top, owner), { config: owner });
});

test("project credential paths only append, expand ~ and can't replace the list (#88)", async (t) => {
  const { top, file } = await setup(t);
  const base = configSchema.parse({ policy: { credential_paths: ["/home/u/.ssh"] } });
  await writeFile(file, JSON.stringify({ credential_paths: ["/proj/cred", "~/proj-cred"] }));
  const { policy } = (await loadProjectPolicy(top, base)).config;
  assert.deepEqual(policy.credential_paths, ["/home/u/.ssh"]);
  assert.deepEqual(policy.extra_credential_paths, ["/proj/cred", join(homedir(), "proj-cred")]);
  await writeFile(file, JSON.stringify({ credential_paths: [] }));
  assert.deepEqual((await loadProjectPolicy(top, base)).config.policy, base.policy);
  for (const [value, path] of [
    [{ credential_paths: ["relative"] }, "/credential_paths/0"],
    [{ credential_paths: Array(65).fill("/x") }, "/credential_paths"],
    [{ extra_credential_paths: ["/x"] }, "/extra_credential_paths"],
    [{ policy: { credential_paths: [] } }, "/policy"],
  ] as const) {
    await writeFile(file, JSON.stringify(value));
    const result = await inspectProject(top, base);
    assert.ok(result?.state === "invalid");
    assert.equal(result.problems[0].split(": ")[0], path);
    await assert.rejects(loadProjectPolicy(top, base), { reason: "project_policy_invalid" });
  }
});

test("displayText escapes a character above U+FFFF as a whole", () => {
  assert.equal(displayText("a\u{e0061}b\u202e\n"), "a\\u{e0061}b\\u202e\\n");
});

test("rejects a git top outside cwd", async (t) => {
  const { top } = await setup(t);
  const other = await setup(t);
  await git(top, ["config", "core.worktree", other.top]);
  assert.equal((await inspectProject(top, owner))?.state, "invalid");
});

test("published schema and project inspection agree on structural fixtures", async (t) => {
  const { top, file } = await setup(t);
  const published = await readFile(new URL("../schema/project.schema.json", import.meta.url), "utf8");
  assert.equal(published, renderProjectSchema());
  const validator = z.fromJSONSchema(JSON.parse(published));
  for (const name of await readdir(fixtures)) {
    const bytes = await readFile(new URL(name, fixtures));
    await writeFile(file, bytes);
    const valid = name.startsWith("valid-");
    assert.equal(validator.safeParse(JSON.parse(bytes.toString())).success, valid, name);
    assert.equal((await inspectProject(top, owner))?.state, valid ? "applied" : "invalid", name);
  }
  assert.ok(validator.safeParse({ backends: { custom: { enabled: false } } }).success);
});

test("structural and backend membership errors have fixed diagnostic lines", async (t) => {
  const { top, file } = await setup(t);
  for (const [value, path] of [
    [null, "/"], [[], "/"], [{ $schema: 1 }, "/$schema"], [{ protected_paths: [false] }, "/protected_paths/0"],
    [{ protected_paths: Array(65).fill("x") }, "/protected_paths"],
    [{ protected_branches: Array(65).fill("x") }, "/protected_branches"],
    [{ max_depth: -1 }, "/max_depth"], [{ max_concurrent_runs: 1.5 }, "/max_concurrent_runs"],
    [{ max_timeout_s: 0 }, "/max_timeout_s"], [{ backends: { toString: { enabled: false } } }, "/backends/toString"],
    [{ backends: { ["__proto__"]: { enabled: false } } }, "/backends/__proto__"],
  ] as const) {
    await writeFile(file, JSON.stringify(value));
    const result = await inspectProject(top, owner);
    assert.ok(result?.state === "invalid");
    assert.equal(result.problems[0].split(": ")[0], path);
  }
  const key = "x".repeat(70);
  await writeFile(file, JSON.stringify({ [key]: 1, "a\nb": 2, max_timeout_s: false,
    backends: { agy: { enabled: true } } }));
  const result = await inspectProject(top, owner);
  assert.ok(result?.state === "invalid");
  assert.deepEqual(result.problems.sort(), [
    "/" + key.slice(0, 64) + ": unknown key", "/a\\nb: unknown key",
    "/max_timeout_s: must be a positive integer", "/backends/agy/enabled: must be false",
  ].sort());
  // Only the owner's config grants web access (#204).
  await writeFile(file, JSON.stringify({ roles: { explorer: { codex: { model: "m", web: true } } } }));
  const roles = await inspectProject(top, owner);
  assert.ok(roles?.state === "invalid");
  assert.deepEqual(roles.problems, ["/roles: unknown key"]);
  await writeFile(file, JSON.stringify({ backends: { agy: { enable: false } } }));
  const misspelt = await inspectProject(top, owner);
  assert.ok(misspelt?.state === "invalid");
  assert.deepEqual(misspelt.problems.sort(), ["/backends/agy/enable: unknown key", "/backends/agy/enabled: required"].sort());
});

test("run refusal never contains repository text", async (t) => {
  const { top, file } = await setup(t);
  await writeFile(file, Buffer.concat([Buffer.from('{"protected_paths":["'), Buffer.from([0xff]), Buffer.from('"]}')]));
  assert.equal((await inspectProject(top, owner))?.state, "invalid");
  const marker = "unique-policy-marker-38";
  for (const text of ["{" + marker, JSON.stringify({ [marker]: true })]) {
    await writeFile(file, text);
    await assert.rejects(loadProjectPolicy(top, owner), (err) => {
      assert.ok(err instanceof PolicyError);
      assert.equal(err.reason, "project_policy_invalid");
      assert.equal(err.message, "the project policy file is invalid");
      assert.ok(!String(err.stack).includes(marker));
      return true;
    });
  }
});

test("refuses readable symlinks, directories and FIFOs", async (t) => {
  const { top, file } = await setup(t);
  const target = join(top, "valid");
  await writeFile(target, "{}");
  await symlink(target, file);
  assert.equal((await inspectProject(top, owner))?.state, "invalid");
  await rm(file);
  await mkdir(file);
  assert.equal((await inspectProject(top, owner))?.state, "invalid");
  await rm(file, { recursive: true });
  execFileSync("mkfifo", [file]);
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { inspectProject } from "./src/project.ts";
    import { configSchema } from "./src/config.ts";
    if ((await inspectProject(process.argv[1], configSchema.parse({})))?.state !== "invalid") process.exit(1);
  `, top], { timeout: 5000, killSignal: "SIGKILL" });
});

test("bounds the actual bytes read even when the file grows after stat", async (t) => {
  const { top, file } = await setup(t);
  await writeFile(file, "{}".padEnd(65536));
  assert.equal((await inspectProject(top, owner))?.state, "applied");
  const handle = await open(file);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const stat = prototype.stat;
  t.mock.method(prototype, "stat", async function (this: typeof handle) {
    const before = await stat.call(this);
    await appendFile(file, " ");
    return before;
  }, { times: 1 });
  assert.equal((await inspectProject(top, owner))?.state, "invalid");
  assert.equal((await inspectProject(top, owner))?.state, "invalid");
});

test("only git's own word for no repository drops the project policy (#245)", { timeout: 30_000 }, async (t) => {
  const { top } = await setup(t);
  const plain = await realpath(await mkdtemp(join(tmpdir(), "project-none-")));
  t.after(() => rm(plain, { recursive: true, force: true }));
  await git(plain, ["init", "-q", "--bare", "bare.git"]);
  for (const cwd of [plain, join(plain, "bare.git"), join(top, ".git")]) assert.equal(await inspectProject(cwd, owner), undefined, cwd);
  await writeFile(join(plain, ".git"), "gitdir: /nonexistent\n");
  assert.equal((await inspectProject(plain, owner))?.state, "invalid");
  lowLimits(t, { read: 500 });
  const unsafe = "echo \"fatal: detected dubious ownership in repository at '/x'\" >&2; exit 128";
  for (const action of [HANG, LATE, "exit 1", unsafe]) {
    const restore = fakeGit(t, "--show-toplevel", action);
    assert.deepEqual(await inspectProject(top, owner),
      { top, key: top, state: "invalid", problems: ["/: git could not tell whether this is a repository"] }, action);
    await assert.rejects(loadProjectPolicy(top, owner), { reason: "project_policy_invalid" });
    restore();
  }
});

test("a repository cannot trust itself for agy (#243)", async (t) => {
  const { top, file } = await setup(t);
  await writeFile(file, JSON.stringify({ backends: { agy: { trusted_folders: [top] } } }));
  await assert.rejects(loadProjectPolicy(top, configSchema.parse({})), { reason: "project_policy_invalid" });
});
