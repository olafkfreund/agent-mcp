import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ConfigError, configFiles, configSchema, loadConfig, renderSchema, skillDirectory, skillFolders, stateDir, worktreeRoot } from "../src/config.ts";
import { resolveReadDirs, resolveSkills } from "../src/policy.ts";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const example = JSON.parse(read("examples/config.example.json"));
const overlay = JSON.parse(read("examples/owner-overlay.example.json"));

// A temporary HOME holding an optional base config and overlay.
function setup(t: TestContext, base?: unknown, over?: unknown, extra?: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "agent-mcp-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const env: Record<string, string> = { HOME: home, ...extra };
  if (base !== undefined) {
    mkdirSync(join(home, ".config/agent-mcp"), { recursive: true });
    writeFileSync(join(home, ".config/agent-mcp/config.json"), text(base));
  }
  if (over !== undefined) {
    writeFileSync(join(home, "overlay.json"), text(over));
    env.AGENT_MCP_CONFIG = "~/overlay.json";
  }
  return { home, env };
}

test("both examples validate", () => {
  assert.deepEqual(configSchema.parse(example).policy.required_guards, {});
  const owner = configSchema.parse(overlay);
  assert.equal(owner.roles.worker?.codex?.model, "gpt-6.2-sol");
  assert.equal(owner.roles.explorer?.agy?.model, "gemini-4-hydrogen-low");
  assert.deepEqual(owner.policy.extra_credential_paths, ["/run/agenix", "/run/secrets"]);
});

test("configFiles returns the base followed by the optional overlay", (t) => {
  const { home, env } = setup(t);
  const base = join(home, ".config/agent-mcp/config.json");
  assert.deepEqual(configFiles(env), [base]);
  assert.deepEqual(configFiles({ ...env, AGENT_MCP_CONFIG: "~/overlay.json" }), [base, join(home, "overlay.json")]);
});

test("missing files give the defaults", (t) => {
  const { home, env } = setup(t);
  const config = loadConfig(env);
  assert.throws(() => loadConfig({ ...env, AGENT_MCP_CONFIG: join(home, "absent.json") }), /does not exist/);
  assert.deepEqual(config.policy.protected_branches, ["main", "master"]);
  assert.deepEqual(config.policy.transient_errors, ["connecting to sandbox server"]);
  assert.equal(config.policy.max_depth, 2);
  assert.equal(config.policy.default_timeout_s, 1200);
  assert.equal(config.policy.max_concurrent_runs, 4);
  assert.equal(config.policy.max_queued_runs, 100);
  assert.equal(config.policy.queue_timeout_s, undefined);
  assert.equal(config.backends.codex.profile_mode, "app-server");
  assert.equal(config.backends.claude.enabled, true);
  assert.equal(config.backends.agy.enabled, true);
  assert.deepEqual(config.herdr, { enabled: false, wrapper: "herdr-run" });
  assert.equal(stateDir(env), join(home, ".local/state/agent-mcp"));
  assert.equal(stateDir({ ...env, XDG_STATE_HOME: "relative" }), stateDir(env));
});

test("the overlay wins; objects merge, arrays replace, ~ expands", (t) => {
  const base = { ...example, policy: { ...example.policy, max_depth: 1, protected_branches: ["release"] } };
  const { home, env } = setup(t, base, overlay);
  const config = loadConfig(env);
  assert.equal(config.roles.worker?.claude?.model, "sonnet");
  assert.deepEqual(config.roles.worker?.child_mcp, []);
  assert.equal(config.policy.max_depth, 1);
  assert.deepEqual(config.policy.protected_branches, ["release"]);
  assert.deepEqual(config.policy.protected_paths, [join(home, ".config/nixos")]);
  assert.equal(config.herdr.enabled, true);

  const replaced = setup(t, base, { policy: { protected_branches: ["trunk"] } });
  assert.deepEqual(loadConfig(replaced.env).policy.protected_branches, ["trunk"]);
});

test("XDG_CONFIG_HOME, child_mcp inherit and extra backends are accepted", (t) => {
  const { home, env } = setup(t);
  mkdirSync(join(home, "xdg/agent-mcp"), { recursive: true });
  writeFileSync(
    join(home, "xdg/agent-mcp/config.json"),
    JSON.stringify({
      roles: { worker: { child_mcp: "inherit", other: { model: "m" } } },
      backends: { other: { binary: "~/bin/other" } },
    }),
  );
  const config = loadConfig({ ...env, XDG_CONFIG_HOME: join(home, "xdg") });
  assert.equal(config.roles.worker?.child_mcp, "inherit");
  assert.equal(config.backends.other?.binary, join(home, "bin/other"));
});

test("bad configs are rejected, naming the file and path", (t) => {
  const cases: [unknown, RegExp][] = [
    [{ roles: { boss: {} } }, /boss/],
    [{ roles: { worker: { other: { effort: "low" } } } }, /roles\.worker\.other\.model/],
    [{ roles: { worker: { codex: { model: "m", sandbox: "none" } } } }, /roles\.worker\.codex\.sandbox/],
    [{ roles: { worker: { child_mcp: "all" } } }, /roles\.worker\.child_mcp/],
    [{ roles: { worker: { alow_delegate: true } } }, /alow_delegate/],
    [{ policy: { protected_paths: ["repo"] } }, /policy\.protected_paths/],
    ...["./claude", "bin/claude", "../claude", ""].map((binary): [unknown, RegExp] => [{ backends: { claude: { binary } } }, /backends\.claude\.binary/]),
    [{ policy: { required_guards: { codxe: [] } } }, /policy\.required_guards\.codxe/],
    [{ policy: { default_timeout_s: 4000 } }, /policy\.default_timeout_s/],
    [{ backends: { claude: { profile_mode: "exec" } } }, /profile_mode/],
    ["{ nope", /invalid JSON/],
    ["[]", /expected a JSON object/],
  ];
  for (const [bad, message] of cases) {
    const { env } = setup(t, example, bad);
    assert.throws(
      () => loadConfig(env),
      (error: Error) => error.message.includes("overlay.json:") && message.test(error.message),
      String(message),
    );
  }
  assert.throws(() => loadConfig(setup(t, { nope: 1 }, overlay).env), /config\.json: invalid config/);
});

test("credential paths: defaults, additions and replacement expand ~; relative paths are refused (#88)", (t) => {
  const { home, env } = setup(t, example);
  const policy = loadConfig(env).policy;
  assert.equal(policy.credential_paths.length, 31);
  assert.ok(policy.credential_paths.includes(join(home, ".ssh")));
  assert.ok(policy.credential_paths.includes(join(home, ".gemini/oauth_creds.json")));
  for (const entry of ["antigravity-cli/settings.json", "config/config.json", "config/hooks.json",
    "config/mcp_config.json", "config/hooks", "config/plugins"]) {
    assert.ok(policy.credential_paths.includes(join(home, ".gemini", entry)), entry);
  }
  for (const dir of ["config", "config/skills"]) {
    const folder = join(home, ".gemini", dir);
    assert.ok(policy.credential_paths.every((path) => folder !== path && !folder.startsWith(path + "/")), folder);
  }
  assert.ok(policy.credential_paths.every((path) => path.startsWith(home + "/")));
  assert.deepEqual(policy.extra_credential_paths, []);
  const extra = setup(t, example, { policy: { extra_credential_paths: ["~/cred/", "/srv/cred//", "/"] } });
  const added = loadConfig(extra.env).policy;
  assert.equal(added.credential_paths.length, 31);
  // A trailing slash is dropped, so a command naming the bare path still matches (#88 review).
  assert.deepEqual(added.extra_credential_paths, [join(extra.home, "cred"), "/srv/cred", "/"]);
  const replaced = loadConfig(setup(t, example, { policy: { credential_paths: [] } }).env).policy;
  assert.deepEqual(replaced.credential_paths, []);
  for (const key of ["credential_paths", "extra_credential_paths"]) {
    const { env: bad } = setup(t, example, { policy: { [key]: ["relative"] } });
    assert.throws(() => loadConfig(bad), new RegExp(`policy\\.${key}`));
  }
});

test("password managers, keyrings and tool logins are credential paths by default", async (t) => {
  const stores = ["~/.config/sops/age", "~/.config/op", "~/.password-store", "~/.local/share/keyrings",
    "~/.config/rclone/rclone.conf", "~/.terraform.d/credentials.tfrc.json", "~/.cargo/credentials.toml", "~/.config/glab-cli"];
  const paths = configSchema.parse({}).policy.credential_paths;
  assert.deepEqual(stores.filter((path) => !paths.includes(path)), []);

  const { home, env } = setup(t);
  const store = join(home, ".password-store");
  mkdirSync(store);
  await assert.rejects(resolveReadDirs([store], tmpdir(), loadConfig(env)), /must not overlap credential paths/);
});

test("CODEX_HOME adds its auth.json only with the default credential list (#150)", (t) => {
  const plain = setup(t, example);
  assert.equal(loadConfig(plain.env).generated_credentials, undefined);

  const abs = setup(t, example, undefined, { CODEX_HOME: "/x/codex/" });
  const absConfig = loadConfig(abs.env);
  assert.equal(absConfig.policy.credential_paths.length, 32);
  assert.ok(absConfig.policy.credential_paths.includes("/x/codex/auth.json"));
  assert.ok(absConfig.policy.credential_paths.includes(join(abs.home, ".codex/auth.json")));
  assert.deepEqual(absConfig.generated_credentials, ["/x/codex/auth.json"]);

  const markers = setup(
    t,
    example,
    { policy: { coder_markers: { codex: { CODEX_HOME: "/child/" } } } },
    { CODEX_HOME: "/parent" },
  );
  const markersConfig = loadConfig(markers.env);
  assert.equal(markersConfig.policy.credential_paths.length, 33);
  assert.ok(markersConfig.policy.credential_paths.includes("/parent/auth.json"));
  assert.ok(markersConfig.policy.credential_paths.includes("/child/auth.json"));
  assert.deepEqual(markersConfig.generated_credentials, ["/parent/auth.json", "/child/auth.json"]);

  const sameMarker = setup(
    t,
    example,
    { policy: { coder_markers: { codex: { CODEX_HOME: "/parent/" } } } },
    { CODEX_HOME: "/parent" },
  );
  const sameConfig = loadConfig(sameMarker.env);
  assert.equal(sameConfig.policy.credential_paths.filter((p) => p === "/parent/auth.json").length, 1);
  assert.deepEqual(sameConfig.generated_credentials, ["/parent/auth.json"]);

  const rel = setup(t, example, undefined, { CODEX_HOME: "rel/codex" });
  const relConfig = loadConfig(rel.env);
  assert.equal(relConfig.policy.credential_paths.length, 31);
  assert.deepEqual(relConfig.generated_credentials, ["rel/codex/auth.json"]);

  const dotdot = setup(t, example, undefined, { CODEX_HOME: "/a/link/../x" });
  const dotdotConfig = loadConfig(dotdot.env);
  assert.ok(dotdotConfig.policy.credential_paths.includes("/a/link/../x/auth.json"));
  assert.ok(!dotdotConfig.policy.credential_paths.includes("/a/x/auth.json"));
  assert.deepEqual(dotdotConfig.generated_credentials, ["/a/link/../x/auth.json"]);

  const literalTilde = setup(t, example, undefined, { CODEX_HOME: "~/.codex" });
  const tildeConfig = loadConfig(literalTilde.env);
  assert.equal(tildeConfig.policy.credential_paths.length, 31);
  assert.ok(tildeConfig.policy.credential_paths.includes(join(literalTilde.home, ".codex/auth.json")));
  assert.deepEqual(tildeConfig.generated_credentials, ["~/.codex/auth.json"]);

  const defaultHome = setup(t, example);
  const defaultHomeConfig = loadConfig({ ...defaultHome.env, CODEX_HOME: join(defaultHome.home, ".codex") });
  assert.equal(defaultHomeConfig.policy.credential_paths.length, 31);
  assert.deepEqual(defaultHomeConfig.generated_credentials, [join(defaultHome.home, ".codex/auth.json")]);

  const explicitEmpty = setup(
    t,
    example,
    { policy: { credential_paths: [], coder_markers: { codex: { CODEX_HOME: "/child" } } } },
    { CODEX_HOME: "/x/codex" },
  );
  const emptyConfig = loadConfig(explicitEmpty.env);
  assert.deepEqual(emptyConfig.policy.credential_paths, []);
  assert.equal(emptyConfig.generated_credentials, undefined);

  const explicitList = setup(
    t,
    example,
    { policy: { credential_paths: ["/x/link/../protected"], coder_markers: { codex: { CODEX_HOME: "/child" } } } },
    { CODEX_HOME: "/x/codex" },
  );
  const listConfig = loadConfig(explicitList.env);
  assert.deepEqual(listConfig.policy.credential_paths, ["/x/link/../protected"]);
  assert.equal(listConfig.generated_credentials, undefined);
});

test("the committed JSON Schema is current", () => {
  assert.equal(read("schema/config.schema.json"), renderSchema());
});

test("worktrees: the default root, ~/ expansion, and safe entries only (#34)", (t) => {
  const { home, env } = setup(t, {});
  assert.equal(loadConfig(env).worktrees.root, join(home, ".local/share/agent-mcp/worktrees"));
  assert.equal(worktreeRoot({ HOME: home, XDG_DATA_HOME: "/data" }), "/data/agent-mcp/worktrees");
  assert.equal(worktreeRoot({ HOME: home, XDG_DATA_HOME: "relative" }), join(home, ".local/share/agent-mcp/worktrees"));
  const custom = setup(t, { worktrees: { root: "~/trees" } });
  assert.equal(loadConfig(custom.env).worktrees.root, join(custom.home, "trees"));
  const defaults = configSchema.parse({}).worktrees;
  assert.deepEqual([defaults.copy, defaults.symlink, defaults.retain_days], [[], [], 7]);
  for (const retain_days of [-1, 1.5]) assert.ok(!configSchema.safeParse({ worktrees: { retain_days } }).success, String(retain_days));
  for (const entry of ["../x", "/abs", "a/../b", "./a", "-x", ".git", ".git/config", "a//b", "a/", ""]) {
    for (const key of ["copy", "symlink"]) {
      assert.ok(!configSchema.safeParse({ worktrees: { [key]: [entry] } }).success, `${key} ${entry}`);
    }
  }
  assert.ok(configSchema.safeParse({ worktrees: { copy: [".env", "config/local.json"], symlink: ["node_modules"] } }).success);
  assert.ok(!configSchema.safeParse({ worktrees: { root: "relative" } }).success);
});

test("defaults and concurrency caps name only configured backends and the four roles (#38)", () => {
  const parsed = configSchema.parse({
    defaults: { kinds: { review: "codex" }, roles: { worker: "claude" }, wait_s: 5 },
    policy: { max_concurrent_per_backend: { codex: 1 }, max_concurrent_per_role: { worker: 2 } },
  });
  assert.deepEqual(parsed.defaults, { kinds: { review: "codex" }, roles: { worker: "claude" }, wait_s: 5 });
  assert.equal(configSchema.parse({}).defaults.wait_s, 20);
  for (const bad of [
    { defaults: { kinds: { review: "nope" } } },
    { defaults: { roles: { worker: "nope" } } },
    { defaults: { kinds: { plan: "codex" } } },
    { defaults: { wait_s: 51 } },
    { policy: { max_concurrent_per_backend: { nope: 1 } } },
    { policy: { max_concurrent_per_backend: { codex: 0 } } },
    { policy: { max_concurrent_per_role: { workre: 1 } } },
  ]) assert.equal(configSchema.safeParse(bad).success, false, JSON.stringify(bad));
});

test("on_finish starts with a command name or an absolute path, never a relative path (#40)", () => {
  for (const ok of [["notify-send", "agent-mcp", "{state}"], ["/run/current-system/sw/bin/notify-send"]]) {
    assert.deepEqual(configSchema.parse({ notifications: { on_finish: ok } }).notifications.on_finish, ok);
  }
  assert.equal(configSchema.parse({}).notifications.timeout_s, 10);
  for (const bad of [["./hook"], ["hooks/finish"], [], [""], Array(17).fill("x")]) {
    assert.equal(configSchema.safeParse({ notifications: { on_finish: bad } }).success, false, JSON.stringify(bad));
  }
  for (const timeout_s of [0, 61, 1.5]) {
    assert.equal(configSchema.safeParse({ notifications: { timeout_s } }).success, false, String(timeout_s));
  }
});


test("both policy timeouts fit a Node timer: 2 147 483 s is accepted and 2 147 484 s refused", () => {
  const max = 2_147_483;
  const policy = configSchema.parse({ policy: { default_timeout_s: max, max_timeout_s: max } }).policy;
  assert.deepEqual([policy.default_timeout_s, policy.max_timeout_s], [max, max]);
  assert.equal(configSchema.safeParse({ policy: { max_timeout_s: max + 1 } }).success, false);
  assert.equal(configSchema.safeParse({ policy: { default_timeout_s: max + 1, max_timeout_s: max } }).success, false);
  const issues = configSchema.safeParse({ policy: { default_timeout_s: max + 1, max_timeout_s: max + 1 } }).error?.issues ?? [];
  assert.deepEqual(issues.map(({ path }) => path.join(".")).sort(), ["policy.default_timeout_s", "policy.max_timeout_s"]);
});

test("backends.codex.trust_cwd was removed: a config that sets it fails to load (#62)", (t) => {
  assert.equal(configSchema.safeParse({ backends: { codex: { trust_cwd: true } } }).success, false);
  for (const value of [true, false]) {
    assert.throws(() => loadConfig(setup(t, { backends: { codex: { trust_cwd: value } } }).env), (error) => {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.publicMessage, "the config file is invalid or unreadable");
      return true;
    });
  }
});

test("the herdr wrapper and a guard probe's command are a bare name, an absolute path or ~/", () => {
  const issues = (config: unknown) => configSchema.safeParse(config).error?.issues.map(({ path }) => path.join(".")) ?? [];
  const cases: [string, boolean][] = [["./tools/herdr-run", false], ["tools/herdr-run", false], ["../x", false],
    ["herdr-run", true], ["/x/herdr-run", true], ["~/bin/herdr-run", true]];
  for (const [path, accepted] of cases) {
    assert.deepEqual(issues({ herdr: { wrapper: path } }), accepted ? [] : ["herdr.wrapper"], path);
    // Only the first word is a command: a later argument may be any path.
    assert.deepEqual(issues({ policy: { guard_probe: { codex: [path, "./argument"] } } }), accepted ? [] : ["policy.guard_probe.codex"], path);
  }
  assert.deepEqual(issues({ policy: { guard_probe: { codex: [] } } }), ["policy.guard_probe.codex"]);
});

test("a Claude role's lean block takes one tool name per element (#106)", () => {
  const parse = (lean: unknown) => configSchema.safeParse({ roles: { reviewer: { claude: { model: "sonnet", lean } } } }).success;
  for (const lean of [{}, { tools: ["Read"] }, { tools: [] }, { tools: false }, { tools: true },
    { connectors: true, exclude_dynamic: false, skill_budget: 0, slash_commands: true }]) {
    assert.equal(parse(lean), true, JSON.stringify(lean));
  }
  for (const lean of [{ colour: 1 }, { tools: ["Read,Edit"] }, { tools: ["default"] }, { tools: [""] }, { skill_budget: -1 }]) {
    assert.equal(parse(lean), false, JSON.stringify(lean));
  }
  assert.equal(configSchema.safeParse({ roles: { reviewer: { codex: { model: "m", lean: {} } } } }).success, false);
});

test("skill names, role skill lists and trusted folders (#110)", () => {
  const role = (skills: unknown) => configSchema.safeParse({ roles: { worker: { skills } } }).success;
  for (const skills of [[], ["nixos"], ["a.b_c-1", "x"], ["*"]]) assert.equal(role(skills), true, JSON.stringify(skills));
  for (const skills of [["a", "*"], ["a/b"], [".."], [".hidden"], [""], ["*", "*"]]) {
    assert.equal(role(skills), false, JSON.stringify(skills));
  }
  const folders = (value: unknown) => configSchema.safeParse({ skills: { folders: value } }).success;
  assert.equal(folders(["/a", "~/b"]), true);
  for (const value of [[], ["relative"], ["./a"]]) assert.equal(folders(value), false, JSON.stringify(value));
  const env = { HOME: "/home/u" };
  assert.deepEqual(skillFolders(configSchema.parse({}), env),
    ["/home/u/.agents/skills", "/home/u/.claude/skills", "/home/u/.codex/skills", "/home/u/.gemini/config/skills"]);
  assert.deepEqual(skillFolders(configSchema.parse({ skills: { folders: ["/x"] } }), env), ["/x"]);
  // Relative CODEX_HOME and CLAUDE_CONFIG_DIR are not trusted.
  assert.deepEqual(skillFolders(configSchema.parse({}), { ...env, CODEX_HOME: "local", CLAUDE_CONFIG_DIR: "rel" }),
    ["/home/u/.agents/skills", "/home/u/.gemini/config/skills"]);
});

test("loadConfig expands ~ in skill folders (#110)", (t) => {
  const { home, env } = setup(t);
  mkdirSync(join(home, ".config/agent-mcp"), { recursive: true });
  writeFileSync(join(home, ".config/agent-mcp/config.json"), JSON.stringify({ skills: { folders: ["~/s", "/abs"] } }));
  assert.deepEqual(loadConfig(env).skills.folders, [join(home, "s"), "/abs"]);
});

test("child_mcp_tools: one allow or block list per listed server, patterns only (#114)", () => {
  const parse = (child_mcp: unknown, child_mcp_tools: unknown) =>
    configSchema.safeParse({ roles: { reviewer: { child_mcp, child_mcp_tools } } }).success;
  assert.equal(parse(["github", "llm-index"], {
    github: { allow: ["get_*", "list_*", "search_*"] }, "llm-index": { block: ["reindex"] },
  }), true);
  assert.equal(parse("inherit", { github: { allow: ["*"] } }), true);
  assert.equal(parse(["a"], { a: { allow: ["x"], block: ["y"] } }), false, "both lists");
  assert.equal(parse(["a"], { a: {} }), false, "neither list");
  assert.equal(parse(["a"], { a: { allow: [] } }), false, "empty list");
  for (const pattern of ["a?", "a/b", "a b", "x".repeat(129), ""]) {
    assert.equal(parse(["a"], { a: { allow: [pattern] } }), false, pattern);
  }
  assert.equal(parse(["a"], { a: { allow: ["x".repeat(128)] } }), true);
  assert.equal(parse(["a"], { a: { allow: Array.from({ length: 65 }, (_, i) => `t${i}`) } }), false, "65 patterns");
  const outside = configSchema.safeParse({ roles: { reviewer: { child_mcp: ["a"], child_mcp_tools: { b: { allow: ["x"] } } } } });
  assert.equal(outside.success, false);
  assert.match(JSON.stringify(outside.error?.issues), /child_mcp_tools.*b|names a server/);
  assert.equal(configSchema.parse({ roles: { reviewer: {} } }).roles.reviewer?.child_mcp_tools, undefined);
});

test("a config file with a __proto__ key is refused, since zod would drop it with its rule (#114)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "agent-mcp-proto-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "agent-mcp"));
  writeFileSync(join(home, "agent-mcp", "config.json"),
    '{"roles":{"reviewer":{"child_mcp":["__proto__"],"child_mcp_tools":{"__proto__":{"block":["*"]}}}}}');
  assert.throws(() => loadConfig({ XDG_CONFIG_HOME: home }), /__proto__ is not allowed as a key/);
});

// The spec's example ladder (#118).
const routing = {
  ladder: [
    { id: "r0", claude: { model: "haiku", effort: "low" }, codex: { model: "gpt-6-luna", effort: "low" }, agy: { model: "gemini-4-hydrogen-low" } },
    { id: "r1", claude: { model: "haiku", effort: "medium" }, codex: { model: "gpt-6-luna", effort: "medium" }, agy: { model: "gemini-4-hydrogen-low" } },
    { id: "r3", claude: { model: "sonnet", effort: "medium" }, codex: { model: "gpt-6.2-sol", effort: "medium" }, agy: { model: "gemini-4-hydrogen-medium" } },
    { id: "r5", claude: { model: "opus", effort: "medium" }, codex: { model: "gpt-6.2-astra", effort: "medium" }, agy: { model: "gemini-4-neon-medium" } },
    { id: "r6", claude: { model: "opus", effort: "high" }, codex: { model: "gpt-6.2-astra", effort: "high" }, agy: { model: "gemini-4-neon-high" } },
  ],
  start: { light: "r0", standard: "r3", heavy: "r6" },
  floors: { roles: { reviewer: "r5", manager: "r5" }, tiers: { standard: "r3", heavy: "r5" }, domains: { security: "r5", data: "r5" } },
};

test("routing: the example ladder parses with memory_days 90, and no routing parses as before", () => {
  const parsed = configSchema.parse({ routing }).routing!;
  assert.equal(parsed.memory_days, 90);
  assert.equal(parsed.ladder.length, 5);
  assert.deepEqual(configSchema.parse({ routing }).policy, configSchema.parse({}).policy);
  assert.equal(configSchema.parse({}).routing, undefined);
});

test("routing: unknown and duplicate ids, a rung with no backend and a bad ladder length are rejected", () => {
  const issues = (value: unknown) => {
    const result = configSchema.safeParse({ routing: value });
    assert.equal(result.success, false);
    return result.error!.issues.map(({ path, message }) => `${path.join(".")}: ${message}`);
  };
  assert.deepEqual(issues({ ...routing, start: { heavy: "r9" } }), ["routing.start.heavy: unknown rung id"]);
  assert.deepEqual(issues({ ...routing, floors: { domains: { security: "r7" } } }), ["routing.floors.domains.security: unknown rung id"]);
  assert.deepEqual(issues({ ...routing, ladder: [...routing.ladder, { id: "r0", claude: { model: "x" } }] }), ["routing.ladder.5.id: duplicate rung id"]);
  assert.deepEqual(issues({ ladder: [{ id: "a" }, { id: "b", codex: { model: "x" } }] }), ["routing.ladder.0: a rung needs at least one backend"]);
  issues({ ladder: [routing.ladder[0]] });
  issues({ ladder: Array.from({ length: 17 }, (_, i) => ({ id: `r${i}`, claude: { model: "x" } })) });
});

test("a Claude role's fallback models: 1 to 3 plain names, each in allowed_models when the role has one (#208)", () => {
  const parse = (fallback_models: unknown, allowed_models?: string[]) =>
    configSchema.safeParse({ roles: { worker: { allowed_models, claude: { model: "opus", fallback_models } } } }).success;
  for (const list of [["sonnet"], ["a", "b", "c"], ["claude-sonnet-4-5", "us.vendor/model:1"]]) assert.equal(parse(list), true, JSON.stringify(list));
  for (const list of [[], ["a", "b", "c", "d"], ["--x"], ["a,b"], [""], ["a b"], ["x".repeat(65)], "sonnet"]) {
    assert.equal(parse(list), false, JSON.stringify(list));
  }
  assert.equal(parse(["sonnet", "haiku"], ["opus", "sonnet", "haiku"]), true);
  assert.equal(parse(["sonnet", "haiku"], ["opus", "sonnet"]), false);
  assert.equal(configSchema.safeParse({ roles: { worker: { codex: { model: "m", fallback_models: ["a"] } } } }).success, false);
});

test("project_settings is a boolean of a Claude binding only", () => {
  const parse = (backend: string, project_settings: unknown) =>
    configSchema.safeParse({ roles: { worker: { [backend]: { model: "m", project_settings } } } }).success;
  assert.deepEqual([true, false, "yes"].map((value) => parse("claude", value)), [true, true, false]);
  assert.equal(parse("codex", true), false);
  assert.equal(parse("agy", true), false);
});

test("skills are read where Codex and Claude themselves look for a path with link/.. (#246)", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-mcp-dots-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "real", "sub"), { recursive: true });
  mkdirSync(join(root, "text"));
  symlinkSync(join(root, "real", "sub"), join(root, "text", "link"));
  for (const name of ["real", "text"]) {
    mkdirSync(join(root, name, "skills", "one"), { recursive: true });
    writeFileSync(join(root, name, "skills", "one", "SKILL.md"), `the ${name} one`);
  }
  const dots = `${root}/text/link/..`;
  const read = async (backend: string, env: NodeJS.ProcessEnv) => {
    const config = configSchema.parse({ roles: { worker: { skills: ["one"] } } });
    return (await resolveSkills(config, "worker", ["one"], [skillDirectory(backend, env)])).text;
  };
  // Codex lets the system follow the link; Claude drops `link/..` from the text first.
  assert.match(await read("codex", { CODEX_HOME: dots }), /the real one/);
  assert.match(await read("claude", { CLAUDE_CONFIG_DIR: dots }), /the text one/);
  assert.equal(skillDirectory("codex", { CODEX_HOME: "/none/../x" }), "/x/skills");
});

test("agy trusts no folder by default, and ~/ is expanded (#243)", (t) => {
  assert.deepEqual(loadConfig(setup(t, {}).env).backends.agy.trusted_folders, []);
  const { home, env } = setup(t, { backends: { agy: { trusted_folders: ["~/code", "/srv/x"] } } });
  assert.deepEqual(loadConfig(env).backends.agy.trusted_folders, [join(home, "code"), "/srv/x"]);
  assert.throws(() => loadConfig(setup(t, { backends: { agy: { trusted_folders: ["code"] } } }).env), /absolute path/);
});
