import { get as getConfigValue } from "@vercel/global-config";
import { writeGlobalConfigItem } from "@/lib/global-config-write";
import type { ApiProviderId } from "./key-store";

/**
 * Every data source the backend can use, in one ranked fallback chain:
 * the keyless Instaloader tier plus the four paid providers.
 */
export type RouteProviderId = ApiProviderId | "instaloader";

/**
 * The admin-chosen routing: the providers in priority order (1st = Primary,
 * 2nd = Secondary, 3rd, …), how many of them one lookup may try, and
 * per-provider on/off switches. Persisted in the same Global Config store
 * as the API keys (item `apiProviderSettings`) and re-read on every request,
 * so a dashboard change applies to the next request with no deploy or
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
export const PROVIDER_IDS: readonly ApiProviderId[] = ["hikerapi", "scrapecreators", "tikhub", "rocketapi"];

/** Every provider in the default priority order. */
export const ROUTE_PROVIDER_IDS: readonly RouteProviderId[] = [
  "instaloader",
  "scrapecreators",
  "hikerapi",
  "tikhub",
  "rocketapi",
];

export const PROVIDER_LABELS: Record<RouteProviderId, string> = {
  instaloader: "Instaloader",
  hikerapi: "HikerAPI",
  scrapecreators: "Scrape Creators",
  tikhub: "TikHub",
  rocketapi: "RocketAPI",
};

export function providerLabel(id: string): string {
  return PROVIDER_LABELS[id as RouteProviderId] ?? id;
}

export const RANK_LABELS = ["1st (Primary)", "2nd (Secondary)", "3rd", "4th", "5th"] as const;

/**
 * Same behavior as before the multi-provider chain: Instaloader first when
 * it is switched on (it is off unless INSTALOADER_ENABLED=true), then Scrape
 * Creators → HikerAPI, with the two newer providers behind them. A provider
 * with no key is skipped, so adding a key is what brings it into the chain.
 * Stories always skip Scrape Creators, which has no Stories endpoint.
 */
export const DEFAULT_PROVIDER_SETTINGS: ApiProviderSettings = {
  order: [...ROUTE_PROVIDER_IDS],
  maxProviders: 3,
  enabled: { instaloader: true, hikerapi: true, scrapecreators: true, tikhub: true, rocketapi: true },
};

const STORE_KEY = "apiProviderSettings";

export function isProviderId(value: unknown): value is ApiProviderId {
  return PROVIDER_IDS.includes(value as ApiProviderId);
}

export function isRouteProviderId(value: unknown): value is RouteProviderId {
  return ROUTE_PROVIDER_IDS.includes(value as RouteProviderId);
}

/** Valid, de-duplicated ids first (in the given order), then any missing ones in default order. */
function completeOrder(raw: unknown[]): RouteProviderId[] {
  const order: RouteProviderId[] = [];
  for (const id of raw) if (isRouteProviderId(id) && !order.includes(id)) order.push(id);
  for (const id of ROUTE_PROVIDER_IDS) if (!order.includes(id)) order.push(id);
  return order;
}

/**
 * Coerces whatever is stored into complete, valid settings. Settings saved
 * before the ranked chain existed (`primary` + `fallbackEnabled`) are
 * converted so nothing changes until the admin saves again: Primary first,
 * the other original provider second, and failover on/off as 2 / 1 providers.
 */
export function parseProviderSettings(value: unknown): ApiProviderSettings {
  const d = DEFAULT_PROVIDER_SETTINGS;
  if (!value || typeof value !== "object") return { ...d, order: [...d.order], enabled: { ...d.enabled } };
  const v = value as {
    order?: unknown;
    maxProviders?: unknown;
    primary?: unknown;
    fallbackEnabled?: unknown;
    enabled?: Partial<Record<RouteProviderId, unknown>>;
  };

  let order: RouteProviderId[];
  if (Array.isArray(v.order)) {
    order = completeOrder(v.order);
  } else if (v.primary === "hikerapi" || v.primary === "scrapecreators") {
    const other = v.primary === "hikerapi" ? "scrapecreators" : "hikerapi";
    order = completeOrder(["instaloader", v.primary, other]);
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

/** Never throws — a Global Config outage degrades to the default order. */
export async function getProviderSettings(): Promise<ApiProviderSettings> {
  try {
    return parseProviderSettings(await getConfigValue<unknown>(STORE_KEY));
  } catch (err) {
    console.error("[provider-settings] Global Config read failed:", err);
    return parseProviderSettings(null);
  }
}

export async function writeProviderSettings(settings: ApiProviderSettings): Promise<void> {
  await writeGlobalConfigItem(STORE_KEY, settings);
}

/**
 * Returns a human-readable problem with `settings`, or null if they're
 * acceptable. At least one enabled provider with an API key is required:
 * Instaloader alone only covers profile and posts, so without a keyed
 * provider Stories and Highlights could never be served.
 */
export function validateProviderSettings(
  settings: ApiProviderSettings,
  configured: Record<RouteProviderId, boolean>,
): string | null {
  const hasKeyedProvider = PROVIDER_IDS.some((id) => settings.enabled[id] && configured[id]);
  if (!hasKeyedProvider) {
    return "Enable at least one provider that has an API key — Stories and Highlights need one.";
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
