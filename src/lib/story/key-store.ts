import { writeGlobalConfigItem } from "@/lib/global-config-write";
import { CONFIG_ITEMS, getConfigItems, readConfigItemsFresh } from "./provider-config";

/**
 * Admin-dashboard-managed API keys, stored in Vercel Global Config
 * (store id `ecfg_j1zztto7tbn1hvnlbsmas3qqrzhc`, slug `hikerapi-keys`,
 * project env var `GLOBAL_CONFIG`). Global Config was chosen over a full
 * database because this is exactly its intended shape: a small, read-very-
 * often / written-rarely piece of app config (comparable to a feature
 * flag), with no redeploy needed when the admin dashboard adds or replaces
 * a key.
 *
 * Reads go through `provider-config`'s short-lived in-memory snapshot (one
 * `getAll` for every provider's keys and the routing settings), so calling
 * these helpers repeatedly within a request costs no extra Global Config
 * reads. Paths that modify the list read it fresh instead.
 *
 * Holds keys for every supported provider, each under its own item. The
 * original HikerAPI item (`hikerApiKeys`) is untouched, and every function
 * defaults to HikerAPI so pre-existing callers behave exactly as before.
 */
export type ApiProviderId = "hikerapi" | "scrapecreators" | "rocketapi";

export interface StoredApiKey {
  id: string;
  label: string;
  key: string;
  addedAt: string;
}

/** Same shape as `StoredApiKey`; kept so existing imports keep compiling. */
export type StoredHikerApiKey = StoredApiKey;

const STORE_KEYS: Record<ApiProviderId, string> = {
  hikerapi: CONFIG_ITEMS.hikerapi,
  scrapecreators: CONFIG_ITEMS.scrapecreators,
  rocketapi: CONFIG_ITEMS.rocketapi,
};

function isStoredKey(value: unknown): value is StoredApiKey {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as StoredApiKey).id === "string" &&
    typeof (value as StoredApiKey).key === "string" &&
    (value as StoredApiKey).key.length > 0
  );
}

/** The valid key entries in a stored item (anything malformed is ignored). */
export function parseStoredKeys(value: unknown): StoredApiKey[] {
  return Array.isArray(value) ? value.filter(isStoredKey) : [];
}

/** A provider's key list taken from an already-loaded set of config items. */
export function storedKeysFrom(items: Readonly<Record<string, unknown>>, provider: ApiProviderId): StoredApiKey[] {
  return parseStoredKeys(items[STORE_KEYS[provider]]);
}

/**
 * Keys added through the admin dashboard, from the cached config snapshot.
 * Never throws — a Global Config outage degrades to the last good snapshot,
 * or to "no keys" (lookups then fail with a configuration error) rather than
 * crashing the request.
 */
export async function getStoredKeys(provider: ApiProviderId = "hikerapi"): Promise<StoredApiKey[]> {
  return storedKeysFrom(await getConfigItems(), provider);
}

/**
 * The current key list straight from Global Config, bypassing every cache —
 * for read-modify-write paths (add / replace / remove, automatic retirement).
 * Throws when the read fails, so a caller can never write back a list it
 * failed to read and wipe the other keys.
 */
export async function getStoredKeysFresh(provider: ApiProviderId = "hikerapi"): Promise<StoredApiKey[]> {
  return storedKeysFrom(await readConfigItemsFresh(), provider);
}

/** The distinct usable key strings of a list, in order. */
export function keyValues(stored: StoredApiKey[]): string[] {
  return [...new Set(stored.map((k) => k.key))];
}

/**
 * Every usable key for a provider, in the order its client should try
 * them. Only dashboard-managed keys are used — env-var keys are no longer read.
 */
export async function getAllApiKeys(provider: ApiProviderId): Promise<string[]> {
  return keyValues(await getStoredKeys(provider));
}

export function getAllHikerApiKeys(): Promise<string[]> {
  return getAllApiKeys("hikerapi");
}

/**
 * Overwrites a provider's dashboard-managed key list. Writes go through the
 * Vercel REST API (Global Config's own SDK/read-token is read-only), so this
 * needs `VERCEL_API_TOKEN` — a dedicated token stored only for this write
 * path, never sent to the client.
 */
export async function writeStoredKeys(
  keys: StoredApiKey[],
  provider: ApiProviderId = "hikerapi",
): Promise<void> {
  await writeGlobalConfigItem(STORE_KEYS[provider], keys);
}
