import "server-only";
import { getRedisClient } from "@/lib/redis";

/**
 * Where the admin-managed configuration lives: ONE Redis hash (`app-config`)
 * in the Upstash database the app already uses for its cache, with one field
 * per item — each provider's API key list and the provider order and switches —
 * stored as JSON. (The featured accounts and their logos live in Cloudflare D1, see
 * `story/featured-profiles-store`.)
 *
 * This is deliberately a thin layer with no caching of its own (see
 * `story/provider-config` for the short in-memory snapshot readers use). Both
 * functions throw when Redis is not configured or unreachable, so a caller can
 * never mistake "couldn't read" for "no keys" and write back an empty list.
 */
const HASH = "app-config";

function redis() {
  const client = getRedisClient();
  if (!client) {
    throw new Error(
      "Redis is not configured (KV_REST_API_URL / KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL / _TOKEN) — the admin settings are stored there.",
    );
  }
  return client;
}

/** A stored field as the app expects it: parsed JSON, or the raw text if it isn't JSON. */
function parse(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** The requested items that exist (missing ones are simply absent from the result). */
export async function readConfigItems(keys: string[]): Promise<Record<string, unknown>> {
  if (keys.length === 0) return {};
  const raw = await redis().hmget<Record<string, unknown>>(HASH, ...keys);
  const items: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (value !== null && value !== undefined) items[key] = parse(value);
  }
  return items;
}

export async function storeConfigItem(key: string, value: unknown): Promise<void> {
  await redis().hset(HASH, { [key]: JSON.stringify(value) });
}
