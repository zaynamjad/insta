import "server-only";
import crypto from "node:crypto";
import { getRedisClient } from "@/lib/redis";
import { getHybridConfig } from "./hybrid-config";

/**
 * Remembers which API keys of a provider are currently unusable, so a lookup
 * goes straight to the next key of the SAME provider instead of re-trying a
 * dead one first (a wasted call and a slow answer on every single request)
 * or giving up on the provider while another of its keys still has credits.
 *
 * A key is marked when it runs out of credits or is rejected, and stays
 * skipped for `KEY_COOLDOWN_S` (default 10 minutes), after which it is tried
 * again — so a topped-up key comes back by itself, and "Test connection" in
 * the admin clears the mark at once when the account reports credits left.
 *
 * Marks live in Redis so every serverless instance shares them (per-process
 * memory without Redis). Keys are stored only as a short SHA-256 fingerprint,
 * never in the clear, and replacing a key in the admin naturally gives it a
 * fresh, unmarked fingerprint.
 */

/**
 * - `out_of_credits` / `rejected`: the provider said so (hard marks, full cooldown).
 * - `failing`: the key failed in a way we couldn't classify while ANOTHER key of the
 *   same provider succeeded on the same request — so the failure was this key's.
 *   Soft mark: a short cooldown, and still tried if nothing else is left.
 */
export type KeyIssue = "out_of_credits" | "rejected" | "failing";

const SOFT_COOLDOWN_CAP_S = 120;

const PREFIX = "key-health:";
const DETAIL_MAX = 120;
const memory = new Map<string, { issue: KeyIssue; until: number; detail?: string }>();

/** One short line, so a provider's own wording can be stored next to the mark and shown in the admin. */
function oneLine(detail: string | undefined): string | undefined {
  const text = detail?.replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, DETAIL_MAX);
  return text || undefined;
}

/** A short one-way fingerprint of a key, safe to put in Redis key names and logs. */
export function keyFingerprint(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function slot(provider: string, key: string): string {
  return `${PREFIX}${provider}:${keyFingerprint(key)}`;
}

/**
 * `detail` is what the provider said about the key (already stripped of any key text by the caller). It is stored
 * with the mark as `issue|detail` so the admin page can show why a key is being skipped.
 */
export async function markKeyUnavailable(provider: string, key: string, issue: KeyIssue, detail?: string): Promise<void> {
  const note = oneLine(detail);
  const configured = getHybridConfig().keyCooldownS;
  const keyCooldownS = issue === "failing" ? Math.min(configured, SOFT_COOLDOWN_CAP_S) : configured;
  const id = slot(provider, key);
  const redis = getRedisClient();
  if (!redis) {
    memory.set(id, { issue, until: Date.now() + keyCooldownS * 1000, detail: note });
    return;
  }
  try {
    await redis.set(id, note ? `${issue}|${note}` : issue, { ex: keyCooldownS });
  } catch (err) {
    console.error("[key-health] mark failed:", err instanceof Error ? err.message : err);
    memory.set(id, { issue, until: Date.now() + keyCooldownS * 1000, detail: note });
  }
}

/** The recorded problem with a key and how long it will be skipped, or null when the key is fine. */
export async function getKeyIssue(
  provider: string,
  key: string,
): Promise<{ issue: KeyIssue; retryInS: number; detail?: string } | null> {
  const id = slot(provider, key);
  const local = memory.get(id);
  if (local) {
    if (Date.now() < local.until) return { issue: local.issue, retryInS: Math.ceil((local.until - Date.now()) / 1000), detail: local.detail };
    memory.delete(id);
  }
  const redis = getRedisClient();
  if (!redis) return null;
  try {
    const value = await redis.get<string>(id);
    if (typeof value !== "string") return null;
    const sep = value.indexOf("|");
    const issue = sep === -1 ? value : value.slice(0, sep);
    if (issue !== "out_of_credits" && issue !== "rejected" && issue !== "failing") return null;
    const ttl = await redis.ttl(id);
    return { issue, retryInS: ttl > 0 ? ttl : 0, detail: sep === -1 ? undefined : value.slice(sep + 1) || undefined };
  } catch {
    return null; // never let a Redis hiccup take a working key out of rotation
  }
}

/**
 * The keys to try, in order: first those with no mark (in their original order), then — as a last
 * resort — the ones that are only *softly* marked (`failing`), so a flaky run can never switch a
 * whole provider off. Keys that are out of credits or rejected are left out entirely.
 */
export async function usableKeys(provider: string, keys: string[]): Promise<string[]> {
  const issues = await Promise.all(keys.map((k) => getKeyIssue(provider, k)));
  const clean = keys.filter((_, i) => issues[i] === null);
  const soft = keys.filter((_, i) => issues[i]?.issue === "failing");
  return [...clean, ...soft];
}

export async function clearKeyMark(provider: string, key: string): Promise<void> {
  const id = slot(provider, key);
  memory.delete(id);
  try {
    await getRedisClient()?.del(id);
  } catch {
    // The mark expires on its own.
  }
}

export function resetKeyHealthForTests() {
  memory.clear();
}
