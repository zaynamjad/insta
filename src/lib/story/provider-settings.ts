import type { ApiProviderId } from "./key-store";
import { CONFIG_ITEMS, getConfigItems, writeConfigItem } from "./provider-config";

/**
 * Every data source the backend can use, in one ranked fallback chain. All of
 * them are keyed API providers; the alias is kept so the router and the admin
 * dashboard keep their existing names.
 */
export type RouteProviderId = ApiProviderId;

/**
 * The admin-chosen routing: the providers in priority order (1st = Primary,
 * 2nd = Secondary, 3rd), how many of them one lookup may try, and
 * per-provider on/off switches. Persisted in the same Redis config hash
 * as the API keys (item `apiProviderSettings`) and read through the shared
 * config snapshot (`provider-config`), so a dashboard change applies within
 * one cache TTL (at once on the instance that saved it) with no deploy or
 * restart.
 *
 * For each lookup the router walks `order`, skipping providers that are
 * disabled, have no credentials, or don't support that operation, and tries
 * up to `maxProviders` of them, moving on only after a retryable failure.
 * `maxProviders: 1` therefore means "no failover".
 */
export interface ApiProviderSettings {
  order: RouteProviderId[];
  maxProviders: number;
  enabled: Record<RouteProviderId, boolean>;
}

/** Providers that need an API key (stored in the admin panel). */
export const PROVIDER_IDS: readonly ApiProviderId[] = ["hikerapi", "scrapecreators", "rocketapi", "herascrape"];

/** Every provider in the default priority order. */
export const ROUTE_PROVIDER_IDS: readonly RouteProviderId[] = ["scrapecreators", "hikerapi", "rocketapi", "herascrape"];

export const PROVIDER_LABELS: Record<RouteProviderId, string> = {
  hikerapi: "HikerAPI",
  scrapecreators: "Scrape Creators",
  rocketapi: "RocketAPI",
  herascrape: "Herascrape",
};

/** Also used for log entries recorded before a provider was removed, which keep their raw id. */
export function providerLabel(id: string): string {
  return PROVIDER_LABELS[id as RouteProviderId] ?? id;
}

export const RANK_LABELS = ["1st (Primary)", "2nd (Secondary)", "3rd", "4th"] as const;

/**
 * Scrape Creators → HikerAPI → RocketAPI → Herascrape, with every provider
 * allowed to be tried. A provider with no key is skipped, so adding a key is
 * what brings it into the chain. Stories always skip Scrape Creators, which has
 * no Stories endpoint.
 */
export const DEFAULT_PROVIDER_SETTINGS: ApiProviderSettings = {
  order: [...ROUTE_PROVIDER_IDS],
  maxProviders: 4,
  enabled: { hikerapi: true, scrapecreators: true, rocketapi: true, herascrape: true },
};

const STORE_KEY = CONFIG_ITEMS.settings;

export function isProviderId(value: unknown): value is ApiProviderId {
  return PROVIDER_IDS.includes(value as ApiProviderId);
}

export function isRouteProviderId(value: unknown): value is RouteProviderId {
  return ROUTE_PROVIDER_IDS.includes(value as RouteProviderId);
}

/**
 * Valid, de-duplicated ids first (in the given order), then any missing ones
 * in default order. Ids of removed providers (`tikhub`, `instaloader`) that
 * older saved settings still contain are dropped here.
 */
function completeOrder(raw: unknown[]): RouteProviderId[] {
  const order: RouteProviderId[] = [];
  for (const id of raw) if (isRouteProviderId(id) && !order.includes(id)) order.push(id);
  for (const id of ROUTE_PROVIDER_IDS) if (!order.includes(id)) order.push(id);
  return order;
}

/**
 * Coerces whatever is stored into complete, valid settings. Entries for
 * removed providers are ignored and a depth above the number of providers is
 * capped, so settings saved while TikHub/Instaloader existed keep working
 * unchanged until the admin saves again. Settings saved before the ranked
 * chain existed (`primary` + `fallbackEnabled`) are converted the same way:
 * Primary first, the other original provider second, and failover on/off as
 * 2 / 1 providers.
 */
export function parseProviderSettings(value: unknown): ApiProviderSettings {
  const d = DEFAULT_PROVIDER_SETTINGS;
  if (!value || typeof value !== "object") return { ...d, order: [...d.order], enabled: { ...d.enabled } };
  const v = value as {
    order?: unknown;
    maxProviders?: unknown;
    primary?: unknown;
    fallbackEnabled?: unknown;
    enabled?: Partial<Record<string, unknown>>;
  };

  let order: RouteProviderId[];
  if (Array.isArray(v.order)) {
    order = completeOrder(v.order);
  } else if (v.primary === "hikerapi" || v.primary === "scrapecreators") {
    const other = v.primary === "hikerapi" ? "scrapecreators" : "hikerapi";
    order = completeOrder([v.primary, other]);
  } else {
    order = [...d.order];
  }

  let maxProviders = d.maxProviders;
  if (typeof v.maxProviders === "number" && Number.isInteger(v.maxProviders)) {
    maxProviders = Math.min(Math.max(v.maxProviders, 1), ROUTE_PROVIDER_IDS.length);
  } else if (typeof v.fallbackEnabled === "boolean") {
    maxProviders = v.fallbackEnabled ? 2 : 1;
  }

  const enabled = { ...d.enabled };
  for (const id of ROUTE_PROVIDER_IDS) {
    if (typeof v.enabled?.[id] === "boolean") enabled[id] = v.enabled[id] as boolean;
  }
  return { order, maxProviders, enabled };
}

/** Settings taken from an already-loaded set of config items. */
export function providerSettingsFrom(items: Readonly<Record<string, unknown>>): ApiProviderSettings {
  return parseProviderSettings(items[STORE_KEY]);
}

/** Never throws — a config store outage degrades to the last good snapshot, or the default order. */
export async function getProviderSettings(): Promise<ApiProviderSettings> {
  return providerSettingsFrom(await getConfigItems());
}

export async function writeProviderSettings(settings: ApiProviderSettings): Promise<void> {
  await writeConfigItem(STORE_KEY, settings);
}

/**
 * Returns a human-readable problem with `settings`, or null if they're
 * acceptable. At least one enabled provider with an API key is required, or
 * no lookup could be served at all.
 */
export function validateProviderSettings(
  settings: ApiProviderSettings,
  configured: Record<RouteProviderId, boolean>,
): string | null {
  const hasKeyedProvider = PROVIDER_IDS.some((id) => settings.enabled[id] && configured[id]);
  if (!hasKeyedProvider) {
    return "Enable at least one provider that has an API key.";
  }
  return null;
}

/**
 * The ordered list of providers to try for one operation: walk the priority
 * order, keep each provider that is enabled, has credentials and actually
 * supports the operation (providers lacking it are skipped, not faked), and
 * stop at `maxProviders`. If the Primary can't serve an operation (e.g.
 * Scrape Creators has no Stories endpoint) the next eligible provider takes
 * its place, so the feature never silently breaks. Each provider appears at
 * most once, so the chain can never loop.
 */
export function planProviders(
  settings: ApiProviderSettings,
  configured: Record<RouteProviderId, boolean>,
  supports: (id: RouteProviderId) => boolean,
): RouteProviderId[] {
  return settings.order
    .filter((id) => settings.enabled[id] && configured[id] && supports(id))
    .slice(0, Math.max(1, settings.maxProviders));
}
