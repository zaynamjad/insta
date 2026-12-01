#!/usr/bin/env node
/**
 * Fills the home page's featured-accounts carousel in Cloudflare D1 with real data: each account's name, follower
 * count and verified flag, and its logo as an image stored in the database. Run it whenever you want the numbers or
 * pictures refreshed (the app never does this by itself — a page view must not cost a provider request).
 *
 *   HERASCRAPE_API_KEY=... node scripts/populate-featured-profiles.mjs [options]
 *
 *   --only natgeo,nike   only these accounts (default: every active account in the table)
 *   --dry-run            fetch and show what would be stored, but write nothing
 *   --local              write to the local D1 (wrangler dev) instead of the deployed database
 *   --database NAME      D1 database name (default: instaviewstories, as in wrangler.jsonc)
 *
 * Needs: the account list in D1 (migrations/0001_featured_profiles.sql applied), `wrangler` logged in
 * (`npx wrangler login`), and a Herascrape API key. Each account costs one profile request (about $0.0004).
 * The key is only ever sent to api.herascrape.com and is never printed.
 *
 * Logos: Instagram's own picture links are signed and expire, so the image is downloaded once here and stored in
 * the `featured_logos` table (a BLOB, at most MAX_LOGO_BYTES — D1 caps one SQL statement at 100 KB and the hex
 * form of an image is twice its size). The app serves it from /api/featured-logo/<username>/.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.herascrape.com";
const MAX_LOGO_BYTES = 45_000;
const MIN_USEFUL_HEIGHT = 190; // the carousel circle is 96 CSS px: 2x screens need ~190 px
const CONCURRENCY = 3;

function parseArgs(argv) {
  const opts = { only: null, dryRun: false, local: false, database: "instaviewstories" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--local") opts.local = true;
    else if (a === "--only") opts.only = String(argv[++i] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === "--database") opts.database = String(argv[++i] ?? "");
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!opts.database) throw new Error("--database needs a name");
  return opts;
}

const sqlText = (v) => (v === null || v === undefined || v === "" ? "NULL" : `'${String(v).replaceAll("\0", "").replaceAll("'", "''")}'`);

/** Runs wrangler and returns what it printed; throws with the tail of its output when it fails. */
function wrangler(args) {
  const run = spawnSync("npx", ["wrangler", ...args], { cwd: ROOT, shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${(run.stdout + run.stderr).slice(-1500)}`);
  return run.stdout;
}

/** Runs a batch of statements from a .sql file (the way to send a large statement such as an image). */
function runSqlFile(database, local, sql) {
  const dir = mkdtempSync(path.join(tmpdir(), "featured-"));
  const file = path.join(dir, "statements.sql");
  writeFileSync(file, sql);
  try {
    wrangler(["d1", "execute", database, local ? "--local" : "--remote", "--file", `"${file}"`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A SELECT's rows. (`--file` only reports a summary, so reading needs `--command`.) */
function queryRows(database, local, sql) {
  const out = wrangler(["d1", "execute", database, local ? "--local" : "--remote", "--json", "--command", `"${sql}"`]);
  const parsed = JSON.parse(out.slice(out.indexOf("["), out.lastIndexOf("]") + 1));
  return parsed.flatMap((r) => r.results ?? []);
}

function listUsernames(opts) {
  const names = queryRows(opts.database, opts.local, "SELECT username FROM featured_profiles WHERE active = 1 ORDER BY position")
    .map((r) => r.username)
    .filter((u) => typeof u === "string");
  if (names.length === 0) throw new Error("No accounts in featured_profiles. Apply migrations/0001_featured_profiles.sql first.");
  if (!opts.only) return names;
  const missing = opts.only.filter((u) => !names.includes(u));
  if (missing.length) throw new Error(`Not in the table: ${missing.join(", ")}`);
  return names.filter((u) => opts.only.includes(u));
}

/** The picture type from its first bytes (never from the server's say-so), or null when it isn't a usable image. */
function sniff(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  return null;
}

/** Image links worth trying, best first: a ~320 px copy, then larger ones, then the small default. */
function logoCandidates(user) {
  const versions = (Array.isArray(user.hd_profile_pic_versions) ? user.hd_profile_pic_versions : [])
    .filter((v) => v && typeof v.url === "string" && Number(v.height) >= MIN_USEFUL_HEIGHT)
    .sort((a, b) => Number(a.height) - Number(b.height))
    .map((v) => v.url);
  const hd = typeof user.hd_profile_pic_url_info?.url === "string" ? [user.hd_profile_pic_url_info.url] : [];
  const plain = typeof user.profile_pic_url === "string" ? [user.profile_pic_url] : [];
  return [...new Set([...versions, ...hd, ...plain])];
}

async function downloadLogo(user) {
  let lastProblem = "no picture link in the profile";
  for (const url of logoCandidates(user)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        lastProblem = `picture HTTP ${res.status}`;
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const type = sniff(bytes);
      if (!type) {
        lastProblem = "picture is not a JPEG/PNG/WebP";
        continue;
      }
      if (bytes.length > MAX_LOGO_BYTES) {
        lastProblem = `picture too large (${bytes.length} bytes)`;
        continue;
      }
      return { ok: true, type, bytes };
    } catch (err) {
      lastProblem = `picture download failed (${err instanceof Error ? err.message : "error"})`;
    }
  }
  return { ok: false, problem: lastProblem };
}

async function fetchAccount(username, apiKey) {
  let res;
  try {
    res = await fetch(`${API}/users/username/${encodeURIComponent(username)}`, {
      headers: { accept: "application/json", "x-api-key": apiKey },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (err) {
    return { username, problem: `request failed (${err instanceof Error ? err.message : "error"})` };
  }
  if (res.status === 401 || res.status === 403) return { username, problem: "Herascrape rejected the API key", fatal: true };
  if (res.status === 404) return { username, problem: "profile not found" };
  if (!res.ok) return { username, problem: `Herascrape HTTP ${res.status}` };

  const user = (await res.json().catch(() => null))?.data;
  if (!user || typeof user.username !== "string") return { username, problem: "unexpected profile response" };

  const logo = await downloadLogo(user);
  return {
    username,
    fullName: typeof user.full_name === "string" && user.full_name ? user.full_name : null,
    followers: Number.isFinite(user.follower_count) && user.follower_count >= 0 ? Math.round(user.follower_count) : null,
    verified: user.is_verified === true,
    category: typeof user.category === "string" && user.category ? user.category : typeof user.account_category === "string" && user.account_category ? user.account_category : null,
    logo,
  };
}

function statementsFor(a, now) {
  const sql = [
    `UPDATE featured_profiles SET full_name = ${sqlText(a.fullName)}, followers = ${a.followers ?? "NULL"}, is_verified = ${a.verified ? 1 : 0}, profile_category = ${sqlText(a.category)}, updated_at = ${sqlText(now)} WHERE username = ${sqlText(a.username)};`,
  ];
  if (a.logo.ok) {
    const hex = Buffer.from(a.logo.bytes).toString("hex");
    sql.push(
      `INSERT OR REPLACE INTO featured_logos (username, content_type, bytes, data, updated_at) VALUES (${sqlText(a.username)}, ${sqlText(a.logo.type)}, ${a.logo.bytes.length}, X'${hex}', ${sqlText(now)});`,
    );
  }
  return sql;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = process.env.HERASCRAPE_API_KEY?.trim();
  if (!apiKey) throw new Error("Set HERASCRAPE_API_KEY (a Herascrape API key) in the environment.");

  const usernames = listUsernames(opts);
  console.log(`${usernames.length} account(s) · ${opts.local ? "local" : "remote"} D1 "${opts.database}"${opts.dryRun ? " · dry run (nothing is written)" : ""}\n`);

  const results = new Array(usernames.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, usernames.length) }, async () => {
      while (next < usernames.length) {
        const i = next++;
        results[i] = await fetchAccount(usernames[i], apiKey);
      }
    }),
  );

  if (results.some((r) => r.fatal)) throw new Error("Herascrape rejected the API key; nothing was written.");

  for (const r of results) {
    if (r.problem) console.log(`  ${r.username.padEnd(17)} FAILED: ${r.problem}`);
    else
      console.log(
        `  ${r.username.padEnd(17)} ${String(r.fullName ?? "?").padEnd(22)} ${String(r.followers?.toLocaleString("en-US") ?? "?").padStart(12)} followers${r.verified ? " ✓" : "  "}  logo: ${r.logo.ok ? `${r.logo.type} ${r.logo.bytes.length} B` : `none (${r.logo.problem})`}`,
      );
  }

  const good = results.filter((r) => !r.problem);
  const failed = results.length - good.length;
  if (good.length === 0) throw new Error("Nothing could be fetched; nothing was written.");
  if (opts.dryRun) return console.log(`\nDry run: ${good.length} would be stored, ${failed} failed.`);

  const now = new Date().toISOString();
  runSqlFile(opts.database, opts.local, good.flatMap((a) => statementsFor(a, now)).join("\n") + "\n");
  console.log(`\nStored ${good.length} account(s) (${good.filter((a) => a.logo.ok).length} with a logo) in D1. ${failed ? `${failed} failed and were left as they were.` : ""}`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\n${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
