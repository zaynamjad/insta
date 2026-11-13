// One-off: copy the admin configuration from the OLD Vercel Global Config store into the Redis hash the app now
// uses (`app-config`), so the provider keys and the provider order don't have to be entered again. (The featured
// accounts are not copied: they live in Cloudflare D1 now, see scripts/populate-featured-profiles.mjs.) Delete this file once it has been run.
//
//   Needs (as environment variables — nothing is read from files, and no secret is ever printed):
//     OLD_GLOBAL_CONFIG   the old connection string, https://edge-config.vercel.com/ecfg_...?token=...
//                         (Vercel dashboard -> the project's GLOBAL_CONFIG variable)
//     KV_REST_API_URL     the Upstash Redis REST URL            (or UPSTASH_REDIS_REST_URL)
//     KV_REST_API_TOKEN   its READ-WRITE token                   (or UPSTASH_REDIS_REST_TOKEN)
//
//   node scripts/migrate-global-config-to-redis.mjs             dry run: shows what would be copied
//   node scripts/migrate-global-config-to-redis.mjs --apply     copies (skips items already in Redis)
//   node scripts/migrate-global-config-to-redis.mjs --apply --overwrite   replaces items already in Redis
//
//   PowerShell:  $env:OLD_GLOBAL_CONFIG = "https://edge-config.vercel.com/ecfg_...?token=..."; node scripts/...

const HASH = "app-config";
const ITEMS = ["hikerApiKeys", "scrapeCreatorsKeys", "rocketApiKeys", "apiProviderSettings"];

const apply = process.argv.includes("--apply");
const overwrite = process.argv.includes("--overwrite");

const old = process.env.OLD_GLOBAL_CONFIG;
const redisUrl = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

if (!old) fail("Set OLD_GLOBAL_CONFIG to the old connection string (https://edge-config.vercel.com/ecfg_...?token=...).");
if (!redisUrl || !redisToken) fail("Set KV_REST_API_URL and KV_REST_API_TOKEN (the read-write token) for the Redis database.");

let source;
try {
  source = new URL(old);
} catch {
  fail("OLD_GLOBAL_CONFIG is not a valid URL.");
}
const token = source.searchParams.get("token");
if (!token) fail("OLD_GLOBAL_CONFIG has no ?token=... part.");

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

// 1. Read the old store.
const res = await fetch(`${source.origin}${source.pathname.replace(/\/$/, "")}/items`, {
  headers: { authorization: `Bearer ${token}` },
});
if (!res.ok) fail(`Could not read the old Global Config (HTTP ${res.status}). Is the connection string current?`);
const all = await res.json();

// 2. Show / copy only the items the app uses. Counts only: secrets are never printed.
console.log(apply ? "Copying to Redis hash 'app-config':" : "Dry run (add --apply to copy):");
let copied = 0;
for (const name of ITEMS) {
  const value = all[name];
  if (value === undefined) {
    console.log(`  ${name.padEnd(20)} not in the old store, skipped`);
    continue;
  }
  const size = Array.isArray(value) ? `${value.length} entr${value.length === 1 ? "y" : "ies"}` : "1 object";
  if (!apply) {
    console.log(`  ${name.padEnd(20)} ${size}: would copy`);
    continue;
  }
  const exists = (await redis("HEXISTS", HASH, name)) === 1;
  if (exists && !overwrite) {
    console.log(`  ${name.padEnd(20)} ${size}: already in Redis, left alone (use --overwrite to replace)`);
    continue;
  }
  await redis("HSET", HASH, name, JSON.stringify(value));
  copied += 1;
  console.log(`  ${name.padEnd(20)} ${size}: copied${exists ? " (replaced)" : ""}`);
}
console.log(apply ? `\nDone: ${copied} item(s) copied.` : "\nNothing was written.");
