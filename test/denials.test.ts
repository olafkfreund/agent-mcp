import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandWhere, KINDS, programOf, REASONS, WHERES, whereOf, workspacePath, type DenialCtx } from "../src/denials.ts";

// #123: a denial is recorded as fixed values and checked tokens, never as input text.
async function context(t: { after: (fn: () => Promise<void>) => void }): Promise<DenialCtx> {
  const cwd = await mkdtemp(join(tmpdir(), "agent-mcp-denials-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return { cwd, home: "/home/u", credentialPaths: ["/home/u/.ssh", join(cwd, "secrets")] };
}

test("programOf keeps a command's first word only when it passes the rule (#123)", () => {
  assert.equal(programOf("git commit -m x"), "git");
  assert.equal(programOf("  /usr/bin/git status"), "git");
  assert.equal(programOf("touch /tmp/x"), "touch");
  assert.equal(programOf(["ls", "-la"]), "ls");
  for (const bad of ["FOO=SENT git", '"quoted prog" x', "a".repeat(25), "Git x", "", "ghp_SENT0123456789", 42, null, {}]) {
    assert.equal(programOf(bad), undefined, JSON.stringify(bad));
  }
});

test("whereOf classifies a whole path value, credential first (#123)", async (t) => {
  const ctx = await context(t);
  assert.equal(whereOf(join(ctx.cwd, "docs/a.md"), ctx), "workspace");
  assert.equal(whereOf("docs/a.md", ctx), "workspace");
  assert.equal(whereOf(ctx.cwd, ctx), "workspace");
  assert.equal(whereOf("~/.ssh/id", ctx), "credential");
  assert.equal(whereOf("$HOME/.ssh", ctx), "credential");
  assert.equal(whereOf("${HOME}/.ssh/x", ctx), "credential");
  assert.equal(whereOf(join(ctx.cwd, "secrets/key"), ctx), "credential");
  assert.equal(whereOf("/run/agenix/x", ctx), "secret");
  assert.equal(whereOf("/run/secrets/team SENT", ctx), "secret");
  assert.equal(whereOf("~/notes.txt", ctx), "home");
  assert.equal(whereOf("/home/u/.sshx", ctx), "home");
  assert.equal(whereOf("/tmp/x", ctx), "tmp");
  assert.equal(whereOf("/etc/passwd", ctx), "other");
  assert.notEqual(whereOf("../x", ctx), "workspace");
  for (const bad of [42, null, {}, ""]) assert.equal(whereOf(bad, ctx), undefined);
});

test("workspacePath gives a workspace-relative path only when it passes the rule (#123)", async (t) => {
  const ctx = await context(t);
  assert.equal(workspacePath(join(ctx.cwd, "docs/a.md"), ctx), "docs/a.md");
  assert.equal(workspacePath("src/x.ts", ctx), "src/x.ts");
  assert.equal(workspacePath(ctx.cwd, ctx), ".");
  // The rule allows this name: a file inside the workspace may be named like a flag.
  assert.equal(workspacePath("-pSENT", ctx), "-pSENT");
  assert.equal(workspacePath(join(ctx.cwd, "a b.md"), ctx), undefined);
  assert.equal(workspacePath(join(ctx.cwd, "secrets/key"), ctx), undefined);
  assert.equal(workspacePath("/etc/passwd", ctx), undefined);
  assert.equal(workspacePath("../x", ctx), undefined);
  assert.equal(workspacePath(`docs/${"a".repeat(200)}`, ctx), undefined);
});

test("commandWhere marks a command that names a credential path (#123)", async (t) => {
  const ctx = await context(t);
  assert.equal(commandWhere("cat ~/.ssh/id_ed25519", ctx), "credential");
  assert.equal(commandWhere('cat "$HOME/.ssh/x"', ctx), "credential");
  assert.equal(commandWhere("cat ~u/.ssh/x", ctx), "credential");
  assert.equal(commandWhere("cat ~u2/.ssh/x", ctx), undefined);
  assert.equal(commandWhere("git status", ctx), undefined);
  assert.equal(commandWhere(42, ctx), undefined);
});

test("no rejected sentinel survives any classifier (#123)", async (t) => {
  const ctx = await context(t);
  const sentinels = ["/run/secrets/team SENT", "https://u:SENT@h/x?k=SENT", '{"password":"SENT"}', `ghp_SENT${"a".repeat(36)}`,
    "Authorization: SENT", "FOO=SENT git", "/srv/SENT/key", "~/.ssh/SENT", "Bearer SENT"];
  for (const value of sentinels) {
    for (const input of [value, `cat ${value}`, ["cat", value].join(" "), `/opt/${value}`]) {
      const out = { program: programOf(input), where: whereOf(input, ctx), path: workspacePath(input.startsWith("/") ? input : `/x/${input}`, ctx),
        command: commandWhere(input, ctx) };
      assert.ok(!JSON.stringify(out).includes("SENT"), `${input} → ${JSON.stringify(out)}`);
      if (out.where !== undefined) assert.ok((WHERES as readonly string[]).includes(out.where));
      if (out.program !== undefined) assert.match(out.program, /^[a-z][a-z0-9_.+-]{0,23}$/);
    }
  }
  assert.deepEqual([...KINDS], ["command", "path", "url", "mcp", "patch", "permissions", "elicitation", "other"]);
  assert.deepEqual([...REASONS], ["credential_path", "server_not_allowed", "tool_rule", "read_only", "no_option", "delegation"]);
});
