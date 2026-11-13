import { readConfigItems, storeConfigItem } from "@/lib/config-store";

/**
 * The one place that reads and writes provider configuration (API keys and
 * routing settings), which lives in a Redis hash (see `config-store`).
 *
 * Reading each item separately on every lookup — and again inside each
 * provider call — would be a Redis round trip each time. So:
 *
 *   - all items are fetched together with ONE `hmget` (one command);
 *   - the result is kept in memory for a short TTL (default 60 s,
 *     `PROVIDER_CONFIG_CACHE_TTL_S`, 0 disables the cache), so a warm
 *     instance does at most one read per TTL however busy it is;
 *   - concurrent callers on a cold or expired cache share one in-flight read;
 *   - if the read fails, the last good snapshot keeps being served
 *     (retried after a few seconds) instead of dropping every key.
 *
 * Staleness is bounded: a change made in the admin dashboard is applied at
 * once on the instance that saved it (`applyConfigWrite`), and reaches every
 * other instance within one TTL. Admin read-modify-write paths never use this
 * cache — they call `readConfigItemsFresh`, which always reads Redis.
 *
 * This module is a leaf (no imports from the feature modules that parse the
 * items), so `key-store` and `provider-settings` can both depend on it.
 */

/** Names of the config items (fields of the Redis hash) that hold the providers' keys and the routing settings. */
export const CONFIG_ITEMS = {
  hikerapi: "hikerApiKeys",
  scrapecreators: "scrapeCreatorsKeys",
  rocketapi: "rocketApiKeys",
  herascrape: "herascrapeKeys",
  settings: "apiProviderSettings",
} as const;

const ITEM_KEYS: string[] = Object.values(CONFIG_ITEMS);

export type ConfigItems = Readonly<Record<string, unknown>>;

const DEFAULT_TTL_S = 60;
const MAX_TTL_S = 600;
/** After a failed read, how long to keep serving the fallback before trying Redis again. */
const ERROR_RETRY_MS = 5_000;

function ttlMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PROVIDER_CONFIG_CACHE_TTL_S;
  if (raw === undefined || raw.trim() === "") return DEFAULT_TTL_S * 1000;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return DEFAULT_TTL_S * 1000;
  return Math.min(n, MAX_TTL_S) * 1000;
}

/** The snapshot lifetime in seconds: how long another instance may keep using a value changed elsewhere. */
export function configCacheTtlSeconds(): number {
  return ttlMs() / 1000;
}

/** "within about a minute"-style wording for admin notices. */
export function propagationNotice(): string {
  const s = configCacheTtlSeconds();
  if (s === 0) return "It applies to the next request.";
  return `This server uses it immediately; other servers pick it up within ${s} seconds.`;
}

let cache: { items: ConfigItems; expiresAt: number } | null = null;
let inflight: Promise<ConfigItems> | null = null;
/** Bumped by every local write; a read that started before the write must not overwrite its result. */
let generation = 0;

function pick(raw: Record<string, unknown> | null | undefined): ConfigItems {
  const items: Record<string, unknown> = {};
  for (const key of ITEM_KEYS) if (raw && key in raw) items[key] = raw[key];
  return Object.freeze(items);
}

/**
 * The provider configuration items, from the in-memory snapshot when it is
 * fresh, otherwise from one Redis read. Never throws.
 */
export function getConfigItems(): Promise<ConfigItems> {
  if (cache && Date.now() < cache.expiresAt) return Promise.resolve(cache.items);
  if (inflight) return inflight;

  const startedAt = generation;
  const previous = cache;
  const promise: Promise<ConfigItems> = (async () => {
    try {
      const items = pick(await readConfigItems(ITEM_KEYS));
      if (startedAt === generation) cache = { items, expiresAt: Date.now() + ttlMs() };
      return items;
    } catch (err) {
      console.error("[provider-config] config read failed:", err instanceof Error ? err.message : err);
      // Keep serving the last good snapshot rather than dropping every key during an outage.
      const items = previous?.items ?? pick(null);
      if (startedAt === generation) cache = { items, expiresAt: Date.now() + Math.min(ERROR_RETRY_MS, ttlMs()) };
      return items;
    }
  })().finally(() => {
    if (inflight === promise) inflight = null;
  });
  inflight = promise;
  return promise;
}

/**
 * Bypasses the in-memory snapshot for admin read-modify-write paths and the
 * admin dashboard, which must see the latest values. Throws on
 * failure so a caller never writes back a list it failed to read. Refreshes
 * this instance's snapshot as a side effect.
 */
export async function readConfigItemsFresh(): Promise<ConfigItems> {
  const startedAt = generation;
  const items = pick(await readConfigItems(ITEM_KEYS));
  if (startedAt === generation) {
    generation += 1;
    inflight = null;
    cache = { items, expiresAt: Date.now() + ttlMs() };
  }
  return items;
}

/**
 * Saves one config item. Throws if it could not be stored. On success this
 * instance uses the new value at once (see `applyConfigWrite`).
 */
export async function writeConfigItem(key: string, value: unknown): Promise<void> {
  await storeConfigItem(key, value);
  applyConfigWrite(key, value);
}

/**
 * Called after a successful write: this instance uses the new
 * value immediately, and a read that was already in flight (which may carry
 * the old value) is discarded instead of being cached.
 */
export function applyConfigWrite(key: string, value: unknown): void {
  if (!ITEM_KEYS.includes(key)) return;
  generation += 1;
  inflight = null;
  if (cache) cache = { items: Object.freeze({ ...cache.items, [key]: value }), expiresAt: cache.expiresAt };
}

/** Test helper: forgets the snapshot and any in-flight read. */
export function resetProviderConfigForTests(): void {
  cache = null;
  inflight = null;
  generation += 1;
}
