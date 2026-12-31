// Films showcase.html: node render.mjs [out.mp4], or node render.mjs --stills <folder> <second>...
// Needs chromium and ffmpeg on the PATH. Every frame is a screenshot of seek(t), so the result does not depend on speed.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FPS = 30, TABS = 8, DEADLINE_MIN = 15;
const args = process.argv.slice(2);
const profile = mkdtempSync(join(tmpdir(), "showcase-"));
const children = [];
let fail;
// Everything that can go wrong outside an awaited call ends up here, and the race below ends the render.
const failed = new Promise((_, no) => (fail = (message) => no(new Error(message))));
const deadline = setTimeout(() => fail(`not finished after ${DEADLINE_MIN} minutes`), DEADLINE_MIN * 60_000);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => fail(`stopped by ${signal}`));

function start(command, argv, stdio) {
  const child = spawn(command, argv, { stdio });
  child.gone = new Promise((ok) => {
    child.on("exit", (code) => ok(code));
    child.on("error", (e) => { fail(`${command}: ${e.message}`); ok(-1); });
  });
  children.push(child);
  return child;
}

async function openTab(port) {
  const info = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  ws.onclose = ws.onerror = () => fail("a browser tab closed");
  await new Promise((ok) => (ws.onopen = ok));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.no(new Error(m.error.message)); else w.ok(m.result);
  };
  const send = (method, params = {}) => new Promise((ok, no) => {
    waiting.set(++id, { ok, no });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const run = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: new URL("showcase.html#film", import.meta.url).href });
  for (let tries = 0; !(await run("typeof seek === 'function' && document.readyState === 'complete'").catch(() => false)); tries++) {
    if (tries > 600) throw new Error("showcase.html did not load");
    await new Promise((r) => setTimeout(r, 50));
  }
  await run("document.fonts.ready.then(() => 1)");
  return {
    run,
    shot: async (t) => {
      await run(`seek(${t})`);
      // A desktop theme can recolour pages: stop instead of filming the wrong colours.
      const bg = await run("getComputedStyle(document.getElementById('stage')).backgroundColor");
      if (bg !== "rgb(11, 18, 32)") throw new Error(`the browser recoloured the page: ${bg}`);
      return Buffer.from((await send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true })).data, "base64");
    },
  };
}

async function film() {
  const chrome = start("chromium", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--hide-scrollbars", "--force-color-profile=srgb", "--no-first-run", "--disable-extensions"], ["ignore", "ignore", "pipe"]);
  chrome.gone.then((code) => fail(`chromium stopped with status ${code}`));
  const port = await new Promise((ok) => {
    let log = "";
    chrome.stderr.on("data", (d) => { const m = /127\.0\.0\.1:(\d+)/.exec((log += d)); if (m) ok(m[1]); });
  });
  if (args[0] === "--stills") {
    const tab = await openTab(port);
    for (const t of args.slice(2)) writeFileSync(join(args[1], `${t.padStart(5, "0")}.png`), await tab.shot(Number(t)));
    return;
  }
  const tabs = await Promise.all(Array.from({ length: TABS }, () => openTab(port)));
  const total = (await tabs[0].run("DURATION")) * FPS;
  const ffmpeg = start("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "png", "-framerate", String(FPS), "-i", "-",
    "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    args[0] ?? new URL("showcase.mp4", import.meta.url).pathname], ["pipe", "inherit", "inherit"]);
  ffmpeg.gone.then((code) => code !== 0 && fail(`ffmpeg ended with status ${code}`));
  ffmpeg.stdin.on("error", (e) => fail(`ffmpeg: ${e.message}`));
  for (let i = 0; i < total; i += TABS) {
    const frames = await Promise.all(tabs.slice(0, total - i).map((tab, n) => tab.shot((i + n) / FPS)));
    for (const f of frames) if (!ffmpeg.stdin.write(f)) await new Promise((ok) => ffmpeg.stdin.once("drain", ok));
  }
  ffmpeg.stdin.end();
  if ((await ffmpeg.gone) !== 0) await failed;
}

let status = 0;
try {
  await Promise.race([film(), failed]);
} catch (e) {
  console.error(`render: ${e.message}`);
  status = 1;
}
failed.catch(() => {}); // closing the browser below also reports here
clearTimeout(deadline);
for (const child of children) child.kill("SIGKILL");
await Promise.all(children.map((child) => child.gone));
rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
process.exit(status);
