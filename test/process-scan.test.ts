import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { scanTree, scanTrees } from "../src/process-scan.ts";

const linux = process.platform === "linux";

async function makeTempDir(t: TestContext, prefix = "agent-mcp-pscan-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function waitForReady(child: ChildProcess, label: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out waiting for ready (stdout=${JSON.stringify(out)}, stderr=${JSON.stringify(err)})`));
    }, 5_000);
    const done = (error?: Error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("ready")) done();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("error", (error) => done(error));
    child.once("exit", (code, signal) => {
      if (!out.includes("ready")) {
        done(new Error(`${label} exited early (code=${String(code)}, signal=${String(signal)}, stderr=${JSON.stringify(err)})`));
      }
    });
  });
}

function registerKill(t: TestContext, child: ChildProcess): void {
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
      child.kill("SIGKILL");
      await exited;
    }
  });
}

async function makeFakeProc(
  t: TestContext,
  opts: { mountOptions?: string; superOptions?: string; mountinfo?: string | null },
): Promise<string> {
  const procRoot = await makeTempDir(t, "agent-mcp-fakeproc-");
  if (opts.mountinfo !== null) {
    await mkdir(join(procRoot, "self"), { recursive: true });
    const mountOpts = opts.mountOptions ?? "rw,nosuid,nodev,noexec,relatime";
    const superOpts = opts.superOptions ?? "rw";
    const content = opts.mountinfo ?? `47 42 0:38 / ${procRoot} ${mountOpts} shared:9 - proc proc ${superOpts}\n`;
    await writeFile(join(procRoot, "self", "mountinfo"), content, "utf8");
  }
  return procRoot;
}

test("#182 scanTree returns ok on a clean tree with no holders", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  await writeFile(join(tree, "hello.txt"), "hello\n", "utf8");
  assert.deepEqual(await scanTree(tree), { ok: true });
});

test("#182 scanTree refuses when a child has its cwd inside the tree", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const sub = join(tree, "nested");
  await mkdir(sub);
  const child = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 60_000);'], {
    cwd: sub,
    stdio: ["ignore", "pipe", "pipe"],
  });
  registerKill(t, child);
  await waitForReady(child, "cwd child");
  assert.deepEqual(await scanTree(tree), { refuse: "in use by a process" });
});

test("#182 scanTree refuses when a child holds an open fd in the tree", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const file = join(tree, "held.txt");
  await writeFile(file, "data\n", "utf8");
  const child = spawn(
    process.execPath,
    [
      "-e",
      'const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r"); console.log("ready"); setInterval(() => { void fd; }, 60_000);',
      file,
    ],
    { cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] },
  );
  registerKill(t, child);
  await waitForReady(child, "fd child");
  assert.deepEqual(await scanTree(tree), { refuse: "in use by a process" });
});

test("#182 scanTree refuses when a child holds only a writable mmap with its fd closed", { skip: !linux }, async (t) => {
  const py = spawnSync("python3", ["--version"], { stdio: "ignore" });
  if (py.error || py.status !== 0) {
    if (process.env.CI) {
      assert.fail("python3 is required in CI to test writable mmap detection");
    }
    t.skip("python3 is not available");
    return;
  }

  const tree = await makeTempDir(t);
  const file = join(tree, "mapped.bin");
  await writeFile(file, Buffer.alloc(4096, 0x41));
  const script = [
    "import mmap, os, sys, time",
    "fd = os.open(sys.argv[1], os.O_RDWR)",
    "mm = mmap.mmap(fd, 0, access=mmap.ACCESS_WRITE)",
    "os.close(fd)",
    "print('ready', flush=True)",
    "time.sleep(600)",
    "mm.close()",
  ].join("\n");
  const child = spawn("python3", ["-c", script, file], {
    cwd: tmpdir(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  registerKill(t, child);
  await waitForReady(child, "mmap child");
  assert.deepEqual(await scanTree(tree), { refuse: "in use by a process" });
});

test("#182 scanTree refuses on hidepid=2 in mountinfo", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procRoot = await makeFakeProc(t, { superOptions: "rw,hidepid=2" });
  assert.deepEqual(await scanTree(tree, { procRoot }), { refuse: "cannot check processes" });
});

test("#182 scanTree refuses on hidepid=invisible in mountinfo", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procRoot = await makeFakeProc(t, { superOptions: "rw,hidepid=invisible" });
  assert.deepEqual(await scanTree(tree, { procRoot }), { refuse: "cannot check processes" });
});

test("#182 scanTree refuses on subset=pid in mountinfo", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procRoot = await makeFakeProc(t, { superOptions: "rw,subset=pid" });
  assert.deepEqual(await scanTree(tree, { procRoot }), { refuse: "cannot check processes" });
});

test("#182 scanTree accepts hidepid=0 and hidepid=off in mountinfo", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procZero = await makeFakeProc(t, { superOptions: "rw,hidepid=0" });
  assert.deepEqual(await scanTree(tree, { procRoot: procZero }), { ok: true });

  const procOff = await makeFakeProc(t, { mountOptions: "rw,hidepid=off", superOptions: "rw" });
  assert.deepEqual(await scanTree(tree, { procRoot: procOff }), { ok: true });
});

test("#182 scanTree refuses when procfs or mountinfo is missing", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const missingRoot = join(tree, "no-such-proc");
  assert.deepEqual(await scanTree(tree, { procRoot: missingRoot }), { refuse: "cannot check processes" });

  const noMountinfo = await makeFakeProc(t, { mountinfo: null });
  assert.deepEqual(await scanTree(tree, { procRoot: noMountinfo }), { refuse: "cannot check processes" });
});

test("#182 scanTree skips a same-uid process it can't inspect, and still sees the next one", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procRoot = await makeFakeProc(t, {});
  const hidden = join(procRoot, "4242");
  await mkdir(join(hidden, "fd"), { recursive: true });
  await symlink("/", join(hidden, "cwd"));
  await symlink("/", join(hidden, "root"));
  const mapsPath = join(hidden, "maps");
  await writeFile(mapsPath, "", "utf8");
  await chmod(mapsPath, 0o000);
  try {
    // EACCES on maps: not inspectable, so not seen (owner decision, #182 spec).
    assert.deepEqual(await scanTree(tree, { procRoot }), { ok: true });
    // A later holder is still found after the skipped pid.
    const holder = join(procRoot, "4243");
    await mkdir(join(holder, "fd"), { recursive: true });
    await symlink(tree, join(holder, "cwd"));
    await symlink("/", join(holder, "root"));
    await writeFile(join(holder, "maps"), "", "utf8");
    assert.deepEqual(await scanTree(tree, { procRoot }), { refuse: "in use by a process" });
  } finally {
    await chmod(mapsPath, 0o600);
  }
});

test("#182 scanTree refuses when the proc root can't be listed", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procRoot = await makeFakeProc(t, {});
  await chmod(procRoot, 0o100);
  try {
    assert.deepEqual(await scanTree(tree, { procRoot }), { refuse: "cannot check processes" });
  } finally {
    await chmod(procRoot, 0o700);
  }
});

test("#182 scanTree skips a vanishing pid (ENOENT on process entries)", { skip: !linux }, async (t) => {
  const tree = await makeTempDir(t);
  const procRoot = await makeFakeProc(t, {});
  // A pid directory whose cwd, root, fd, and maps vanished mid-scan.
  await mkdir(join(procRoot, "99999"));
  assert.deepEqual(await scanTree(tree, { procRoot }), { ok: true });
});

test("#182 scanTree strips (deleted) suffix and ignores read-only maps and sibling prefixes", { skip: !linux }, async (t) => {
  const parent = await makeTempDir(t);
  const tree = join(parent, "worktree");
  const sibling = join(parent, "worktree-sibling");
  await mkdir(tree);
  await mkdir(sibling);

  // Sibling prefix and read-only mapping must not refuse.
  const procClean = await makeFakeProc(t, {});
  const cleanPid = join(procClean, "1001");
  await mkdir(join(cleanPid, "fd"), { recursive: true });
  await symlink(sibling, join(cleanPid, "cwd"));
  await symlink("/", join(cleanPid, "root"));
  await writeFile(
    join(cleanPid, "maps"),
    `7f0000-7f1000 r--p 00000000 00:00 1   ${join(tree, "ro.bin")}\n`,
    "utf8",
  );
  assert.deepEqual(await scanTree(tree, { procRoot: procClean }), { ok: true });

  // Deleted writable mapping inside the tree must refuse.
  const procDeleted = await makeFakeProc(t, {});
  const delPid = join(procDeleted, "1002");
  await mkdir(join(delPid, "fd"), { recursive: true });
  await symlink("/", join(delPid, "cwd"));
  await symlink("/", join(delPid, "root"));
  await writeFile(
    join(delPid, "maps"),
    `7f0000-7f1000 rw-s 00000000 00:00 1   ${join(tree, "gone.bin")} (deleted)\n`,
    "utf8",
  );
  assert.deepEqual(await scanTree(tree, { procRoot: procDeleted }), { refuse: "in use by a process" });
});

test("#182 scanTree decodes a newline written as \\012 in a writable mapping's path", { skip: !linux }, async (t) => {
  const parent = await makeTempDir(t);
  const tree = join(parent, "work\ntree");
  await mkdir(tree);
  const procRoot = await makeFakeProc(t, {});
  const pid = join(procRoot, "1003");
  await mkdir(join(pid, "fd"), { recursive: true });
  await symlink("/", join(pid, "cwd"));
  await symlink("/", join(pid, "root"));
  await writeFile(join(pid, "maps"), `7f0000-7f1000 rw-s 00000000 00:00 1   ${join(parent, "work\\012tree", "m.bin")}\n`, "utf8");
  assert.deepEqual(await scanTree(tree, { procRoot }), { refuse: "in use by a process" });
});

test("scanTrees gives each path its own answer from one walk", { skip: !linux }, async (t) => {
  const [free, used] = [await makeTempDir(t), await makeTempDir(t)];
  const missing = join(free, "missing");
  const answers = [[free, { ok: true }], [used, { refuse: "in use by a process" }], [missing, { refuse: "cannot check processes" }]];
  const child = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 60_000);'], {
    cwd: used, stdio: ["ignore", "pipe", "pipe"],
  });
  registerKill(t, child);
  await waitForReady(child, "cwd child");
  assert.deepEqual([...await scanTrees([free, used, missing])], answers);

  // A process the kernel hides is not seen; any other error leaves every path not yet found in use undecided.
  const procRoot = await makeFakeProc(t, {});
  for (const [pid, cwd] of [["1001", used], ["1002", free]]) {
    await mkdir(join(procRoot, pid, "fd"), { recursive: true });
    await symlink(cwd, join(procRoot, pid, "cwd"));
    await symlink("/", join(procRoot, pid, "root"));
    await writeFile(join(procRoot, pid, "maps"), "");
  }
  const hidden = join(procRoot, "1002");
  await chmod(hidden, 0o000);
  try {
    if (process.getuid!() !== 0) assert.deepEqual([...await scanTrees([free, used, missing], { procRoot })], answers);
  } finally {
    await chmod(hidden, 0o700);
  }
  await rm(join(hidden, "cwd"));
  await writeFile(join(hidden, "cwd"), "not a link");
  assert.deepEqual([...await scanTrees([free, used, missing], { procRoot })],
    [[free, { refuse: "cannot check processes" }], answers[1], answers[2]]);
});
