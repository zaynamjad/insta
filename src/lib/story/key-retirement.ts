import "server-only";
import { getRedisClient } from "@/lib/redis";
import { getStoredKeysFresh, writeStoredKeys } from "./key-store";
import { getRocketBalance } from "./rocketapi-balance";
import { markKeyUnavailable } from "./key-health";

/**
 * Removes a RocketAPI key from the admin's key list once its account has run
 * out of credits, instead of leaving a dead key in the list forever.
 *
 * A removed key is gone for good (the app keeps no copy), so a key is only
 * removed with proof, never on a hunch:
 *   1. the lookup that just used it failed in a way that points at the key
 *      (RocketAPI said "out of credits", or the key failed where the next key
 *      worked) — the caller decides that; and
 *   2. RocketAPI's own `/usage` for that key then reports 0 requests left.
 * If `/usage` can't confirm it (error, unrecognised format, anything > 0) the
 * key is kept — it is still skipped for a while by `key-health` — and the
 * admin can remove it by hand.
 *
 * Only RocketAPI is handled, as requested. What was removed is recorded
 * (label and a masked fragment, never the key) so the admin page can say so.
 */

export type RetirableProvider = "rocketapi";
export type RetireResult = "removed" | "not_confirmed" | "already_gone" | "busy" | "failed";

export interface RetiredKey {
  label: string;
  /** First and last characters only. */
  mask: string;
  at: string;
  why: string;
}

const LOG_PREFIX = "key-retired:";
const LOCK_PREFIX = "key-retire-lock:";
const LOG_MAX = 20;
const LOCK_TTL_S = 30;

function mask(key: string): string {
  return key.length <= 8 ? "••••" : `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export async function retireExhaustedKey(provider: RetirableProvider, key: string, why: string): Promise<RetireResult> {
  // 1. Proof: the account itself must say nothing is left.
  const usage = await getRocketBalance(key);
  if (usage.status !== "ok" || usage.remaining === null || usage.remaining > 0) {
    const seen =
      usage.status === "ok"
        ? usage.remaining === null
          ? "usage format not recognised"
          : `${usage.remaining} left`
        : usage.status === "invalid"
          ? "key rejected by /usage"
          : usage.message;
    console.warn(`[key-retirement] ${provider}: a key looks exhausted (${why}) but /usage did not confirm 0 left (${seen}); keeping it.`);
    return "not_confirmed";
  }

  // 2. Stop using it immediately, even while the removal below is still propagating.
  await markKeyUnavailable(provider, key, "out_of_credits");

  // 3. One removal at a time per provider: two overlapping read-modify-writes of the key list could bring a removed key back.
  const redis = getRedisClient();
  const lock = `${LOCK_PREFIX}${provider}`;
  if (redis) {
    try {
      if ((await redis.set(lock, "1", { nx: true, ex: LOCK_TTL_S })) !== "OK") return "busy";
    } catch {
      // Redis trouble must not block the removal; carry on without the lock.
    }
  }

  try {
    // Fresh, uncached read: writing back a stale list could resurrect a key the admin just removed.
    const stored = await getStoredKeysFresh(provider);
    const entry = stored.find((k) => k.key === key);
    if (!entry) return "already_gone";

    await writeStoredKeys(
      stored.filter((k) => k.id !== entry.id),
      provider,
    );
    console.warn(`[key-retirement] ${provider}: removed "${entry.label}" (${mask(key)}) — ${usage.summary}`);

    try {
      const record: RetiredKey = { label: entry.label, mask: mask(key), at: new Date().toISOString(), why };
      await redis?.lpush(LOG_PREFIX + provider, JSON.stringify(record));
      await redis?.ltrim(LOG_PREFIX + provider, 0, LOG_MAX - 1);
    } catch {
      // The notice is a courtesy; the removal already happened.
    }
    return "removed";
  } catch (err) {
    console.error(`[key-retirement] ${provider}: could not remove the key:`, err instanceof Error ? err.message : err);
    return "failed";
  } finally {
    try {
      await redis?.del(lock);
    } catch {
      // The lock expires on its own.
    }
  }
}

/** The most recently auto-removed keys of a provider, newest first (empty without Redis). */
export async function getRetiredKeys(provider: RetirableProvider, limit = 5): Promise<RetiredKey[]> {
  const redis = getRedisClient();
  if (!redis) return [];
  try {
    const rows = await redis.lrange<RetiredKey | string>(LOG_PREFIX + provider, 0, limit - 1);
    return rows
      .map((r) => {
        if (typeof r !== "string") return r;
        try {
          return JSON.parse(r) as RetiredKey;
        } catch {
          return null;
        }
      })
      .filter((r): r is RetiredKey => !!r && typeof r === "object" && typeof r.at === "string");
  } catch {
    return [];
  }
}
