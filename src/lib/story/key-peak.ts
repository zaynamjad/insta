import "server-only";
import { getRedisClient } from "@/lib/redis";
import { keyFingerprint } from "./key-health";

/**
 * Most providers report only what is LEFT on a key (HikerAPI requests, Scrape Creators credits, Herascrape dollars),
 * never what it started with — and a progress bar needs both. So the dashboard remembers the highest amount it has
 * seen for each key: a fresh or topped-up key shows full, and the bar drains as the key is used.
 *
 * Stored per key fingerprint (never the key itself) in Redis, falling back to per-process memory without Redis.
 */

const PREFIX = "key-peak:";
const memory = new Map<string, number>();

const slot = (provider: string, key: string) => `${PREFIX}${provider}:${keyFingerprint(key)}`;

/**
 * Records `value` (what is left on the key now) and returns the highest amount seen for it so far — at least `value`.
 * Writes only when a new high is reached, and never throws: a storage hiccup just means the bar is measured against
 * what this process has seen.
 */
export async function notePeak(provider: string, key: string, value: number): Promise<number> {
  if (!Number.isFinite(value) || value < 0) return Math.max(0, memory.get(slot(provider, key)) ?? 0);
  const id = slot(provider, key);
  const redis = getRedisClient();
  let known = memory.get(id) ?? 0;

  if (redis) {
    try {
      const stored = Number(await redis.get<number | string>(id));
      if (Number.isFinite(stored)) known = Math.max(known, stored);
      if (value > known) await redis.set(id, value);
    } catch {
      // Keep going with what this process knows.
    }
  }
  known = Math.max(known, value);
  memory.set(id, known);
  return known;
}

export function resetKeyPeaksForTests() {
  memory.clear();
}
