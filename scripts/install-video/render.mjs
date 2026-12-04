// Turns scene.html into a video: headless Chromium shows each moment of the animation, one picture per frame, and ffmpeg
// joins the pictures into an H.264 MP4 (nothing is written to disk in between).
//
//   node scripts/install-video/render.mjs                    -> dist/install-video/instant-view-stories-how-to-add.mp4
//   node scripts/install-video/render.mjs --out some.mp4 --fps 30
//   node scripts/install-video/render.mjs --stills 5,9,12 --out some/folder   -> one PNG per second given, to check the look
//
// Needs Chrome or Chromium (set CHROME to its path if it isn't found) and ffmpeg on the PATH (or set FFMPEG).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);

const fps = Number(option("fps", 30));
const stills = option("stills", "");
const out = path.resolve(option("out", stills ? path.join(here, "..", "..", "dist", "install-video", "stills") : path.join(here, "..", "..", "dist", "install-video", "instant-view-stories-how-to-add.mp4")));

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const roots = [path.join(process.env.LOCALAPPDATA ?? "", "ms-playwright"), path.join(os.homedir(), ".cache", "ms-playwright")];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const folder of readdirSync(root).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()) {
      for (const exe of ["chrome-win64/chrome.exe", "chrome-win/chrome.exe", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
        if (existsSync(path.join(root, folder, exe))) return path.join(root, folder, exe);
      }
    }
  }
  throw new Error("Chrome or Chromium wasn't found: set CHROME to its path.");
}

const profile = mkdtempSync(path.join(os.tmpdir(), "install-video-"));
const browser = spawn(findChrome(), [
  "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
  "--hide-scrollbars", "--force-device-scale-factor=1", "--allow-file-access-from-files", "--disable-background-networking", "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let encoder = null;

try {
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !existsSync(portFile); i++) await sleep(100);
  await sleep(300);
  const [port, wsPath] = readFileSync(portFile, "utf8").trim().split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) return;
    const { done, fail } = pending.get(message.id);
    pending.delete(message.id);
    message.error ? fail(new Error(message.error.message)) : done(message.result);
  };
  const call = (method, params = {}, sessionId) =>
    new Promise((done, fail) => { pending.set(++id, { done, fail }); ws.send(JSON.stringify({ id, method, params, sessionId })); });

  const { targetId } = await call("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
  for (const domain of ["Runtime", "Page"]) await call(`${domain}.enable`, {}, sessionId);
  await call("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }, sessionId);
  await call("Page.navigate", { url: pathToFileURL(path.join(here, "scene.html")).href }, sessionId);

  const run = async (expression) => {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  for (let i = 0; i < 100 && !(await run("window.ready === true").catch(() => false)); i++) await sleep(100);
  const duration = await run("window.T");
  // Wait until the pictures are in, so that no frame is taken with one missing.
  await run(`Promise.all([...document.images].map((img) => img.decode().catch(() => {})))`);

  // Sets the animation to `t` seconds and waits for it to be painted.
  const frame = async (t) => {
    await run(`(async () => { seek(${t}); await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); })()`);
    const { data } = await call("Page.captureScreenshot", { format: "png" }, sessionId);
    return Buffer.from(data, "base64");
  };

  if (stills) {
    mkdirSync(out, { recursive: true });
    for (const t of stills.split(",").map(Number)) {
      writeFileSync(path.join(out, `t${t.toFixed(1).padStart(5, "0")}.png`), await frame(t));
    }
    console.log(`wrote ${stills.split(",").length} stills to ${out}`);
  } else {
    mkdirSync(path.dirname(out), { recursive: true });
    const total = Math.round(duration * fps);
    encoder = spawn(process.env.FFMPEG ?? "ffmpeg", [
      "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "png", "-i", "-",
      "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p", "-profile:v", "high", "-movflags", "+faststart", out,
    ], { stdio: ["pipe", "inherit", "inherit"] });
    const finished = new Promise((done, fail) => { encoder.on("exit", (code) => (code === 0 ? done() : fail(new Error(`ffmpeg exited with ${code}`)))); encoder.on("error", fail); });
    const started = Date.now();
    for (let i = 0; i < total; i++) {
      const png = await frame(i / fps);
      if (!encoder.stdin.write(png)) await new Promise((done) => encoder.stdin.once("drain", done));
      if (i % 60 === 0) console.log(`frame ${i}/${total}  (${Math.round((Date.now() - started) / 1000)}s)`);
    }
    encoder.stdin.end();
    await finished;
    console.log(`wrote ${out}  (${total} frames, ${duration}s at ${fps} fps)`);
  }
  ws.close();
} finally {
  encoder?.kill();
  browser.kill();
  await sleep(1000);
  // Chrome can still hold a file or two for a moment; a leftover temp folder isn't worth failing for.
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
}
