// One-off: move the featured accounts' logos off Vercel Blob. Every logo URL stored in the Redis config
// (`app-config` -> `featuredProfiles`) is downloaded into public/featured/ (served by the Cloudflare Worker's own
// static assets) and the stored URL is rewritten to /featured/<username>.<ext>. Delete this file once it has run.
//
//   Run it AFTER scripts/migrate-global-config-to-redis.mjs (which copies `featuredProfiles` into Redis) and while the
//   old Blob URLs still answer. Then deploy straight away (npm run deploy), because the stored URLs point at files
//   that only exist once they are deployed.
//
//   Needs: KV_REST_API_URL + KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN) — read-write.
//
//   node scripts/rehost-featured-logos.mjs            dry run: downloads nothing to disk, reports what it would do
//   node scripts/rehost-featured-logos.mjs --apply    saves the files and rewrites the stored URLs
//   --out <dir>   where to save (default: public/featured)

import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HASH = "app-config";
const ITEM = "featuredProfiles";
const MAX_BYTES = 2 * 1024 * 1024;
const EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif" };

const apply = process.argv.includes("--apply");
const outFlag = process.argv.indexOf("--out");
const outDir = outFlag > -1 ? path.resolve(process.argv[outFlag + 1]) : fileURLToPath(new URL("../public/featured/", import.meta.url));

const redisUrl = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}
if (!redisUrl || !redisToken) fail("Set KV_REST_API_URL and KV_REST_API_TOKEN (the read-write token) for the Redis database.");

async function redis(...command) {
  const res = await fetch(redisUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${redisToken}`, "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`Redis ${command[0]} failed: ${body.error ?? `HTTP ${res.status}`}`);
  return body.result;
}

const raw = await redis("HGET", HASH, ITEM);
if (raw == null) fail(`Redis has no '${ITEM}' item yet. Run scripts/migrate-global-config-to-redis.mjs first.`);
const profiles = typeof raw === "string" ? JSON.parse(raw) : raw;
if (!Array.isArray(profiles)) fail(`'${ITEM}' in Redis is not a list.`);

console.log(apply ? `Saving logos to ${outDir}` : "Dry run (add --apply to save the files and rewrite the stored URLs):");
if (apply) await mkdir(outDir, { recursive: true });

let moved = 0;
let failed = 0;
const updated = [];
for (const entry of profiles) {
  const name = String(entry?.username ?? "");
  const url = entry?.logoUrl;
  const label = `  ${name.padEnd(18)}`;
  if (!/^[A-Za-z0-9._]{1,40}$/.test(name)) {
    console.log(`${label} skipped: unusual username`);
    updated.push(entry);
    continue;
  }
  if (typeof url !== "string" || url === "") {
    console.log(`${label} no logo stored, skipped`);
    updated.push(entry);
    continue;
  }
  if (url.startsWith("/")) {
    console.log(`${label} already a local file, skipped`);
    updated.push(entry);
    continue;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("not an https URL");
    const res = await fetch(parsed, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = EXT[type];
    if (!ext) throw new Error(`not an image (${type || "no content-type"})`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_BYTES) throw new Error(`unexpected size (${bytes.length} bytes)`);
    const file = `${name.toLowerCase()}.${ext}`;
    if (apply) await writeFile(path.join(outDir, file), bytes);
    console.log(`${label} ${parsed.hostname} -> /featured/${file} (${Math.round(bytes.length / 1024)} KB)${apply ? "" : ": would save"}`);
    updated.push({ ...entry, logoUrl: `/featured/${file}` });
    moved += 1;
  } catch (err) {
    failed += 1;
    console.log(`${label} FAILED: ${err instanceof Error ? err.message : err} (left unchanged)`);
    updated.push(entry);
  }
}

if (apply && moved > 0) {
  await redis("HSET", HASH, ITEM, JSON.stringify(updated));
  console.log(`\nDone: ${moved} logo(s) saved and their URLs rewritten in Redis.`);
  console.log("Now run:  npm run deploy   (the new URLs only work once the files are deployed)");
} else if (apply) {
  console.log("\nNothing was changed.");
} else {
  console.log(`\nNothing was written. ${moved} would be saved${failed ? `, ${failed} failed` : ""}.`);
}
if (failed) process.exitCode = 1;
