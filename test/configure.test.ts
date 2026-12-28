import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { configDir, configSchema, loadConfig, loadRawBase, stateDir } from "../src/config.ts";
import { isManaged, loadPreview, loosening, mergePatch, previewConfig, redact, savePreview, sha256 } from "../src/configure.ts";
import { apply, writable } from "../src/install.ts";

function schemaPaths(schema: z.core.$ZodType, prefix = ""): string[] {
  const at = (key: string) => prefix ? `${prefix}.${key}` : key;
  const paths = (key: string, child: z.core.$ZodType) => [at(key), ...schemaPaths(child, at(key))];
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault) {
    return schemaPaths(schema.unwrap(), prefix);
  }
  if (schema instanceof z.ZodObject) {
    const keys = Object.entries(schema.shape).flatMap(([key, child]) => paths(key, child));
    const catchall = schema.def.catchall;
    if (catchall && !(catchall instanceof z.ZodNever)) keys.push(...paths("*", catchall));
    return keys;
  }
  if (schema instanceof z.ZodRecord) return paths("*", schema.valueType);
  if (schema instanceof z.ZodArray) return schemaPaths(schema.element, at("[]"));
  if (schema instanceof z.ZodUnion) return schema.options.flatMap((child: z.core.$ZodType) => schemaPaths(child, prefix));
  return [];
}

function atPath(path: string, value: unknown): object {
  const keys = path.replaceAll("*", "custom").split(".");
  const leaf = keys.pop()!;
  return keys.reduceRight<object>((child, key) => ({ [key]: child }), value === undefined ? {} : { [leaf]: value });
}

test("the loosening table covers every config schema path", () => {
  const rows = new Map<string, [unknown, unknown, string[]]>();
  const add = (path: string, before: unknown, after: unknown, safe = false) => {
    rows.set(path, [atPath(path, before), atPath(path, after), safe ? [] : [path.replaceAll("*", "custom")]]);
  };
  add("$schema", "old", "new");
  add("roles", { worker: {} }, undefined);
  for (const role of ["manager", "reviewer", "worker", "explorer"]) {
    const prefix = `roles.${role}`;
    add(prefix, undefined, {});
    add(`${prefix}.child_mcp`, ["a", "b"], ["a"], true);
    add(`${prefix}.allow_delegate`, true, false, true);
    add(`${prefix}.allowed_models`, ["a", "b"], ["a"], true);
    add(`${prefix}.skills`, ["a", "b"], ["a"], true);
    add(`${prefix}.child_mcp_tools`, undefined, { a: { allow: ["x"] } }, true);
    add(`${prefix}.child_mcp_tools.*`, { allow: ["x"] }, undefined);
    add(`${prefix}.child_mcp_tools.*.allow`, ["x", "y"], ["x"], true);
    add(`${prefix}.child_mcp_tools.*.block`, ["x", "y"], ["x"]);
    for (const backend of ["claude", "codex", "agy", "*"]) {
      const binding = `${prefix}.${backend}`;
      add(binding, undefined, { model: "a" });
      add(`${binding}.model`, "a", "b");
      add(`${binding}.effort`, "low", "high", true);
      if (backend === "codex") add(`${binding}.service_tier`, "default", "priority");
      add(`${binding}.mode`, "a", "b");
      add(`${binding}.sandbox`, undefined, backend === "agy" ? false : "danger-full-access");
      add(`${binding}.permission_mode`, "acceptEdits", "bypassPermissions");
      add(`${binding}.agent`, "a", "b");
      add(`${binding}.profile`, "a", "b");
    }
    const lean = `${prefix}.claude.lean`;
    add(lean, undefined, {});
    add(`${lean}.connectors`, false, true);
    add(`${lean}.exclude_dynamic`, true, false);
    add(`${lean}.skill_budget`, 1500, 0);
    add(`${lean}.tools`, ["Read"], ["Read", "Edit"]);
    add(`${lean}.slash_commands`, false, true);
    add(`${prefix}.claude.fallback_models`, ["a", "b"], ["a"]);
    add(`${prefix}.claude.web`, false, true);
    add(`${prefix}.claude.project_settings`, false, true);
    add(`${prefix}.codex.web`, false, true);
  }
  add("skills", { folders: ["/a"] }, undefined);
  add("skills.folders", ["/a", "/b", "/c"], ["/a", "/b"], true);
  add("backends", { codex: {} }, undefined);
  for (const backend of ["claude", "codex", "agy", "*"]) {
    const prefix = `backends.${backend}`;
    add(prefix, {}, undefined);
    add(`${prefix}.enabled`, true, false, true);
    add(`${prefix}.binary`, "/old", "/new");
    add(`${prefix}.extra_env`, [], ["NAME"]);
    add(`${prefix}.allow_unverified`, true, false, true);
  }
  add("backends.codex.profile_mode", "app-server", "exec");
  add("backends.agy.transport", "acp", "print");
  add("backends.agy.trusted_folders", ["/a", "/b"], ["/a"], true);
  add("policy", { protected_paths: ["/safe"] }, undefined);
  add("policy.protected_paths", ["/safe"], ["/more", "/safe"], true);
  add("policy.protected_branches", ["main"], ["main", "release"], true);
  add("policy.credential_paths", ["/a"], ["/a", "/b"], true);
  add("policy.extra_credential_paths", ["/a"], ["/a", "/b"], true);
  add("policy.max_depth", 2, 1, true);
  add("policy.default_timeout_s", 1200, 600);
  add("policy.max_timeout_s", 3600, 1800, true);
  add("policy.max_concurrent_runs", 4, 2);
  add("policy.max_queued_runs", 100, 50);
  add("policy.queue_timeout_s", 600, 300);
  add("policy.retain_days", 30, 7);
  add("policy.max_result_chars", 20000, 10000);
  add("policy.quota_check", true, false);
  const guard = { path: "/guard", kind: "file" };
  add("policy.required_guards", { claude: [guard] }, undefined);
  add("policy.required_guards.*", [guard], [{ path: "/more", kind: "executable" }, guard], true);
  for (const [key, value] of [["path", "/other"], ["kind", "executable"]]) {
    const path = "policy.required_guards.*";
    rows.set(`${path}.[].${key}`, [
      atPath(path, [guard]), atPath(path, [{ ...guard, [key]: value }]), ["policy.required_guards.custom"],
    ]);
  }
  add("policy.guard_probe", { claude: ["/guard"] }, undefined);
  add("policy.guard_probe.*", ["/old"], ["/new"]);
  add("policy.transient_errors", ["old"], ["new"]);
  add("policy.coder_markers", { claude: { NAME: "old" } }, undefined);
  add("policy.coder_markers.*", { NAME: "old" }, undefined);
  add("policy.coder_markers.*.*", "old", "new");
  add("policy.max_concurrent_per_backend", { claude: 1 }, undefined);
  add("policy.max_concurrent_per_backend.*", 2, 1, true);
  add("policy.max_concurrent_per_role", { worker: 1 }, undefined);
  for (const role of ["manager", "reviewer", "worker", "explorer"]) add(`policy.max_concurrent_per_role.${role}`, 2, 1, true);
  add("defaults", { wait_s: 5 }, undefined, true);
  add("defaults.wait_s", 20, 50, true);
  add("defaults.kinds", { ask: "codex" }, undefined, true);
  for (const kind of ["implement", "review", "ask"]) add(`defaults.kinds.${kind}`, "codex", "claude", true);
  add("defaults.roles", { worker: "codex" }, undefined, true);
  for (const role of ["manager", "reviewer", "worker", "explorer"]) add(`defaults.roles.${role}`, "codex", "claude", true);
  // Every routing change is loosening: floors guard reviews and risky domains (#118).
  add("routing", { memory_days: 90 }, undefined);
  add("routing.memory_days", 90, 30);
  add("routing.start", { light: "r0" }, undefined);
  for (const tier of ["light", "standard", "heavy"]) add(`routing.start.${tier}`, "r0", "r1");
  add("routing.floors", { tiers: {} }, undefined);
  add("routing.floors.roles", { reviewer: "r1" }, undefined);
  for (const role of ["manager", "reviewer", "worker", "explorer"]) add(`routing.floors.roles.${role}`, "r1", "r0");
  for (const group of ["tiers", "domains"]) {
    add(`routing.floors.${group}`, { a: "r1" }, undefined);
    add(`routing.floors.${group}.*`, "r1", "r0");
  }
  const rung = { id: "r0", claude: { model: "haiku", effort: "low" }, codex: { model: "luna", effort: "low" }, agy: { model: "hydrogen" } };
  add("routing.ladder", [rung], [rung, rung]);
  const ladder = (path: string, value: unknown) => {
    const [backend, field] = path.split(".");
    const changed = field ? { ...rung, [backend]: { ...(rung as Record<string, unknown>)[backend] as object, [field]: value } } : { ...rung, [backend]: value };
    rows.set(`routing.ladder.[].${path}`, [atPath("routing.ladder", [rung]), atPath("routing.ladder", [changed]), ["routing.ladder"]]);
  };
  ladder("id", "r9");
  for (const backend of ["claude", "codex", "agy"]) {
    ladder(backend, { model: "other" });
    ladder(`${backend}.model`, "other");
    ladder(`${backend}.effort`, "high");
  }
  add("notifications", { on_finish: ["notify-send"] }, undefined);
  add("notifications.on_finish", ["notify-send"], ["/bin/other"]);
  add("notifications.timeout_s", 10, 30, true);
  add("worktrees", { copy: [".env"] }, undefined);
  add("worktrees.root", "/a", "/b");
  add("worktrees.copy", [], [".env"]);
  add("worktrees.symlink", [], ["node_modules"]);
  add("worktrees.retain_days", 7, 1);
  add("herdr", {}, undefined);
  add("herdr.enabled", true, false);
  add("herdr.wrapper", "/old", "/new");
  assert.deepEqual([...rows.keys()].sort(), [...new Set(schemaPaths(configSchema))].sort());
  add("unknown", undefined, true);

  for (const [path, [before, after, expected]] of rows) assert.deepEqual(loosening(before, after), expected, path);
});

test("merge patch follows RFC 7386, including prototype-named keys", () => {
  const cases = [
    [{ a: "b" }, { a: "c" }, { a: "c" }],
    [{ a: "b" }, { b: "c" }, { a: "b", b: "c" }],
    [{ a: "b", b: "c" }, { a: null }, { b: "c" }],
    [{ a: ["b"] }, { a: "c" }, { a: "c" }],
    [{ a: "c" }, { a: ["b"] }, { a: ["b"] }],
    [{ a: { b: "c", d: "e" } }, { a: { b: "d", d: null } }, { a: { b: "d" } }],
    [{ a: [{ b: "c" }] }, { a: [1] }, { a: [1] }],
    [["a", "b"], ["c", "d"], ["c", "d"]],
    [{ a: "b" }, ["c"], ["c"]],
    [{ a: "foo" }, null, null],
    [{ a: "foo" }, "bar", "bar"],
    [{ e: null }, { a: 1 }, { e: null, a: 1 }],
    [[1, 2], { a: "b", c: null }, { a: "b" }],
    [{}, { a: { bb: { ccc: null } } }, { a: { bb: {} } }],
  ];
  for (const [base, patch, expected] of cases) assert.deepEqual(mergePatch(base, patch), expected);
  const patch: unknown = JSON.parse('{"__proto__":{"constructor":{"value":1}}}');
  assert.deepEqual(mergePatch({}, patch), patch);
  assert.deepEqual(mergePatch(mergePatch({}, patch), JSON.parse('{"__proto__":null}')), {});
  assert.deepEqual(mergePatch({ a: "b" }, { a: null }), {});
});

test("loosening compares only the safe lists by set and refuses removals and inheritance changes", () => {
  const cases = [
    ["policy.protected_paths", ["/a", "/b"], ["/b", "/a"], false],
    ["policy.protected_paths", ["/a"], ["/b"], true],
    ["policy.protected_branches", undefined, ["release"], true],
    ["policy.protected_branches", ["main"], [], true],
    ["policy.protected_branches", ["main"], undefined, true],
    ["policy.credential_paths", undefined, [], true],
    ["policy.credential_paths", undefined, ["~/.ssh"], true],
    ["policy.extra_credential_paths", undefined, ["/x"], false],
    ["policy.extra_credential_paths", ["/x"], [], true],
    ["policy.max_depth", 1, 2, true],
    ["backends.custom.enabled", false, true, true],
    ["backends.custom.allow_unverified", false, true, true],
    ["roles.worker.allow_delegate", false, true, true],
    ["roles.worker.allowed_models", ["a"], ["a", "b"], true],
    ["roles.worker.allowed_models", ["a"], [], false],
    ["roles.worker.allowed_models", ["a"], undefined, true],
    ["roles.worker.child_mcp", ["a"], ["a", "b"], true],
    ["roles.worker.child_mcp", ["a"], "inherit", true],
    ["roles.worker.child_mcp", "inherit", ["a"], true],
    ["policy.required_guards.custom", undefined, [{ path: "/a", kind: "file" }], false],
    ["policy.required_guards.custom", [{ path: "/a", kind: "file" }], [], true],
    ["roles.worker.unfamiliar.model", "a", "b", true],
    ["roles.worker.unfamiliar.model", "a", undefined, true],
    ["roles.worker.unfamiliar.other", "a", "b", true],
  ] as const;
  for (const [path, before, after, unsafe] of cases) {
    assert.deepEqual(loosening(atPath(path, before), atPath(path, after)), unsafe ? [path] : [], path);
  }
  const existing = { roles: { worker: { allowed_models: ["a", "b"], codex: { model: "a" } } } };
  const patch = { roles: { worker: { codex: { effort: "high" }, custom: { model: "b", effort: "high" } } } };
  assert.deepEqual(loosening(existing, mergePatch(existing, patch)), ["roles.worker.custom"]);
  assert.deepEqual(loosening({}, mergePatch({}, patch)), ["roles.worker"]);
  assert.deepEqual(loosening({}, { "policy.protected_paths": ["/a"] }), ["policy.protected_paths"]);
  const trusted = (before?: string[], after?: string[]) =>
    loosening({ backends: { agy: { trusted_folders: before } } }, { backends: { agy: { trusted_folders: after } } });
  for (const [before, after, unsafe] of [[["/a"], ["/a", "/b"], true], [undefined, ["/a"], true], [["/a"], undefined, false], [undefined, [], false]] as const) {
    assert.deepEqual(trusted(before && [...before], after && [...after]), unsafe ? ["backends.agy.trusted_folders"] : [], JSON.stringify([before, after]));
  }
});

test("a role model change is safe only when the new model is in the role's resulting allowed_models", () => {
  const worker = (fields: object) => ({ roles: { worker: { codex: { model: "a" }, ...fields } } });
  const model = (from: object, to: object) => loosening(worker(from), mergePatch(worker(from), to));
  const to = (name: string) => ({ roles: { worker: { codex: { model: name } } } });
  assert.deepEqual(model({}, to("b")), ["roles.worker.codex.model"], "absent list");
  assert.deepEqual(model({ allowed_models: [] }, to("b")), ["roles.worker.codex.model"], "empty list");
  assert.deepEqual(model({ allowed_models: ["a", "b"] }, to("b")), [], "included");
  assert.deepEqual(model({ allowed_models: ["a"] }, to("b")), ["roles.worker.codex.model"], "excluded");
  assert.deepEqual(model({ allowed_models: ["a", "b", "c"] }, { roles: { worker: { allowed_models: ["c"], codex: { model: "c" } } } }), [],
    "a narrowed list that holds the new model");
  assert.deepEqual(model({ allowed_models: ["a", "b"] }, { roles: { worker: { allowed_models: ["a"], codex: { model: "b" } } } }),
    ["roles.worker.codex.model"], "a narrowed list that drops the new model");
  assert.deepEqual(model({ allowed_models: ["a"] }, { roles: { worker: { allowed_models: ["a", "b"], codex: { model: "b" } } } }),
    ["roles.worker.allowed_models"], "a widened list that admits the new model");
  // The list that decides is the effective one, so an overlay's list counts.
  assert.deepEqual(loosening(worker({}), mergePatch(worker({}), to("b")), worker({ allowed_models: ["b"] })), []);
  assert.deepEqual(loosening(worker({}), mergePatch(worker({}), to("c")), worker({ allowed_models: ["b"] })),
    ["roles.worker.codex.model"]);
});

test("config_preview: an overlay's allowed_models decides whether a model change is loosening", async (t) => {
  const { root, env, target } = await setup(t);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  const overlay = join(root, "overlay.json");
  Object.assign(process.env, env, { AGENT_MCP_CONFIG: overlay });
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify({ roles: { worker: { codex: { model: "a" } } } }));
  await writeFile(overlay, JSON.stringify({ roles: { worker: { allowed_models: ["a", "b"] } } }));
  const { previewConfig } = await import("../src/configure.ts");
  const loose = async (patch: unknown) => ((await previewConfig(patch)) as { loosening?: string[] }).loosening;
  assert.deepEqual(await loose({ roles: { worker: { codex: { model: "b" } } } }), []);
  assert.deepEqual(await loose({ roles: { worker: { codex: { model: "c" } } } }), ["roles.worker.codex.model"]);
});

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-mcp-configure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  return { root, env, target: join(configDir(env), "config.json") };
}

test("the raw base retains exact bytes and catches a loosening the overlay hides", async (t) => {
  const { root, env, target } = await setup(t);
  const overlay = join(root, "overlay.json");
  const overEnv = { ...env, AGENT_MCP_CONFIG: overlay };
  await mkdir(dirname(target), { recursive: true });
  await writeFile(overlay, '{"policy":{"max_depth":0}}');
  const bytes = Buffer.from('{ "policy": { "max_depth": 1 } }\n');
  await writeFile(target, bytes);
  const base = loadRawBase(overEnv);
  assert.deepEqual(base, { raw: { policy: { max_depth: 1 } }, bytes });
  const effectiveBefore = loadConfig(overEnv);
  const after = mergePatch(base.raw, { policy: { max_depth: 2 } });
  await writeFile(target, JSON.stringify(after));
  const effectiveAfter = loadConfig(overEnv);
  assert.deepEqual(loosening(effectiveBefore, effectiveAfter), []);
  assert.deepEqual(loosening(base.raw, after), ["policy.max_depth"]);
});

test("first-time setup can merge a patch into the missing base and validate it", async (t) => {
  const { env, target } = await setup(t);
  const base = loadRawBase(env);
  assert.deepEqual(base, { raw: {}, bytes: Buffer.alloc(0) });
  const next = mergePatch(base.raw, { roles: { worker: { codex: { model: "model" } } } });
  assert.equal(configSchema.parse(next).roles.worker?.codex?.model, "model");
  assert.equal(existsSync(target), false);
  const invalid = mergePatch(base.raw, { policy: { max_depth: -1 } });
  assert.equal(configSchema.safeParse(invalid).success, false);
});

test("preview validates the serialized base and the overlay with the config reader", async (t) => {
  const { root, env, target } = await setup(t);
  const overlay = join(root, "overlay.json");
  t.mock.property(process, "env", { ...env, AGENT_MCP_CONFIG: overlay });
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, "{}");
  await writeFile(overlay, "{}");
  const reserved = { ["__proto__"]: "fixture" };
  for (const patch of [reserved, { policy: { coder_markers: { codex: reserved } } }, { policy: { required_guards: { codex: [{ path: "/fixture", kind: "file", ...reserved }] } } }]) {
    assert.equal((await previewConfig(patch)).reason, "invalid_patch");
  }
  await writeFile(overlay, JSON.stringify(reserved));
  const broken = await previewConfig({});
  assert.deepEqual(broken, { reason: "invalid_config", target: overlay });
  assert.equal(await readFile(target, "utf8"), "{}");
});

test("redaction keeps environment names and removes environment values and guard arguments", () => {
  const config = configSchema.parse({
    backends: { codex: { extra_env: ["EXTRA_NAME"] } },
    policy: { coder_markers: { codex: { MARKER_NAME: "SENTINEL" } }, guard_probe: { codex: ["/probe", "SENTINEL"] } },
  });
  const redacted = redact(config);
  assert.deepEqual(redacted, {
    ...config, policy: { ...config.policy, coder_markers: { codex: ["MARKER_NAME"] }, guard_probe: { codex: "[redacted]" } },
  });
  assert.ok(!JSON.stringify(redacted).includes("SENTINEL"));
  assert.equal(config.policy.coder_markers.codex.MARKER_NAME, "SENTINEL");
});

test("a loaded config's generated Codex logins keep coder-marker values out of redaction (#150)", async (t) => {
  const { env, target } = await setup(t);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify({ policy: { coder_markers: { codex: { CODEX_HOME: "/SENTINEL-home" }, claude: { CODEX_HOME: "rel-SENTINEL" } } } }));
  const loaded = loadConfig({ ...env, CODEX_HOME: "/server/codex" });
  assert.ok(loaded.policy.credential_paths.includes("/SENTINEL-home/auth.json"));
  const redacted = JSON.stringify(redact(loaded));
  assert.ok(!redacted.includes("SENTINEL"), redacted);
  assert.ok(redacted.includes("/server/codex/auth.json"));
});

test("making the default credential_paths explicit drops the generated Codex login, which is loosening (#150)", (t) => {
  // The server's own CODEX_HOME also generates a login, so the test sets it explicitly.
  const saved = process.env.CODEX_HOME;
  t.after(() => {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  });
  delete process.env.CODEX_HOME;
  const defaults = configSchema.parse({}).policy.credential_paths;
  const resulting = configSchema.parse({
    policy: { credential_paths: defaults, coder_markers: { codex: { CODEX_HOME: "rel/codex" } } },
  });
  assert.ok(loosening({}, { policy: { credential_paths: defaults } }, resulting).includes("policy.credential_paths"));
  // Listing the generated path too still ends its per-run resolution (symlinked logins).
  const absolute = configSchema.parse({ policy: { credential_paths: defaults, coder_markers: { codex: { CODEX_HOME: "/fixture" } } } });
  assert.ok(loosening({}, { policy: { credential_paths: [...defaults, "/fixture/auth.json"] } }, absolute).includes("policy.credential_paths"));
  // Without a generated login, an explicit copy of the defaults is safe as before.
  assert.deepEqual(loosening({}, { policy: { credential_paths: defaults } }), []);
  // The server's CODEX_HOME alone makes it loosening.
  process.env.CODEX_HOME = "/server/codex";
  assert.ok(loosening({}, { policy: { credential_paths: defaults } }).includes("policy.credential_paths"));
});

test("redaction drops a root CODEX_HOME marker's generated login (#150)", () => {
  const config = { ...configSchema.parse({ policy: { coder_markers: { codex: { CODEX_HOME: "/" } } } }), generated_credentials: ["/auth.json"] };
  config.policy.credential_paths.push("/auth.json");
  assert.ok(!JSON.stringify(redact(config)).includes("\"/auth.json\""));
});

test("managed detection checks the resolved symlink target, permissions and protected paths", async (t) => {
  const { root, env, target } = await setup(t);
  const fakeStore = join(root, "store");
  const real = join(fakeStore, "config.json");
  const config = configSchema.parse({});
  await mkdir(dirname(target), { recursive: true });
  await mkdir(fakeStore);
  await writeFile(real, "{}");
  // Any symlinked config belongs to whatever manages the link, even a writable one (review #5).
  await symlink(real, target);
  assert.equal(await isManaged(target, config, env), true);
  await rm(target);
  await writeFile(target, "{}");
  assert.equal(await isManaged(target, config, env), false);
  await chmod(target, 0o444);
  assert.equal(await isManaged(target, config, env), true);
  await chmod(target, 0o600);
  await rm(target);
  await symlink(real, target);
  const protectedConfig = configSchema.parse({ policy: { protected_paths: ["~/store"] } });
  assert.equal(await isManaged(target, protectedConfig, env), true);
  assert.equal(await isManaged(join(root, ".config", "nixos", "modules", "config.json"), config, env), true);
  assert.equal(await isManaged(join(root, "new", "config.json"), config, env), false);
});

test("managed detection refuses a dangling symlink into the real Nix store", async (t) => {
  const { env, target } = await setup(t);
  await mkdir(dirname(target), { recursive: true });
  await symlink("/nix/store/x", target);
  assert.equal(await isManaged(target, configSchema.parse({}), env), true);
});

test("previews use server UUIDs, private permissions and a one-hour lifetime", async (t) => {
  const { env } = await setup(t);
  const now = new Date("2026-12-01T00:00:00Z");
  const patch: unknown = JSON.parse('{"__proto__":null,"policy":{"max_depth":0}}');
  const data = { patch, sha256_of_base_bytes: sha256(Buffer.alloc(0)), loosening: ["policy.max_depth"] };
  const directory = join(stateDir(env), "config-previews");
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const withTarget = { ...data, target: "/untrusted" };
  const id = await savePreview(withTarget, now, env);
  assert.ok(z.uuidv4().safeParse(id).success);
  const path = join(directory, id + ".json");
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const expected = { ...data, created_at: now.toISOString() };
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
  assert.deepEqual(await loadPreview(id, new Date(now.getTime() + 3_600_000), env), expected);
  assert.equal(await loadPreview(id, new Date(now.getTime() + 3_600_001), env), undefined);
  await writeFile(path, JSON.stringify({ ...expected, target: "/untrusted" }));
  assert.equal(await loadPreview(id, now, env), undefined);
  const outside = join(stateDir(env), "escape.json");
  await writeFile(outside, JSON.stringify(expected));
  assert.equal(await loadPreview("../escape", now, env), undefined);
  assert.equal(await loadPreview(id + ".json", now, env), undefined);
});

test("the base-byte hash lets only the first of two previews write against the original bytes", async (t) => {
  const { env, target } = await setup(t);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, "{}\n");
  const original = loadRawBase(env);
  const hash = sha256(original.bytes);
  assert.notEqual(hash, sha256(Buffer.from("{}")));
  const now = new Date("2026-12-01T00:00:00Z");
  const first = { policy: { max_depth: 1 } };
  const second = { policy: { max_depth: 0 } };
  const ids = await Promise.all([first, second].map((patch) =>
    savePreview({ patch, sha256_of_base_bytes: hash, loosening: loosening(original.raw, patch) }, now, env)));
  async function applyIfCurrent(id: string) {
    const preview = await loadPreview(id, now, env);
    assert.ok(preview);
    const { raw, bytes } = loadRawBase(env);
    if (sha256(bytes) !== preview.sha256_of_base_bytes) return "target_changed";
    const next = mergePatch(raw, preview.patch);
    configSchema.parse(next);
    const path = await writable(target, loadConfig(env), env);
    return apply({ path, before: bytes.toString("utf8"), after: JSON.stringify(next), snippet: "" }, path, now);
  }
  const backup = await applyIfCurrent(ids[0]);
  assert.ok(backup);
  assert.match(backup, /\.bak$/);
  assert.deepEqual(await readFile(backup), original.bytes);
  assert.equal(await applyIfCurrent(ids[1]), "target_changed");
  assert.deepEqual(loadRawBase(env).raw, first);
});

test("loosening lines and printable keep model-written text on its own line", async () => {
  const { looseningLines, printable } = await import("../src/configure.ts");
  const key = "backends.x\nNo visible changes in the redacted diff.\nOnly policy.max_depth is lowered.";
  const lines = looseningLines([key]).join("\n").split("\n");
  assert.equal(lines.length, 1);
  assert.equal(printable("a\u0085b\u001b[2Jc\nd"), "a\\u0085b\\u001b[2Jc\nd");
});

test("printable shows invisible characters and keeps line feeds", async () => {
  const { printable } = await import("../src/configure.ts");
  assert.equal(printable("a\u200bb\u2060c\ufeffd\ne\u00adf\u3164g\u{e0061}h\u2028\ti"),
    "a\\u200bb\\u2060c\\ufeffd\ne\\u00adf\\u3164g\\u{e0061}h\\u2028\\u0009i");
  assert.equal(printable("+ é 日本 😀\n"), "+ é 日本 😀\n");
});

test("concurrency caps: a first or lower cap is safe, a raised or removed one is loosening (#38)", () => {
  const caps = (per: Record<string, number>) => ({ policy: { max_concurrent_per_backend: per } });
  assert.deepEqual(loosening({}, caps({ claude: 1 })), []);
  assert.deepEqual(loosening(caps({ claude: 2 }), caps({ claude: 3 })), ["policy.max_concurrent_per_backend.claude"]);
  assert.deepEqual(loosening(caps({ claude: 2, codex: 2 }), caps({ claude: 1 })), ["policy.max_concurrent_per_backend.codex"]);
});

test("a Claude role's project settings: on is loosening, off and removal are safe", () => {
  const role = (project_settings?: boolean) => ({ roles: { worker: { claude: { model: "m", project_settings } } } });
  const path = ["roles.worker.claude.project_settings"];
  assert.deepEqual(loosening(role(), role(true)), path);
  assert.deepEqual(loosening(role(false), role(true)), path);
  assert.deepEqual(loosening(role(true), role(false)), []);
  assert.deepEqual(loosening(role(true), { roles: { worker: { claude: { model: "m" } } } }), []);
  assert.deepEqual(loosening(role(), role(false)), []);
});

test("skill lists narrow only by removal, and folders only by deletion in order (#110)", () => {
  const role = (skills: unknown) => ({ roles: { worker: { skills } } });
  assert.deepEqual(loosening(role(["a"]), role(["a", "b"])), ["roles.worker.skills"]);
  assert.deepEqual(loosening(role(["a"]), role(["*"])), ["roles.worker.skills"]);
  assert.deepEqual(loosening({ roles: { worker: {} } }, role(["a"])), ["roles.worker.skills"]);
  assert.deepEqual(loosening(role(["a", "b"]), role(["b"])), []);
  const folders = (list: unknown) => ({ skills: { folders: list } });
  assert.deepEqual(loosening(folders(["/a", "/b"]), folders(["/a", "/b", "/c"])), ["skills.folders"]);
  assert.deepEqual(loosening(folders(["/a", "/b"]), folders(["/b", "/a"])), ["skills.folders"]);
  assert.deepEqual(loosening(folders(["/a", "/b"]), folders(["/a", "/x"])), ["skills.folders"]);
  assert.deepEqual(loosening(folders(["/a", "/b"]), { skills: {} }), ["skills.folders"]);
  assert.deepEqual(loosening(folders(["/a", "/b", "/c"]), folders(["/a", "/b"])), []);
  // Dropping a middle folder can let a later copy of a name win.
  assert.deepEqual(loosening(folders(["/a", "/b", "/c"]), folders(["/a", "/c"])), ["skills.folders"]);
  assert.deepEqual(loosening(role(["*"]), role(["a"])), []);
  assert.deepEqual(loosening(role(["*"]), role(["a", "*"])), ["roles.worker.skills"]);
});

test("child_mcp_tools narrows only: new rules, shorter allow lists, longer block lists (#114)", () => {
  const role = (tools: unknown) => ({ roles: { worker: { child_mcp: ["a", "b", "model"], ...(tools !== undefined && { child_mcp_tools: tools }) } } });
  const at = "roles.worker.child_mcp_tools";
  // Safe.
  assert.deepEqual(loosening(role(undefined), role({ a: { allow: ["x"] } })), []);
  assert.deepEqual(loosening(role({ a: { allow: ["x"] } }), role({ a: { allow: ["x"] }, b: { block: ["y"] } })), []);
  assert.deepEqual(loosening(role({ a: { allow: ["x", "y"] } }), role({ a: { allow: ["x"] } })), []);
  assert.deepEqual(loosening(role({ a: { block: ["x"] } }), role({ a: { block: ["x", "y"] } })), []);
  assert.deepEqual(loosening(role(undefined), role({ model: { allow: ["x"] } })), []);
  // Loosening.
  assert.deepEqual(loosening(role({ a: { allow: ["x"] } }), role(undefined)), [at]);
  assert.deepEqual(loosening(role({ a: { allow: ["x"] }, b: { block: ["y"] } }), role({ a: { allow: ["x"] } })), [`${at}.b`]);
  assert.deepEqual(loosening(role({ a: { allow: ["x"] } }), role({ a: { allow: ["x", "y"] } })), [`${at}.a.allow`]);
  assert.deepEqual(loosening(role({ a: { block: ["x", "y"] } }), role({ a: { block: ["x"] } })), [`${at}.a.block`]);
  assert.deepEqual(loosening(role({ a: { allow: ["get_*"] } }), role({ a: { allow: ["get_issue"] } })), [`${at}.a.allow`]);
  assert.deepEqual(loosening(role({ a: { allow: ["x"] } }), role({ a: { block: ["y"] } })).sort(), [`${at}.a.allow`, `${at}.a.block`]);
  assert.deepEqual(loosening(role({ a: { block: ["y"] } }), role({ a: { allow: ["x"] } })).sort(), [`${at}.a.allow`, `${at}.a.block`]);
  assert.deepEqual(loosening(role({ model: { allow: ["x"] } }), role({ model: { allow: ["x", "y"] } })), [`${at}.model.allow`]);
});
