// Makes the images for the extension's store listings from assets.html, with headless Chromium:
//   promo-small-440x280.png, promo-large-1400x560.png, screenshot-1 ... screenshot-6 (1280x800), saved as 24-bit PNGs
//   (no transparency), which is what the Chrome Web Store and Edge Add-ons ask for.
//
//   node scripts/store-images/render.mjs                  -> extension/store/
//   node scripts/store-images/render.mjs --out some/folder --only s1,p2
//
// Screenshot 2 shows the live download page: its photo is the drawing in sunset.svg, put in place of the one Instagram would
// supply, and its analytics scripts are blanked. Use --site http://localhost:3000 to take it from a local copy instead.
// Needs Chrome or Chromium (set CHROME to its path if it isn't found).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const out = path.resolve(option("out", path.join(here, "..", "..", "extension", "store")));
const site = option("site", "https://instaviewstories.com").replace(/\/$/, "");
const only = option("only", "") ? option("only", "").split(",") : null;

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

const profile = mkdtempSync(path.join(os.tmpdir(), "store-images-"));
const browser = spawn(findChrome(), [
  "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
  "--hide-scrollbars", "--force-device-scale-factor=1", "--allow-file-access-from-files", "--disable-background-networking", "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

try {
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !existsSync(portFile); i++) await sleep(100);
  await sleep(300);
  const [port, wsPath] = readFileSync(portFile, "utf8").trim().split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const { done, fail } = pending.get(message.id);
      pending.delete(message.id);
      message.error ? fail(new Error(message.error.message)) : done(message.result);
    } else listeners.forEach((fn) => fn(message));
  };
  const call = (method, params = {}, sessionId) =>
    new Promise((done, fail) => { pending.set(++id, { done, fail }); ws.send(JSON.stringify({ id, method, params, sessionId })); });

  async function openTab(width, height) {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    for (const domain of ["Runtime", "Page"]) await call(`${domain}.enable`, {}, sessionId);
    await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
    const run = async (expression) => {
      const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, ms = 30000) => {
      for (let t = 0; t < ms; t += 250) {
        if (await run(expression).catch(() => false)) return true;
        await sleep(250);
      }
      return false;
    };
    const shoot = async (w, h, y = 0) => {
      const { data } = await call("Page.captureScreenshot", { format: "png", clip: { x: 0, y, width: w, height: h, scale: 1 } }, sessionId);
      return Buffer.from(data, "base64");
    };
    return { sessionId, run, waitFor, shoot, resize: (w, h) => call("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId) };
  }

  // The live download page, with the picture and the scripts we don't want swapped for our own.
  let live = null;
  if (!only || only.includes("s2")) {
    try {
      const page = await openTab(1280, 800); // wider than the window it goes into, so that more of the page shows
      const sunset = readFileSync(path.join(here, "sunset.svg"));
      listeners.push((m) => {
        if (m.sessionId !== page.sessionId || m.method !== "Fetch.requestPaused") return;
        const { requestId, request } = m.params;
        const host = new URL(request.url).hostname;
        const reply = (type, body) => call("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: type }, { name: "access-control-allow-origin", value: "*" }], body: Buffer.from(body).toString("base64") }, page.sessionId).catch(() => {});
        if (/\.(cdninstagram\.com|fbcdn\.net)$/.test(host)) return reply("image/svg+xml", sunset);
        return reply("text/javascript", "");
      });
      const patterns = ["https://*.cdninstagram.com/*", "*://*.ahrefs.com/*", "*://*.googletagmanager.com/*", "*://*.google-analytics.com/*", "*://*.cloudflareinsights.com/*", "*://*.googlesyndication.com/*", "*://*.doubleclick.net/*"];
      await call("Fetch.enable", { patterns: patterns.map((urlPattern) => ({ urlPattern })) }, page.sessionId);
      const media = `https://scontent-example.cdninstagram.com/v/example_user.jpg?efg=1`;
      await call("Page.navigate", { url: `${site}/download/?utm_source=extension#${new URLSearchParams({ media, kind: "image", name: "example_user.jpg" })}` }, page.sessionId);
      const ready = await page.waitFor(`(() => { const i = document.querySelector("main img"); return Boolean(i && i.complete && i.naturalWidth > 0); })()`);
      if (!ready) throw new Error("the download page didn't show the picture");
      await sleep(600);
      live = `data:image/png;base64,${(await page.shoot(1280, 609, 122)).toString("base64")}`; // from just under the site's header, shrunk to 90% when it is placed
    } catch (error) {
      console.log(`!  couldn't take the download page from ${site} (${error.message}): screenshot 2 is skipped`);
    }
  }

  const tab = await openTab(1280, 800);
  await call("Page.navigate", { url: pathToFileURL(path.join(here, "assets.html")).href }, tab.sessionId);
  if (!(await tab.waitFor("window.ready === true"))) throw new Error("assets.html didn't finish loading");
  if (live) await tab.run(`setLive(${JSON.stringify(live)})`);

  mkdirSync(out, { recursive: true });
  for (const name of await tab.run("window.ids")) {
    if ((only && !only.includes(name)) || (name === "s2" && !live)) continue;
    const { width, height, file } = await tab.run(`show(${JSON.stringify(name)})`);
    await tab.resize(width, height);
    await sleep(150);
    const png = await tab.shoot(width, height);
    const rgb = await sharp(png).removeAlpha().png({ compressionLevel: 9 }).toBuffer();
    const size = `${file.startsWith("screenshot") ? "-1280x800" : ""}`;
    const target = path.join(out, `${file}${size}.png`);
    writeFileSync(target, rgb);
    console.log(`${name}  ${width}x${height}  ${path.relative(process.cwd(), target)}  (${Math.round(rgb.length / 1024)} KB)`);
  }
  ws.close();
} finally {
  browser.kill();
  await sleep(1000);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {}
}
