import type { StoryProvider } from "./provider";
import { PublicWebStoryProvider } from "./public-web-provider";
import { HikerApiStoryProvider } from "./hikerapi-provider";
import { ScrapeCreatorsStoryProvider } from "./scrapecreators-provider";
import { RocketApiStoryProvider } from "./rocketapi-provider";
import { CallBudget, budgetForKeys } from "./call-budget";
import { getHybridConfig } from "./hybrid-config";
import { RoutedStoryProvider, type RoutingSnapshot, type RouteClients } from "./provider-router";
import { keyValues, storedKeysFrom } from "./key-store";
import { providerSettingsFrom, PROVIDER_IDS } from "./provider-settings";
import { HerascrapeStoryProvider } from "./herascrape-provider";
import { getConfigItems } from "./provider-config";

export type { StoryProvider } from "./provider";
export { ProviderError } from "./provider";

// Stateless clients are shared; the metered ones are rebuilt per request in `getProvider` because each carries that request's call budget.
const scrapeCreators = new ScrapeCreatorsStoryProvider();
const publicWebProvider = new PublicWebStoryProvider();

/**
 * Single point of control for which implementation powers story/profile
 * lookups. Everything downstream (route handlers, `/profile/[username]`)
 * depends only on the `StoryProvider` interface.
 *
 * When at least one provider is enabled and has an API key from the admin
 * dashboard (stored in Redis) — HikerAPI, Scrape Creators or RocketAPI —
 * returns a `RoutedStoryProvider` that walks the dashboard's ranked provider
 * list (1st, 2nd, 3rd) and fails over down it on retryable errors (see
 * `provider-router.ts`). Otherwise falls back to `PublicWebStoryProvider`
 * (profile metadata only, stories always empty).
 *
 * Settings and every provider's keys come from ONE config snapshot
 * (`provider-config`: a single Redis `hmget`, cached briefly in memory), so
 * building a provider costs at most one config read and usually none. The returned provider holds the configuration read here, so a
 * request that makes several calls (e.g. lookupPosts) stays consistent even
 * if an admin saves new settings mid-request.
 *
 * Lookups call this only on a cache miss, so a result served from Redis
 * never reads the config at all.
 */
export async function getProvider(): Promise<StoryProvider> {
  const items = await getConfigItems();
  const settings = providerSettingsFrom(items);
  const keyLists = PROVIDER_IDS.map((id) => keyValues(storedKeysFrom(items, id)));
  const config = getHybridConfig();

  const configured = Object.fromEntries(
    PROVIDER_IDS.map((id, i) => [id, keyLists[i].length > 0] as const),
  ) as RoutingSnapshot["configured"];
  const snapshot: RoutingSnapshot = { settings, configured };

  const clients: RouteClients = {
    hikerapi: new HikerApiStoryProvider(new CallBudget(config.hiker.maxCallsPerRequest, "HikerAPI")),
    scrapecreators: scrapeCreators,
    // Extra allowance per additional key, so skipping an exhausted RocketAPI key never costs the budget a good one needs.
    rocketapi: new RocketApiStoryProvider(
      new CallBudget(budgetForKeys(config.maxCallsPerRequest, keyLists[PROVIDER_IDS.indexOf("rocketapi")].length), "RocketAPI"),
    ),
    herascrape: new HerascrapeStoryProvider(
      new CallBudget(budgetForKeys(config.maxCallsPerRequest, keyLists[PROVIDER_IDS.indexOf("herascrape")].length), "Herascrape"),
    ),
  };

  const anyUsable = PROVIDER_IDS.some((id) => settings.enabled[id] && configured[id]);
  return anyUsable ? new RoutedStoryProvider(snapshot, clients) : publicWebProvider;
}

/**
 * A provider that is only built when first needed, then reused. Lookups pass
 * this to their cache loaders so a Redis cache hit skips provider setup —
 * and with it the config read — entirely.
 */
export type LazyProvider = () => Promise<StoryProvider>;

export function lazyProvider(build: () => Promise<StoryProvider> = getProvider): LazyProvider {
  let promise: Promise<StoryProvider> | null = null;
  return () => {
    // A failed build is not remembered, so the next call can try again.
    promise ??= build().catch((err) => {
      promise = null;
      throw err;
    });
    return promise;
  };
}
