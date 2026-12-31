// Films showcase.html: node render.mjs [out.mp4], or node render.mjs --stills <folder> <second>...
// Needs chromium and ffmpeg on the PATH. Every frame is a screenshot of seek(t), so the result does not depend on speed.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FPS = 30, TABS = 8;
const args = process.argv.slice(2);
const stills = args[0] === "--stills";
const profile = mkdtempSync(join(tmpdir(), "showcase-"));
const chrome = spawn("chromium", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
  "--hide-scrollbars", "--force-color-profile=srgb", "--no-first-run", "--disable-extensions"], { stdio: ["ignore", "ignore", "pipe"] });
const port = await new Promise((ok, no) => {
  let log = "";
  chrome.stderr.on("data", (d) => { const m = /127\.0\.0\.1:(\d+)/.exec((log += d)); if (m) ok(m[1]); });
  chrome.on("exit", () => no(new Error(`chromium stopped: ${log}`)));
});

async function openTab() {
  const info = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(info.webSocketDebuggerUrl);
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
  while (!(await run("typeof seek === 'function' && document.readyState === 'complete'").catch(() => false))) await new Promise((r) => setTimeout(r, 50));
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

try {
  if (stills) {
    const tab = await openTab();
    for (const t of args.slice(2)) writeFileSync(join(args[1], `${t.padStart(5, "0")}.png`), await tab.shot(Number(t)));
  } else {
    const tabs = await Promise.all(Array.from({ length: TABS }, openTab));
    const total = (await tabs[0].run("DURATION")) * FPS;
    const ffmpeg = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-c:v", "png", "-framerate", String(FPS), "-i", "-",
      "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      args[0] ?? new URL("showcase.mp4", import.meta.url).pathname], { stdio: ["pipe", "inherit", "inherit"] });
    const done = new Promise((ok, no) => ffmpeg.on("exit", (code) => (code === 0 ? ok() : no(new Error(`ffmpeg: ${code}`)))));
    for (let i = 0; i < total; i += TABS) {
      const frames = await Promise.all(tabs.slice(0, total - i).map((tab, n) => tab.shot((i + n) / FPS)));
      for (const f of frames) if (!ffmpeg.stdin.write(f)) await new Promise((ok) => ffmpeg.stdin.once("drain", ok));
    }
    ffmpeg.stdin.end();
    await done;
  }
} finally {
  const gone = new Promise((ok) => chrome.on("exit", ok));
  chrome.removeAllListeners("exit").on("exit", () => {});
  chrome.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 2000))]);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
