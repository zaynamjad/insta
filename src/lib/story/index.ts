import type { StoryProvider } from "./provider";
import { PublicWebStoryProvider } from "./public-web-provider";
import { HikerApiStoryProvider } from "./hikerapi-provider";
import { ScrapeCreatorsStoryProvider } from "./scrapecreators-provider";
import { InstaloaderStoryProvider } from "./instaloader-provider";
import { TikHubStoryProvider } from "./tikhub-provider";
import { RocketApiStoryProvider } from "./rocketapi-provider";
import { CallBudget, budgetForKeys } from "./call-budget";
import { getHybridConfig } from "./hybrid-config";
import { RoutedStoryProvider, type RoutingSnapshot, type RouteClients } from "./provider-router";
import { getAllApiKeys } from "./key-store";
import { getProviderSettings, PROVIDER_IDS } from "./provider-settings";

export type { StoryProvider } from "./provider";
export { ProviderError } from "./provider";

// Stateless clients are shared; the metered ones are rebuilt per request in `getProvider` because each carries that request's call budget.
const scrapeCreators = new ScrapeCreatorsStoryProvider();
const instaloader = new InstaloaderStoryProvider();
const publicWebProvider = new PublicWebStoryProvider();
let warnedInstaloaderConfig = false;

/**
 * Single point of control for which implementation powers story/profile
 * lookups. Everything downstream (route handlers, `/profile/[username]`)
 * depends only on the `StoryProvider` interface.
 *
 * When at least one provider is enabled and usable — an API key from the
 * admin dashboard (Global Config) for HikerAPI, Scrape Creators, TikHub or
 * RocketAPI, or Instaloader switched on — returns a `RoutedStoryProvider`
 * that walks the dashboard's ranked provider list (1st, 2nd, 3rd, …) and
 * fails over down it on retryable errors (see `provider-router.ts`).
 * Otherwise falls back to `PublicWebStoryProvider` (profile metadata only,
 * stories always empty).
 *
 * Deliberately not cached: provider order and keys are re-read every call
 * so a dashboard change applies to the next request, not the next cold
 * start. The returned provider holds the configuration read here, so a
 * request that makes several calls (e.g. lookupPosts) stays consistent even
 * if an admin saves new settings mid-request.
 */
export async function getProvider(): Promise<StoryProvider> {
  const [settings, ...keyLists] = await Promise.all([
    getProviderSettings(),
    ...PROVIDER_IDS.map((id) => getAllApiKeys(id)),
  ]);
  const config = getHybridConfig();
  if (config.instaloader.state === "misconfigured" && !warnedInstaloaderConfig) {
    warnedInstaloaderConfig = true;
    console.error(`[story] Instaloader is enabled but misconfigured and will be skipped: ${config.instaloader.problem}`);
  }

  const configured = Object.fromEntries([
    ...PROVIDER_IDS.map((id, i) => [id, keyLists[i].length > 0] as const),
    ["instaloader", config.instaloader.state === "ready"] as const,
  ]) as RoutingSnapshot["configured"];
  const snapshot: RoutingSnapshot = { settings, configured };

  const clients: RouteClients = {
    instaloader,
    hikerapi: new HikerApiStoryProvider(new CallBudget(config.hiker.maxCallsPerRequest, "HikerAPI")),
    scrapecreators: scrapeCreators,
    tikhub: new TikHubStoryProvider(new CallBudget(config.maxCallsPerRequest, "TikHub")),
    // Extra allowance per additional key, so skipping an exhausted RocketAPI key never costs the budget a good one needs.
    rocketapi: new RocketApiStoryProvider(
      new CallBudget(budgetForKeys(config.maxCallsPerRequest, keyLists[PROVIDER_IDS.indexOf("rocketapi")].length), "RocketAPI"),
    ),
  };

  // Instaloader alone can't serve Stories or Highlights, so at least one keyed provider is required to route at all.
  const anyUsable = PROVIDER_IDS.some((id) => settings.enabled[id] && configured[id]);
  return anyUsable ? new RoutedStoryProvider(snapshot, clients) : publicWebProvider;
}
